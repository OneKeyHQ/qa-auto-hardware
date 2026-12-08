#!/usr/bin/env python3
"""
Run PP-OCRv6 ONNX detection/recognition directly via onnxruntime.

Input JSON (stdin line):
{
  "imageDataUrl": "data:image/jpeg;base64,...",
  "layoutHint": "mnemonic" | "verify-options" | "verify-number" | "generic" | "screen-scan",  # optional
  "expectedWordCount": 12 | 18 | 20 | 24 | 33,  # optional
  "recVariantCount": 1..4,  # optional (adaptive refinement upper bound)
  "wordlistHint": "bip39" | "slip39"  # optional, which closed wordlist the flow uses
}

Output JSON (stdout line):
{
  "text": "...",
  "confidence": 98.5,
  "elapsedMs": 65,
  "inputWidth": 680,
  "inputHeight": 1110,
  "mode": "mnemonic-grid" | "generic-lines" | "verify-number-det-rec" | "verify-options-det-rec" | "screen-scan" | "verify-number-fallback",
  "model": "PP-OCRv6_small_rec_onnx",
  "boxes": [{ "text": "...", "confidence": 99.1, "x": 10, "y": 20, "w": 120, "h": 32 }]
}
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
from pathlib import Path
import re
import statistics
import sys
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple

# Keep matplotlib cache in writable temp dir if any transitive tool touches it.
os.environ.setdefault("MPLCONFIGDIR", "/tmp/matplotlib")

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image
import yaml

try:
  import pyclipper
  from shapely.geometry import Polygon
  HAS_POLY_UNCLIP = True
except ImportError:
  HAS_POLY_UNCLIP = False

# Default fast realtime models (auto-fallback to medium if small is absent).
FAST_REC_MODEL_DIR_NAME = "PP-OCRv6_small_rec_onnx"
FAST_DET_MODEL_DIR_NAME = "PP-OCRv6_small_det_onnx"
ACCURATE_REC_MODEL_DIR_NAME = "PP-OCRv6_medium_rec_onnx"
ACCURATE_DET_MODEL_DIR_NAME = "PP-OCRv6_medium_det_onnx"

# Bump when tuning recognition; Electron logs it at startup.
SCRIPT_VERSION = "2026-12-02.1-direct-ort-small-batch"

REC_MODEL_CACHE: Dict[str, "DirectOnnxTextRecognizer"] = {}
DET_MODEL_CACHE: Dict[str, "DirectOnnxTextDetector"] = {}
REFINE_REC_UNAVAILABLE = False

# Closed wordlists for mnemonic recognition. BIP39 (2048 words) and SLIP39
# (1024 words) are distinct lists — never mix them; the renderer says which
# one the current flow uses via the request's wordlistHint.
Lexicon = Tuple[frozenset, Dict[int, List[str]]]
LEXICON_FILES = {"bip39": "bip39_english.txt", "slip39": "slip39_english.txt"}
LEXICON_MIN_WORDS = {"bip39": 2048, "slip39": 1024}
LEXICON_CACHE: Dict[str, Optional[Lexicon]] = {}

# Per-scene charset masks applied directly over CTC output probabilities.
CHARSET_MASK_PATTERNS = {
  "letters": re.compile(r"[A-Za-z ]"),
  "alnum-index": re.compile(r"[A-Za-z0-9.# ]"),
}
CHARSET_MASK_CACHE: Dict[Tuple[str, int], Optional[np.ndarray]] = {}

# Supported mnemonic grid layouts: word_count -> row_count
MNEMONIC_GRID_WORD_COUNTS = {12: 6, 18: 9, 20: 10, 24: 12}

CROP_PAD_X_LEFT = 2   # left padding (small — number labels sit here)
CROP_PAD_X_RIGHT = 8  # right padding (larger — trailing chars are most often clipped here)
CROP_PAD_Y = 2        # vertical padding (small — avoids row bleed in dense 24-word grids)


def read_int_env(name: str, default: int, minimum: int, maximum: int) -> int:
  raw = os.environ.get(name)
  if raw is None:
    return default
  try:
    value = int(raw)
  except ValueError:
    return default
  return max(minimum, min(maximum, value))


MAX_IMAGE_SIDE = read_int_env(
  "QA_AUTO_HW_OCR_MAX_IMAGE_SIDE",
  default=1280,
  minimum=512,
  maximum=4096,
)
DET_MAX_SIDE = read_int_env(
  "QA_AUTO_HW_OCR_DET_MAX_SIDE",
  default=736,
  minimum=320,
  maximum=1600,
)
CPU_THREADS = read_int_env(
  "QA_AUTO_HW_OCR_CPU_THREADS",
  default=4,
  minimum=1,
  maximum=32,
)
REC_VARIANT_COUNT = read_int_env(
  "QA_AUTO_HW_OCR_REC_VARIANTS",
  default=1,
  minimum=1,
  maximum=4,
)
REC_BATCH_CHUNK_SIZE = read_int_env(
  "QA_AUTO_HW_OCR_REC_BATCH_SIZE",
  default=16,
  minimum=1,
  maximum=64,
)

try:
  RESAMPLE_BICUBIC = Image.Resampling.BICUBIC
except AttributeError:
  RESAMPLE_BICUBIC = Image.BICUBIC


def _model_dir_is_valid(path: Path) -> bool:
  return (
    path.exists()
    and (path / "inference.onnx").exists()
    and (path / "inference.yml").exists()
  )


def _search_model_dir(dir_name: str) -> Optional[Path]:
  script_root = Path(__file__).resolve().parents[1]
  candidates = [
    script_root / "models" / "paddle_ocr" / dir_name,
    Path.cwd() / "models" / "paddle_ocr" / dir_name,
  ]
  for candidate in candidates:
    if _model_dir_is_valid(candidate):
      return candidate
  return None


def resolve_model_dir(
  default_names: Sequence[str],
  env_keys: Sequence[str],
) -> Path:
  for key in env_keys:
    value = (os.environ.get(key) or "").strip()
    if value:
      path = Path(value).expanduser().resolve()
      if _model_dir_is_valid(path):
        return path

  checked: List[str] = []
  for name in default_names:
    found = _search_model_dir(name)
    if found is not None:
      return found
    checked.append(name)

  raise FileNotFoundError(
    f"No valid ONNX model found among {checked}. "
    f"You can set one of: {', '.join(env_keys)}."
  )


def resolve_rec_model_dir() -> Path:
  return resolve_model_dir(
    default_names=[FAST_REC_MODEL_DIR_NAME, ACCURATE_REC_MODEL_DIR_NAME],
    env_keys=[
      "QA_AUTO_HW_OCR_MODEL_DIR",
      "QA_AUTO_HW_EN_OCR_MODEL_DIR",
      "QA_AUTO_HW_OCR_MULTI_REC_MODEL_DIR",
    ],
  )


def resolve_det_model_dir() -> Path:
  return resolve_model_dir(
    default_names=[FAST_DET_MODEL_DIR_NAME, ACCURATE_DET_MODEL_DIR_NAME],
    env_keys=["QA_AUTO_HW_OCR_DET_MODEL_DIR"],
  )


def resolve_refine_rec_model_dir(primary_dir: Path) -> Optional[Path]:
  """Optional higher-accuracy rec model (medium) used only for low-confidence crops."""
  override = (os.environ.get("QA_AUTO_HW_OCR_REFINE_MODEL_DIR") or "").strip()
  if override:
    path = Path(override).expanduser().resolve()
    if _model_dir_is_valid(path) and path != primary_dir.resolve():
      return path
    return None

  medium = _search_model_dir(ACCURATE_REC_MODEL_DIR_NAME)
  if medium is not None and medium.resolve() != primary_dir.resolve():
    return medium
  return None


def decode_data_url(data_url_or_base64: str) -> Image.Image:
  raw = data_url_or_base64.strip()
  if raw.startswith("data:"):
    comma = raw.find(",")
    if comma < 0:
      raise ValueError("Invalid data URL: missing comma separator")
    raw = raw[comma + 1 :]
  binary = base64.b64decode(raw)
  return Image.open(io.BytesIO(binary)).convert("RGB")


def resize_image_if_needed(image: Image.Image) -> Image.Image:
  width, height = image.size
  max_side = max(width, height)
  if max_side <= MAX_IMAGE_SIDE:
    return image

  ratio = MAX_IMAGE_SIDE / float(max_side)
  target_w = max(1, int(round(width * ratio)))
  target_h = max(1, int(round(height * ratio)))
  return image.resize((target_w, target_h), RESAMPLE_BICUBIC)


def load_charset(model_dir: Path) -> List[str]:
  yml_path = model_dir / "inference.yml"
  data = yaml.safe_load(yml_path.read_text(encoding="utf-8"))
  chars = data["PostProcess"]["character_dict"]
  if not isinstance(chars, list):
    raise ValueError(f"Unexpected character_dict format in {yml_path}")
  # PaddleOCR CTCLabelDecode appends space (" ") as the final class after character_dict.
  return [str(x) for x in chars] + [" "]


def load_det_postprocess_config(model_dir: Path) -> Tuple[float, float, float, int]:
  yml_path = model_dir / "inference.yml"
  try:
    data = yaml.safe_load(yml_path.read_text(encoding="utf-8"))
    post = data.get("PostProcess") or {}
    thresh = float(post.get("thresh", 0.2))
    box_thresh = float(post.get("box_thresh", 0.45))
    unclip_ratio = float(post.get("unclip_ratio", 1.4))
    max_candidates = int(post.get("max_candidates", 1000))
    return thresh, box_thresh, unclip_ratio, min(max_candidates, 1000)
  except Exception:
    return 0.2, 0.45, 1.4, 1000


def _create_ort_session(onnx_path: Path) -> ort.InferenceSession:
  opts = ort.SessionOptions()
  opts.intra_op_num_threads = CPU_THREADS
  opts.inter_op_num_threads = 1
  opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
  opts.log_severity_level = 3
  return ort.InferenceSession(
    str(onnx_path),
    sess_options=opts,
    providers=["CPUExecutionProvider"],
  )


def build_charset_mask(charset: Sequence[str], mask_name: str) -> Optional[np.ndarray]:
  """Boolean mask over CTC classes (blank + charset) allowing only mask_name chars."""
  pattern = CHARSET_MASK_PATTERNS.get(mask_name)
  if pattern is None:
    return None
  cache_key = (mask_name, id(charset))
  cached = CHARSET_MASK_CACHE.get(cache_key)
  if cached is not None:
    return cached

  mask = np.zeros(len(charset) + 1, dtype=bool)
  mask[0] = True  # CTC blank must stay decodable
  for pos, char in enumerate(charset):
    if pattern.fullmatch(char):
      mask[pos + 1] = True
  CHARSET_MASK_CACHE[cache_key] = mask
  return mask


def decode_ctc(
  logits: np.ndarray,
  charset: Sequence[str],
  allowed_mask: Optional[np.ndarray] = None,
) -> Tuple[str, float]:
  if allowed_mask is not None and allowed_mask.shape[0] == logits.shape[1]:
    # Probabilities are >= 0, so -1 reliably excludes disallowed classes.
    logits = np.where(allowed_mask[None, :], logits, -1.0)
  idxs = logits.argmax(axis=1)
  confs = logits.max(axis=1)
  chars: List[str] = []
  scores: List[float] = []
  prev = -1
  for idx, conf in zip(idxs, confs):
    i = int(idx)
    if i == 0:
      prev = i
      continue
    if i == prev:
      continue
    char_pos = i - 1
    if 0 <= char_pos < len(charset):
      chars.append(charset[char_pos])
      scores.append(float(conf))
    prev = i
  text = "".join(chars)
  score = float(statistics.mean(scores)) if scores else 0.0
  return text, score


class DirectOnnxTextRecognizer:
  """Direct ONNX Runtime batch recognizer matching PP-OCRv6 preprocessing/CTC decode."""

  IMG_H = 48
  DEFAULT_W = 320
  MAX_W = 1280

  def __init__(self, model_dir: Path):
    model_file = model_dir / "inference.onnx"
    if not model_file.exists():
      raise FileNotFoundError(
        f"Model files missing in {model_dir}. Expected {model_file.name}."
      )
    self.model_dir = model_dir
    self.model_name = model_dir.name
    self.session = _create_ort_session(model_file)
    self.input_name = self.session.get_inputs()[0].name
    self.output_name = self.session.get_outputs()[0].name
    self.charset = load_charset(model_dir)
    out_dim = self.session.get_outputs()[0].shape[-1]
    if isinstance(out_dim, int) and out_dim == len(self.charset):
      # Compatibility guard if a model does not include the trailing space class.
      self.charset = self.charset[:-1]

  def _preprocess_batch(self, crops_bgr: Sequence[np.ndarray]) -> np.ndarray:
    img_h = self.IMG_H
    max_wh = self.DEFAULT_W / float(img_h)
    for crop in crops_bgr:
      if crop is None or crop.size == 0:
        continue
      h, w = crop.shape[:2]
      if h > 0 and w > 0:
        max_wh = max(max_wh, w / float(h))
    img_w = min(self.MAX_W, max(self.DEFAULT_W, int(np.ceil(img_h * max_wh))))

    batch = np.zeros((len(crops_bgr), 3, img_h, img_w), dtype=np.float32)
    for idx, crop in enumerate(crops_bgr):
      if crop is None or crop.size == 0:
        continue
      h, w = crop.shape[:2]
      if h <= 0 or w <= 0:
        continue
      resized_w = min(img_w, max(1, int(np.ceil(img_h * w / float(h)))))
      resized = cv2.resize(crop, (resized_w, img_h), interpolation=cv2.INTER_LINEAR)
      norm = resized.astype(np.float32).transpose((2, 0, 1)) / 255.0
      norm = (norm - 0.5) / 0.5
      batch[idx, :, :, :resized_w] = norm
    return batch

  def recognize_batch_logits(self, crops_bgr: Sequence[np.ndarray]) -> List[np.ndarray]:
    if not crops_bgr:
      return []
    outputs: List[np.ndarray] = []
    for start in range(0, len(crops_bgr), REC_BATCH_CHUNK_SIZE):
      chunk = crops_bgr[start : start + REC_BATCH_CHUNK_SIZE]
      arr = self._preprocess_batch(chunk)
      probs = self.session.run([self.output_name], {self.input_name: arr})[0]
      for i in range(probs.shape[0]):
        outputs.append(probs[i])
    return outputs

  def recognize_batch(
    self,
    crops_bgr: Sequence[np.ndarray],
    allowed_mask: Optional[np.ndarray] = None,
  ) -> List[Tuple[str, float]]:
    logits_list = self.recognize_batch_logits(crops_bgr)
    return [decode_ctc(logits, self.charset, allowed_mask) for logits in logits_list]

  def warmup(self) -> None:
    dummy = np.zeros((self.IMG_H, 160, 3), dtype=np.uint8)
    self.recognize_batch([dummy])


class DirectOnnxTextDetector:
  """Direct ONNX Runtime DBNet detector matching PP-OCRv6 det preprocessing/postprocessing."""

  MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(1, 1, 3)
  STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(1, 1, 3)

  def __init__(self, model_dir: Path):
    model_file = model_dir / "inference.onnx"
    if not model_file.exists():
      raise FileNotFoundError(
        f"Det model files missing in {model_dir}. Expected {model_file.name}."
      )
    self.model_dir = model_dir
    self.model_name = model_dir.name
    self.session = _create_ort_session(model_file)
    self.input_name = self.session.get_inputs()[0].name
    self.output_name = self.session.get_outputs()[0].name
    self.thresh, self.box_thresh, self.unclip_ratio, self.max_candidates = (
      load_det_postprocess_config(model_dir)
    )

  def _preprocess(
    self,
    image_bgr: np.ndarray,
    limit_side_len: int,
  ) -> Tuple[np.ndarray, Tuple[int, int, int, int]]:
    h, w = image_bgr.shape[:2]
    ratio = 1.0
    if max(h, w) > limit_side_len:
      ratio = float(limit_side_len) / float(max(h, w))
    resize_h = max(32, int(round(h * ratio / 32.0)) * 32)
    resize_w = max(32, int(round(w * ratio / 32.0)) * 32)
    resized = cv2.resize(image_bgr, (resize_w, resize_h), interpolation=cv2.INTER_LINEAR)
    img = (resized.astype(np.float32) / 255.0 - self.MEAN) / self.STD
    tensor = img.transpose((2, 0, 1))[None, :, :, :]
    return tensor, (h, w, resize_h, resize_w)

  def _unclip(self, points: np.ndarray) -> Optional[np.ndarray]:
    if HAS_POLY_UNCLIP:
      poly = Polygon(points)
      if poly.area <= 0 or poly.length <= 0:
        return None
      distance = poly.area * self.unclip_ratio / poly.length
      offset = pyclipper.PyclipperOffset()
      offset.AddPath(points, pyclipper.JT_ROUND, pyclipper.ET_CLOSEDPOLYGON)
      expanded = offset.Execute(distance)
      if not expanded:
        return None
      return np.array(expanded[0], dtype=np.float32)

    # Pure-OpenCV fallback when pyclipper/shapely are not installed.
    center = points.mean(axis=0, keepdims=True)
    scale = 1.0 + 0.15 * self.unclip_ratio
    return center + (points - center) * scale

  def detect(
    self,
    image_bgr: np.ndarray,
    limit_side_len: int = DET_MAX_SIDE,
  ) -> List[Tuple[int, int, int, int]]:
    if image_bgr is None or image_bgr.size == 0:
      return []
    tensor, (orig_h, orig_w, res_h, res_w) = self._preprocess(image_bgr, limit_side_len)
    pred = self.session.run([self.output_name], {self.input_name: tensor})[0]
    prob = pred[0, 0]
    bitmap = (prob > self.thresh).astype(np.uint8)
    contours, _ = cv2.findContours(bitmap, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)

    scale_x = orig_w / float(res_w)
    scale_y = orig_h / float(res_h)
    boxes: List[Tuple[int, int, int, int]] = []
    for contour in contours[: self.max_candidates]:
      if contour.shape[0] < 3:
        continue
      rect = cv2.minAreaRect(contour)
      if min(rect[1]) < 3:
        continue
      points = cv2.boxPoints(rect)
      xmin = max(0, min(res_w - 1, int(np.floor(points[:, 0].min()))))
      xmax = max(0, min(res_w - 1, int(np.ceil(points[:, 0].max()))))
      ymin = max(0, min(res_h - 1, int(np.floor(points[:, 1].min()))))
      ymax = max(0, min(res_h - 1, int(np.ceil(points[:, 1].max()))))
      mask = np.zeros((ymax - ymin + 1, xmax - xmin + 1), dtype=np.uint8)
      shifted = points.copy()
      shifted[:, 0] -= xmin
      shifted[:, 1] -= ymin
      cv2.fillPoly(mask, [np.round(shifted).astype(np.int32)], 1)
      score = float(cv2.mean(prob[ymin : ymax + 1, xmin : xmax + 1], mask)[0])
      if score < self.box_thresh:
        continue

      expanded = self._unclip(points)
      if expanded is None:
        continue
      rect2 = cv2.minAreaRect(expanded)
      if min(rect2[1]) < 4:
        continue
      pts2 = cv2.boxPoints(rect2)
      pts2[:, 0] = np.clip(pts2[:, 0] * scale_x, 0, orig_w)
      pts2[:, 1] = np.clip(pts2[:, 1] * scale_y, 0, orig_h)
      x1 = int(np.floor(pts2[:, 0].min()))
      y1 = int(np.floor(pts2[:, 1].min()))
      x2 = int(np.ceil(pts2[:, 0].max()))
      y2 = int(np.ceil(pts2[:, 1].max()))
      bw = x2 - x1
      bh = y2 - y1
      if bw > 2 and bh > 2:
        boxes.append((x1, y1, bw, bh))

    boxes.sort(key=lambda b: (b[1], b[0]))
    return boxes

  def warmup(self) -> None:
    dummy = np.zeros((160, 320, 3), dtype=np.uint8)
    self.detect(dummy, limit_side_len=320)


def ensure_rec_model(model_dir: Optional[Path] = None) -> DirectOnnxTextRecognizer:
  resolved = (model_dir or resolve_rec_model_dir()).resolve()
  key = str(resolved)
  cached = REC_MODEL_CACHE.get(key)
  if cached is not None:
    return cached
  model = DirectOnnxTextRecognizer(resolved)
  REC_MODEL_CACHE[key] = model
  return model


def ensure_det_model(model_dir: Optional[Path] = None) -> DirectOnnxTextDetector:
  resolved = (model_dir or resolve_det_model_dir()).resolve()
  key = str(resolved)
  cached = DET_MODEL_CACHE.get(key)
  if cached is not None:
    return cached
  model = DirectOnnxTextDetector(resolved)
  DET_MODEL_CACHE[key] = model
  return model


def ensure_refine_rec_model(primary: DirectOnnxTextRecognizer) -> Optional[DirectOnnxTextRecognizer]:
  global REFINE_REC_UNAVAILABLE
  if REFINE_REC_UNAVAILABLE:
    return None
  refine_dir = resolve_refine_rec_model_dir(primary.model_dir)
  if refine_dir is None:
    REFINE_REC_UNAVAILABLE = True
    return None
  try:
    return ensure_rec_model(refine_dir)
  except Exception:
    REFINE_REC_UNAVAILABLE = True
    return None


def build_rec_crop_variants(
  crop_bgr: np.ndarray,
  variant_count: int = REC_VARIANT_COUNT,
) -> List[np.ndarray]:
  variants = [crop_bgr]
  safe_variant_count = max(1, min(4, int(variant_count)))
  if safe_variant_count <= 1 or crop_bgr.size == 0:
    return variants

  # Light sharpening helps cyan/white OLED text that is slightly bloomed by the camera.
  blurred = cv2.GaussianBlur(crop_bgr, (0, 0), 1.0)
  sharpened = cv2.addWeighted(crop_bgr, 1.55, blurred, -0.55, 0)
  variants.append(sharpened)
  if safe_variant_count <= 2:
    return variants

  # Local contrast on luminance keeps text strokes stronger without changing geometry.
  lab = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2LAB)
  l_channel, a_channel, b_channel = cv2.split(lab)
  clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(4, 4))
  contrast_l = clahe.apply(l_channel)
  contrast = cv2.cvtColor(cv2.merge((contrast_l, a_channel, b_channel)), cv2.COLOR_LAB2BGR)
  variants.append(contrast)
  if safe_variant_count <= 3:
    return variants

  # High-contrast binary fallback for very clear bright text on dark screen.
  gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
  _, binary = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
  variants.append(cv2.cvtColor(binary, cv2.COLOR_GRAY2BGR))
  return variants


def load_lexicon(name: str) -> Optional[Lexicon]:
  """Loads a wordlist (scripts/{bip39,slip39}_english.txt) once, keyed by name."""
  if name in LEXICON_CACHE:
    return LEXICON_CACHE[name]

  file_name = LEXICON_FILES.get(name)
  if file_name is None:
    LEXICON_CACHE[name] = None
    return None

  wordlist_path = Path(__file__).resolve().parent / file_name
  lexicon: Optional[Lexicon] = None
  try:
    words = [line.strip().lower() for line in wordlist_path.read_text(encoding="utf-8").splitlines()]
    words = [w for w in words if w]
    if len(words) >= LEXICON_MIN_WORDS[name]:
      by_length: Dict[int, List[str]] = {}
      for word in words:
        by_length.setdefault(len(word), []).append(word)
      lexicon = (frozenset(words), by_length)
  except OSError:
    lexicon = None

  LEXICON_CACHE[name] = lexicon
  return lexicon


def within_one_edit(a: str, b: str) -> bool:
  la, lb = len(a), len(b)
  if abs(la - lb) > 1:
    return False
  if la == lb:
    diff = 0
    for ca, cb in zip(a, b):
      if ca != cb:
        diff += 1
        if diff > 1:
          return False
    return True
  if la > lb:
    a, b, la, lb = b, a, lb, la
  i = j = 0
  skipped = False
  while i < la and j < lb:
    if a[i] == b[j]:
      i += 1
      j += 1
    elif skipped:
      return False
    else:
      skipped = True
      j += 1
  return True


def lexicon_has_near_match(lexicon: Lexicon, token: str) -> bool:
  _, by_length = lexicon
  for length in (len(token) - 1, len(token), len(token) + 1):
    for word in by_length.get(length, ()):
      if within_one_edit(token, word):
        return True
  return False


def extract_alpha_token(text: str) -> str:
  tokens = re.findall(r"[A-Za-z]+", text.lower())
  if not tokens:
    return ""
  return max(tokens, key=len)


def score_rec_text(
  text: str,
  conf: float,
  lexicon: Optional[Lexicon] = None,
) -> float:
  if lexicon is None:
    return conf + (0.05 if text.strip() else -0.25)

  token = extract_alpha_token(text)
  score = conf
  if 3 <= len(token) <= 8:
    score += 0.08
  elif token:
    score -= 0.08
  else:
    score -= 0.25

  alpha_tokens = re.findall(r"[A-Za-z]+", text)
  if len(alpha_tokens) > 1:
    score -= 0.04 * (len(alpha_tokens) - 1)

  words, _ = lexicon
  if token:
    if token in words:
      score += 0.25
    elif lexicon_has_near_match(lexicon, token):
      score += 0.08
    else:
      score -= 0.12
  return score


def crop_box_padded(
  image_bgr: np.ndarray,
  box: Tuple[int, int, int, int],
) -> np.ndarray:
  x, y, w, h = box
  h_img, w_img = image_bgr.shape[:2]
  x1 = max(0, x - CROP_PAD_X_LEFT)
  y1 = max(0, y - CROP_PAD_Y)
  x2 = min(w_img, x + w + CROP_PAD_X_RIGHT)
  y2 = min(h_img, y + h + CROP_PAD_Y)
  return image_bgr[y1:y2, x1:x2]


def recognize_crops_adaptive(
  image_bgr: np.ndarray,
  boxes: Sequence[Tuple[int, int, int, int]],
  rec_model: DirectOnnxTextRecognizer,
  mask_name: Optional[str] = None,
  lexicon: Optional[Lexicon] = None,
  variant_count: int = REC_VARIANT_COUNT,
  allow_medium_refine: bool = True,
  allow_letters_crosscheck: bool = False,
) -> List[Tuple[str, float]]:
  """Fast batch recognition followed by selective refinement only on suspect crops."""
  if not boxes:
    return []

  crops = [crop_box_padded(image_bgr, box) for box in boxes]
  primary_mask = build_charset_mask(rec_model.charset, mask_name) if mask_name else None
  raw_logits = rec_model.recognize_batch_logits(crops)
  results: List[Tuple[str, float]] = [
    decode_ctc(logits, rec_model.charset, primary_mask)
    for logits in raw_logits
  ]

  # Only when grid row order supplies the word index (allow_letters_crosscheck=True),
  # cross-check letters-only decode on the same logits when the initial token misses lexicon.
  if allow_letters_crosscheck and lexicon is not None and mask_name == "alnum-index":
    letters_mask = build_charset_mask(rec_model.charset, "letters")
    words_set, _ = lexicon
    for idx, (text, conf) in enumerate(results):
      token = extract_alpha_token(text)
      if token and token in words_set:
        continue
      alt_text, alt_conf = decode_ctc(raw_logits[idx], rec_model.charset, letters_mask)
      if score_rec_text(alt_text, alt_conf, lexicon) > score_rec_text(text, conf, lexicon):
        results[idx] = (alt_text, alt_conf)

  # Identify only suspect crops needing refinement (variants and/or medium model).
  suspect_indices: List[int] = []
  words_set = lexicon[0] if lexicon is not None else None
  for idx, (text, conf) in enumerate(results):
    if words_set is not None:
      token = extract_alpha_token(text)
      if (not token) or (token not in words_set) or (conf < 0.78):
        suspect_indices.append(idx)
    else:
      if (not text.strip()) or (conf < 0.80):
        suspect_indices.append(idx)

  if not suspect_indices:
    return results

  refine_model = ensure_refine_rec_model(rec_model) if allow_medium_refine else None
  active_model = refine_model or rec_model
  active_mask = build_charset_mask(active_model.charset, mask_name) if mask_name else None

  # When refining with medium model, run at least 2 variants (original + sharpen) or up to variant_count.
  effective_variants = max(variant_count, 2 if refine_model is not None else variant_count)
  effective_variants = max(1, min(4, effective_variants))
  if refine_model is None and effective_variants <= 1:
    return results

  batch_crops: List[np.ndarray] = []
  owners: List[int] = []
  for idx in suspect_indices:
    crop_variants = build_rec_crop_variants(crops[idx], effective_variants)
    # If using the same model, skip variant 0 (already decoded).
    start_v = 0 if refine_model is not None else 1
    for variant in crop_variants[start_v:]:
      batch_crops.append(variant)
      owners.append(idx)

  if not batch_crops:
    return results

  refined_outputs = active_model.recognize_batch(batch_crops, allowed_mask=active_mask)
  best_scores = {
    idx: score_rec_text(results[idx][0], results[idx][1], lexicon)
    for idx in suspect_indices
  }
  for owner_idx, (cand_text, cand_conf) in zip(owners, refined_outputs):
    cand_score = score_rec_text(cand_text, cand_conf, lexicon)
    if cand_score > best_scores[owner_idx]:
      best_scores[owner_idx] = cand_score
      results[owner_idx] = (cand_text, cand_conf)

  return results


def normalize_for_digit_parsing(text: str) -> str:
  # Common OCR confusions around numbers in verify prompt text.
  return text.replace("I", "1").replace("l", "1").replace("|", "1").replace("O", "0").replace("o", "0")


def parse_word_index_from_text(text: str, max_index: int = 12) -> int:
  safe_max_index = max(1, min(33, int(max_index)))
  normalized = text.strip()
  if not normalized:
    return -1

  normalized_for_digits = normalize_for_digit_parsing(normalized)

  hash_matches = list(re.finditer(r"[#＃]\s*(\d{1,2})", normalized_for_digits))
  for match in reversed(hash_matches):
    value = int(match.group(1))
    if 1 <= value <= safe_max_index:
      return value

  explicit_patterns = [
    r"单词\s*[#＃]?\s*(\d{1,2})",
    r"word\s*[#＃]?\s*(\d{1,2})",
    r"第\s*(\d{1,2})\s*(个|位)?\s*(单词|词|word)?",
    r"(\d{1,2})\s*(st|nd|rd|th)\s*(word)?",
  ]
  for pattern in explicit_patterns:
    match = re.search(pattern, normalized_for_digits, flags=re.IGNORECASE)
    if not match:
      continue
    value = int(match.group(1))
    if 1 <= value <= safe_max_index:
      return value

  digit_matches = re.findall(r"\d{1,2}", normalized_for_digits)
  if len(digit_matches) == 1:
    value = int(digit_matches[0])
    compact = re.sub(r"\s+", "", normalized_for_digits)
    if 1 <= value <= safe_max_index and len(compact) <= 6:
      return value

  return -1


def detect_verify_word_index(candidates: Sequence[str], max_index: int = 12) -> int:
  safe_max_index = max(1, min(33, int(max_index)))
  clean_candidates = [str(value).strip() for value in candidates if str(value).strip()]
  if not clean_candidates:
    return -1

  # Highest priority: explicit "#N" tokens.
  for candidate in clean_candidates:
    normalized = normalize_for_digit_parsing(candidate)
    matches = list(re.finditer(r"[#＃]\s*(\d{1,2})", normalized))
    for match in reversed(matches):
      value = int(match.group(1))
      if 1 <= value <= safe_max_index:
        return value

  # Then try normal parser on each line, before mixed full-text fallback.
  for candidate in clean_candidates:
    value = parse_word_index_from_text(candidate, safe_max_index)
    if value != -1:
      return value

  return parse_word_index_from_text("\n".join(clean_candidates), safe_max_index)


def format_box_entries(
  boxes: Sequence[Tuple[int, int, int, int]],
  recognized: Sequence[Tuple[str, float]],
) -> List[Dict[str, Any]]:
  entries: List[Dict[str, Any]] = []
  for (x, y, w, h), (text, conf) in zip(boxes, recognized):
    stripped = text.strip()
    if not stripped:
      continue
    entries.append({
      "text": stripped,
      "confidence": round(float(conf) * 100.0, 2),
      "x": int(x),
      "y": int(y),
      "w": int(w),
      "h": int(h),
    })
  return entries


def recognize_verify_number(
  image_bgr: np.ndarray,
  max_index: int = 12,
) -> Tuple[str, float, int, int, List[Dict[str, Any]]]:
  det_model = ensure_det_model()
  rec_model = ensure_rec_model()

  det_boxes = det_model.detect(image_bgr, limit_side_len=min(DET_MAX_SIDE, 640))
  if not det_boxes:
    det_boxes = detect_text_boxes(image_bgr, mask_top_ratio=0.0, mask_bottom_ratio=1.0)

  if not det_boxes:
    h, w = image_bgr.shape[:2]
    det_boxes = [(0, 0, w, h)]

  crops = [crop_box_padded(image_bgr, box) for box in det_boxes]
  logits_list = rec_model.recognize_batch_logits(crops)

  # Primary full-charset decode keeps Chinese prompt ("单词 #N", "助记词不正确", "已完成").
  primary_decoded = [decode_ctc(logits, rec_model.charset, None) for logits in logits_list]
  texts = [text.strip() for text, _ in primary_decoded if text.strip()]
  confs = [score for _, score in primary_decoded if score > 0]
  merged_text = "\n".join(texts).strip()
  detected_index = detect_verify_word_index(
    texts + ([merged_text] if merged_text else []),
    max_index=max_index,
  )

  # Zero-cost second decode on the same logits restricted to alnum-index if index wasn't found.
  if detected_index == -1:
    alnum_mask = build_charset_mask(rec_model.charset, "alnum-index")
    alnum_decoded = [decode_ctc(logits, rec_model.charset, alnum_mask) for logits in logits_list]
    alnum_texts = [text.strip() for text, _ in alnum_decoded if text.strip()]
    alnum_index = detect_verify_word_index(
      alnum_texts + (["\n".join(alnum_texts)] if alnum_texts else []),
      max_index=max_index,
    )
    if alnum_index != -1:
      detected_index = alnum_index
      if not merged_text:
        texts = alnum_texts
        merged_text = "\n".join(alnum_texts).strip()
        confs = [score for _, score in alnum_decoded if score > 0]

  # Selective fallback to medium rec model only when index is still undetected.
  if detected_index == -1:
    refine_model = ensure_refine_rec_model(rec_model)
    if refine_model is not None:
      refined = refine_model.recognize_batch(crops, allowed_mask=None)
      refined_texts = [text.strip() for text, _ in refined if text.strip()]
      refined_index = detect_verify_word_index(
        refined_texts + (["\n".join(refined_texts)] if refined_texts else []),
        max_index=max_index,
      )
      if refined_index != -1:
        detected_index = refined_index
        primary_decoded = refined
        texts = refined_texts
        merged_text = "\n".join(refined_texts).strip()
        confs = [score for _, score in refined if score > 0]

  if detected_index != -1:
    canonical = f"word #{detected_index}"
    output_text = f"{canonical}\n{merged_text}" if merged_text else canonical
  else:
    output_text = merged_text

  confidence = float(statistics.mean(confs)) * 100.0 if confs else 0.0
  box_entries = format_box_entries(det_boxes, primary_decoded)
  return output_text, confidence, len(texts), detected_index, box_entries


def recognize_screen_scan(
  image_bgr: np.ndarray,
) -> Tuple[str, float, List[Dict[str, Any]]]:
  """Fast full-frame detection + recognition returning all text boxes with coordinates."""
  det_model = ensure_det_model()
  rec_model = ensure_rec_model()

  det_boxes = det_model.detect(image_bgr, limit_side_len=DET_MAX_SIDE)
  if not det_boxes:
    return "", 0.0, []

  recognized = recognize_crops_adaptive(
    image_bgr,
    det_boxes,
    rec_model,
    mask_name=None,
    lexicon=None,
    variant_count=1,
    allow_medium_refine=False,
  )
  box_entries = format_box_entries(det_boxes, recognized)
  texts = [entry["text"] for entry in box_entries]
  confs = [score for _, score in recognized if score > 0]
  return "\n".join(texts), (float(statistics.mean(confs)) * 100.0 if confs else 0.0), box_entries


def flatten_illumination(gray: np.ndarray) -> np.ndarray:
  """Divides out the low-frequency illumination background (flat-field)."""
  h, w = gray.shape[:2]
  sigma = max(8.0, min(h, w) * 0.05)
  background = cv2.GaussianBlur(gray, (0, 0), sigma)
  background = np.maximum(background, 1)
  flattened = cv2.divide(gray, background, scale=128)
  return cv2.normalize(flattened, None, 0, 255, cv2.NORM_MINMAX).astype(np.uint8)


def boxes_from_binary(
  binary: np.ndarray, w: int, h: int
) -> List[Tuple[int, int, int, int]]:
  kernel_w = max(17, int(round(w * 0.03)))
  kernel_h = max(3, int(round(h * 0.004)))
  kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (kernel_w, kernel_h))
  merged = cv2.morphologyEx(binary, cv2.MORPH_CLOSE, kernel)

  contours, _ = cv2.findContours(merged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
  boxes: List[Tuple[int, int, int, int]] = []
  for contour in contours:
    x, y, bw, bh = cv2.boundingRect(contour)
    area = bw * bh
    if area < (w * h) * 0.00035 or area > (w * h) * 0.12:
      continue
    if bh < h * 0.015 or bh > h * 0.22:
      continue
    if bw < w * 0.05 or bw > w * 0.8:
      continue
    boxes.append((x, y, bw, bh))
  return boxes


def detect_text_boxes(
  image_bgr: np.ndarray,
  mask_top_ratio: float = 0.14,
  mask_bottom_ratio: float = 0.90,
) -> List[Tuple[int, int, int, int]]:
  h, w = image_bgr.shape[:2]
  gray = cv2.cvtColor(image_bgr, cv2.COLOR_BGR2GRAY)

  candidates: List[List[Tuple[int, int, int, int]]] = []
  for source in (flatten_illumination(gray), gray):
    work = source.copy()
    if mask_top_ratio > 0:
      work[: int(h * mask_top_ratio), :] = 0
    if mask_bottom_ratio < 1:
      work[int(h * mask_bottom_ratio) :, :] = 0
    _, binary = cv2.threshold(work, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    candidates.append(boxes_from_binary(binary, w, h))

  return max(candidates, key=len)


def cluster_rows(
  boxes: Sequence[Tuple[int, int, int, int]],
  image_h: int,
) -> List[Dict[str, Any]]:
  rows: List[Dict[str, Any]] = []
  tolerance = max(18.0, image_h * 0.03)
  for box in sorted(boxes, key=lambda b: b[1] + b[3] / 2.0):
    cy = box[1] + box[3] / 2.0
    placed = False
    for row in rows:
      if abs(cy - row["cy"]) <= tolerance:
        row["items"].append(box)
        row["cy"] = sum(item[1] + item[3] / 2.0 for item in row["items"]) / len(row["items"])
        placed = True
        break
    if not placed:
      rows.append({"cy": cy, "items": [box]})
  rows.sort(key=lambda row: row["cy"])
  return rows


def merge_boxes(items: Sequence[Tuple[int, int, int, int]]) -> Optional[Tuple[int, int, int, int]]:
  if not items:
    return None
  x1 = min(item[0] for item in items)
  y1 = min(item[1] for item in items)
  x2 = max(item[0] + item[2] for item in items)
  y2 = max(item[1] + item[3] for item in items)
  return (x1, y1, x2 - x1, y2 - y1)


def grid_column_anchors(
  rows_items: Sequence[Sequence[Tuple[int, int, int, int]]],
  median_h: float,
) -> List[float]:
  firsts: List[float] = []
  seconds: List[float] = []
  for items in rows_items:
    ordered = sorted(
      (item for item in items if item[3] <= median_h * 1.8),
      key=lambda box: box[0],
    ) or sorted(items, key=lambda box: box[0])
    if ordered:
      firsts.append(float(ordered[0][0]))
    if len(ordered) > 1:
      seconds.append(float(ordered[1][0]))
  anchors: List[float] = []
  if firsts:
    anchors.append(float(statistics.median(firsts)))
  if seconds:
    anchors.append(float(statistics.median(seconds)))
  return anchors


def filter_grid_cell_items(
  items: Sequence[Tuple[int, int, int, int]],
  median_h: float,
  col_x_anchors: Sequence[float],
) -> List[Tuple[int, int, int, int]]:
  text_like = [item for item in items if item[3] <= median_h * 1.8]
  if not text_like:
    return list(items)
  text_like.sort(key=lambda box: box[0])
  if not col_x_anchors:
    return text_like
  tol = median_h * 1.5
  continuation_gap = median_h * 0.45
  kept: List[Tuple[int, int, int, int]] = []
  for box in text_like:
    aligned = any(abs(box[0] - anchor) <= tol for anchor in col_x_anchors)
    continues_previous = bool(kept) and (
      box[0] - (kept[-1][0] + kept[-1][2]) <= continuation_gap
    )
    if aligned or continues_previous:
      kept.append(box)
  return kept or text_like


def recognize_mnemonic_grid(
  image_bgr: np.ndarray,
  rows: Sequence[Dict[str, Any]],
  rec_model: DirectOnnxTextRecognizer,
  num_rows: int = 6,
  variant_count: int = REC_VARIANT_COUNT,
  lexicon: Optional[Lexicon] = None,
) -> Optional[Tuple[str, float, List[Dict[str, Any]]]]:
  """Recognize a 2-column mnemonic grid with `num_rows` rows in a single batch."""
  dense_rows = [row for row in rows if len(row["items"]) >= 2]
  if len(dense_rows) < num_rows - 1:
    return None
  if len(dense_rows) >= num_rows:
    dense_rows = dense_rows[-num_rows:]
  if len(dense_rows) != num_rows:
    return None

  image_w = image_bgr.shape[1]
  x_mid = image_w / 2.0
  all_heights = [item[3] for row in dense_rows for item in row["items"]]
  median_h = float(statistics.median(all_heights)) if all_heights else 0.0

  split_rows = [
    (
      [item for item in row["items"] if item[0] + item[2] / 2.0 < x_mid],
      [item for item in row["items"] if item[0] + item[2] / 2.0 >= x_mid],
    )
    for row in dense_rows
  ]
  left_anchors = grid_column_anchors([left for left, _ in split_rows], median_h)
  right_anchors = grid_column_anchors([right for _, right in split_rows], median_h)

  cell_boxes: List[Tuple[int, int, int, int]] = []
  cell_indices: List[int] = []
  for row_idx, (left_items, right_items) in enumerate(split_rows):
    if median_h > 0:
      left_items = filter_grid_cell_items(left_items, median_h, left_anchors)
      right_items = filter_grid_cell_items(right_items, median_h, right_anchors)
    left_box = merge_boxes(left_items)
    right_box = merge_boxes(right_items)
    if left_box is None or right_box is None:
      return None
    cell_boxes.append(left_box)
    cell_indices.append(row_idx + 1)
    cell_boxes.append(right_box)
    cell_indices.append(row_idx + num_rows + 1)

  # Cells contain both the index ("1.") and the word ("able"), so decode with
  # alnum-index first (preventing "0." -> "O") and cross-check letters if needed.
  recognized = recognize_crops_adaptive(
    image_bgr,
    cell_boxes,
    rec_model,
    mask_name="alnum-index",
    lexicon=lexicon,
    variant_count=variant_count,
    allow_medium_refine=True,
    allow_letters_crosscheck=True,
  )

  lines: List[str] = []
  confs: List[float] = []
  box_entries: List[Dict[str, Any]] = []
  for word_index, box, (raw_text, conf) in zip(cell_indices, cell_boxes, recognized):
    token = extract_alpha_token(raw_text)
    if not token:
      return None
    lines.append(f"{word_index}. {token}")
    confs.append(conf)
    box_entries.append({
      "text": f"{word_index}. {token}",
      "confidence": round(float(conf) * 100.0, 2),
      "x": int(box[0]),
      "y": int(box[1]),
      "w": int(box[2]),
      "h": int(box[3]),
    })

  expected_word_count = num_rows * 2
  if len(lines) != expected_word_count:
    return None

  avg_conf = float(statistics.mean(confs)) * 100.0 if confs else 0.0
  return "\n".join(lines), avg_conf, box_entries


def generic_row_anchors(
  rows: Sequence[Dict[str, Any]],
  median_h: float,
) -> List[float]:
  clusters: List[Dict[str, Any]] = []
  tol = median_h * 1.5
  for row_idx, row in enumerate(rows):
    for item in row["items"]:
      if item[3] > median_h * 1.8:
        continue
      x = float(item[0])
      for cluster in clusters:
        if abs(x - cluster["center"]) <= tol:
          cluster["xs"].append(x)
          cluster["rows"].add(row_idx)
          cluster["center"] = float(statistics.median(cluster["xs"]))
          break
      else:
        clusters.append({"center": x, "xs": [x], "rows": {row_idx}})
  min_rows = max(3, int(len(rows) * 0.4))
  return [cluster["center"] for cluster in clusters if len(cluster["rows"]) >= min_rows]


def recognize_generic_lines(
  image_bgr: np.ndarray,
  rows: Sequence[Dict[str, Any]],
  rec_model: DirectOnnxTextRecognizer,
  variant_count: int = REC_VARIANT_COUNT,
  lexicon: Optional[Lexicon] = None,
  mask_name: Optional[str] = None,
  grid_anchor_filter: bool = False,
) -> Tuple[str, float, List[Dict[str, Any]]]:
  split_columns = False
  if grid_anchor_filter and len(rows) >= 4:
    image_h = image_bgr.shape[0]
    heights = [item[3] for row in rows for item in row["items"]]
    median_h = float(statistics.median(heights)) if heights else 0.0
    rows = [
      row for row in rows
      if min(item[1] for item in row["items"]) > 2
      and max(item[1] + item[3] for item in row["items"]) < image_h - 2
      and (median_h <= 0 or max(item[3] for item in row["items"]) >= median_h * 0.78)
    ]
    heights = [item[3] for row in rows for item in row["items"]]
    median_h = float(statistics.median(heights)) if heights else 0.0
    anchors = generic_row_anchors(rows, median_h) if median_h > 0 else []
    if anchors:
      rows = [
        {**row, "items": filter_grid_cell_items(row["items"], median_h, anchors)}
        for row in rows
      ]
    split_columns = True

  x_mid = image_bgr.shape[1] / 2.0
  merged_boxes: List[Tuple[int, int, int, int]] = []
  for row in rows:
    if split_columns:
      cell_groups = [
        [item for item in row["items"] if item[0] + item[2] / 2.0 < x_mid],
        [item for item in row["items"] if item[0] + item[2] / 2.0 >= x_mid],
      ]
    else:
      cell_groups = [list(row["items"])]
    for cell_items in cell_groups:
      box = merge_boxes(cell_items)
      if box is not None:
        merged_boxes.append(box)

  if not merged_boxes:
    h, w = image_bgr.shape[:2]
    merged_boxes = [(0, 0, w, h)]

  recognized = recognize_crops_adaptive(
    image_bgr,
    merged_boxes,
    rec_model,
    mask_name=mask_name,
    lexicon=lexicon,
    variant_count=variant_count,
    allow_medium_refine=True,
  )

  lines: List[str] = []
  confs: List[float] = []
  for text, conf in recognized:
    stripped = text.strip()
    if stripped:
      lines.append(stripped)
      confs.append(conf)

  box_entries = format_box_entries(merged_boxes, recognized)
  if not lines:
    return "", 0.0, box_entries
  return "\n".join(lines), (float(statistics.mean(confs)) * 100.0 if confs else 0.0), box_entries


def parse_payload(payload_raw: str) -> Dict[str, Any]:
  if not payload_raw:
    raise ValueError("Missing stdin JSON payload")
  payload = json.loads(payload_raw)
  if "imageDataUrl" not in payload:
    raise ValueError("Payload missing 'imageDataUrl'")
  return payload


def infer_once(payload: Dict[str, Any]) -> Dict[str, Any]:
  start = time.time()
  image = resize_image_if_needed(decode_data_url(payload["imageDataUrl"]))
  image_bgr = cv2.cvtColor(np.array(image), cv2.COLOR_RGB2BGR)
  layout_hint = str(payload.get("layoutHint") or "").strip().lower()
  raw_expected_word_count = payload.get("expectedWordCount")
  try:
    expected_word_count = int(raw_expected_word_count)
  except (TypeError, ValueError):
    expected_word_count = 0
  if expected_word_count not in {12, 18, 20, 24, 33}:
    expected_word_count = 0
  try:
    rec_variant_count = int(payload.get("recVariantCount") or REC_VARIANT_COUNT)
  except (TypeError, ValueError):
    rec_variant_count = REC_VARIANT_COUNT
  rec_variant_count = max(1, min(4, rec_variant_count))
  verify_max_index = expected_word_count if expected_word_count in {12, 18, 20, 24, 33} else 12
  wordlist_hint = str(payload.get("wordlistHint") or "").strip().lower()
  wordlist_name = wordlist_hint if wordlist_hint in LEXICON_FILES else "bip39"

  if layout_hint in {"screen-scan", "screen_scan"}:
    text, confidence, box_entries = recognize_screen_scan(image_bgr)
    rec_model = ensure_rec_model()
    return {
      "text": text,
      "confidence": confidence,
      "elapsedMs": int((time.time() - start) * 1000),
      "inputWidth": image.width,
      "inputHeight": image.height,
      "device": "cpu",
      "mode": "screen-scan",
      "model": rec_model.model_name,
      "boxCount": len(box_entries),
      "rowCount": len(box_entries),
      "boxes": box_entries,
    }

  if layout_hint in {"verify-number", "verify_number"}:
    rec_model = ensure_rec_model()
    try:
      text, confidence, line_count, detected_index, box_entries = recognize_verify_number(
        image_bgr,
        max_index=verify_max_index,
      )
      return {
        "text": text,
        "confidence": confidence,
        "elapsedMs": int((time.time() - start) * 1000),
        "inputWidth": image.width,
        "inputHeight": image.height,
        "device": "cpu",
        "mode": "verify-number-det-rec",
        "model": rec_model.model_name,
        "boxCount": line_count,
        "rowCount": line_count,
        "detectedIndex": detected_index,
        "boxes": box_entries,
      }
    except Exception as verify_err:  # noqa: BLE001
      boxes = detect_text_boxes(image_bgr, mask_top_ratio=0.0, mask_bottom_ratio=1.0)
      rows = cluster_rows(boxes, image_bgr.shape[0])
      text, confidence, box_entries = recognize_generic_lines(
        image_bgr, rows, rec_model, rec_variant_count,
        mask_name="alnum-index",
      )
      detected_index = parse_word_index_from_text(text, verify_max_index)
      if detected_index != -1 and f"#{detected_index}" not in text:
        text = f"word #{detected_index}\n{text}".strip()
      return {
        "text": text,
        "confidence": confidence,
        "elapsedMs": int((time.time() - start) * 1000),
        "inputWidth": image.width,
        "inputHeight": image.height,
        "device": "cpu",
        "mode": "verify-number-fallback",
        "model": rec_model.model_name,
        "boxCount": len(boxes),
        "rowCount": len(rows),
        "detectedIndex": detected_index,
        "fallbackReason": str(verify_err),
        "boxes": box_entries,
      }

  rec_model = ensure_rec_model()
  mnemonic_layout = layout_hint in {"mnemonic", "mnemonic-grid", "mnemonic_words"}
  verify_options_layout = layout_hint in {"verify-options", "verify_options"}
  lexicon = load_lexicon(wordlist_name) if (mnemonic_layout or verify_options_layout) else None

  # Verification options: use neural DBNet detector first to avoid glare/card-border
  # box merging, falling back to Otsu only when det returns nothing.
  if verify_options_layout:
    det_boxes: List[Tuple[int, int, int, int]] = []
    used_det = False
    try:
      det_model = ensure_det_model()
      det_boxes = det_model.detect(image_bgr, limit_side_len=min(DET_MAX_SIDE, 640))
      used_det = bool(det_boxes)
    except Exception:
      det_boxes = []
    if not det_boxes:
      det_boxes = detect_text_boxes(image_bgr, mask_top_ratio=0.0, mask_bottom_ratio=1.0)

    rows = cluster_rows(det_boxes, image_bgr.shape[0])
    # Options are pure wordlist words, so letters mask eliminates digit confusion.
    text, confidence, box_entries = recognize_generic_lines(
      image_bgr,
      rows,
      rec_model,
      variant_count=rec_variant_count,
      lexicon=lexicon,
      mask_name="letters",
      grid_anchor_filter=False,
    )
    return {
      "text": text,
      "confidence": confidence,
      "elapsedMs": int((time.time() - start) * 1000),
      "inputWidth": image.width,
      "inputHeight": image.height,
      "device": "cpu",
      "mode": "verify-options-det-rec" if used_det else "verify-options-otsu",
      "model": rec_model.model_name,
      "boxCount": len(det_boxes),
      "rowCount": len(rows),
      "recVariantCount": rec_variant_count,
      "boxes": box_entries,
    }

  if mnemonic_layout:
    # Keep blue channel to suppress warm ambient glare while preserving cyan OLED glyphs.
    blue_channel = image_bgr[:, :, 0]
    image_bgr = cv2.merge([blue_channel, blue_channel, blue_channel])

  # Note: scrolled mnemonic generic-lines MUST retain digits ("13. stove") via alnum-index!
  generic_mask_name = "alnum-index" if mnemonic_layout else None
  use_full_vertical_mask = mnemonic_layout or expected_word_count >= 18

  if not mnemonic_layout:
    # Generic layout (e.g. importField input word or UI prompts): prefer neural det.
    boxes: List[Tuple[int, int, int, int]] = []
    try:
      det_model = ensure_det_model()
      boxes = det_model.detect(image_bgr, limit_side_len=min(DET_MAX_SIDE, 640))
    except Exception:
      boxes = []
    if not boxes:
      boxes = detect_text_boxes(
        image_bgr,
        mask_top_ratio=0.0 if use_full_vertical_mask else 0.14,
        mask_bottom_ratio=1.0 if use_full_vertical_mask else 0.90,
      )
  else:
    boxes = detect_text_boxes(
      image_bgr,
      mask_top_ratio=0.0 if use_full_vertical_mask else 0.14,
      mask_bottom_ratio=1.0 if use_full_vertical_mask else 0.90,
    )

  rows = cluster_rows(boxes, image_bgr.shape[0])
  text = ""
  confidence = 0.0
  box_entries: List[Dict[str, Any]] = []
  mode = "generic-lines"

  mnemonic_result = None
  should_try_mnemonic_grid = expected_word_count in MNEMONIC_GRID_WORD_COUNTS or expected_word_count == 0
  if should_try_mnemonic_grid and (mnemonic_layout or len(rows) >= 5):
    if expected_word_count in MNEMONIC_GRID_WORD_COUNTS:
      num_rows = MNEMONIC_GRID_WORD_COUNTS[expected_word_count]
      mnemonic_result = recognize_mnemonic_grid(
        image_bgr,
        rows,
        rec_model,
        num_rows=num_rows,
        variant_count=rec_variant_count,
        lexicon=lexicon,
      )
    else:
      for num_rows in sorted(MNEMONIC_GRID_WORD_COUNTS.values()):
        mnemonic_result = recognize_mnemonic_grid(
          image_bgr,
          rows,
          rec_model,
          num_rows=num_rows,
          variant_count=rec_variant_count,
          lexicon=lexicon,
        )
        if mnemonic_result is not None:
          break

    if mnemonic_result is None and mnemonic_layout:
      retry_boxes = detect_text_boxes(
        image_bgr,
        mask_top_ratio=0.0,
        mask_bottom_ratio=1.0,
      )
      retry_rows = cluster_rows(retry_boxes, image_bgr.shape[0])
      retry_num_rows = (
        MNEMONIC_GRID_WORD_COUNTS[expected_word_count]
        if expected_word_count in MNEMONIC_GRID_WORD_COUNTS
        else 6
      )
      retry_result = recognize_mnemonic_grid(
        image_bgr,
        retry_rows,
        rec_model,
        num_rows=retry_num_rows,
        variant_count=rec_variant_count,
        lexicon=lexicon,
      )
      if retry_result is not None:
        boxes = retry_boxes
        rows = retry_rows
        mnemonic_result = retry_result
      elif len(retry_rows) > len(rows):
        boxes = retry_boxes
        rows = retry_rows

  if mnemonic_result is not None:
    text, confidence, box_entries = mnemonic_result
    mode = "mnemonic-grid"
  else:
    text, confidence, box_entries = recognize_generic_lines(
      image_bgr,
      rows,
      rec_model,
      variant_count=rec_variant_count,
      lexicon=lexicon,
      mask_name=generic_mask_name,
      grid_anchor_filter=mnemonic_layout,
    )

  return {
    "text": text,
    "confidence": confidence,
    "elapsedMs": int((time.time() - start) * 1000),
    "inputWidth": image.width,
    "inputHeight": image.height,
    "device": "cpu",
    "mode": mode,
    "model": rec_model.model_name,
    "boxCount": len(boxes),
    "rowCount": len(rows),
    "recVariantCount": rec_variant_count,
    "boxes": box_entries,
  }


def run_once() -> None:
  payload_raw = sys.stdin.read()
  payload = parse_payload(payload_raw)
  out = infer_once(payload)
  print(json.dumps(out, ensure_ascii=False))
  sys.stdout.flush()


def run_server() -> None:
  rec_model = ensure_rec_model()
  rec_model.warmup()
  det_ready = False
  det_model_name = None
  try:
    det_model = ensure_det_model()
    det_model.warmup()
    det_ready = True
    det_model_name = det_model.model_name
  except Exception as err:  # noqa: BLE001
    print(f"[paddleocr_en_infer] det warmup skipped: {err}", file=sys.stderr)

  print(
    json.dumps(
      {
        "type": "ready",
        "scriptVersion": SCRIPT_VERSION,
        "recModel": rec_model.model_name,
        "detModel": det_model_name,
        "detReady": det_ready,
      },
      ensure_ascii=False,
    )
  )
  sys.stdout.flush()

  for line in sys.stdin:
    raw = line.strip()
    if not raw:
      continue

    req_id = None
    try:
      payload = json.loads(raw)
      req_id = payload.get("id")
      if "imageDataUrl" not in payload:
        raise ValueError("Payload missing 'imageDataUrl'")
      out = infer_once(payload)
      print(
        json.dumps(
          {
            "id": req_id,
            "ok": True,
            **out,
          },
          ensure_ascii=False,
        )
      )
      sys.stdout.flush()
    except Exception as err:  # noqa: BLE001
      print(
        json.dumps(
          {
            "id": req_id,
            "ok": False,
            "error": str(err),
          },
          ensure_ascii=False,
        )
      )
      sys.stdout.flush()


def main() -> int:
  parser = argparse.ArgumentParser()
  parser.add_argument("--server", action="store_true")
  args = parser.parse_args()

  if args.server:
    run_server()
  else:
    run_once()
  return 0


if __name__ == "__main__":
  try:
    raise SystemExit(main())
  except Exception as err:  # noqa: BLE001
    print(f"[paddleocr_en_infer] {err}", file=sys.stderr)
    raise SystemExit(1)

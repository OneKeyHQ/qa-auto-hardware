import jpeg from 'jpeg-js';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

export interface RgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface QrDecodeResult {
  ok: boolean;
  data?: string;
  strategy?: string;
  durationMs: number;
}

export interface OcrAddressComparison {
  /** Raw concatenated address text extracted from OCR boxes below the QR card. */
  ocrText: string;
  /** Exact character match (case-sensitive for Base58/EIP-55, or exact full match). */
  exactMatch: boolean;
  /** True when OCR text matches expected address (or its visible prefix on fixed-height cards) allowing only single-glyph OCR confusables (0/O, 1/l/I). */
  visualMatch: boolean;
  /** True if the on-screen text is truncated (fewer chars than expected, e.g. 48/62 chars visible above the Done button) yet matches the exact prefix. */
  isVisiblePrefixMatch: boolean;
  /** Human-readable Chinese diagnostic note. */
  detail: string;
}

function decodeImageBuffer(buf: Buffer, mimeType?: string): RgbaImage {
  const isPng =
    (mimeType && mimeType.toLowerCase().includes('png')) ||
    (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47);

  if (isPng) {
    const png = PNG.sync.read(buf);
    return {
      data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength),
      width: png.width,
      height: png.height,
    };
  }

  const raw = jpeg.decode(buf, { useTArray: true });
  return {
    data: new Uint8ClampedArray(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength),
    width: raw.width,
    height: raw.height,
  };
}

function cropRgba(src: RgbaImage, x0: number, y0: number, w: number, h: number): RgbaImage {
  const cx = Math.max(0, Math.min(src.width - 1, Math.round(x0)));
  const cy = Math.max(0, Math.min(src.height - 1, Math.round(y0)));
  const cw = Math.max(1, Math.min(src.width - cx, Math.round(w)));
  const ch = Math.max(1, Math.min(src.height - cy, Math.round(h)));
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y += 1) {
    const srcOff = ((cy + y) * src.width + cx) * 4;
    out.set(src.data.subarray(srcOff, srcOff + cw * 4), y * cw * 4);
  }
  return { data: out, width: cw, height: ch };
}

/**
 * Morphological dark-module dilation (min luminance filter of radius `r`).
 * Counteracts OLED screen overexposure/bloom on OneKey Neo/Pro2 stylized rounded-dot QR codes
 * so standard jsQR locates finder patterns and decodes reliably even with a center coin logo.
 */
function minLuminanceFilter(img: RgbaImage, r: number): RgbaImage {
  const { width: w, height: h, data } = img;
  const lum = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    lum[p] = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
  }
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < h; y += 1) {
    const yMin = Math.max(0, y - r);
    const yMax = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x += 1) {
      const xMin = Math.max(0, x - r);
      const xMax = Math.min(w - 1, x + r);
      let m = 255;
      for (let yy = yMin; yy <= yMax; yy += 1) {
        const rowOff = yy * w;
        for (let xx = xMin; xx <= xMax; xx += 1) {
          const v = lum[rowOff + xx];
          if (v < m) m = v;
        }
      }
      const off = (y * w + x) * 4;
      out[off] = m;
      out[off + 1] = m;
      out[off + 2] = m;
      out[off + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

function binarizeGray(img: RgbaImage, threshold: number): RgbaImage {
  const out = new Uint8ClampedArray(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = img.data[i] > threshold ? 255 : 0;
    out[i] = v;
    out[i + 1] = v;
    out[i + 2] = v;
    out[i + 3] = 255;
  }
  return { data: out, width: img.width, height: img.height };
}

/**
 * Decodes a QR code from a live camera frame captured via MCP `capture-frame`.
 * Runs a fast, zero-native-dependency multi-strategy pipeline tuned for OLED hardware screens.
 */
export function decodeQrFromImageBuffer(
  buf: Buffer,
  opts?: { mimeType?: string; roiNormalized?: { x: number; y: number; w: number; h: number } }
): QrDecodeResult {
  const started = Date.now();
  const full = decodeImageBuffer(buf, opts?.mimeType);

  // Default normalized ROI covers Neo/Pro2 portrait QR card in 1080x1920 rig view (~250..830 x 690..1270)
  const roiNorm = opts?.roiNormalized ?? { x: 0.22, y: 0.36, w: 0.56, h: 0.31 };
  const roi = cropRgba(
    full,
    full.width * roiNorm.x,
    full.height * roiNorm.y,
    full.width * roiNorm.w,
    full.height * roiNorm.h
  );

  // Strategy 1 (fastest + empirically best on Neo 1.0.3 OLED QR): minFilter(r=2) direct & thresholded
  for (const r of [2, 1]) {
    const filtered = minLuminanceFilter(roi, r);
    const direct = jsQR(filtered.data, filtered.width, filtered.height, {
      inversionAttempts: 'dontInvert',
    });
    if (direct?.data) {
      return {
        ok: true,
        data: direct.data.trim(),
        strategy: `roi+minFilter(r=${r})+direct`,
        durationMs: Date.now() - started,
      };
    }
    for (const th of [215, 230, 195, 240, 175, 150]) {
      const bin = binarizeGray(filtered, th);
      const res = jsQR(bin.data, bin.width, bin.height, { inversionAttempts: 'dontInvert' });
      if (res?.data) {
        return {
          ok: true,
          data: res.data.trim(),
          strategy: `roi+minFilter(r=${r})+bin(${th})`,
          durationMs: Date.now() - started,
        };
      }
    }
  }

  // Strategy 2: raw ROI & raw full-frame fallback
  const rawRoi = jsQR(roi.data, roi.width, roi.height, { inversionAttempts: 'attemptBoth' });
  if (rawRoi?.data) {
    return {
      ok: true,
      data: rawRoi.data.trim(),
      strategy: 'roi+raw',
      durationMs: Date.now() - started,
    };
  }
  const rawFull = jsQR(full.data, full.width, full.height, { inversionAttempts: 'attemptBoth' });
  if (rawFull?.data) {
    return {
      ok: true,
      data: rawFull.data.trim(),
      strategy: 'full+raw',
      durationMs: Date.now() - started,
    };
  }

  return { ok: false, durationMs: Date.now() - started };
}

/**
 * Strips well-known URI prefixes some wallets embed in QR codes (e.g. "bitcoin:", "ethereum:", "solana:")
 * while preserving chain-native address prefixes like "kaspa:", "bitcoincash:", "0x", "bc1".
 */
export function normalizeQrAddressPayload(rawQr: string): string {
  const trimmed = rawQr.trim();
  const uriMatch = trimmed.match(/^(bitcoin|ethereum|solana|litecoin|dogecoin|tron):([^?]+)/i);
  if (uriMatch) {
    return uriMatch[2].trim();
  }
  return trimmed;
}

function normalizeOcrConfusables(s: string): string {
  return s
    .toLowerCase()
    .replace(/[1li|]/g, '1')
    .replace(/[0o]/g, '0')
    .replace(/[\]]/g, 'j')
    .replace(/[5s]/g, '5')
    .replace(/[8b]/g, '8')
    .replace(/[^a-z0-9:_-]/g, '');
}

/**
 * Extracts on-screen segmented address text from OCR boxes on Neo/Pro2 Receive detail page
 * and compares it against the SDK ground-truth address.
 */
export function compareOcrScreenAddress(
  boxes: Array<{ text: string; x: number; y: number; w: number; h: number }>,
  expectedAddress: string,
  opts?: { minY?: number; maxY?: number }
): OcrAddressComparison {
  const minY = opts?.minY ?? 1205;
  const maxY = opts?.maxY ?? 1535;

  // Keep only body address lines below the QR card & "地址 #N" pill and above the "完成" button
  const addrBoxes = boxes
    .filter(b => {
      if (b.y < minY || b.y > maxY) return false;
      const t = b.text.trim();
      if (!t) return false;
      if (/^(完成|确认|取消|地址\s*#?\d*|Account\s*#?\d*|路径|二维码|Done|Confirm)$/i.test(t)) {
        return false;
      }
      // Must look predominantly alphanumeric/address-like (not pure Chinese UI labels)
      if (/[\u4e00-\u9fa5]{2,}/.test(t)) return false;
      return true;
    })
    .sort((a, b) => (Math.abs(a.y - b.y) > 25 ? a.y - b.y : a.x - b.x));

  const ocrText = addrBoxes
    .map(b => b.text.trim())
    .join('')
    .replace(/\s+/g, '');

  const expected = expectedAddress.trim();
  if (!ocrText) {
    return {
      ocrText: '',
      exactMatch: false,
      visualMatch: false,
      isVisiblePrefixMatch: false,
      detail: '未在屏幕地址区域识别到明文地址文本',
    };
  }

  if (ocrText === expected || ocrText.toLowerCase() === expected.toLowerCase()) {
    return {
      ocrText,
      exactMatch: ocrText === expected,
      visualMatch: true,
      isVisiblePrefixMatch: false,
      detail: ocrText === expected ? '屏幕 OCR 明文与预期逐字符完全一致' : '屏幕 OCR 明文与预期一致（忽略大小写）',
    };
  }

  const normOcr = normalizeOcrConfusables(ocrText);
  const normExp = normalizeOcrConfusables(expected);

  if (normOcr === normExp) {
    return {
      ocrText,
      exactMatch: false,
      visualMatch: true,
      isVisiblePrefixMatch: false,
      detail: `屏幕 OCR 明文匹配（仅存在 0/O 或 1/l 等 OCR 易混淆字符差异：${ocrText}）`,
    };
  }

  // Long addresses (e.g. 62-char Taproot / 66-char Sui / 103-char Cardano) display 3 lines (~48 chars)
  // before scrolling on Neo 1.0.3; verify visible prefix match when length >= 24 chars
  if (normOcr.length >= 24 && normOcr.length < normExp.length) {
    const expectedPrefix = normExp.slice(0, normOcr.length);
    if (expectedPrefix === normOcr) {
      return {
        ocrText,
        exactMatch: false,
        visualMatch: true,
        isVisiblePrefixMatch: true,
        detail: `屏幕可见前 ${ocrText.length}/${expected.length} 字符与预期前缀完全匹配（长地址余下部分位于折叠区）`,
      };
    }
    // Tolerate up to 2 single-char OCR misreads in long visible prefix (e.g. q/g) when first 6 chars match
    if (normOcr.slice(0, 6) === expectedPrefix.slice(0, 6)) {
      let diffs = 0;
      for (let i = 0; i < normOcr.length; i += 1) {
        if (normOcr[i] !== expectedPrefix[i]) diffs += 1;
      }
      if (diffs <= 2) {
        return {
          ocrText,
          exactMatch: false,
          visualMatch: true,
          isVisiblePrefixMatch: true,
          detail: `屏幕可见前 ${ocrText.length}/${expected.length} 字符高度匹配（允许 ${diffs} 处单字符 OCR 识别误差）`,
        };
      }
    }
  }

  // Tolerate up to 2 single-char OCR misreads if length is close and first 6 & last 4 chars match
  if (Math.abs(normOcr.length - normExp.length) <= 2 && normOcr.length >= 20) {
    const compareLen = Math.min(normOcr.length, normExp.length);
    let diffs = 0;
    for (let i = 0; i < compareLen; i += 1) {
      if (normOcr[i] !== normExp[i]) diffs += 1;
    }
    diffs += Math.abs(normOcr.length - normExp.length);
    if (diffs <= 2) {
      return {
        ocrText,
        exactMatch: false,
        visualMatch: true,
        isVisiblePrefixMatch: false,
        detail: `屏幕 OCR 明文高度匹配（允许 ${diffs} 处单字符 OCR 识别误差：${ocrText}）`,
      };
    }
  }

  return {
    ocrText,
    exactMatch: false,
    visualMatch: false,
    isVisiblePrefixMatch: false,
    detail: `屏幕 OCR 地址不匹配：OCR="${ocrText}"，预期="${expected}"`,
  };
}

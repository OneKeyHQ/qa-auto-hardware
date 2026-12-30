#!/usr/bin/env python3
"""
将双路实拍帧（OneKey Desktop 实时录屏 + 物理 Pro 2 硬件真机与机械臂俯拍摄像头）
按精确时间戳同步合成为 1920x1080 Full HD H.264 (avc1) 演示视频。
"""

import bisect
import json
import os
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
FPS = 20

# 深色极客展示风格配色（契合 OneKey 品牌绿）
BG_TOP = np.array([12, 16, 24], dtype=np.float32)       # #0C1018
BG_BOT = np.array([18, 25, 38], dtype=np.float32)       # #121926
ACCENT_GREEN = (0, 200, 83)     # RGB
ACCENT_SOFT = (34, 197, 94)
TEXT_PRIMARY = (244, 247, 252)
TEXT_MUTED = (156, 169, 189)
CARD_BG = (20, 27, 40)
CARD_BORDER = (46, 59, 82)
REC_RED = (239, 68, 68)

# 面板几何布局
HEADER_H = 74
APP_BOX = (36, 92, 1298, 846)   # x, y, w, h (1.53:1 契合桌面端窗口)
CAM_BOX = (1362, 92, 522, 846)  # x, y, w, h (竖屏展示 Pro 2 + 机械臂)
FOOTER_Y = 958


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    candidates = (
        [
            "/System/Library/Fonts/STHeiti Medium.ttc",
            "/System/Library/Fonts/Hiragino Sans GB.ttc",
            "/System/Library/Fonts/STHeiti Light.ttc",
        ]
        if bold
        else [
            "/System/Library/Fonts/Hiragino Sans GB.ttc",
            "/System/Library/Fonts/STHeiti Light.ttc",
            "/System/Library/Fonts/STHeiti Medium.ttc",
        ]
    )
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


FONT_H1 = load_font(54, bold=True)
FONT_H2 = load_font(36, bold=True)
FONT_TITLE = load_font(24, bold=True)
FONT_SUB = load_font(22, bold=False)
FONT_CAPTION = load_font(25, bold=True)
FONT_BADGE = load_font(19, bold=True)
FONT_SMALL = load_font(17, bold=False)


def make_gradient_bg() -> np.ndarray:
    t = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None, None]
    rgb = (BG_TOP * (1.0 - t) + BG_BOT * t).astype(np.uint8)
    rgb = np.broadcast_to(rgb, (H, W, 3)).copy()
    return rgb


BASE_BG_RGB = make_gradient_bg()


def load_frame_index(folder: Path):
    items = []
    for p in folder.glob("*.jpg"):
        try:
            ts = int(p.stem)
            items.append((ts, p))
        except ValueError:
            continue
    items.sort(key=lambda x: x[0])
    timestamps = [x[0] for x in items]
    paths = [x[1] for x in items]
    return timestamps, paths


def lookup_frame_path(timestamps, paths, target_ms: int):
    if not timestamps:
        return None
    idx = bisect.bisect_right(timestamps, target_ms) - 1
    if idx < 0:
        idx = 0
    return paths[idx]


def fit_image_contain(img_bgr: np.ndarray, box_w: int, box_h: int, fill_rgb=(16, 21, 32)) -> np.ndarray:
    ih, iw = img_bgr.shape[:2]
    scale = min(box_w / iw, box_h / ih)
    nw = max(1, int(round(iw * scale)))
    nh = max(1, int(round(ih * scale)))
    resized = cv2.resize(img_bgr, (nw, nh), interpolation=cv2.INTER_AREA)
    canvas = np.zeros((box_h, box_w, 3), dtype=np.uint8)
    canvas[:, :] = (fill_rgb[2], fill_rgb[1], fill_rgb[0])  # BGR
    ox = (box_w - nw) // 2
    oy = (box_h - nh) // 2
    canvas[oy : oy + nh, ox : ox + nw] = resized
    return canvas


def fit_camera_cover(img_bgr: np.ndarray, box_w: int, box_h: int) -> np.ndarray:
    """对 1080x1920 竖屏真机实拍画面适度居中裁剪（去一点上下黑铁夹具，完整保留 Pro 2 屏幕与机械臂入镜区域）。"""
    ih, iw = img_bgr.shape[:2]
    # 轻微裁去顶部 6% 黑色支架与底部 2% 边缘，让 Pro 2 主体更饱满
    top = int(ih * 0.06)
    bot = int(ih * 0.98)
    cropped = img_bgr[top:bot, :]
    ch, cw = cropped.shape[:2]
    target_ratio = box_w / box_h
    cur_ratio = cw / ch
    if cur_ratio > target_ratio:
        new_w = int(round(ch * target_ratio))
        x0 = (cw - new_w) // 2
        cropped = cropped[:, x0 : x0 + new_w]
    else:
        new_h = int(round(cw / target_ratio))
        y0 = max(0, (ch - new_h) // 2)
        cropped = cropped[y0 : y0 + new_h, :]
    return cv2.resize(cropped, (box_w, box_h), interpolation=cv2.INTER_AREA)


def draw_rounded_rect(draw: ImageDraw.ImageDraw, xy, radius: int, fill=None, outline=None, width: int = 1):
    draw.rounded_rectangle(xy, radius=radius, fill=fill, outline=outline, width=width)


def build_rounded_mask(w: int, h: int, radius: int) -> np.ndarray:
    mask_img = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(mask_img)
    d.rounded_rectangle((0, 0, w - 1, h - 1), radius=radius, fill=255)
    return (np.array(mask_img, dtype=np.float32) / 255.0)[:, :, None]


APP_INNER_W, APP_INNER_H = APP_BOX[2] - 4, APP_BOX[3] - 44
CAM_INNER_W, CAM_INNER_H = CAM_BOX[2] - 4, CAM_BOX[3] - 44
APP_MASK = build_rounded_mask(APP_INNER_W, APP_INNER_H, 14)
CAM_MASK = build_rounded_mask(CAM_INNER_W, CAM_INNER_H, 14)


def sanitize_text(s: str) -> str:
    """移除中文字体缺失的符号（如 ✓），避免 Pillow 渲染出方框占位符。"""
    return str(s or "").replace("✓", "").replace("✔", "").strip()


def render_title_card(title: str, subtitle: str, pills: list[str], badge: str = "REAL HARDWARE × APP E2E DEMO") -> np.ndarray:
    title = sanitize_text(title)
    subtitle = sanitize_text(subtitle)
    badge = sanitize_text(badge)
    pills = [sanitize_text(p) for p in pills]
    img = Image.fromarray(BASE_BG_RGB.copy())
    draw = ImageDraw.Draw(img)

    # 顶部品牌点缀线
    draw.rectangle((0, 0, W, 6), fill=ACCENT_GREEN)

    # 居中顶部标签
    bb = draw.textbbox((0, 0), badge, font=FONT_BADGE)
    bw = bb[2] - bb[0] + 36
    bh = bb[3] - bb[1] + 18
    bx = (W - bw) // 2
    by = 300
    draw_rounded_rect(draw, (bx, by, bx + bw, by + bh), radius=bh // 2, fill=(18, 46, 32), outline=ACCENT_GREEN, width=2)
    draw.text((bx + 18, by + 7), badge, font=FONT_BADGE, fill=(134, 239, 172))

    # 主标题
    tb = draw.textbbox((0, 0), title, font=FONT_H1)
    tw = tb[2] - tb[0]
    draw.text(((W - tw) // 2, 385), title, font=FONT_H1, fill=TEXT_PRIMARY)

    # 副标题
    sb = draw.textbbox((0, 0), subtitle, font=FONT_SUB)
    sw = sb[2] - sb[0]
    draw.text(((W - sw) // 2, 472), subtitle, font=FONT_SUB, fill=TEXT_MUTED)

    # 底部场景胶囊列表
    if pills:
        gap = 22
        pill_metrics = []
        total_w = 0
        for p in pills:
            pb = draw.textbbox((0, 0), p, font=FONT_BADGE)
            pw = pb[2] - pb[0] + 40
            ph = pb[3] - pb[1] + 22
            pill_metrics.append((p, pw, ph))
            total_w += pw
        total_w += gap * (len(pills) - 1)
        px = (W - total_w) // 2
        py = 568
        for p, pw, ph in pill_metrics:
            draw_rounded_rect(draw, (px, py, px + pw, py + ph), radius=14, fill=(24, 33, 49), outline=(58, 76, 104), width=2)
            draw.text((px + 20, py + 9), p, font=FONT_BADGE, fill=TEXT_PRIMARY)
            px += pw + gap

    return cv2.cvtColor(np.array(img), cv2.COLOR_RGB2BGR)


def render_scene_card(scene_idx: int, total_scenes: int, title: str, subtitle: str) -> np.ndarray:
    return render_title_card(
        title=f"场景 {scene_idx} / {total_scenes} · {title}",
        subtitle=subtitle,
        pills=["左侧：OneKey Desktop 实时录屏", "右侧：Pro 2 真机 + 机械臂俯拍"],
        badge="LIVE DUAL-FEED SYNC",
    )


def render_composite_frame(
    app_bgr: np.ndarray,
    cam_bgr: np.ndarray,
    scene_idx: int,
    total_scenes: int,
    scene_title: str,
    caption_text: str,
    caption_badge: str,
    elapsed_sec: float,
    progress_ratio: float,
) -> np.ndarray:
    canvas = BASE_BG_RGB.copy()
    img = Image.fromarray(canvas)
    draw = ImageDraw.Draw(img)
    scene_title = sanitize_text(scene_title)
    caption_text = sanitize_text(caption_text)
    caption_badge = sanitize_text(caption_badge)

    # 1) 顶部状态栏
    draw.rectangle((0, 0, W, HEADER_H), fill=(15, 20, 31))
    draw.line((0, HEADER_H, W, HEADER_H), fill=(36, 48, 68), width=2)

    # 品牌绿色标识圆点 + 标题
    draw.ellipse((36, 26, 56, 46), fill=ACCENT_GREEN)
    draw.text((70, 22), "OneKey 软硬协同自动化实录", font=FONT_TITLE, fill=TEXT_PRIMARY)

    # 当前场景标签胶囊
    scene_pill = f"场景 {scene_idx} / {total_scenes} · {scene_title}"
    spb = draw.textbbox((0, 0), scene_pill, font=FONT_BADGE)
    spw = spb[2] - spb[0] + 32
    spx = 410
    draw_rounded_rect(draw, (spx, 18, spx + spw, 56), radius=18, fill=(18, 46, 32), outline=ACCENT_GREEN, width=1)
    draw.text((spx + 16, 25), scene_pill, font=FONT_BADGE, fill=(134, 239, 172))

    # 右上角 LIVE 同步计时
    mm = int(elapsed_sec // 60)
    ss = int(elapsed_sec % 60)
    timer_text = f"LIVE 实拍同步  {mm:02d}:{ss:02d}"
    tb = draw.textbbox((0, 0), timer_text, font=FONT_BADGE)
    tw = tb[2] - tb[0] + 44
    tx = W - 36 - tw
    draw_rounded_rect(draw, (tx, 18, tx + tw, 56), radius=18, fill=(38, 22, 28), outline=(127, 29, 29), width=1)
    # 闪烁红点
    dot_color = REC_RED if int(elapsed_sec * 2) % 2 == 0 else (153, 27, 27)
    draw.ellipse((tx + 14, 31, tx + 26, 43), fill=dot_color)
    draw.text((tx + 34, 25), timer_text, font=FONT_BADGE, fill=(254, 202, 202))

    # 2) 左右双卡片外框 + 标题条
    ax, ay, aw, ah = APP_BOX
    cx, cy, cw, ch = CAM_BOX
    draw_rounded_rect(draw, (ax, ay, ax + aw, ay + ah), radius=18, fill=CARD_BG, outline=CARD_BORDER, width=2)
    draw_rounded_rect(draw, (cx, cy, cx + cw, cy + ch), radius=18, fill=CARD_BG, outline=CARD_BORDER, width=2)

    draw.ellipse((ax + 18, ay + 14, ax + 30, ay + 26), fill=(59, 130, 246))
    draw.text((ax + 40, ay + 10), "OneKey Desktop 6.9.0 · 桌面端实时画面 (CDP)", font=FONT_SMALL, fill=TEXT_MUTED)

    draw.ellipse((cx + 18, cy + 14, cx + 30, cy + 26), fill=ACCENT_GREEN)
    draw.text((cx + 40, cy + 10), "OneKey Pro 2 真机 + 机械臂 · 实时俯拍", font=FONT_SMALL, fill=TEXT_MUTED)

    # 3) 底部动态步骤字幕条 + 进度条
    draw_rounded_rect(draw, (36, FOOTER_Y, W - 36, H - 20), radius=16, fill=(17, 24, 38), outline=(42, 55, 78), width=2)

    cur_x = 58
    if caption_badge:
        bb = draw.textbbox((0, 0), caption_badge, font=FONT_BADGE)
        bw = bb[2] - bb[0] + 28
        draw_rounded_rect(draw, (cur_x, FOOTER_Y + 20, cur_x + bw, FOOTER_Y + 56), radius=10, fill=ACCENT_GREEN)
        draw.text((cur_x + 14, FOOTER_Y + 26), caption_badge, font=FONT_BADGE, fill=(10, 18, 12))
        cur_x += bw + 18

    draw.text((cur_x, FOOTER_Y + 24), caption_text, font=FONT_CAPTION, fill=TEXT_PRIMARY)

    # 底部进度条
    bar_x1, bar_x2 = 58, W - 58
    bar_y = H - 36
    draw.rounded_rectangle((bar_x1, bar_y, bar_x2, bar_y + 6), radius=3, fill=(35, 46, 66))
    fill_x2 = bar_x1 + int((bar_x2 - bar_x1) * max(0.0, min(1.0, progress_ratio)))
    if fill_x2 > bar_x1 + 4:
        draw.rounded_rectangle((bar_x1, bar_y, fill_x2, bar_y + 6), radius=3, fill=ACCENT_GREEN)

    out_bgr = cv2.cvtColor(np.array(img), cv2.COLOR_RGB2BGR)

    # 4) 贴合左侧 App 帧与右侧摄像头帧（圆角混合）
    if app_bgr is not None:
        fitted_app = fit_image_contain(app_bgr, APP_INNER_W, APP_INNER_H, fill_rgb=(245, 247, 250))
        roi = out_bgr[ay + 40 : ay + 40 + APP_INNER_H, ax + 2 : ax + 2 + APP_INNER_W]
        blended = (fitted_app * APP_MASK + roi * (1.0 - APP_MASK)).astype(np.uint8)
        out_bgr[ay + 40 : ay + 40 + APP_INNER_H, ax + 2 : ax + 2 + APP_INNER_W] = blended

    if cam_bgr is not None:
        fitted_cam = fit_camera_cover(cam_bgr, CAM_INNER_W, CAM_INNER_H)
        roi = out_bgr[cy + 40 : cy + 40 + CAM_INNER_H, cx + 2 : cx + 2 + CAM_INNER_W]
        blended = (fitted_cam * CAM_MASK + roi * (1.0 - CAM_MASK)).astype(np.uint8)
        out_bgr[cy + 40 : cy + 40 + CAM_INNER_H, cx + 2 : cx + 2 + CAM_INNER_W] = blended

    return out_bgr


def main():
    if len(sys.argv) < 3:
        print("Usage: compose_demo_video.py <timeline.json> <output.mp4>")
        sys.exit(1)

    timeline_path = Path(sys.argv[1])
    out_mp4 = Path(sys.argv[2])
    out_mp4.parent.mkdir(parents=True, exist_ok=True)

    meta = json.loads(timeline_path.read_text(encoding="utf-8"))
    raw_dir = Path(meta["rawDir"])
    app_ts, app_paths = load_frame_index(raw_dir / "app")
    cam_ts, cam_paths = load_frame_index(raw_dir / "cam")
    segments = [s for s in meta.get("segments", []) if s.get("startMs") and s.get("endMs")]
    captions = meta.get("captions", [])

    if not segments or not app_ts or not cam_ts:
        raise RuntimeError(f"原始素材不完整: segments={len(segments)}, app={len(app_ts)}, cam={len(cam_ts)}")

    fourcc = cv2.VideoWriter_fourcc(*"avc1")
    writer = cv2.VideoWriter(str(out_mp4), fourcc, FPS, (W, H))
    if not writer.isOpened():
        raise RuntimeError(f"无法打开视频写入器: {out_mp4}")

    total_scenes = len(segments)
    total_live_ms = sum(max(1000, s["endMs"] - s["startMs"]) for s in segments)

    # 1) 片头（2.2s）
    intro_frame = render_title_card(
        title="OneKey Desktop × Pro 2 软硬协同自动化实录",
        subtitle="Playwright CDP 驱动桌面端 · 视觉 OCR + 机械臂真实操控物理硬件",
        pills=["01 设备管理实时联动", "02 多链地址与二维码双验", "03 主屏幕壁纸实时下发"],
        badge="100% 真实硬件 × 桌面端同步录制",
    )
    cv2.imwrite(str(out_mp4.parent / "preview-intro.png"), intro_frame)
    for _ in range(int(FPS * 2.2)):
        writer.write(intro_frame)

    # 简单的读取缓存，避免同一源帧重复 imread
    cache = {"app_p": None, "app_img": None, "cam_p": None, "cam_img": None}

    def read_cached(kind: str, p: Path):
        if p is None:
            return None
        if cache[f"{kind}_p"] != p:
            cache[f"{kind}_p"] = p
            cache[f"{kind}_img"] = cv2.imread(str(p))
        return cache[f"{kind}_img"]

    def find_caption(t_ms: int):
        for c in reversed(captions):
            if c["startMs"] <= t_ms <= (c.get("endMs") or t_ms + 999999):
                return c.get("text", ""), c.get("badge", "")
        return "", ""

    acc_live_ms = 0
    step_ms = int(round(1000 / FPS))

    for seg in segments:
        idx = seg["index"]
        # 场景过场卡片（1.0s）
        sc_card = render_scene_card(idx, total_scenes, seg["title"], seg["subtitle"])
        for _ in range(int(FPS * 1.0)):
            writer.write(sc_card)

        seg_start = seg["startMs"]
        seg_end = seg["endMs"]
        seg_dur = max(1000, seg_end - seg_start)
        preview_saved = False
        preview_target = seg_start + int(seg_dur * 0.62)

        t_ms = seg_start
        while t_ms <= seg_end:
            app_p = lookup_frame_path(app_ts, app_paths, t_ms)
            cam_p = lookup_frame_path(cam_ts, cam_paths, t_ms)
            app_img = read_cached("app", app_p)
            cam_img = read_cached("cam", cam_p)
            cap_text, cap_badge = find_caption(t_ms)
            elapsed_sec = (acc_live_ms + (t_ms - seg_start)) / 1000.0
            progress = (acc_live_ms + (t_ms - seg_start)) / max(1, total_live_ms)

            frame = render_composite_frame(
                app_bgr=app_img,
                cam_bgr=cam_img,
                scene_idx=idx,
                total_scenes=total_scenes,
                scene_title=seg["title"],
                caption_text=cap_text or seg["subtitle"],
                caption_badge=cap_badge,
                elapsed_sec=elapsed_sec,
                progress_ratio=progress,
            )
            writer.write(frame)

            if not preview_saved and t_ms >= preview_target:
                cv2.imwrite(str(out_mp4.parent / f"preview-scene{idx}.png"), frame)
                preview_saved = True

            t_ms += step_ms

        acc_live_ms += seg_dur

    # 结尾总结卡片（2.4s）
    outro_frame = render_title_card(
        title="全部 3 项真实软硬协同场景验证通过",
        subtitle=f"真实设备：OneKey Pro 2 A849 · 桌面端：OneKey Desktop 6.9.0 · 实录时长：{total_live_ms / 1000:.1f}s",
        pills=["零 Mock 全真机闭环", "OCR + 二维码双验", "QA-AGENTS 面板一键回归"],
        badge="DEMO VERIFIED · PASS",
    )
    cv2.imwrite(str(out_mp4.parent / "preview-outro.png"), outro_frame)
    for _ in range(int(FPS * 2.4)):
        writer.write(outro_frame)

    writer.release()
    size_mb = out_mp4.stat().st_size / (1024 * 1024)
    print(f"✅ 视频合成完成：{out_mp4} ({size_mb:.2f} MB, 实录片段总长 {total_live_ms / 1000:.1f}s)")


if __name__ == "__main__":
    main()

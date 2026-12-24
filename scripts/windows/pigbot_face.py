#!/usr/bin/env python3
"""
PIG 任务机器人代码矢量层：LED 眼睛表情（10+ 种带辉光）、腮红、胸前核心状态灯、头顶天线光环。
所有眼睛/腮红/核心/光环全部独立绘制，绝不画死进底壳；配色按角色统一规范：
机身白紫 #F6F2FF/#CBBBF4，粉 #F7A8D8，面罩 #2A2350，青光 #6FE6FF，深紫描边 #4A3A78。
"""
import math
from PIL import Image, ImageDraw, ImageFilter

CYAN = (111, 230, 255, 255)
CYAN_CORE = (155, 242, 255, 255)
PINK = (247, 168, 216, 255)
RED = (255, 92, 124, 255)
DARK_RING = (70, 60, 118, 230)


def _add_glow(base, draw_fn, glow_radius, glow_alpha=130):
    """只对 Alpha 通道做高斯模糊再填纯发光色（预乘安全），避免黑底 RGB 渗出造成脏灰边。"""
    glow = Image.new('RGBA', base.size, (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    draw_fn(gd, True)
    g_alpha = glow.getchannel('A').filter(ImageFilter.GaussianBlur(glow_radius))
    # Sample dominant glow color from drawn glow pixels (cyan / pink / red)
    import numpy as np
    arr_g = np.array(glow)
    m = arr_g[:, :, 3] > 40
    if m.any():
        col = tuple(int(x) for x in np.median(arr_g[m][:, :3], axis=0))
    else:
        col = (111, 230, 255)
    solid = Image.new('RGBA', base.size, col + (0,))
    # Slightly amplify blurred alpha for visible bloom
    g_a_np = np.array(g_alpha).astype(np.float32)
    boost = min(1.0, (glow_alpha / 130.0))
    g_a_np = np.clip(g_a_np * 0.82 * max(0.35, boost), 0, 255).astype(np.uint8)
    from PIL import Image as _Im
    solid = _Im.fromarray(np.dstack([np.full_like(arr_g[:,:,0], col[0]), np.full_like(arr_g[:,:,0], col[1]), np.full_like(arr_g[:,:,0], col[2]), g_a_np]), 'RGBA')
    base.alpha_composite(solid)
    fg = Image.new('RGBA', base.size, (0, 0, 0, 0))
    fd = ImageDraw.Draw(fg)
    draw_fn(fd, False)
    base.alpha_composite(fg)


def _star_pts(cx, cy, r_out, r_in=None, n=5):
    if r_in is None:
        r_in = r_out * 0.48
    pts = []
    for i in range(n * 2):
        ang = -math.pi / 2 + i * math.pi / n
        r = r_out if i % 2 == 0 else r_in
        pts.append((cx + math.cos(ang) * r, cy + math.sin(ang) * r))
    return pts


def _heart_pts(cx, cy, size):
    pts = []
    for i in range(48):
        t = (i / 48.0) * 2 * math.pi
        x = 16 * (math.sin(t) ** 3)
        y = -(13 * math.cos(t) - 5 * math.cos(2 * t) - 2 * math.cos(3 * t) - math.cos(4 * t))
        pts.append((cx + x * size / 16.0, cy + y * size / 16.0 + size * 0.15))
    return pts


def draw_single_eye(base, cx, cy, r, style, t, phase=0.0):
    w = max(3, int(r * 0.42))

    def draw_arc_cresc(d, fill_col, width):
        # 弯月笑眼：上半圆拱弧 ∩ + 两端圆头
        d.arc([cx - r, cy - r * 0.85, cx + r, cy + r * 0.85], start=192, end=348, fill=fill_col, width=width)
        for ang_deg in (192, 348):
            a = math.radians(ang_deg)
            ex = cx + (r - width * 0.5) * math.cos(a)
            ey = (cy + r * 0.85 * 0.85 * 0)  # compute exact arc point from ellipse radii below
        rx, ry = r - width * 0.5, r * 0.85 - width * 0.5
        for ang_deg in (192, 348):
            a = math.radians(ang_deg)
            ex = cx + rx * math.cos(a)
            ey = cy - r * 0.15 + ry * math.sin(a) * 0.85
        # Simpler exact ellipse arc with center adjusted:
        pass

    if style in ('happy', 'smile'):
        ry_box = r * 0.92
        def fn(d, is_glow):
            col = (80, 210, 255, 255) if is_glow else CYAN
            bw = int(w * 1.25) if is_glow else w
            d.arc([cx - r, cy - r * 0.55, cx + r, cy + r * 0.95], start=185, end=355, fill=col, width=bw)
            # round end caps
            for a_deg in (185, 355):
                a = math.radians(a_deg)
                ex = cx + (r - bw / 2) * math.cos(a)
                ey = cy - r * 0.15 + (r * 0.75 - bw / 2) * math.sin(a)
                rr = bw / 2
                d.ellipse([ex - rr, ey - rr, ex + rr, ey + rr], fill=col)
        _add_glow(base, fn, max(2, int(r * 0.35)))

    elif style in ('blink', 'half'):
        flatten = 0.18 if style == 'blink' else 0.42
        def fn(d, is_glow):
            col = (80, 210, 255, 255) if is_glow else CYAN
            bw = int(w * 1.2) if is_glow else int(w * (0.8 if style == 'half' else 0.65))
            d.arc([cx - r, cy - r * flatten, cx + r, cy + r * flatten], start=180, end=360, fill=col, width=max(2, bw))
        _add_glow(base, fn, max(2, int(r * 0.25)), glow_alpha=90)

    elif style == 'focus':
        def fn(d, is_glow):
            col = (80, 210, 255, 255) if is_glow else CYAN
            bw = int(w * 1.2) if is_glow else int(w * 0.95)
            d.rounded_rectangle([cx - r * 0.88, cy - bw / 2, cx + r * 0.88, cy + bw / 2], radius=bw // 2, fill=col)
        _add_glow(base, fn, max(2, int(r * 0.3)))

    elif style == 'loading':
        rot = (t * 280 + phase * 140) % 360
        def fn(d, is_glow):
            col = (80, 210, 255, 255) if is_glow else CYAN
            bw = int(w * 1.1) if is_glow else int(w * 0.85)
            d.arc([cx - r * 0.85, cy - r * 0.85, cx + r * 0.85, cy + r * 0.85], start=rot, end=rot + 235, fill=col, width=bw)
        _add_glow(base, fn, max(2, int(r * 0.28)))

    elif style == 'scan':
        yy = cy + math.sin(t * 7.5 + phase * math.pi) * r * 0.48
        def fn(d, is_glow):
            col = (80, 210, 255, 255) if is_glow else CYAN
            bw = int(w * 1.3) if is_glow else int(w * 0.9)
            d.rounded_rectangle([cx - r * 0.92, yy - bw / 2, cx + r * 0.92, yy + bw / 2], radius=bw // 2, fill=col)
            if not is_glow:
                # faint HUD side ticks
                d.line([(cx - r, cy - r*0.7), (cx - r, cy + r*0.7)], fill=(111, 230, 255, 90), width=2)
                d.line([(cx + r, cy - r*0.7), (cx + r, cy + r*0.7)], fill=(111, 230, 255, 90), width=2)
        _add_glow(base, fn, max(2, int(r * 0.3)))

    elif style == 'star':
        pts = _star_pts(cx, cy, r * 1.02, r * 0.46)
        def fn(d, is_glow):
            col = (90, 220, 255, 255) if is_glow else (200, 248, 255, 255)
            d.polygon(pts, fill=col)
        _add_glow(base, fn, max(2, int(r * 0.32)))

    elif style == 'heart':
        pts = _heart_pts(cx, cy, r * 1.1)
        def fn(d, is_glow):
            col = (255, 110, 185, 255) if is_glow else (255, 135, 200, 255)
            d.polygon(pts, fill=col)
        _add_glow(base, fn, max(2, int(r * 0.35)))

    elif style == 'error':
        s = r * 0.78
        def fn(d, is_glow):
            col = (255, 60, 100, 255) if is_glow else RED
            bw = int(w * 1.25) if is_glow else w
            d.line([(cx - s, cy - s), (cx + s, cy + s)], fill=col, width=bw)
            d.line([(cx - s, cy + s), (cx + s, cy - s)], fill=col, width=bw)
        _add_glow(base, fn, max(2, int(r * 0.35)))

    elif style == 'sad':
        flick = 0.7 + 0.3 * math.sin(t * 4.0 + phase)
        def fn(d, is_glow):
            col = (90, 210, 255, 255) if is_glow else (120, 200, 235, int(235 * flick))
            bw = int(w * 1.1) if is_glow else int(w * 0.85)
            # droopy half-closed eye: arc tilted down at outer corner
            if phase == 0:
                # left eye droop toward outside-left
                d.line([(cx - r * 0.85, cy - r * 0.25), (cx + r * 0.85, cy + r * 0.25)], fill=col, width=bw)
            else:
                d.line([(cx - r * 0.85, cy + r * 0.25), (cx + r * 0.85, cy - r * 0.25)], fill=col, width=bw)
            # small lower lid curve
            d.arc([cx - r * 0.8, cy - r * 0.2, cx + r * 0.8, cy + r * 0.6], start=15, end=165, fill=col, width=max(2, int(bw * 0.55)))
        _add_glow(base, fn, max(2, int(r * 0.2)), glow_alpha=70)


def draw_face_on_head(head_shell: Image.Image, meta_scaled: dict, eye_style: str, blush_level: float, t: float, scale_factor: float = 1.0):
    """在头壳副本上绘制腮红 + 矢量眼睛（面罩粉鼻保留原生精致底件）。meta_scaled 坐标须已按 head_shell 尺寸缩放。"""
    out = head_shell.copy().convert('RGBA')
    # Blush layer (adjustable opacity 0 / 0.5 / 1.0 / 1.4 shy)
    if blush_level > 0.01:
        bl = Image.new('RGBA', out.size, (0, 0, 0, 0))
        bd = ImageDraw.Draw(bl)
        rx = meta_scaled['eyeSize'] * 0.68
        ry = rx * 0.52
        alpha = int(min(255, 175 * blush_level))
        for key in ('blushL', 'blushR'):
            bx, by = meta_scaled[key]
            # Soft pink blush with tiny happy oval (soft blurred edge)
            btmp = Image.new('RGBA', out.size, (0, 0, 0, 0))
            ImageDraw.Draw(btmp).ellipse([bx - rx, by - ry, bx + rx, by + ry], fill=(250, 145, 198, alpha))
            btmp = btmp.filter(ImageFilter.GaussianBlur(max(1, int(rx * 0.22))))
            bl.alpha_composite(btmp)
        out.alpha_composite(bl)

    e_size = meta_scaled['eyeSize']
    lx, ly = meta_scaled['eyeL']
    rx, ry = meta_scaled['eyeR']
    draw_single_eye(out, lx, ly, e_size, eye_style, t, phase=0.0)
    draw_single_eye(out, rx, ry, e_size, eye_style, t, phase=1.0)
    return out


def draw_chest_core(base: Image.Image, cx: float, cy: float, u: float, mode: str, t: float):
    """
    胸前蓝色三格核心（u = 核心半宽单位，像素）。
    mode: 'full' 三格常亮 | 'flow' 流水依次亮 | 'wait' 中间慢闪 | 'low' 一格红慢闪 | 'ok' 蓝勾 | 'err' 红叉
    """
    # Background subtle dark bezel recess for core so lights read cleanly on white torso
    if mode in ('full', 'flow', 'wait', 'low'):
        seg_w = u * 0.52
        seg_h = u * 0.36
        gap = u * 0.16
        total_w = 3 * seg_w + 2 * gap
        x0 = cx - total_w / 2
        # Bezel plate
        ImageDraw.Draw(base).rounded_rectangle(
            [x0 - u*0.14, cy - seg_h/2 - u*0.14, x0 + total_w + u*0.14, cy + seg_h/2 + u*0.14],
            radius=u*0.28, fill=(225, 218, 246, 220), outline=(164, 146, 214, 200), width=max(1, int(u*0.05))
        )

        def fn(d, is_glow):
            for i in range(3):
                sx0 = x0 + i * (seg_w + gap)
                sx1 = sx0 + seg_w
                if mode == 'full':
                    on, col = True, (CYAN if not is_glow else (70, 210, 255, 255))
                    a = 255
                elif mode == 'flow':
                    wave = (math.sin(t * 7.0 - i * 1.5) + 1) / 2  # 0..1
                    a = int(80 + 175 * wave)
                    col = (90, 220, 255, a) if not is_glow else (60, 200, 255, int(a * 0.8))
                elif mode == 'wait':
                    pulse = (math.sin(t * 3.0) + 1) / 2 if i == 1 else 0.12
                    a = int(60 + 195 * pulse)
                    col = (100, 225, 255, a) if not is_glow else (60, 200, 255, int(a * 0.7))
                elif mode == 'low':
                    pulse = (math.sin(t * 3.2) + 1) / 2 if i == 0 else 0.06
                    a = int(45 + 210 * pulse)
                    col = (255, 80, 110, a) if not is_glow else (255, 50, 90, int(a * 0.8))
                d.rounded_rectangle([sx0, cy - seg_h/2, sx1, cy + seg_h/2], radius=seg_h*0.3, fill=col)
        _add_glow(base, fn, max(2, int(u * 0.28)), glow_alpha=90)

    elif mode == 'ok':
        s = u * 1.05
        def fn(d, is_glow):
            col = (70, 210, 255, 255) if is_glow else (140, 238, 255, 255)
            bw = max(3, int(s * 0.36))
            d.line([(cx - s*0.72, cy + s*0.02), (cx - s*0.16, cy + s*0.56), (cx + s*0.8, cy - s*0.56)], fill=col, width=bw, joint='curve')
        _add_glow(base, fn, max(2, int(u * 0.3)), glow_alpha=110)

    elif mode == 'err':
        s = u * 0.82
        def fn(d, is_glow):
            col = (255, 50, 90, 255) if is_glow else RED
            bw = max(3, int(s * 0.38))
            d.line([(cx - s, cy - s), (cx + s, cy + s)], fill=col, width=bw)
            d.line([(cx - s, cy + s), (cx + s, cy - s)], fill=col, width=bw)
        _add_glow(base, fn, max(2, int(u * 0.3)), glow_alpha=120)


def draw_halo(base: Image.Image, cx: float, cy: float, r: float, mode: str, t: float):
    """
    头顶蓝紫小天线光环：'off' 暗 | 'on' 蓝常亮 | 'scan' 旋转扫描弧光 | 'alert' 红警报脉冲
    """
    # Tiny antenna stem below ring toward helmet
    if mode == 'off':
        d = ImageDraw.Draw(base)
        d.ellipse([cx - r*0.8, cy - r*0.45, cx + r*0.8, cy + r*0.45], outline=DARK_RING, width=max(2, int(r*0.22)))
        return

    def fn(d, is_glow):
        bw = max(2, int(r * (0.30 if is_glow else 0.24)))
        if mode == 'on':
            col = (90, 210, 255, 255) if is_glow else CYAN
            d.ellipse([cx - r, cy - r*0.5, cx + r, cy + r*0.5], outline=col, width=bw)
            # small antenna dot above ring
            d.ellipse([cx - r*0.16, cy - r*0.92, cx + r*0.16, cy - r*0.6], fill=col)
        elif mode == 'scan':
            # rotating arc sweep
            a0 = (t * 320) % 360
            # approximate ellipse arc with 3 stacked arc angles via circle arc on tilted ellipse is fine
            col = (90, 210, 255, 255) if is_glow else CYAN
            d.arc([cx - r, cy - r*0.5, cx + r, cy + r*0.5], start=a0, end=a0 + 200, fill=col, width=bw)
            # base dim ring
            if not is_glow:
                d.arc([cx - r, cy - r*0.5, cx + r, cy + r*0.5], start=a0 + 210, end=a0 + 350, fill=(111, 230, 255, 85), width=max(1, bw//2))
        elif mode == 'alert':
            p = (math.sin(t * 9.0) + 1) / 2
            col = (255, 50, 90, 255) if is_glow else (255, int(80 + 100*p), int(120 + 80*p), 255)
            d.ellipse([cx - r, cy - r*0.5, cx + r, cy + r*0.5], outline=col, width=int(bw * (1.2 if not is_glow else 1.0)))
    _add_glow(base, fn, max(2, int(r * 0.4)), glow_alpha=100)

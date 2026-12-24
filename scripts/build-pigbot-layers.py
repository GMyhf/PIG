#!/usr/bin/env python3
"""
为 PIG 任务机器人准备干净底壳零件（抹掉画死的眼睛、腮红、鼻子、胸口灯条，交由代码矢量层独立绘制）。
输出目录：design/assets/pigbot/
"""
import json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter
import numpy as np
import cv2

SRC = Path(r'D:\Work\PIG\design\assets\pig-parts-ai\cut_parts')
OUT = Path(r'D:\Work\PIG\design\assets\pigbot')
OUT.mkdir(parents=True, exist_ok=True)


def remove_region_by_fill(im_rgba, mask_bool, sample_ring_px=14, blur=4):
    """把指定 mask 区域用周围环形区域的平均色填平并羽化接缝，返回新 RGBA 图。"""
    arr = np.array(im_rgba).astype(np.float32)
    m = mask_bool.astype(np.uint8)
    # Dilate mask slightly to include anti-aliased rim of the feature
    kernel = np.ones((7, 7), np.uint8)
    m_dil = cv2.dilate(m, kernel, iterations=1)
    ring = cv2.dilate(m, np.ones((sample_ring_px*2, sample_ring_px*2), np.uint8), iterations=1).astype(bool) & ~m_dil.astype(bool)
    ring &= (arr[:, :, 3] > 240)
    # For head visor (dark background) ring includes white helmet if mask touches visor edge -> filter ring to similar brightness?
    # Use median of ring pixels (robust)
    med = np.median(arr[ring][:, :3], axis=0) if ring.any() else np.array([42, 35, 80], dtype=np.float32)
    # Build smooth replacement only inside m_dil (alpha remains original solid alpha)
    out = arr.copy()
    # Feather blend edge over 4px
    soft = cv2.GaussianBlur(m_dil.astype(np.float32), (0, 0), blur)
    soft = np.clip(soft, 0, 1)[:, :, None]
    out[:, :, :3] = arr[:, :, :3] * (1 - soft) + med[None, None, :] * soft
    return Image.fromarray(out.astype(np.uint8), 'RGBA'), med


# 1) Head shell: remove eyes, blush, snout -> clean dark visor + white shell + ear-cups
head = Image.open(SRC / 'head.png').convert('RGBA')
W, H = head.size  # (619, 451)
ha = np.array(head)
r, g, b, a = [ha[:, :, i].astype(np.float32) for i in range(4)]
cx, cy = W / 2, H / 2

# Locate visor dark pixels to estimate its center and extent
visor_dark = (r < 80) & (g < 70) & (b > 35) & (b < 135) & (a > 240)
# Restrict to central visor area (exclude purple outline which is around shell perimeter & headphones on outer x)
yy, xx = np.mgrid[0:H, 0:W]
central = (np.abs(xx - cx) < W * 0.34) & (yy > H * 0.18) & (yy < H * 0.80)
vis_core = visor_dark & central
med_visor = np.median(ha[vis_core][:, :3], axis=0) if vis_core.any() else np.array([42, 34, 82], dtype=float)
print('Visor median color:', med_visor, 'pixels:', int(vis_core.sum()))

# Bright cyan/white eye pixels INSIDE visor region (eyes are glowing cyan: high G & B, or bright arc)
bright_eye = (g > 140) & (b > 180) & (a > 200)
vis_zone = central & (r < 110) | ((np.abs(xx - cx) < W * 0.24) & (yy > H * 0.26) & (yy < H * 0.66))
eye_mask = bright_eye & vis_zone
# Also catch purple anti-aliased transition around cyan arcs by dilating eye mask moderately & filling with visor median color directly (pure uniform dark fill inside eyes)
ha_f = ha.astype(np.float32)
kernel_eye = np.ones((17, 17), np.uint8)
eye_dil = cv2.dilate(eye_mask.astype(np.uint8), kernel_eye, iterations=2) > 0
# Restrict eye_dil strictly to interior of visor (so it never eats white helmet border):
# Compute safe inner visor ellipse slightly smaller than visor bounds
ys_v, xs_v = np.where(vis_core)
vx_min, vx_max = xs_v.min(), xs_v.max()
vy_min, vy_max = ys_v.min(), ys_v.max()
print('Visor bbox:', (int(vx_min), int(vy_min), int(vx_max), int(vy_max)))
eye_dil &= (xx > vx_min + 8) & (xx < vx_max - 8) & (yy > vy_min + 6) & (yy < vy_max - 6)
soft_e = np.clip(cv2.GaussianBlur(eye_dil.astype(np.float32), (0, 0), 3.0), 0, 1)[:, :, None]
# Fill eyes with median visor dark color; restore alpha to original opaque inside visor (visor is solid opaque)
ha_f[:, :, :3] = ha_f[:, :, :3] * (1 - soft_e) + med_visor[None, None, :] * soft_e
ha_f[:, :, 3] = np.maximum(ha_f[:, :, 3], np.where(eye_dil, 255.0, 0.0))

# Blush removal: pink blush ovals on white lower cheeks outside visor (pink R>220, G 140..215, B 170..235)
pink_blush = (r > 225) & (g > 135) & (g < 215) & (b > 165) & (b < 240) & (a > 200)
blush_zone = (yy > vy_max - 20) & (yy < vy_max + 65) & ((np.abs(xx - cx) > W * 0.15) & (np.abs(xx - cx) < W * 0.33))
blush_mask = pink_blush & blush_zone
blush_dil = cv2.dilate(blush_mask.astype(np.uint8), np.ones((13, 13), np.uint8), iterations=2) > 0
# Fill blush with nearby white shell color (sample white shell pixels just above blush)
white_ring = ((np.abs(xx - cx) > W * 0.15) & (np.abs(xx - cx) < W * 0.33)) & (yy > vy_max - 55) & (yy < vy_max - 20) & (r > 225) & (g > 220) & (b > 230)
med_white = np.median(ha_f[white_ring][:, :3], axis=0) if white_ring.any() else np.array([246, 242, 255], dtype=float)
soft_b = np.clip(cv2.GaussianBlur(blush_dil.astype(np.float32), (0, 0), 4.5), 0, 1)[:, :, None]
ha_f[:, :, :3] = ha_f[:, :, :3] * (1 - soft_b) + med_white[None, None, :] * soft_b

# Snout removal: pink oval nose in center of visor (large connected pink component near center cx,cy)
pink_nose = (r > 225) & (g > 130) & (g < 200) & (b > 150) & (b < 225) & (np.abs(xx - cx) < W * 0.11) & (yy > H * 0.42) & (yy < H * 0.76)
# Dilate generously to remove pink nose and its darker pink outline (#d8588a -> R high G low B mid): include darker magenta rim too!
pink_nose_wide = (r > 150) & (r > g + 40) & (np.abs(xx - cx) < W * 0.115) & (yy > H * 0.40) & (yy < H * 0.78) & (a > 200)
nose_dil = cv2.dilate(pink_nose_wide.astype(np.uint8), np.ones((15, 15), np.uint8), iterations=2) > 0
# Restrict strictly inside visor bbox interior
nose_dil &= (xx > vx_min + 8) & (xx < vx_max - 8) & (yy < vy_max - 4)
soft_n = np.clip(cv2.GaussianBlur(nose_dil.astype(np.float32), (0, 0), 4.0), 0, 1)[:, :, None]
ha_f[:, :, :3] = ha_f[:, :, :3] * (1 - soft_n) + med_visor[None, None, :] * soft_n
ha_f[:, :, 3] = np.maximum(ha_f[:, :, 3], np.where(nose_dil, 255.0, 0.0))

head_clean = Image.fromarray(ha_f.astype(np.uint8), 'RGBA')
# Trim transparent margin for normalized base
bbox = head_clean.getchannel('A').getbbox()
head_clean = head_clean.crop(bbox)
head_clean.save(OUT / 'head_shell.png')
print('Saved clean head shell:', head_clean.size)

# 2) Torso clean: remove chest blue light bar
body = Image.open(SRC / 'body.png').convert('RGBA')
ba = np.array(body).astype(np.float32)
bh, bw = ba.shape[:2]
by, bx = np.mgrid[0:bh, 0:bw]
blue_bar = (ba[:, :, 2] > 195) & (ba[:, :, 1] > 165) & (ba[:, :, 2] > ba[:, :, 0] + 18) & (bx > bw*0.25) & (bx < bw*0.75) & (by < bh*0.5) & (ba[:, :, 3] > 200)
bar_dil = cv2.dilate(blue_bar.astype(np.uint8), np.ones((19, 19), np.uint8), iterations=3) > 0
# Fill with local white torso body color (sample surrounding white body pixels)
w_ring = (bx > bw*0.22) & (bx < bw*0.78) & (by > bh*0.16) & (by < bh*0.5) & (ba[:,:,0] > 225) & (ba[:,:,2] > 230) & ~bar_dil
med_body_white = np.median(ba[w_ring][:, :3], axis=0) if w_ring.any() else np.array([244, 240, 252], dtype=float)
soft_bar = np.clip(cv2.GaussianBlur(bar_dil.astype(np.float32), (0, 0), 5.0), 0, 1)[:, :, None]
ba[:, :, :3] = ba[:, :, :3] * (1 - soft_bar) + med_body_white[None, None, :] * soft_bar
torso_clean = Image.fromarray(ba.astype(np.uint8), 'RGBA').crop(Image.fromarray(ba.astype(np.uint8), 'RGBA').getchannel('A').getbbox())
torso_clean.save(OUT / 'torso_clean.png')
print('Saved clean torso:', torso_clean.size, 'removed bar px:', int(bar_dil.sum()))

# 3) Ears (complete triangle AI ear), arm (first batch full rounded arm), tail (complete spiral tail) copy
Image.open(SRC / 'ear_l.png').convert('RGBA').save(OUT / 'ear.png')
Image.open(SRC / 'arm_l.png').convert('RGBA').save(OUT / 'arm_round.png')
Image.open(SRC / 'tail.png').convert('RGBA').save(OUT / 'tail.png')

# Record geometry fractions for runtime relative placement
meta = {
    'headShellSize': list(head_clean.size),
    'torsoSize': list(torso_clean.size),
    'visorBboxInCroppedHead': [float(vx_min - bbox[0]), float(vy_min - bbox[1]), float(vx_max - bbox[0]), float(vy_max - bbox[1])],
    'noseCenterInCroppedHead': [float(cx - bbox[0]), float((vy_min + vy_max)/2 + 8 - bbox[1])],
}
(OUT / 'base_meta.json').write_text(json.dumps(meta, indent=2), encoding='utf-8')

# Save inspection image on pink bg to prove eyes/blush/snout & chest light are cleanly removed!
prev = Image.new('RGBA', (900, 520), (255, 170, 205, 255))
h1 = head_clean.copy(); h1.thumbnail((420, 320))
t1 = torso_clean.copy(); t1.thumbnail((380, 380))
prev.alpha_composite(h1, (30, 60))
prev.alpha_composite(t1, (480, 70))
ImageDraw.Draw(prev).text((30, 20), 'Clean head shell (no eyes/no blush/no snout)', fill=(30,0,40))
ImageDraw.Draw(prev).text((480, 20), 'Clean torso (no chest bar)', fill=(30,0,40))
prev.convert('RGB').save(OUT / 'clean-shells-check.png')

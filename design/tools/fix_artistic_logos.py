import os
import numpy as np
import cv2
from scipy import ndimage
from PIL import Image, ImageDraw

base = r'D:\Work\PIG'
src = Image.open(os.path.join(base, 'design', 'assets', 'pig-sprites', 'logo_pig1.png')).convert('RGBA')
hi = src.resize((src.width * 4, src.height * 4), Image.LANCZOS)
W = H = 800
art_dir = os.path.join(base, 'design', 'assets', 'logo-art')

canvas = Image.new('RGBA', (W, H), (0, 0, 0, 0))
nw, nh = int(hi.width * 0.66), int(hi.height * 0.66)
r = hi.resize((nw, nh), Image.LANCZOS)
canvas.alpha_composite(r, ((W - nw) // 2, (H - nh) // 2))
base_fit = canvas

def clear_block(arr, bx, by, grid):
    y2, x2 = min(H, by + grid), min(W, bx + grid)
    arr[by:y2, bx:x2, 3] = 0

# B fixed: intact face interior, only outer right-up rim pixelates outward
rng = np.random.default_rng(19)
grid = 14
orig_a = np.array(base_fit)[:, :, 3]
solid = orig_a > 128
dist_in = cv2.distanceTransform(solid.astype(np.uint8), cv2.DIST_L2, 5)
dir_w = np.clip((np.arange(W)[None, :] - W * 0.52) / (W * 0.30), 0, 1)
arr = np.array(base_fit)
fly = Image.new('RGBA', (W, H), (0, 0, 0, 0))
fd = ImageDraw.Draw(fly)
palette = [(139, 124, 246, 255), (123, 98, 232, 255), (179, 154, 255, 255), (245, 160, 200, 255)]
for by in range(0, H, grid):
    for bx in range(0, W, grid):
        cx, cy = min(W - 1, bx + grid // 2), min(H - 1, by + grid // 2)
        dw = float(dir_w[0, cx])
        if dw <= 0.02:
            continue
        a_here = orig_a[cy, cx]
        d_in = dist_in[cy, cx]
        rim_in = (a_here > 120) and (d_in < 26) and (dw > 0.15)
        if rim_in:
            strength = dw * (1.0 - d_in / 30.0)
            if rng.random() < strength * 0.78:
                clear_block(arr, bx, by, grid)
                n_spawn = 1 if rng.random() < 0.55 else 2
                for _ in range(n_spawn):
                    ox = int(bx + strength * rng.uniform(28, 150))
                    oy = int(by - strength * rng.uniform(4, 95))
                    sz = max(4, int(grid * rng.uniform(0.45, 1.0) * (1 - strength * 0.25)))
                    col = palette[int(rng.integers(0, len(palette)))]
                    fd.rectangle([ox, oy, ox + sz, oy + sz], fill=col)
outB = Image.alpha_composite(Image.fromarray(arr, 'RGBA'), fly)
outB.save(os.path.join(art_dir, 'logo-art-B.png'))

# C fixed: line contour + two symmetric nostrils, plus dark-bg white variant
S2 = 2
big = base_fit.resize((W * S2, H * S2), Image.LANCZOS)
bgra = np.array(big)
alpha_bin = (bgra[:, :, 3] > 150).astype(np.uint8) * 255
contours, _ = cv2.findContours(alpha_bin, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
canvasC = np.zeros((H * S2, W * S2, 4), np.uint8)
dark = (35, 38, 76, 255)
for c in contours:
    if cv2.contourArea(c) < 500:
        continue
    approx = cv2.approxPolyDP(c, epsilon=2.4, closed=True)
    pts = np.array([[int(p[0][0]), int(p[0][1])] for p in approx])
    cv2.polylines(canvasC, [pts], True, dark, thickness=18, lineType=cv2.LINE_AA)
gray = cv2.cvtColor(bgra[:, :, :3], cv2.COLOR_RGB2GRAY)
yy, xx = np.mgrid[0:H * S2, 0:W * S2]
cmask = ((xx - W * S2 * 0.5) ** 2 / (W * S2 * 0.18) ** 2 + (yy - H * S2 * 0.54) ** 2 / (H * S2 * 0.15) ** 2) < 1.0
smask = ((gray < 75) & (bgra[:, :, 3] > 200) & cmask).astype(np.uint8) * 255
smask = cv2.morphologyEx(smask, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
sc, _ = cv2.findContours(smask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
if sc:
    sc_s = sorted(sc, key=cv2.contourArea, reverse=True)
    snout_c = cv2.approxPolyDP(sc_s[0], epsilon=4, closed=True)
    cv2.fillPoly(canvasC, [snout_c], dark)
    x, y, sw, sh = cv2.boundingRect(snout_c)
    scx, scy = x + sw / 2, y + sh / 2
    for sgn in (-1, 1):
        nx = int(scx + sgn * sw * 0.22)
        cv2.ellipse(canvasC, (nx, int(scy)), (max(3, int(sw * 0.075)), max(4, int(sh * 0.26))), 0, 0, 360, (0, 0, 0, 0), -1, cv2.LINE_AA)
c_light = Image.fromarray(canvasC, 'RGBA').resize((W, H), Image.LANCZOS)
c_light.save(os.path.join(art_dir, 'logo-art-C.png'))
arrC = np.array(c_light)
arrW = arrC.copy()
arrW[:, :, 0] = 248
arrW[:, :, 1] = 246
arrW[:, :, 2] = 255
Image.fromarray(arrW, 'RGBA').save(os.path.join(art_dir, 'logo-art-C-dark.png'))

# D fixed: bolder duotone rose halftone + indigo ink
rng2 = np.random.default_rng(3)
alpha = np.array(base_fit)[:, :, 3].astype(np.float32) / 255.0
gray = np.array(base_fit.convert('L')).astype(np.float32) / 255.0
Hh, Ww = alpha.shape
paper = np.array([251, 247, 255], np.float32)
indigo = np.array([52, 38, 128], np.float32)
rose = np.array([246, 128, 184], np.float32)
ink_dark = np.clip((0.52 - gray) * 3.2, 0, 1) * alpha
sg = np.roll(np.roll(gray, -14, axis=0), 18, axis=1)
sa = np.roll(np.roll(alpha, -14, axis=0), 18, axis=1)
ink_rose = (sg > 0.50) & (sg < 0.97)
rose_cov = ink_rose.astype(np.float32) * 0.88 * sa
yy2, xx2 = np.mgrid[0:Hh, 0:Ww]
ht = (np.sin((xx2 + yy2) * 0.45) > 0.1).astype(np.float32)
rose_cov = rose_cov * (0.55 + 0.45 * ht)
col = paper[None, None, :] * (1 - rose_cov[:, :, None]) + rose[None, None, :] * rose_cov[:, :, None]
col = col * (1 - ink_dark[:, :, None]) + indigo[None, None, :] * ink_dark[:, :, None]
col = np.clip(col + rng2.normal(0, 4, (Hh, Ww, 1)), 0, 255).astype(np.uint8)
sil = ndimage.binary_fill_holes(alpha > 0.3)
out_a = (sil * np.clip(alpha * 1.5, 0, 1) * 255).astype(np.uint8)
Image.fromarray(np.dstack([col, out_a]), 'RGBA').save(os.path.join(art_dir, 'logo-art-D.png'))

bp = os.path.join(base, 'design', 'assets', 'logo-art-board.html')
h = open(bp, 'r', encoding='utf-8').read()
if 'logo-art-C-dark.png' not in h:
    h = h.replace(
        '<div class="stage-dark"><img src="logo-art/logo-art-C.png"></div>',
        '<div class="stage-dark" style="position:relative"><img src="logo-art/logo-art-C-dark.png"><span style="position:absolute;right:8px;bottom:5px;font-size:10px;color:#B9B5E8">深底自动反白</span></div>'
    )
    open(bp, 'w', encoding='utf-8').write(h)
print('All fixed logos saved and HTML patched')

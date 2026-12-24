import os
import numpy as np
import cv2
from PIL import Image, ImageDraw, ImageFilter

base = r'D:\Work\PIG'
src_path = os.path.join(base, 'design', 'assets', 'pig-sprites', 'logo_pig1.png')
src = Image.open(src_path).convert('RGBA')

S = 4
hi = src.resize((src.width * S, src.height * S), Image.LANCZOS)
W = H = 800
art_dir = os.path.join(base, 'design', 'assets', 'logo-art')
os.makedirs(art_dir, exist_ok=True)

def fit_on_canvas(im):
    canvas = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    nw, nh = int(im.width * 0.66), int(im.height * 0.66)
    r = im.resize((nw, nh), Image.LANCZOS)
    canvas.alpha_composite(r, ((W - nw) // 2, (H - nh) // 2))
    return canvas

base_fit = fit_on_canvas(hi)

# A: Studio polished original with subtle violet ambient glow
def make_A():
    im = base_fit.copy()
    a = im.split()[3]
    glow = Image.new('RGBA', (W, H), (139, 124, 246, 0))
    glow.putalpha(a.filter(ImageFilter.GaussianBlur(16)))
    return Image.alpha_composite(glow, im)

# B: Pixel deconstruction (dissolving into aligned Grid pixel blocks)
def make_B(seed=7):
    rng = np.random.default_rng(seed)
    grid = 16
    yy, xx = np.mgrid[0:H, 0:W]
    dist = np.sqrt(((xx - 580) / 310.0) ** 2 + ((yy - 215) / 300.0) ** 2)
    prob = np.clip(1.32 - dist, 0, 1)
    arr = np.array(base_fit)
    blocks_out = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    bd = ImageDraw.Draw(blocks_out)
    palette = [(139, 124, 246, 255), (123, 98, 232, 255), (179, 154, 255, 255), (245, 160, 200, 255)]
    for by in range(0, H, grid):
        for bx in range(0, W, grid):
            p = prob[by, bx]
            if p > 0.05:
                cx, cy = bx + grid // 2, by + grid // 2
                alpha_val = arr[min(H - 1, cy), min(W - 1, cx), 3]
                if alpha_val > 40:
                    r = rng.random()
                    if r < p * 0.72:
                        arr[by:by + grid, bx:bx + grid, 3] = 0
                    elif r < p * 1.05:
                        arr[by:by + grid, bx:bx + grid, 3] = 0
                        ox = int(bx + p * rng.uniform(12, 110))
                        oy = int(by - p * rng.uniform(8, 95))
                        sz = max(4, int(grid * (1.05 - p * 0.5)))
                        col = palette[int(rng.integers(0, len(palette)))]
                        bd.rectangle([ox, oy, ox + sz, oy + sz], fill=col)
    out = Image.fromarray(arr, 'RGBA')
    return Image.alpha_composite(out, blocks_out)

# C: Contour-smoothed line art from original silhouette & snout
def make_C():
    S2 = 2
    big = base_fit.resize((W * S2, H * S2), Image.LANCZOS)
    bgra = np.array(big)
    alpha_bin = (bgra[:, :, 3] > 150).astype(np.uint8) * 255
    contours, _ = cv2.findContours(alpha_bin, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    canvas = np.zeros((H * S2, W * S2, 4), np.uint8)
    dark = (35, 38, 76, 255)
    for c in contours:
        if cv2.contourArea(c) < 500:
            continue
        approx = cv2.approxPolyDP(c, epsilon=2.6, closed=True)
        pts = np.array([[int(p[0][0]), int(p[0][1])] for p in approx])
        cv2.polylines(canvas, [pts], True, dark, thickness=18, lineType=cv2.LINE_AA)
    # Snout dark capsule from original dark region inside center
    gray = cv2.cvtColor(bgra[:, :, :3], cv2.COLOR_RGB2GRAY)
    yy, xx = np.mgrid[0:H * S2, 0:W * S2]
    center_mask = ((xx - W * S2 * 0.5) ** 2 / (W * S2 * 0.18) ** 2 + (yy - H * S2 * 0.54) ** 2 / (H * S2 * 0.15) ** 2) < 1.0
    smask = ((gray < 75) & (bgra[:, :, 3] > 200) & center_mask).astype(np.uint8) * 255
    smask = cv2.morphologyEx(smask, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
    sc, _ = cv2.findContours(smask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if sc:
        sc_s = sorted(sc, key=cv2.contourArea, reverse=True)
        snout_c = cv2.approxPolyDP(sc_s[0], epsilon=4, closed=True)
        cv2.fillPoly(canvas, [snout_c], dark)
        x, y, w0, h0 = cv2.boundingRect(snout_c)
        roi_g = gray[y:y + h0, x:x + w0]
        holes = (roi_g > 170).astype(np.uint8) * 255
        hc, _ = cv2.findContours(holes, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        hc = [h for h in hc if cv2.contourArea(h) > 160]
        hc = sorted(hc, key=cv2.contourArea, reverse=True)[:2]
        for h in hc:
            pts = h + np.array([x, y])
            cv2.fillPoly(canvas, [pts], (0, 0, 0, 0))
    return Image.fromarray(canvas, 'RGBA').resize((W, H), Image.LANCZOS)

# D: Duotone Risograph print (indigo + rose overprint with paper grain)
def make_D():
    rng = np.random.default_rng(12)
    alpha = np.array(base_fit)[:, :, 3].astype(np.float32) / 255.0
    gray = np.array(base_fit.convert('L')).astype(np.float32) / 255.0
    paper = np.array([250, 246, 255], np.float32)
    indigo = np.array([58, 46, 138], np.float32)
    rose = np.array([242, 138, 188], np.float32)
    Hh, Ww = alpha.shape
    ink1 = np.clip((0.62 - gray) * 2.8, 0, 1) * alpha
    shifted_g = np.roll(np.roll(gray, -10, axis=0), 14, axis=1)
    body_alpha = np.roll(np.roll(alpha, -10, axis=0), 14, axis=1)
    ink2 = np.clip((0.98 - shifted_g) * 1.5, 0.0, 1) * body_alpha * 0.85
    col = paper[None, None, :] * (1 - ink1[:, :, None]) + indigo[None, None, :] * ink1[:, :, None]
    col = col * (1 - ink2[:, :, None] * 0.42) + rose[None, None, :] * (ink2[:, :, None] * 0.42)
    col = np.clip(col + rng.normal(0, 4.5, (Hh, Ww, 1)), 0, 255)
    # Solid silhouette coverage from filled holes
    sil = ndimage_fill(np.array(base_fit)[:, :, 3] > 80)
    out_a = (sil * np.clip(alpha * 1.4, 0, 1) * 255).astype(np.uint8)
    return Image.fromarray(np.dstack([col.astype(np.uint8), out_a]), 'RGBA')

def ndimage_fill(m):
    from scipy import ndimage
    return ndimage.binary_fill_holes(m)

# E: Jelly / enamel gradient squircle badge
def make_E():
    m = Image.new('L', (W, H), 0)
    md = ImageDraw.Draw(m)
    md.rounded_rectangle([60, 60, 740, 740], radius=190, fill=255)
    yy, xx = np.mgrid[0:H, 0:W]
    t = (xx + yy) / (W + H)
    grad = np.zeros((H, W, 4), np.uint8)
    for c, (a0, a1) in enumerate([(186, 236), (164, 184), (255, 238)]):
        grad[:, :, c] = (a0 + (a1 - a0) * t).astype(np.uint8)
    grad[:, :, 3] = np.array(m)
    badge = Image.fromarray(grad, 'RGBA')
    sheen = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sheen)
    sd.ellipse([-80, -180, 880, 280], fill=(255, 255, 255, 80))
    sheen.putalpha(Image.composite(sheen.split()[3], Image.new('L', (W, H), 0), m))
    badge = Image.alpha_composite(badge, sheen)
    rim = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    rd = ImageDraw.Draw(rim)
    rd.rounded_rectangle([68, 68, 732, 732], radius=184, outline=(255, 255, 255, 210), width=10)
    badge = Image.alpha_composite(badge, rim)
    pig_small = base_fit.resize((int(W * 0.74), int(H * 0.74)), Image.LANCZOS)
    pcan = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    pcan.alpha_composite(pig_small, ((W - pig_small.width) // 2, (H - pig_small.height) // 2 + 24))
    return Image.alpha_composite(badge, pcan)

# F: Crisp pixel-art mosaic from original
def make_F():
    cell = 22
    small = base_fit.resize((W // cell, H // cell), Image.BILINEAR)
    sa = np.array(small)
    out = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    od = ImageDraw.Draw(out)
    for gy in range(sa.shape[0]):
        for gx in range(sa.shape[1]):
            r, g, b, a = [int(v) for v in sa[gy, gx]]
            if a < 85:
                continue
            if r < 95 and g < 95:
                col = (35, 38, 76, 255)
            elif r - g > 32 and b > 160:
                col = (244, 160, 202, 255)
            elif r > 228 and b > 235:
                col = (255, 255, 255, 255)
            elif r < 215:
                col = (222, 213, 250, 255)
            else:
                col = (245, 243, 255, 255)
            x0, y0 = gx * cell, gy * cell
            od.rectangle([x0 + 1, y0 + 1, x0 + cell - 1, y0 + cell - 1], fill=col)
    return out

makers = [
    ('A', 'A · 原画精修柔光版', '最忠于原画萌感', '精修描边与边缘质感加柔光，是把原画直接做精致 Logo 的版本。', make_A()),
    ('B', 'B · 像素解构消散', '呼应 Intelligence Grid', '白猪头向右上方渐变成飞散的紫罗兰像素块，萌宠与数字网格融合。', make_B()),
    ('C', 'C · 单线轮廓极简', '线条艺术、百搭', '从原画真实外轮廓与猪鼻提取线条，单色粗圆线，任何底色都清晰。', make_C()),
    ('D', 'D · 双色版画套印', '独立海报艺术感', '紫与粉双色 Risograph 错位套印加细微纸颗粒，艺术海报味最浓。', make_D()),
    ('E', 'E · 果冻珐琅徽章', '直接当 App 图标', '紫粉渐变高光圆角徽章托着白猪头，像精致的搪胶/果冻徽章。', make_E()),
    ('F', 'F · 像素马赛克构成', '复古电子潮', '由原画色块重采样成整齐方像素，跟少年发夹的像素元素呼应。', make_F()),
]

for k, _, _, _, im in makers:
    im.save(os.path.join(art_dir, f'logo-art-{k}.png'))
print('Saved 6 artistic logos')

cards = ''
for (k, name, n2, desc, _) in makers:
    p = f'logo-art/logo-art-{k}.png'
    cards += f'''<div class="card">
      <div class="t"><b>{name}</b><span>{n2}</span></div>
      <div class="stage-light"><img src="{p}"></div>
      <div class="row2">
        <div class="stage-dark"><img src="{p}"></div>
        <div class="small-test"><div class="sbox"><img src="{p}"></div><span>48</span><div class="sbox s32"><img src="{p}"></div><span>32</span></div>
      </div>
      <p class="desc">{desc}</p>
    </div>'''

board_html = f'''<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><style>
*{{box-sizing:border-box;margin:0;padding:0}}
html,body{{width:1600px;height:1240px;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:repeating-linear-gradient(0deg,#F5F3FC 0,#F5F3FC 1px,#ECE9F8 1px,#ECE9F8 2px);padding:24px 28px;color:#25264A}}
.head{{display:flex;align-items:center;justify-content:space-between;background:#fff;border-radius:16px;padding:14px 22px;margin-bottom:18px;border:1px solid #E4DFF8}}
.head h1{{font-size:23px}}.head p{{font-size:12.5px;color:#6E679B;margin-top:3px}}
.tag{{background:#EEEAFF;color:#6247D6;font-weight:700;font-size:12px;padding:6px 12px;border-radius:10px}}
.grid{{display:grid;grid-template-columns:repeat(3,1fr);grid-template-rows:repeat(2,1fr);gap:18px;height:1120px}}
.card{{background:#fff;border:1px solid #E2DDF8;border-radius:16px;padding:14px 18px;display:flex;flex-direction:column;box-shadow:0 10px 22px rgba(70,50,150,0.07)}}
.t{{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}}.t b{{font-size:15px}}.t span{{font-size:11px;color:#7A72AC}}
.stage-light{{height:300px;border-radius:12px;background:radial-gradient(circle at 50% 45%, #FFFFFF 0%, #F5F3FF 100%);border:1px solid #ECE8FA;display:flex;align-items:center;justify-content:center}}
.stage-light img{{width:264px;height:264px;object-fit:contain}}
.row2{{display:grid;grid-template-columns:1.35fr 1fr;gap:10px;margin-top:10px;height:108px}}
.stage-dark{{border-radius:12px;background:linear-gradient(135deg,#23264E,#383D72);display:flex;align-items:center;justify-content:center}}
.stage-dark img{{height:96px;width:96px;object-fit:contain}}
.small-test{{background:#F7F5FF;border:1px solid #ECE7FC;border-radius:12px;display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;padding:6px}}
.small-test span{{font-size:10px;color:#7A72AC;margin-right:4px}}
.sbox{{width:48px;height:48px;background:#8B7CF6;border-radius:11px;display:flex;align-items:center;justify-content:center}}
.sbox img{{width:42px;height:42px;object-fit:contain}}
.sbox.s32{{width:32px;height:32px;border-radius:8px}}.sbox.s32 img{{width:28px;height:28px}}
.desc{{font-size:12px;color:#57518A;margin-top:10px;line-height:1.45}}
</style></head><body>
<div class="head"><div><h1>白猪头纯图形 Logo · 6 种艺术化处理方向</h1><p>全部基于原画白猪头的真实轮廓与像素处理（零手绘几何替代）；每款均给出浅底、深靛底和紫底 48px / 32px 缩小清晰度检验。</p></div><span class="tag">纯图标 · 不带文字</span></div>
<div class="grid">{cards}</div>
</body></html>'''
bp = os.path.join(base, 'design', 'assets', 'logo-art-board.html')
with open(bp, 'w', encoding='utf-8') as f:
    f.write(board_html)
print('Wrote board html')

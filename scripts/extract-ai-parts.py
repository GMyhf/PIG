#!/usr/bin/env python3
"""
从 Seedream 生成的白底零件设定图（2048x2048）中整图连通块提取 9 个完整独立零件透明 PNG（不切网格线、不漫水侵蚀内部）。
"""
from pathlib import Path
from PIL import Image, ImageDraw
import numpy as np
import cv2
from scipy import ndimage

DIR = Path(r'D:\Work\PIG\design\assets\pig-parts-ai')
im = Image.open(DIR / 'raw-parts-sheet.png').convert('RGB')
arr = np.array(im)
H, W = arr.shape[:2]

# Non-white foreground seeds: min(R,G,B) < 246
non_white = (arr.min(axis=2) < 246)
fg = ndimage.binary_closing(non_white, structure=np.ones((5, 5), bool), iterations=1)
fg = ndimage.binary_fill_holes(fg)

lbl, n = ndimage.label(fg)
objs = ndimage.find_objects(lbl)
blobs = []
for i in range(1, n + 1):
    m = (lbl == i)
    area = int(m.sum())
    if area < 600:
        continue
    ys, xs = np.where(m)
    blobs.append({'id': i, 'area': area, 'cx': float(xs.mean()), 'cy': float(ys.mean()),
                  'x0': int(xs.min()), 'y0': int(ys.min()), 'x1': int(xs.max()) + 1, 'y1': int(ys.max()) + 1, 'mask': m})

print('Detected blobs >=600px:', len(blobs))
for b in sorted(blobs, key=lambda b: -b['area']):
    print(f"  area={b['area']} center=({b['cx']:.0f},{b['cy']:.0f}) bbox=({b['x0']},{b['y0']})-({b['x1']},{b['y1']})")

# Main parts: blobs with area >= 12000 (9 expected parts are tens/hundreds of thousands of px)
big = [b for b in blobs if b['area'] >= 12000]
small = [b for b in blobs if b['area'] < 12000]
assert len(big) == 9, f'Expected 9 main parts, got {len(big)}'

# Sort into 3 rows by y (group by y nearest thirds or sort cy into 3 clusters)
big.sort(key=lambda b: b['cy'])
rows = [sorted(big[0:3], key=lambda b: b['cx']), sorted(big[3:6], key=lambda b: b['cx']), sorted(big[6:9], key=lambda b: b['cx'])]
ordered = rows[0] + rows[1] + rows[2]
names = ['head', 'ear_l', 'ear_r', 'body', 'arm_l', 'arm_r', 'leg_l', 'leg_r', 'tail']

# Attach small satellite blobs (e.g. microphone tip detail) to nearest big blob (centroid distance < 180px)
part_masks = [b['mask'].copy() for b in ordered]
for s in small:
    best_j = min(range(9), key=lambda j: (s['cx'] - ordered[j]['cx'])**2 + (s['cy'] - ordered[j]['cy'])**2)
    dist = ((s['cx'] - ordered[best_j]['cx'])**2 + (s['cy'] - ordered[best_j]['cy'])**2) ** 0.5
    if dist < 220:
        part_masks[best_j] |= s['mask']

cut_dir = DIR / 'cut_parts'
cut_dir.mkdir(parents=True, exist_ok=True)
preview = Image.new('RGB', (380 * 3, 380 * 3), (240, 195, 220))
pd = ImageDraw.Draw(preview)

for name, pm in zip(names, part_masks):
    pm = ndimage.binary_fill_holes(pm)
    # Keep largest connected component within this part's group to drop stray merged dust far away
    sub_l, sub_n = ndimage.label(pm)
    if sub_n > 1:
        # merge components within 30px of main via closing only
        pm = ndimage.binary_closing(pm, structure=np.ones((7, 7), bool), iterations=1)
        pm = ndimage.binary_fill_holes(pm)
        sub_l, sub_n = ndimage.label(pm)
        sizes = ndimage.sum(pm, sub_l, range(1, sub_n + 1))
        main_id = int(np.argmax(sizes)) + 1
        pm = sub_l == main_id
    alpha = cv2.GaussianBlur((pm * 255).astype(np.uint8), (3, 3), 0.6)
    rgba = np.dstack([arr, alpha])
    out = Image.fromarray(rgba, 'RGBA')
    ys, xs = np.where(alpha > 20)
    l, t = max(0, int(xs.min()) - 4), max(0, int(ys.min()) - 4)
    r, b = min(W, int(xs.max()) + 5), min(H, int(ys.max()) + 5)
    out = out.crop((l, t, r, b))
    out.save(cut_dir / f'{name}.png', format='PNG')

    th = out.copy()
    th.thumbnail((320, 320), Image.Resampling.LANCZOS)
    for ri, (cx_i, cy_i) in enumerate([(0,0),(1,0),(2,0),(0,1),(1,1),(2,1),(0,2),(1,2),(2,2)]):
        pass
    idx = names.index(name)
    gx, gy = idx % 3, idx // 3
    preview.paste(th, (gx * 380 + (380 - th.width)//2, gy * 380 + (380 - th.height)//2 + 10), th)
    pd.text((gx * 380 + 14, gy * 380 + 12), f'{name} {out.size}', fill=(20, 0, 40))

preview.save(DIR / 'ai-parts-cut-preview.png', format='PNG')
print('Saved 9 complete parts cleanly to', cut_dir)

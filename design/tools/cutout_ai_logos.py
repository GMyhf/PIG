import os
import numpy as np
import cv2
from scipy import ndimage
from PIL import Image

out_dir = r'D:\Work\PIG\design\assets\ai-gen'

def clean_white_cut(im_path):
    im = Image.open(im_path).convert('RGBA')
    arr = np.array(im)
    rgb = arr[:, :, :3].astype(np.int16)
    # Pixels that are clearly not pure background (255,255,255)
    not_bg = rgb.min(axis=2) < 244
    # Close tiny outline anti-alias gaps before filling holes
    closed = ndimage.binary_closing(not_bg, structure=np.ones((3, 3)), iterations=1)
    filled = ndimage.binary_fill_holes(closed)
    # Keep solid components > 350 px (keeps main pig + small decorative pixel squares, drops dust)
    lbl, n = ndimage.label(filled)
    keep = np.zeros_like(filled)
    for i in range(1, n + 1):
        m = lbl == i
        if m.sum() >= 350:
            keep |= m
    # Also include unclosed original non-bg pixels near kept components for crisp line detail
    near_keep = ndimage.binary_dilation(keep, iterations=3)
    final_fg = (keep | (not_bg & near_keep))
    final_fg = ndimage.binary_fill_holes(ndimage.binary_closing(final_fg, iterations=1))
    # Soft anti-aliased alpha (full 255 inside, smooth edge)
    alpha = cv2.GaussianBlur((final_fg * 255).astype(np.uint8), (3, 3), 0.6)
    arr[:, :, 3] = alpha
    out = Image.fromarray(arr, 'RGBA')
    ys, xs = np.where(alpha > 12)
    out = out.crop((max(0, xs.min() - 8), max(0, ys.min() - 8), min(im.width, xs.max() + 8), min(im.height, ys.max() + 8)))
    return out

names = [
    ('logo-1-flat-icon', '1 扁平几何标', '对称深靛粗描边，最利落干净'),
    ('logo-2-3d-vinyl', '2 奶油搪胶 3D 猪', '盲盒珠光体积感，也可当 3D 原型参考'),
    ('logo-3-pixel-grid', '3 紫鼻像素猪', '紫色猪鼻 + 跳动像素块，最有 Grid 巧思'),
    ('logo-4-line-art', '4 极简线条猪', '单线圆润勾边，轻松亲和'),
]
sizes = []
for fn, _, _ in names:
    p = os.path.join(out_dir, fn + '.png')
    cut = clean_white_cut(p)
    cp = os.path.join(out_dir, fn + '-cutout.png')
    cut.save(cp, 'PNG')
    a = np.array(cut)[:, :, 3]
    solid = (a > 240).sum() / max(1, (a > 20).sum())
    sizes.append(f'{fn}: cut={cut.size} solid={solid:.2f}')
print('\n'.join(sizes))

cards = ''
for (fn, title, desc), st in zip(names, sizes):
    p = f'ai-gen/{fn}-cutout.png'
    cards += f'''<div class="card">
      <div class="t"><b>{title}</b></div>
      <div class="stage-light"><img src="{p}"></div>
      <div class="row2">
        <div class="stage-dark"><img src="{p}"></div>
        <div class="small-test"><div class="sbox"><img src="{p}"></div><span>48</span><div class="sbox s32"><img src="{p}"></div><span>32</span></div>
      </div>
      <p class="desc">{desc}</p>
    </div>'''

board = f'''<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><style>
*{{box-sizing:border-box;margin:0;padding:0}}
html,body{{width:1600px;height:1080px;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:repeating-linear-gradient(0deg,#F5F3FC 0,#F5F3FC 1px,#ECE9F8 1px,#ECE9F8 2px);padding:24px 28px;color:#25264A}}
.head{{display:flex;align-items:center;justify-content:space-between;background:#fff;border-radius:16px;padding:14px 22px;margin-bottom:18px;border:1px solid #E4DFF8}}
.head h1{{font-size:23px}}.head p{{font-size:12.5px;color:#6E679B;margin-top:3px}}
.tag{{background:#EEEAFF;color:#6247D6;font-weight:700;font-size:12px;padding:6px 12px;border-radius:10px}}
.grid{{display:grid;grid-template-columns:repeat(4,1fr);grid-template-rows:1fr;gap:18px;height:900px}}
.card{{background:#fff;border:1px solid #E2DDF8;border-radius:16px;padding:16px;display:flex;flex-direction:column;box-shadow:0 10px 22px rgba(70,50,150,0.07)}}
.t{{margin-bottom:12px}}.t b{{font-size:16px}}
.stage-light{{height:360px;border-radius:12px;background:radial-gradient(circle at 50% 45%, #FFFFFF 0%, #F5F3FF 100%);border:1px solid #ECE8FA;display:flex;align-items:center;justify-content:center}}
.stage-light img{{width:320px;height:320px;object-fit:contain}}
.row2{{display:grid;grid-template-columns:1.4fr 1fr;gap:10px;margin-top:12px;height:132px}}
.stage-dark{{border-radius:12px;background:linear-gradient(135deg,#23264E,#383D72);display:flex;align-items:center;justify-content:center}}
.stage-dark img{{height:116px;width:116px;object-fit:contain}}
.small-test{{background:#F7F5FF;border:1px solid #ECE7FC;border-radius:12px;display:flex;align-items:center;justify-content:center;gap:7px;flex-wrap:wrap;padding:6px}}
.small-test span{{font-size:10px;color:#7A72AC}}
.sbox{{width:48px;height:48px;background:linear-gradient(135deg,#B79CFF,#8E72F5);border-radius:12px;display:flex;align-items:center;justify-content:center}}
.sbox img{{width:42px;height:42px;object-fit:contain}}
.sbox.s32{{width:32px;height:32px;border-radius:8px}}.sbox.s32 img{{width:28px;height:28px}}
.desc{{font-size:12.5px;color:#57518A;margin-top:12px;line-height:1.5}}
</style></head><body>
<div class="head"><div><h1>AI 生图模型 Seedream 5.5 直出的白猪头纯图标 Logo（已抠透明底）</h1><p>用 Bohr-123 里的 Doubao-Seedream-5.5 生成高清原图后自动抠图；每款展示浅底、深靛悬浮窗底、紫底 App 图标缩尺效果。纯图标无文字。</p></div><span class="tag">Seedream 5.5 · 可复用原画图标</span></div>
<div class="grid">{cards}</div>
</body></html>'''
bp = os.path.join(out_dir, 'logo-ai-board.html')
open(bp, 'w', encoding='utf-8').write(board)
print('Wrote board html')

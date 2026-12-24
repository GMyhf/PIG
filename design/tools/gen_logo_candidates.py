import os
import io
import sys
from concurrent.futures import ThreadPoolExecutor
from PIL import Image
import numpy as np
import cv2
from scipy import ndimage

sys.path.insert(0, os.path.dirname(__file__))
from bohr_image import generate_image, load_api_key, BASE_URL

# 1. List all 50 gateway model ids to check for 3D generation models
import urllib.request, json
req = urllib.request.Request(f'{BASE_URL}/models', headers={'Authorization': 'Bearer ' + load_api_key()})
with urllib.request.urlopen(req, timeout=25) as r:
    data = json.loads(r.read().decode('utf-8'))
ids = [m.get('id') for m in data.get('data', [])]
print('All gateway models:', ids)
print('3D-ish models:', [i for i in ids if i and any(k in i.lower() for k in ['3d', 'mesh', 'tripo', 'meshy', 'trellis', 'hunyuan3d', 'seed3d'])])

# 2. Convert previous test JPEG-bytes to real PNG and make transparent cutout for reference
out_dir = r'D:\Work\PIG\design\assets\ai-gen'
os.makedirs(out_dir, exist_ok=True)

def ensure_png(path):
    im = Image.open(path).convert('RGBA')
    im.save(path, 'PNG')
    return im

def pure_white_cutout(im, tol=20):
    arr = np.array(im.convert('RGBA'))
    rgb = arr[:, :, :3].copy()
    h, w = rgb.shape[:2]
    sm = cv2.GaussianBlur(rgb, (3, 3), 0.45)
    mask = np.zeros((h + 2, w + 2), np.uint8)
    flags = 4 | cv2.FLOODFILL_MASK_ONLY | (255 << 8)
    for s in ([(x, 0) for x in range(0, w, 2)] + [(x, h - 1) for x in range(0, w, 2)]
              + [(0, y) for y in range(0, h, 2)] + [(w - 1, y) for y in range(0, h, 2)]):
        px = rgb[s[1], s[0]]
        if px[0] > 242 and px[1] > 242 and px[2] > 242 and mask[s[1] + 1, s[0] + 1] == 0:
            cv2.floodFill(sm, mask, s, (0, 0, 0), (tol,) * 3, (tol,) * 3, flags)
    fg = ~(mask[1:-1, 1:-1] > 0)
    lbl, n = ndimage.label(fg)
    if n > 1:
        sizes = ndimage.sum(fg, lbl, range(1, n + 1))
        best = int(np.argmax(sizes)) + 1
        # Keep main connected body plus components touching it
        fg = lbl == best
    fg = ndimage.binary_fill_holes(fg)
    alpha = cv2.GaussianBlur((fg * 255).astype(np.uint8), (3, 3), 0.6)
    arr[:, :, 3] = alpha
    out = Image.fromarray(arr, 'RGBA')
    ys, xs = np.where(alpha > 12)
    out = out.crop((max(0, xs.min() - 8), max(0, ys.min() - 8), min(w, xs.max() + 8), min(h, ys.max() + 8)))
    return out

# Normalize earlier test into cutout as extra reference
test_im = ensure_png(os.path.join(out_dir, 'logo-seedream-test.png'))
pure_white_cutout(test_im).save(os.path.join(out_dir, 'logo-0-pearl-cutout.png'))

PROMPTS = [
    ('logo-1-flat-icon',
     '顶级品牌Logo图标设计，纯图形，绝对没有任何文字字母数字。一只现代极简艺术感的白色小猪头正面图标，饱满圆润的圆形糯米团轮廓，两只小巧圆润的猪耳朵，深靛蓝紫色（#25284E）粗细一致非常流畅干净的外轮廓描边，鼻子是一个简洁的深靛蓝紫色圆角椭圆内有左右对称的两个白色竖向小孔，没有嘴巴没有眉毛没有多余装饰，内耳是极淡的薰衣草紫灰，整体高级、干净、几何秩序感强，像Paul Rand风格的现代吉祥物图标，矢量扁平微质感，居中构图，背景必须是纯白色#FFFFFF，无阴影无投影。'),
    ('logo-2-3d-vinyl',
     '高端潮玩盲盒质感的3D立体小猪头图标Logo，纯图形无任何文字。一颗完美圆润像奶白软陶/珠光搪胶材质的圆胖小猪头，正面朝向观众，两只小圆耳自然垂在两侧，小小的粉橘色椭圆猪鼻配两个深粉小鼻孔，两颗圆亮深紫黑色小眼睛对称分布，淡粉色小腮红，底部和侧面有柔和细腻的淡紫环境反光与顶部柔和高光，高级感收藏玩具质感，造型简洁饱满，居中构图，背景必须是纯白色#FFFFFF，不要地面投影，不要任何文字。'),
    ('logo-3-pixel-grid',
     '艺术化品牌Logo图标，纯图形绝对无文字。一只可爱的圆润白猪头图形与少量紫罗兰色（#8B7CF6）几何像素小方块巧妙结合：猪头主体圆润干净、深靛蓝描边、椭圆形深靛猪鼻两个白孔，在猪头右上角或右下轮廓外侧点缀三四个由大到小的方形像素小色块（像数字像素在轻轻跳动），极简、巧妙、充满现代设计感与数字智能感，矢量平面微立体质感，居中构图，背景为纯白色#FFFFFF，不要文字不要阴影。'),
    ('logo-4-line-art',
     '高级艺术线条Logo图标，纯图形绝对无任何文字。用一笔或少数几根极流畅、圆润饱满的粗线条勾勒出的可爱小猪头正面轮廓，深靛蓝紫色（#25284E）线条，圆头线帽，线条宽度均匀有呼吸感，猪耳朵处优雅的曲线转折，鼻子是一个圆润的椭圆形闭环内两个对称的小竖椭圆孔，造型简约灵动有艺术签名感，无任何填充色块（纯留白），居中构图，背景为纯白色#FFFFFF。'),
]

def gen_one(item):
    fname, prompt = item
    p = os.path.join(out_dir, fname + '.png')
    try:
        msg = generate_image('Doubao-Seedream-5.5', prompt, p, '1024x1024')
        im = ensure_png(p)
        cut = pure_white_cutout(im)
        cp = os.path.join(out_dir, fname + '-cutout.png')
        cut.save(cp, 'PNG')
        return f'{fname}: {msg}; cutout={cut.size}'
    except Exception as e:
        return f'{fname}: FAILED {str(e)[:200]}'

with ThreadPoolExecutor(max_workers=2) as ex:
    for res in ex.map(gen_one, PROMPTS):
        print(res)

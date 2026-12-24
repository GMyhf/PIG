#!/usr/bin/env python3
"""用 Seedream 直接生成一块纯空白深蓝 LED 面罩的完整圆头盔壳（无眼无鼻无腮红），风格与参考图一致。"""
import base64
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter
import numpy as np
import cv2
from scipy import ndimage

sys.path.insert(0, r'D:\Work\PIG\design\tools')
from bohr_image import generate_image

REF = Path(r'D:\Work\PIG\design\assets\pig-sprites\mecha_front.png')
OUT = Path(r'D:\Work\PIG\design\assets\pigbot')
OUT.mkdir(parents=True, exist_ok=True)

ref_uri = 'data:image/png;base64,' + base64.b64encode(REF.read_bytes()).decode('ascii')
raw_p = OUT / 'blank-head-raw.png'

prompt = (
    "参考图里的机械小猪头盔（圆润白色机甲圆头盔壳、深紫色粗描边、两侧圆形紫色耳麦耳机带话筒杆），画【一个完整的圆胖头盔头壳零件】，"
    "风格与参考图完全一致的 Q 版扁平卡通手绘风。\n"
    "【最关键的硬性要求】：头壳正面的深蓝色 LED 面罩是一整块【完全空白的深色显示屏】——里面什么都没有：绝对不要画眼睛、不要画发光弧线、不要画猪鼻子、不要画嘴巴、不要画腮红、不要画任何图标或文字，就是一块纯净光滑的深紫蓝色 #2A2350 空白圆角矩形屏幕！\n"
    "头顶是光滑的圆弧形白色头盔壳（不要画耳朵！耳朵会另外拼装）。下巴圆润闭合完整，纯白 #FFFFFF 纯色背景，无阴影无文字。"
)
print(generate_image('Doubao-Seedream-5.5', prompt, str(raw_p), size='1024x1024', image_refs=[ref_uri]), flush=True)

im = Image.open(raw_p).convert('RGB')
im.save(raw_p, format='PNG')
arr = np.array(im)
H, W = arr.shape[:2]
fg = (arr.min(axis=2) < 244)
fg = ndimage.binary_closing(fg, structure=np.ones((5,5),bool), iterations=1)
fg = ndimage.binary_fill_holes(fg)
lbl, n = ndimage.label(fg)
sizes = ndimage.sum(fg, lbl, range(1, n+1))
m = lbl == (int(np.argmax(sizes)) + 1)
m = ndimage.binary_fill_holes(m)
alpha = cv2.GaussianBlur((m * 255).astype(np.uint8), (3,3), 0.6)
out = Image.fromarray(np.dstack([arr, alpha]), 'RGBA')
ys, xs = np.where(alpha > 20)
out = out.crop((max(0, int(xs.min())-4), max(0, int(ys.min())-4), min(W, int(xs.max())+5), min(H, int(ys.max())+5)))
out.save(OUT / 'head_shell_blank.png', format='PNG')
print('Saved blank visor head shell:', out.size)

# Polish torso_clean tiny faint line remnant with local soft patch
torso = Image.open(OUT / 'torso_clean.png').convert('RGBA')
ta = np.array(torso).astype(np.float32)
th, tw = ta.shape[:2]
ty, tx = np.mgrid[0:th, 0:tw]
# Detect slightly darker greyish line pixels in central white chest area (where bar used to be)
patch_zone = (tx > tw*0.28) & (tx < tw*0.72) & (ty > th*0.24) & (ty < th*0.44)
# Compute smooth local surface color via large Gaussian blur of surrounding torso interior and blend softly inside small oval around center faint line
blurred = cv2.GaussianBlur(ta[:, :, :3], (0, 0), 18)
dist = ((tx - tw*0.5)/(tw*0.16))**2 + ((ty - th*0.34)/(th*0.06))**2
soft = np.clip(1.0 - dist, 0, 1)[:, :, None] ** 0.7
ta[:, :, :3] = ta[:, :, :3]*(1-soft) + blurred*soft
torso_out = Image.fromarray(ta.astype(np.uint8), 'RGBA')
torso_out.save(OUT / 'torso_clean.png', format='PNG')

prev = Image.new('RGBA', (900, 520), (255, 170, 205, 255))
h1 = out.copy(); h1.thumbnail((420, 360))
t1 = torso_out.copy(); t1.thumbnail((380, 380))
prev.alpha_composite(h1, (30, 80))
prev.alpha_composite(t1, (490, 70))
d = ImageDraw.Draw(prev)
d.text((30, 25), f'Blank-visor head shell {out.size}', fill=(30,0,40))
d.text((490, 25), f'Clean torso {torso_out.size}', fill=(30,0,40))
prev.convert('RGB').save(OUT / 'clean-shells-v2-check.png')

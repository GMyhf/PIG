#!/usr/bin/env python3
"""
完全重新生成 PIG 任务机器人分层零件：
唯一参考图 = 用户原图 design/references/ref-pigbot-user.png（不使用任何旧版本零件！）。
单件独立生成于纯白 #FFFFFF 背景 -> 全图连通块抠透明 -> 镜像对称 -> 输出到全新目录 design/assets/pigbot-v2/。
"""
import base64
import json
import sys
from pathlib import Path
from PIL import Image, ImageDraw
import numpy as np
import cv2
from scipy import ndimage

sys.path.insert(0, r'D:\Work\PIG\design\tools')
from bohr_image import generate_image

REF = Path(r'D:\Work\PIG\design\references\ref-pigbot-user.png')
REF_URI = 'data:image/png;base64,' + base64.b64encode(REF.read_bytes()).decode('ascii')

OUT = Path(r'D:\Work\PIG\design\assets\pigbot-v2')
RAW = OUT / 'raw'
CUT = OUT / 'cut'
RAW.mkdir(parents=True, exist_ok=True)
CUT.mkdir(parents=True, exist_ok=True)

STYLE = (
    "画风、配色、描边粗细必须与参考图中的这只 Q 版机械小猪完全一致：圆润白色哑光机身（浅紫灰柔和阴影）、粗深紫色描边、"
    "深紫蓝 #2A2350 LED 面罩、粉色猪元素、圆润 Q 版比例，纯白 #FFFFFF 纯色背景（不要任何渐变背景、不要投影阴影、不要文字、不要标签数字、不要网格线）。"
    "画面中【只画这一个孤立的零件】，居中摆放，完整闭合不被裁切，零件四周留足白色边距。"
)

JOBS = [
    {
        'key': 'head_shell',
        'prompt': (
            "参考这只机械小猪的头部（圆润白色圆头盔壳、两侧圆形紫色耳麦耳机和话筒杆、粗深紫描边），画【一个完整的圆胖头盔头壳零件】。"
            "硬性要求：正面的深蓝色 #2A2350 LED 面罩是一块【完全空白的纯深色显示屏】——绝对不要画眼睛、不要发光弧线、不要猪鼻子、不要腮红、不要嘴巴、不要任何图案图标，"
            "就是一整块光滑纯净的深蓝紫空白面罩！头顶是光滑圆弧白头盔（绝对不要画耳朵，耳朵另装），下巴圆润完整。"
        ) + STYLE,
    },
    {
        'key': 'ear',
        'prompt': (
            "画【一只独立的机械小猪大猪耳零件】（参考角色头顶的大三角形圆耳：白色外耳廓、淡粉色内耳、粗深紫色描边），"
            "正面直立，底边（耳根）自然平整完整闭合，耳尖圆润不尖刺，只画这一只耳朵零件，纯白背景。"
        ) + STYLE,
    },
    {
        'key': 'torso',
        'prompt': (
            "画【一个完整的机械小猪圆胖身体躯干零件】：参考角色的圆滚滚白色蛋形/梨形圆润机身（带柔和的淡紫白渐变立体感、深紫色粗描边，身体圆润饱满），"
            "注意：它是一个完整闭合的独立蛋形身体零件，没有头、没有耳朵、没有手臂、没有腿；"
            "胸口位置也是干净的白色机身（不要画胸口蓝色灯条，胸灯另外叠加）。只画这一个蛋形身体，纯白背景。"
        ) + STYLE,
    },
    {
        'key': 'arm',
        'prompt': (
            "画【一条独立的机械小猪短圆小手臂零件】：参考角色身体两侧的短小圆润手臂（短粗白紫色圆润小胶囊臂，粗深紫色描边，不带手指，末端是圆润小圆接头），"
            "保持短粗 Q 版比例（长度约为身体高度的三分之一左右，绝对不要画成细长手臂！），竖直微斜摆放，顶端圆润底端圆润完整闭合，只画这一条小短臂，纯白背景。"
        ) + STYLE,
    },
    {
        'key': 'foot',
        'prompt': (
            "画【一只独立的机械小猪小圆脚掌零件】：参考角色底部的白色圆润小靴子脚掌（白色圆润鞋面、浅粉色圆鞋底边、粗深紫色描边，小巧圆润的椭圆包子形小短靴），"
            "短而圆润 Q 版（不要高筒靴，就是贴在身体下方的小圆脚垫靴），正面略微向外，完整闭合，只画这一只小圆脚，纯白背景。"
        ) + STYLE,
    },
    {
        'key': 'tail',
        'prompt': (
            "画【一根独立的机械小猪粉色螺旋卷尾巴零件】：参考角色身体一侧的粉色卷卷弹簧螺旋尾巴（嫩粉色 #F7A8D8 圆润卷圈、细深紫色或粉紫描边，带一小段连接根部），"
            "完整闭合，只画这一根尾巴，纯白背景。"
        ) + STYLE,
    },
    {
        'key': 'snout',
        'prompt': (
            "画【一个独立的粉色圆椭圆小猪鼻子零件】：参考角色面罩正中的可爱粉色椭圆猪鼻子（柔润粉色 #F7A8D8 椭圆，上面有两个深粉色小椭圆鼻孔，柔和粉色立体感，细描边），"
            "正面正中，完整闭合，只画这一个猪鼻子零件，纯白背景。"
        ) + STYLE,
    },
]

HAND_SHEET_PROMPT = (
    "参考角色的小手配色与画风（白色圆润小手套、粗深紫色描边、粉色小肉垫点缀），画一排【5 个互相完全分开、互不重叠的独立小手零件】，"
    "从左到右整齐等距排列在纯白色 #FFFFFF 背景上，每个小手之间留有至少 80 像素的宽阔纯白间距（5 个手大小一致、互不接触、每个形状完整闭合）：\n"
    "第1个：圆拳小手（relax，自然握起的小圆拳头，圆润白色圆形带小弧指缝线与粉色肉垫）。\n"
    "第2个：张开小手（open，圆润张开的小手掌，能看见 4 根圆润小手指和张开的掌心）。\n"
    "第3个：抓握手（grip，做成 C 形弯曲抓握姿态的小手，中间留出可抓东西的圆孔）。\n"
    "第4个：指向小手（point，圆润小拳头伸出一根圆润食指指向左边/上方，其余手指握起）。\n"
    "第5个：托爱心小手（heart，一只摊开的小圆手捧着一颗粉红色的小爱心 #F7A8D8）。\n"
    "严格一排 5 个、大小均匀、纯白背景、不要文字数字标签、不要阴影。"
)


def cut_single_on_white(raw_file: Path, min_area_ratio=0.02):
    im = Image.open(raw_file).convert('RGB')
    arr = np.array(im)
    H, W = arr.shape[:2]
    fg = (arr.min(axis=2) < 246)
    fg = ndimage.binary_closing(fg, structure=np.ones((5, 5), bool), iterations=1)
    fg = ndimage.binary_fill_holes(fg)
    lbl, n = ndimage.label(fg)
    sizes = ndimage.sum(fg, lbl, range(1, n + 1)) if n else np.array([])
    if n == 0:
        raise RuntimeError(f'No foreground found in {raw_file}')
    best_id = int(np.argmax(sizes)) + 1
    m = lbl == best_id
    m = ndimage.binary_fill_holes(m)
    alpha = cv2.GaussianBlur((m * 255).astype(np.uint8), (3, 3), 0.6)
    out = Image.fromarray(np.dstack([arr, alpha]), 'RGBA')
    ys, xs = np.where(alpha > 20)
    out = out.crop((max(0, int(xs.min()) - 4), max(0, int(ys.min()) - 4), min(W, int(xs.max()) + 5), min(H, int(ys.max()) + 5)))
    return out


summary = {}
# 1) Seven single-part jobs (skip if already cleanly generated to allow resume)
for job in JOBS:
    key = job['key']
    cut_p = CUT / f'{key}.png'
    if cut_p.exists():
        im = Image.open(cut_p)
        summary[key] = list(im.size)
        print(f'[skip existing] {key}: {im.size}', flush=True)
        continue
    raw_p = RAW / f'{key}-raw.png'
    print(f'Generating {key} ...', flush=True)
    res = generate_image('Doubao-Seedream-5.5', job['prompt'], str(raw_p), size='1024x1024', image_refs=[REF_URI])
    out = cut_single_on_white(raw_p)
    out.save(cut_p, format='PNG')
    summary[key] = list(out.size)
    print(f'  -> {key} cut size {out.size} ({res[:60]})', flush=True)

# 2) Five hand variants in one spaced row -> connected components split by x!
hands_p = CUT / 'hands_sheet.json'
hand_files = [CUT / f'hand_{k}.png' for k in ('relax', 'open', 'grip', 'point', 'heart')]
if not all(f.exists() for f in hand_files):
    raw_h = RAW / 'hands5-raw.png'
    print('Generating 5 hand variants sheet ...', flush=True)
    res = generate_image('Doubao-Seedream-5.5', HAND_SHEET_PROMPT, str(raw_h), size='2048x1024', image_refs=[REF_URI])
    im = Image.open(raw_h).convert('RGB')
    im.save(raw_h, format='PNG')
    arr = np.array(im)
    fg = (arr.min(axis=2) < 246)
    fg = ndimage.binary_closing(fg, structure=np.ones((5, 5), bool), iterations=1)
    fg = ndimage.binary_fill_holes(fg)
    lbl, n = ndimage.label(fg)
    blobs = []
    for i in range(1, n + 1):
        m = (lbl == i)
        area = int(m.sum())
        if area >= 3000:
            ys, xs = np.where(m)
            blobs.append({'area': area, 'cx': float(xs.mean()), 'mask': m, 'bbox': (int(xs.min()), int(ys.min()), int(xs.max())+1, int(ys.max())+1)})
    blobs.sort(key=lambda b: -b['area'])
    blobs = blobs[:5]
    assert len(blobs) == 5, f'Expected 5 hand blobs, got {len(blobs)}'
    blobs.sort(key=lambda b: b['cx'])
    for hname, b in zip(('relax', 'open', 'grip', 'point', 'heart'), blobs):
        alpha = cv2.GaussianBlur((b['mask'] * 255).astype(np.uint8), (3, 3), 0.6)
        out = Image.fromarray(np.dstack([arr, alpha]), 'RGBA')
        x0, y0, x1, y1 = b['bbox']
        out = out.crop((max(0, x0-4), max(0, y0-4), min(arr.shape[1], x1+4), min(arr.shape[0], y1+4)))
        out.save(CUT / f'hand_{hname}.png', format='PNG')
        print(f'  hand_{hname}: {out.size}', flush=True)

# Build preview contact sheet on pink bg to inspect ALL clean new parts
prev = Image.new('RGBA', (1200, 950), (246, 180, 212, 255))
d = ImageDraw.Draw(prev)
items_show = [('head_shell', 0, 0), ('ear', 1, 0), ('torso', 2, 0), ('arm', 0, 1), ('foot', 1, 1), ('tail', 2, 1), ('snout', 0, 2)]
for key, gx, gy in items_show:
    im = Image.open(CUT / f'{key}.png').convert('RGBA')
    im.thumbnail((330, 270), Image.Resampling.LANCZOS)
    prev.alpha_composite(im, (gx*400 + (400-im.width)//2, gy*310 + 30 + (260-im.height)//2))
    d.text((gx*400 + 14, gy*310 + 8), f'{key} {im.size}', fill=(25, 5, 40))

for i, hname in enumerate(('relax', 'open', 'grip', 'point', 'heart')):
    im = Image.open(CUT / f'hand_{hname}.png').convert('RGBA')
    im.thumbnail((200, 170), Image.Resampling.LANCZOS)
    prev.alpha_composite(im, (i*240 + (240-im.width)//2, 650))
    d.text((i*240 + 12, 636), f'hand_{hname}', fill=(25, 5, 40))

prev.convert('RGB').save(OUT / 'new-parts-overview.png')
(OUT / 'parts-sizes.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
print('ALL V2 AI PARTS READY:', summary, flush=True)

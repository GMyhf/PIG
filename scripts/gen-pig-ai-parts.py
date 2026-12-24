#!/usr/bin/env python3
"""
用 Bohr Seedream 图生图生成完整闭合的机械小猪部件素材图（3x3 纯白底），并用漫水抠图提取为独立透明 PNG。
"""
import base64
import json
import sys
from pathlib import Path
from PIL import Image, ImageDraw
import io

sys.path.insert(0, r'D:\Work\PIG\design\tools')
from bohr_image import generate_image
from extract_pig_sprites import flood_cut, clean_single_component

REF = r'D:\Work\PIG\design\assets\pig-sprites\mecha_front.png'
OUT_DIR = Path(r'D:\Work\PIG\design\assets\pig-parts-ai')
OUT_DIR.mkdir(parents=True, exist_ok=True)
RAW_PNG = OUT_DIR / 'raw-parts-sheet.png'

b64 = base64.b64encode(Path(REF).read_bytes()).decode('ascii')
ref_uri = f'data:image/png;base64,{b64}'

prompt = (
    "请参考这张图里的机械小猪IP形象（白色圆润机甲身体、深紫色描边、粉色内耳、耳机耳麦、深蓝黑色发光面罩与笑眼、粉色圆猪鼻、胸口浅蓝色发光横条、卷卷螺旋尾巴），"
    "绘制一张【角色拆解零件设定图（character parts sheet）】。\n"
    "【最严格要求】：不要把角色画成完整的一只猪！要把角色拆成 9 个互相独立、形状完整闭合的零件，按 3x3 九宫格排列在纯白色 #FFFFFF 背景上，"
    "每个格子正中只放一个零件，零件与零件之间留有充足宽阔的纯白空隙（至少 60 像素），绝对不能互相接触或重叠！\n"
    "九个格子从左到右、从上到下依次严格放置：\n"
    "1（左上）：完整的猪头正面（圆胖白色头盔脸、深蓝面罩与蓝色笑眼、粉色猪鼻子、左右圆形紫色耳麦耳机；注意头顶是光滑圆弧形，绝对不要画耳朵！耳朵拆到第2、3格）。\n"
    "2（上中）：一只完整的左耳朵（独立的三角形可爱猫耳形猪耳朵，白色外耳廓、粉色内耳、深紫色描边，底边平直完整闭合，正面直立）。\n"
    "3（右上）：一只完整的右耳朵（与左耳镜像对称的独立完整三角形耳朵，底边平直完整闭合）。\n"
    "4（中左）：一个完整的圆胖身体躯干（蛋形圆润白色机甲身体，中间有浅蓝色发光横条，深紫色描边；注意它是一个完整闭合的独立圆蛋形身体，没有头、没有手臂、没有腿、没有尾巴！）。\n"
    "5（正中）：一条完整的机械小猪胳膊（圆润饱满的胶囊形小手臂，白色带紫色机甲分块线条和深紫色描边，从肩膀圆润根部到手部末端完全闭合完整，竖直微向外撇）。\n"
    "6（中右）：另一条完整对称的机械小猪胳膊（与第5格镜像对称、同样完整闭合不残缺）。\n"
    "7（左下）：一条完整的机械小猪腿和脚（圆胖短小的机甲小腿连靴子脚，白色带深紫描边和紫色鞋底，从圆润大腿根部到鞋底末端完整闭合，不要只有半截！）。\n"
    "8（下中）：另一条完整对称的机械小猪腿和脚（与第7格镜像对称、完整闭合到鞋底）。\n"
    "9（右下）：一根完整的粉色螺旋卷卷小猪尾巴（可爱的卷曲弹簧状尾巴，带短连接根部，完整闭合，深紫描边）。\n"
    "【画风要求】：Q版扁平卡通手绘质感，柔和紫色描边与粉紫阴影，与原图完全一致的画风与色彩饱和度；所有零件边缘清晰锐利、形状完整闭合；"
    "纯白 #FFFFFF 纯色背景（绝对不要任何背景渐变、不要投影阴影、不要文字、不要数字标签、不要网格线或边框线）。"
)

raw_out = str(OUT_DIR / 'raw-sheet-bytes.png')
res = None
for mdl in ('Doubao-Seedream-5.5', 'Doubao-Seedream-5.0-Pro', 'Doubao-Seedream-5.0-Lite'):
    try:
        print('Generating AI complete parts sheet via', mdl, flush=True)
        res = generate_image(mdl, prompt, raw_out, size='2048x2048', image_refs=[ref_uri])
        print('Generation result:', res, flush=True)
        break
    except Exception as e:
        print('Model', mdl, 'failed:', str(e)[:240], flush=True)
if res is None:
    raise RuntimeError('All Seedream models failed')

im = Image.open(raw_out).convert('RGB')
im.save(str(RAW_PNG), format='PNG')  # Save true PNG format
print('Sheet size:', im.size, flush=True)

W, H = im.size
cw, ch = W // 3, H // 3
names = [
    ('head', 0, 0), ('ear_l', 1, 0), ('ear_r', 2, 0),
    ('body', 0, 1), ('arm_l', 1, 1), ('arm_r', 2, 1),
    ('leg_l', 0, 2), ('leg_r', 1, 2), ('tail', 2, 2),
]
cut_dir = OUT_DIR / 'cut_parts'
cut_dir.mkdir(parents=True, exist_ok=True)

preview = Image.new('RGB', (350 * 3, 350 * 3), (255, 195, 220))  # pink bg exposes cut quality
for name, cx, cy in names:
    # Add inner margin (2% of cell) to avoid touching cell boundary while keeping plenty of room
    pad_x, pad_y = int(cw * 0.015), int(ch * 0.015)
    cell = im.crop((cx * cw + pad_x, cy * ch + pad_y, (cx + 1) * cw - pad_x, (cy + 1) * ch - pad_y))
    cut = flood_cut(cell, tol=12, min_area=200)
    cut = clean_single_component(cut)  # keep only the main solid part component (removes tiny stray dots/labels)
    out_p = cut_dir / f'{name}.png'
    cut.save(out_p, format='PNG')
    th = cut.copy()
    th.thumbnail((300, 300), Image.Resampling.LANCZOS)
    bx = cx * 350 + (350 - th.width) // 2
    by = cy * 350 + (350 - th.height) // 2
    preview.paste(th, (bx, by), th)
    ImageDraw.Draw(preview).text((cx * 350 + 12, cy * 350 + 12), f'{name} {cut.size}', fill=(20, 0, 40))

preview.save(str(OUT_DIR / 'ai-parts-cut-preview.png'), format='PNG')
print('Saved 9 cut parts and preview to', str(cut_dir), flush=True)

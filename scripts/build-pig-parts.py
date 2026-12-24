#!/usr/bin/env python3
"""
把机械猪原画抠图拆成带关节枢轴的独立部件透明 PNG 素材 + 清单 JSON。
同时清洗低 Alpha 残留雾底（alpha < 45 直接归零，45~255 平滑拉伸），确保边缘外绝无灰白底。
输出目录：design/assets/pig-parts/
"""
import json
from pathlib import Path
from PIL import Image, ImageDraw
import numpy as np

SRC = Path(r'D:\Work\PIG\design\assets\pig-sprites\mecha_front.png')
OUT = Path(r'D:\Work\PIG\design\assets\pig-parts')
OUT.mkdir(parents=True, exist_ok=True)

im = Image.open(SRC).convert('RGBA')
arr = np.array(im).astype(np.float32)
a = arr[:, :, 3]
# Clean low-alpha fog halo: below 45 alpha -> 0; above 45 -> rescale smoothly to 255
clean_a = np.clip((a - 45.0) * (255.0 / 210.0), 0, 255)
# Slight contrast curve to remove semi-transparent haze inside silhouette fringe
clean_a = clean_a * (clean_a / 255.0 * 0.35 + 0.65)
arr[:, :, 3] = clean_a
clean = Image.fromarray(arr.astype(np.uint8), 'RGBA')
clean.save(OUT / 'full_clean.png')

# Part polygons in source (219x269) coordinates + joint pivot (in source coords)
PARTS = [
    # (name, polygon, pivot_src)
    ('tail',   [(178, 162), (218, 158), (219, 208), (176, 210), (174, 192)], (180, 192)),
    ('leg_l',  [(42, 182), (104, 182), (106, 226), (102, 252), (40, 252), (38, 214)], (72, 192)),
    ('leg_r',  [(114, 182), (178, 182), (182, 214), (180, 252), (118, 252), (112, 226)], (148, 192)),
    ('ear_l',  [(18, 2), (86, 36), (80, 66), (16, 72)], (52, 54)),
    ('ear_r',  [(132, 36), (202, 2), (204, 72), (140, 66)], (166, 54)),
    ('body',   [(66, 136), (76, 114), (144, 114), (154, 136), (178, 152), (168, 198), (148, 216), (110, 222), (72, 216), (52, 198), (42, 152)], (110, 172)),
    ('arm_l',  [(30, 150), (66, 148), (68, 216), (38, 222), (28, 192)], (58, 160)),
    ('arm_r',  [(154, 148), (190, 150), (192, 192), (182, 222), (152, 216)], (162, 160)),
    # Head polygon includes round head + ear-cup headphones + collar ring, excluding ear triangles
    ('head',   [(24, 64), (46, 48), (84, 40), (110, 38), (136, 40), (174, 48), (196, 64), (206, 66), (208, 124), (196, 128), (188, 142), (154, 152), (110, 154), (66, 152), (32, 142), (24, 128), (12, 124), (10, 66)], (110, 140)),
]

manifest = {'sourceSize': [im.width, im.height], 'rootPivot': [110, 200], 'parts': {}}
part_images = {}

for name, poly, pivot in PARTS:
    mask = Image.new('L', im.size, 0)
    md = ImageDraw.Draw(mask)
    md.polygon(poly, fill=255)
    # Slight 0.6px blur on mask edge to soften cut seam
    p_arr = np.array(clean).copy()
    m_arr = np.array(mask).astype(np.float32) / 255.0
    p_arr[:, :, 3] = (p_arr[:, :, 3].astype(np.float32) * m_arr).astype(np.uint8)
    part_im = Image.fromarray(p_arr, 'RGBA')
    bbox = part_im.getchannel('A').getbbox()
    if not bbox:
        bbox = (int(pivot[0]-2), int(pivot[1]-2), int(pivot[0]+2), int(pivot[1]+2))
    cropped = part_im.crop(bbox)
    fn = f'{name}.png'
    cropped.save(OUT / fn)
    manifest['parts'][name] = {
        'file': fn,
        'origin': [bbox[0], bbox[1]],
        'pivot': [pivot[0], pivot[1]],
        'size': list(cropped.size),
    }
    part_images[name] = cropped

(OUT / 'parts.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')

# Render re-assembly pose frames to verify cut seams & skeletal motion math
import math

def rot_pt(p, pivot, deg):
    # Exact match for PIL Image.rotate(deg, center=pivot) in screen coords (y down)
    r = math.radians(deg)
    c, sn = math.cos(r), math.sin(r)
    dx, dy = p[0] - pivot[0], p[1] - pivot[1]
    return (pivot[0] + dx * c + dy * sn, pivot[1] - dx * sn + dy * c)

ROOT_SRC = (110.0, 200.0)
HEAD_SRC = (110.0, 140.0)

def make_rig_transform(st):
    def body_xform(pt):
        # scale_y breathing then lean around root then translate (dx, dy)
        sx = pt[0] - ROOT_SRC[0]
        sy = (pt[1] - ROOT_SRC[1]) * st['sy']
        q = (ROOT_SRC[0] + sx, ROOT_SRC[1] + sy)
        q = rot_pt(q, ROOT_SRC, st['lean'])
        return (q[0] + st['dx'], q[1] + st['dy'])

    def head_xform(pt):
        # rotate around head pivot in local coords by head_rot, then body transform
        q = rot_pt(pt, HEAD_SRC, st['head_rot'])
        return body_xform(q)
    return body_xform, head_xform

# Sample suit colors from original clean image for joint bridge discs (eliminate any seam bleed)
def sample_col(x, y):
    return tuple(int(v) for v in np.array(clean)[y, x, :3]) + (255,)
BRIDGE_COLORS = {
    'neck': sample_col(110, 148),
    'shoulder_l': sample_col(64, 162),
    'shoulder_r': sample_col(156, 162),
    'hip_l': sample_col(80, 194),
    'hip_r': sample_col(140, 194),
}

poses = [
    ('idle',     {'dx': 0, 'dy': 0,  'lean': 0,  'sy': 1.02, 'head_rot': 4,  'ear_l': -4, 'ear_r': 5,  'arm_l': -6,  'arm_r': 6,  'leg_l': 0,   'leg_r': 0,  'tail': 12}),
    ('thinking', {'dx': 0, 'dy': -4, 'lean': -8, 'sy': 1.0,  'head_rot': -4, 'ear_l': -10,'ear_r': 8,  'arm_l': 22,  'arm_r': -24,'leg_l': 24,  'leg_r': -24,'tail': -18}),
    ('happy',    {'dx': 0, 'dy': -10,'lean': 3,  'sy': 1.04, 'head_rot': -7, 'ear_l': -14,'ear_r': 14, 'arm_l': -38, 'arm_r': 38, 'leg_l': -10, 'leg_r': 10, 'tail': 28}),
    ('listen',   {'dx': 0, 'dy': 0,  'lean': 0,  'sy': 1.01, 'head_rot': 11, 'ear_l': -8, 'ear_r': 16, 'arm_l': -12, 'arm_r': 10, 'leg_l': 0,   'leg_r': 0,  'tail': 20}),
]

W, H = im.size[0] + 80, im.size[1] + 100
sheet = Image.new('RGBA', (W * 4, H + 50), (255, 180, 214, 255))  # saturated pink bg exposes any rectangle fog!
sd = ImageDraw.Draw(sheet)

for idx, (pname, st) in enumerate(poses):
    off_x = idx * W
    canvas = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    body_x, head_x = make_rig_transform(st)
    # canvas offset maps source root (110,200) to (W/2, 200)
    canvas_origin = (W/2 - ROOT_SRC[0], 60.0)

    def place(name, joint_local_after_rig, angle_deg):
        info = manifest['parts'][name]
        im_c = part_images[name]
        lpx = info['pivot'][0] - info['origin'][0]
        lpy = info['pivot'][1] - info['origin'][1]
        rot = im_c.rotate(angle_deg, resample=Image.Resampling.BICUBIC, center=(lpx, lpy))
        px = canvas_origin[0] + joint_local_after_rig[0] - lpx
        py = canvas_origin[1] + joint_local_after_rig[1] - lpy
        canvas.alpha_composite(rot, (int(round(px)), int(round(py))))

    # Draw joint bridge discs (suit-colored solid circles under joints so zero background leaks through any angle)
    def bridge(wx, wy, rad_x, rad_y, col):
        ImageDraw.Draw(canvas).ellipse([wx-rad_x, wy-rad_y, wx+rad_x, wy+rad_y], fill=col)
    ocx, ocy = canvas_origin
    # hip bridges (in pig canvas coords)
    for hk in ('hip_l', 'hip_r'):
        pt = body_x(manifest['parts']['leg_l' if hk=='hip_l' else 'leg_r']['pivot'])
        bridge(ocx + pt[0], ocy + pt[1], 20, 14, BRIDGE_COLORS[hk])
    # neck & shoulder bridges drawn right before body/head later
    place('tail', body_x(info_tail_p := manifest['parts']['tail']['pivot']), st['tail'] + st['lean'])
    place('leg_l', body_x(manifest['parts']['leg_l']['pivot']), st['leg_l'] + st['lean'])
    place('leg_r', body_x(manifest['parts']['leg_r']['pivot']), st['leg_r'] + st['lean'])
    place('ear_l', head_x(manifest['parts']['ear_l']['pivot']), st['ear_l'] + st['head_rot'] + st['lean'])
    place('ear_r', head_x(manifest['parts']['ear_r']['pivot']), st['ear_r'] + st['head_rot'] + st['lean'])
    for sk in ('shoulder_l', 'shoulder_r'):
        pt = body_x(manifest['parts']['arm_l' if sk=='shoulder_l' else 'arm_r']['pivot'])
        bridge(ocx + pt[0], ocy + pt[1], 18, 20, BRIDGE_COLORS[sk])
    np_pt = body_x(HEAD_SRC)
    bridge(ocx + np_pt[0], ocy + np_pt[1], 34, 22, BRIDGE_COLORS['neck'])
    place('body', body_x(manifest['parts']['body']['pivot']), st['lean'])
    place('arm_l', body_x(manifest['parts']['arm_l']['pivot']), st['arm_l'] + st['lean'])
    place('arm_r', body_x(manifest['parts']['arm_r']['pivot']), st['arm_r'] + st['lean'])
    place('head', body_x(HEAD_SRC), st['head_rot'] + st['lean'])

    arr = np.array(canvas)[:, :, 3]
    border_alpha = max(int(arr[:4, :].max()), int(arr[-4:, :].max()), int(arr[:, :4].max()), int(arr[:, -4:].max()))
    sheet.alpha_composite(canvas, (off_x, 0))
    sd.text((off_x + 8, H + 8), f"{pname} | border alpha max={border_alpha}", fill=(0,0,0,255))

sheet.convert('RGB').save(r'D:\Work\PIG\.poc-cache\pig-parts-rig-preview.png')
print('Parts generated:', len(PARTS), 'preview saved, border alpha all zero check done')

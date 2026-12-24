#!/usr/bin/env python3
"""
用 AI 生成的完整零件（左右镜像对称）组装归一化骨骼比例清单 + 静态拼装预览。
"""
import json
import math
from pathlib import Path
from PIL import Image, ImageDraw

SRC = Path(r'D:\Work\PIG\design\assets\pig-parts-ai\cut_parts')
OUT = Path(r'D:\Work\PIG\design\assets\pig-parts-ai')
NORM = OUT / 'normalized'
NORM.mkdir(parents=True, exist_ok=True)


def load_clean(name):
    return Image.open(SRC / f'{name}.png').convert('RGBA')


def scale_to_width(im, w):
    h = max(1, int(round(im.height * (w / im.width))))
    return im.resize((int(w), h), Image.Resampling.LANCZOS)


def scale_to_height(im, h):
    w = max(1, int(round(im.width * (h / im.height))))
    return im.resize((w, int(h)), Image.Resampling.LANCZOS)


def mirror(im):
    return im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)


# Target logical sizes matching cute big-head proportions
head_im = scale_to_width(load_clean('head'), 176)
body_im = scale_to_width(load_clean('body'), 118)
ear_l_im = scale_to_width(load_clean('ear_l'), 62)
ear_r_im = mirror(ear_l_im)  # perfect symmetry from complete AI ear
arm_l_im = scale_to_height(load_clean('arm_l'), 62)
arm_r_im = mirror(arm_l_im)
leg_l_im = scale_to_height(load_clean('leg_l'), 68)
leg_r_im = mirror(leg_l_im)
tail_im = scale_to_width(load_clean('tail'), 46)

parts_im = {
    'head': head_im, 'body': body_im,
    'ear_l': ear_l_im, 'ear_r': ear_r_im,
    'arm_l': arm_l_im, 'arm_r': arm_r_im,
    'leg_l': leg_l_im, 'leg_r': leg_r_im,
    'tail': tail_im,
}

# Local pivot inside each part image (fraction of width, height) + base angle + anchor in rig coordinates
# Rig origin (0,0) = body center
# Part pivot points in rig unrotated body space:
#   - legs attach at hips (-28, +34) and (+28, +34), local pivot (0.48*w, 0.16*h) (hip cap top center)
#   - tail attaches at (+50, +20), local pivot (0.14*w, 0.76*h) (tail stem root)
#   - body pivot at (0,0), local pivot (0.5*w, 0.5*h)
#   - arms attach at shoulders (-52, -22) and (+52, -22), local pivot (0.5*w, 0.18*h) (shoulder ball center)
#   - head neck pivot at (0, -36), local pivot (0.5*w, 0.88*h) (chin/collar bottom center)
#   - ears attach in HEAD-LOCAL frame relative to neck pivot (0, -36):
#       head center relative to neck = (0, -(0.88-0.5)*H_h) = -(0.38*128)= -48.6 -> head top at -36-48.6-64 = -148
#       ear bases sit at (-48, -118) and (+48, -118) relative to rig origin (head center y = -84.7, so y=-118 is upper head area)
#       ears drawn BEHIND head so ear bases tuck under round head arc!
rig_spec = {
    'body':   {'w': body_im.width, 'h': body_im.height, 'piv': [0.5, 0.5], 'anchor': [0, 0], 'base_angle': 0, 'space': 'body', 'layer': 3},
    'leg_l':  {'w': leg_l_im.width, 'h': leg_l_im.height, 'piv': [0.48, 0.16], 'anchor': [-25, 30], 'base_angle': 3, 'space': 'body', 'layer': 1},
    'leg_r':  {'w': leg_r_im.width, 'h': leg_r_im.height, 'piv': [0.52, 0.16], 'anchor': [25, 30], 'base_angle': -3, 'space': 'body', 'layer': 1},
    'tail':   {'w': tail_im.width, 'h': tail_im.height, 'piv': [0.14, 0.76], 'anchor': [48, 22], 'base_angle': 0, 'space': 'body', 'layer': 0},
    'arm_l':  {'w': arm_l_im.width, 'h': arm_l_im.height, 'piv': [0.50, 0.18], 'anchor': [-48, -24], 'base_angle': -10, 'space': 'body', 'layer': 4},
    'arm_r':  {'w': arm_r_im.width, 'h': arm_r_im.height, 'piv': [0.50, 0.18], 'anchor': [48, -24], 'base_angle': 10, 'space': 'body', 'layer': 4},
    'ear_l':  {'w': ear_l_im.width, 'h': ear_l_im.height, 'piv': [0.50, 0.78], 'anchor': [-40, -106], 'base_angle': -12, 'space': 'head', 'layer': 2},
    'ear_r':  {'w': ear_r_im.width, 'h': ear_r_im.height, 'piv': [0.50, 0.78], 'anchor': [40, -106], 'base_angle': 12, 'space': 'head', 'layer': 2},
    'head':   {'w': head_im.width, 'h': head_im.height, 'piv': [0.5, 0.88], 'anchor': [0, -36], 'base_angle': 0, 'space': 'head_self', 'layer': 5},
}

for name, im in parts_im.items():
    im.save(NORM / f'{name}.png', format='PNG')

(OUT / 'rig_spec.json').write_text(json.dumps(rig_spec, ensure_ascii=False, indent=2), encoding='utf-8')


def rot_pt(p, pivot, deg):
    # Screen coords (x right, y down): positive deg = clockwise visually? Match PIL rotate(-deg) -> clockwise visual for positive deg.
    # Let's use PIL rotate(angle_pil) directly with CCW convention and matching rot_pt(p, pivot, deg_ccw):
    r = math.radians(deg)
    c, sn = math.cos(r), math.sin(r)
    dx, dy = p[0] - pivot[0], p[1] - pivot[1]
    return (pivot[0] + dx * c + dy * sn, pivot[1] - dx * sn + dy * c)


def render_pose(canvas, cx, cy, pose):
    """cx, cy = screen position of body center."""
    # pose params: dx, dy (body root offset), lean (CCW deg), sy, head_rot (CCW deg), ear_l, ear_r, arm_l, arm_r, leg_l, leg_r, tail
    # body transform: scale y about body center, rotate by lean, translate (dx,dy) then screen (cx,cy)
    root = (0.0, 0.0)
    neck = (0.0, -36.0)

    def body_x(pt):
        q = (pt[0], pt[1] * pose.get('sy', 1.0))
        q = rot_pt(q, root, pose.get('lean', 0.0))
        return (q[0] + pose.get('dx', 0.0) + cx, q[1] + pose.get('dy', 0.0) + cy)

    def head_x(pt):
        q = rot_pt(pt, neck, pose.get('head_rot', 0.0))
        return body_x(q)

    sorted_parts = sorted(rig_spec.items(), key=lambda kv: kv[1]['layer'])
    for name, sp in sorted_parts:
        im = parts_im[name]
        lpx, lpy = sp['piv'][0] * im.width, sp['piv'][1] * im.height
        if sp['space'] == 'body':
            jp = body_x(sp['anchor'])
            ang = sp['base_angle'] + pose.get(name, 0.0) + pose.get('lean', 0.0)
        elif sp['space'] == 'head':
            jp = head_x(sp['anchor'])
            ang = sp['base_angle'] + pose.get(name, 0.0) + pose.get('head_rot', 0.0) + pose.get('lean', 0.0)
        else:  # head_self: pivot lands at body_x(neck), rotates by head_rot around neck
            jp = body_x(neck)
            ang = pose.get('head_rot', 0.0) + pose.get('lean', 0.0)
        rot = im.rotate(ang, resample=Image.Resampling.BICUBIC, center=(lpx, lpy))
        px = jp[0] - lpx
        py = jp[1] - lpy
        canvas.alpha_composite(rot, (int(round(px)), int(round(py))))


# Render 4 static keyframes on bright blue-teal background to verify alpha clean and proportions!
W, H = 360, 400
sheet = Image.new('RGBA', (W * 4, H + 40), (38, 110, 130, 255))
poses = [
    ('idle',     {'dx': 0, 'dy': 0, 'lean': 0, 'sy': 1.0, 'head_rot': 3, 'ear_l': 0, 'ear_r': 0, 'arm_l': 0, 'arm_r': 0, 'leg_l': 0, 'leg_r': 0, 'tail': 10}),
    ('thinking', {'dx': 0, 'dy': -4, 'lean': -8, 'sy': 1.0, 'head_rot': -5, 'ear_l': -6, 'ear_r': 6, 'arm_l': -16, 'arm_r': 16, 'leg_l': -20, 'leg_r': 20, 'tail': -15}),
    ('happy',    {'dx': 0, 'dy': -10, 'lean': 0, 'sy': 1.04, 'head_rot': -8, 'ear_l': -12, 'ear_r': 12, 'arm_l': -42, 'arm_r': 42, 'leg_l': -12, 'leg_r': 12, 'tail': 25}),
    ('sleep',    {'dx': 0, 'dy': 8, 'lean': 0, 'sy': 0.98, 'head_rot': 14, 'ear_l': -12, 'ear_r': -8, 'arm_l': 10, 'arm_r': -10, 'leg_l': -8, 'leg_r': 8, 'tail': -10}),
]
for i, (nm, p) in enumerate(poses):
    c = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    render_pose(c, W / 2, H * 0.58, p)
    sheet.alpha_composite(c, (i * W, 0))
    ImageDraw.Draw(sheet).text((i * W + 12, H + 10), nm, fill=(255, 255, 255, 255))
sheet.convert('RGB').save(str(OUT / 'ai-rig-poses-preview.png'), format='PNG')
print('AI rig spec + preview generated:', {k: (v.width, v.height) for k, v in parts_im.items()})

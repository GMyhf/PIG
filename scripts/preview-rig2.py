#!/usr/bin/env python3
"""独立干净的 rig2 二级关节骨骼拼装函数与静态预览（也供桌面运行时直接 import 复用同一套 FK 数学！）。"""
import json
import math
from pathlib import Path
from PIL import Image, ImageDraw

RIG_DIR = Path(r'D:\Work\PIG\design\assets\pig-parts-ai\rig2')


def rot_pt(p, pivot, deg_ccw):
    """与 PIL Image.rotate(deg_ccw, center=pivot) 完全一致的逆时针屏幕坐标旋转。"""
    r = math.radians(deg_ccw)
    c, s = math.cos(r), math.sin(r)
    dx, dy = p[0] - pivot[0], p[1] - pivot[1]
    return (pivot[0] + dx * c + dy * s, pivot[1] - dx * s + dy * c)


def rot_vec(ox, oy, deg_ccw):
    r = math.radians(deg_ccw)
    c, s = math.cos(r), math.sin(r)
    return (ox * c + oy * s, -ox * s + oy * c)


def rot_v(ox, oy, deg_ccw):
    r = math.radians(deg_ccw)
    c, s = math.cos(r), math.sin(r)
    return (ox * c + oy * s, -ox * s + oy * c)


def render_rig(canvas, spec, imgs, cx, cy, st, us):
    """us = 屏幕像素/逻辑单位缩放倍数；返回 {name: (pivot_screen_x, pivot_screen_y, total_ang)}。"""
    parts = spec['parts']
    neck = tuple(spec['neckLocal'])
    lean, sy, dx, dy = st['lean'], st['sy'], st['dx'], st['dy']

    def body_map(pt):
        qx, qy = rot_v(pt[0], pt[1] * sy, lean)
        return (cx + (qx + dx) * us, cy + (qy + dy) * us)

    placed = {}
    ordered = sorted(parts.items(), key=lambda kv: kv[1]['layer'])
    for name, sp in ordered:
        par = sp['parent']
        if par in ('body', 'body_root'):
            jp = body_map(sp['joint'])
            rel_ang = sp['base_angle'] + st.get(name, 0.0)
            total_ang = rel_ang + lean
        elif par == 'head_rot':
            ql = rot_v(sp['joint'][0] - neck[0], sp['joint'][1] - neck[1], st['head_rot'])
            jp = body_map((neck[0] + ql[0], neck[1] + ql[1]))
            rel_ang = sp['base_angle'] + st.get(name, 0.0)
            total_ang = st['head_rot'] + rel_ang + lean
        elif par == 'head_pivot':
            jp = body_map(neck)
            total_ang = st['head_rot'] + lean
        else:
            pwx, pwy, p_world_rot = placed[par]
            p_im = imgs[par]
            psp = parts[par]
            ox_px = (sp['joint_from_parent'][0] - psp['piv'][0]) * p_im.width
            oy_px = (sp['joint_from_parent'][1] - psp['piv'][1]) * p_im.height
            vx, vy = rot_v(ox_px, oy_px, p_world_rot)
            jp = (pwx + vx, pwy + vy)
            total_ang = p_world_rot + sp['base_angle'] + st.get(name, 0.0)

        im = imgs[name]
        lpx, lpy = sp['piv'][0] * im.width, sp['piv'][1] * im.height
        rot = im.rotate(total_ang, resample=Image.Resampling.BILINEAR, center=(lpx, lpy))
        canvas.alpha_composite(rot, (int(round(jp[0] - lpx)), int(round(jp[1] - lpy))))
        placed[name] = (jp[0], jp[1], total_ang)
    return placed

if __name__ == '__main__':
    spec = json.loads((RIG_DIR / 'rig2_spec.json').read_text(encoding='utf-8'))
    imgs = {k: Image.open(RIG_DIR / sp['file']).convert('RGBA') for k, sp in spec['parts'].items()}
    sheet = Image.new('RGBA', (360*4, 320), (36, 110, 130, 255))
    base = {'dx':0,'dy':0,'lean':0,'sy':1.0,'head_rot':0,'ear_l':0,'ear_r':0,'tail':0,
            'thigh_l':0,'shin_l':0,'thigh_r':0,'shin_r':0,'upper_arm_l':0,'forearm_l':0,'upper_arm_r':0,'forearm_r':0}
    poses = [
        ('idle full legs', {}),
        ('wave shoulder+elbow', {'lean': -4, 'head_rot': -7, 'upper_arm_l': -32, 'forearm_l': -36, 'tail': 15}),
        ('run hip+knee+elbow', {'dy': -2, 'lean': -6, 'thigh_l': -18, 'shin_l': 16, 'thigh_r': 14, 'shin_r': 6, 'upper_arm_l': 14, 'forearm_l': -20, 'upper_arm_r': -14, 'forearm_r': -20, 'tail': 20}),
        ('cheer', {'dy': -4, 'lean': 0, 'sy': 1.03, 'head_rot': 6, 'upper_arm_l': -48, 'forearm_l': -18, 'upper_arm_r': 48, 'forearm_r': 18, 'thigh_l': -6, 'thigh_r': 6, 'tail': 24}),
    ]
    for i, (label, extra) in enumerate(poses):
        st = dict(base); st.update(extra)
        c = Image.new('RGBA', (360, 320), (0,0,0,0))
        render_rig(c, spec, imgs, 180, 132, st, 1.0)
        sheet.alpha_composite(c, (i*360, 0))
        ImageDraw.Draw(sheet).text((i*360+10, 298), label, fill=(255,255,255,255))
    out = Path('design/assets/pig-parts-ai/rig2-fk-preview.png')
    sheet.convert('RGB').save(out)
    print('Saved clean FK preview:', out)

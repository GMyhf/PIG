#!/usr/bin/env python3
"""
更新 rig2 骨骼姿态布局：
- 手臂自然在身体两侧展开（肩锚点在外侧、base_angle 向外撇）、大拇指朝身体内侧；
- 腿放在躯干上层完整展示（不被遮盖）；
- 头颈间距拉开（头不再压在肚子上）。
"""
import json
from pathlib import Path
from PIL import Image

RIG_DIR = Path(r'D:\Work\PIG\design\assets\pig-parts-ai\rig2')
SEG_DIR = Path(r'D:\Work\PIG\design\assets\pig-parts-ai\joint_segments')
US_TARGET = 1.0

# Rebuild forearm images so THUMBS POINT INWARD (toward body center):
# Source forearm_l.png has thumb on LEFT side.
#   Screen-RIGHT hand (hung on right side of body) -> thumb on LEFT -> use original forearm_l.png!
#   Screen-LEFT hand  (hung on left side of body)  -> thumb on RIGHT -> use horizontally MIRRORED forearm_l!
fa_orig = Image.open(SEG_DIR / 'forearm_l.png').convert('RGBA')
fa_mir = fa_orig.transpose(Image.Transpose.FLIP_LEFT_RIGHT)

def sh(im, h):
    return im.resize((max(1, int(round(im.width * h / im.height))), int(h)), Image.Resampling.LANCZOS)

# Left arm on screen uses mirrored (thumb right, inward), right arm uses original (thumb left, inward)
fore_left = sh(fa_mir, 30)
fore_right = sh(fa_orig, 30)
fore_left.save(RIG_DIR / 'forearm_l.png')
fore_right.save(RIG_DIR / 'forearm_r.png')

spec = json.loads((RIG_DIR / 'rig2_spec.json').read_text(encoding='utf-8'))
spec['neckLocal'] = [0, -56]  # Head neck pivot raised: head bottom sits around -47, body top at -38.5 -> ~8.5 logical px clear neck gap!

P = spec['parts']
def upd(name, **kw):
    P[name].update(kw)
    P[name]['w'], P[name]['h'] = Image.open(RIG_DIR / f'{name}.png').size

# Tail bottom-back layer 0
upd('tail', joint=[28, 16], base_angle=0, layer=0, piv=[0.14, 0.76])
# Legs FULLY VISIBLE on TOP of body (layer 6 & 7, above body layer 3), hip joint near lower belly so full thigh+boot visible
upd('thigh_l', joint=[-15, 26], base_angle=4, layer=6, piv=[0.50, 0.14])
upd('thigh_r', joint=[15, 26], base_angle=-4, layer=6, piv=[0.50, 0.14])
upd('shin_l', joint_from_parent=[0.5, 0.86], base_angle=-4, layer=7)
upd('shin_r', joint_from_parent=[0.5, 0.86], base_angle=4, layer=7)
# Body layer 3
upd('body', joint=[0, 0], layer=3)
# Ears attached to head (neck now at y=-56, head center ~ -56 - (0.88-0.5)*77 = -85.3) -> ear bases at y=-102 on head top
upd('ear_l', joint=[-22, -102], base_angle=-14, layer=4, piv=[0.50, 0.78])
upd('ear_r', joint=[22, -102], base_angle=14, layer=4, piv=[0.50, 0.78])
# Head layer 5
upd('head', joint=[0, -56], layer=5)
# Arms OUTWARD on body sides: shoulder anchor outside torso width (body w=72 -> half 36 -> shoulder at x=±35), base_angle outward splay (left negative, right positive)
upd('upper_arm_l', joint=[-34, -20], base_angle=-18, layer=8, piv=[0.50, 0.16])
upd('upper_arm_r', joint=[34, -20], base_angle=18, layer=8, piv=[0.50, 0.16])
upd('forearm_l', joint_from_parent=[0.5, 0.86], base_angle=-6, layer=9)
upd('forearm_r', joint_from_parent=[0.5, 0.86], base_angle=6, layer=9)

(RIG_DIR / 'rig2_spec.json').write_text(json.dumps(spec, ensure_ascii=False, indent=2), encoding='utf-8')

# Render preview with updated runtime-like curves using preview-rig2.py render_rig
import sys
sys.path.insert(0, r'D:\Work\PIG\scripts')
from preview_rig2_helper import render_with_spec

imgs = {k: Image.open(RIG_DIR / sp['file']).convert('RGBA') for k, sp in spec['parts'].items()}
sheet = Image.new('RGBA', (360*4, 360), (36, 110, 130, 255))
base = {'dx':0,'dy':0,'lean':0,'sy':1.0,'head_rot':0,'ear_l':0,'ear_r':0,'tail':0,
        'thigh_l':0,'shin_l':0,'thigh_r':0,'shin_r':0,'upper_arm_l':0,'forearm_l':0,'upper_arm_r':0,'forearm_r':0}
poses = [
    ('idle (arms out, legs clear, gap)', {}),
    ('wave (shoulder+elbow chain)', {'upper_arm_l': -28, 'forearm_l': -30, 'lean': -3, 'head_rot': -6, 'tail': 12}),
    ('run (hip+knee+elbow)', {'dy': -3, 'lean': -5, 'thigh_l': -16, 'shin_l': 14, 'thigh_r': 14, 'shin_r': 8, 'upper_arm_l': 12, 'forearm_l': -14, 'upper_arm_r': -12, 'forearm_r': -14, 'tail': 16}),
    ('cheer', {'dy': -5, 'upper_arm_l': -38, 'forearm_l': -18, 'upper_arm_r': 38, 'forearm_r': 18, 'tail': 20}),
]
for i, (label, ex) in enumerate(poses):
    st = dict(base); st.update(ex)
    c = Image.new('RGBA', (360, 360), (0,0,0,0))
    render_with_spec(c, spec, imgs, 180, 175, st)
    sheet.alpha_composite(c, (i*360, 0))
    ImageDraw.Draw(sheet).text((i*360+8, 338), label, fill=(255,255,255,255))
out = Path(r'D:\Work\PIG\design\assets\pig-parts-ai\rig2-posture-v2-preview.png')
sheet.convert('RGB').save(out)
print('Saved posture v2 preview:', out)

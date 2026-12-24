#!/usr/bin/env python3
"""
生成二段式关节肢体零件（上臂、前臂带拳、大腿段、小腿带靴），提取完整抠图并构建 13 部件多级骨骼树规格。
"""
import base64
import math
import json
import sys
from pathlib import Path
from PIL import Image, ImageDraw
import numpy as np
import cv2
from scipy import ndimage

sys.path.insert(0, r'D:\Work\PIG\design\tools')
from bohr_image import generate_image

REF = Path(r'D:\Work\PIG\design\assets\pig-sprites\mecha_front.png')
SRC_PARTS = Path(r'D:\Work\PIG\design\assets\pig-parts-ai\cut_parts')
OUT_ROOT = Path(r'D:\Work\PIG\design\assets\pig-parts-ai')
SEG_DIR = OUT_ROOT / 'joint_segments'
SEG_DIR.mkdir(parents=True, exist_ok=True)
NORM = OUT_ROOT / 'rig2'
NORM.mkdir(parents=True, exist_ok=True)

b64 = base64.b64encode(REF.read_bytes()).decode('ascii')
ref_uri = f'data:image/png;base64,{b64}'

prompt = (
    "参考图中的机械小猪（白色圆润机甲、深紫色描边、紫色关节分块条），绘制四个【肢体二段式关节拆解零件】，"
    "按 2x2 田字格摆放在纯白色 #FFFFFF 背景上。四个零件互相独立、形状完整闭合、互不接触，之间留有至少 100 像素的宽阔纯白间距。\n"
    "四个位置严格放置：\n"
    "1（左上）：【上臂零件】——短胖圆润的白色机甲小圆筒手臂段，顶部带一个圆形肩头球盖、底部带一个圆形肘关节连接球（或圆平接头），深紫色描边，长约宽 1.3 倍，竖直朝下。\n"
    "2（右上）：【前臂与小拳手零件】——短胖圆润的白色机甲前臂段，顶端是圆形接口、底端是一个可爱圆润的小圆拳头（握拳小球形），带紫色机甲线条与深紫描边，竖直朝下。\n"
    "3（左下）：【大腿零件】——短胖圆润的白色机甲小圆腿柱，顶端是圆润大腿根关节盖、底端圆润膝盖接口，深紫色描边，竖直朝下（注意不要带靴子底！只有纯大腿段）。\n"
    "4（右下）：【小腿与靴子零件】——圆润的小腿柱连着可爱的机甲小靴子（紫色鞋底、白色鞋面、深紫色描边），顶端圆润膝盖接口，底端完整鞋掌平实，竖直朝下。\n"
    "【画风】：与参考图完全一致的 Q 版扁平卡通手绘风、柔和紫色描边；四个零件必须形状完整闭合、边缘锐利；纯白背景 #FFFFFF，不要阴影、不要文字、不要标签、不要网格线。"
)

raw_path = SEG_DIR / 'segments-sheet.png'
seg_keys = ['upper_arm_l', 'forearm_l', 'thigh_l', 'shin_l']
cut_seg = {}
need_gen = not all((SEG_DIR / f'{k}.png').exists() for k in seg_keys)
if need_gen:
    print('Generating 4 two-bone joint segment parts via Doubao-Seedream-5.5...', flush=True)
    res = generate_image('Doubao-Seedream-5.5', prompt, str(raw_path), size='2048x2048', image_refs=[ref_uri])
    print('Result:', res, flush=True)
    im = Image.open(raw_path).convert('RGB')
    im.save(str(raw_path), format='PNG')
    arr = np.array(im)
    H, W = arr.shape[:2]
    non_white = (arr.min(axis=2) < 246)
    fg = ndimage.binary_closing(non_white, structure=np.ones((5, 5), bool), iterations=1)
    fg = ndimage.binary_fill_holes(fg)
    lbl, n = ndimage.label(fg)
    blobs = []
    for i in range(1, n + 1):
        m = (lbl == i)
        area = int(m.sum())
        if area >= 5000:
            ys, xs = np.where(m)
            blobs.append({'area': area, 'cx': float(xs.mean()), 'cy': float(ys.mean()), 'mask': m,
                          'bbox': (int(xs.min()), int(ys.min()), int(xs.max())+1, int(ys.max())+1)})
    blobs.sort(key=lambda b: -b['area'])
    blobs = blobs[:4]
    assert len(blobs) == 4, f'Expected 4 blobs got {len(blobs)}'
    blobs.sort(key=lambda b: b['cy'])
    row0 = sorted(blobs[0:2], key=lambda b: b['cx'])
    row1 = sorted(blobs[2:4], key=lambda b: b['cx'])
    seg_names = [row0[0], row0[1], row1[0], row1[1]]
    for key, b in zip(seg_keys, seg_names):
        alpha = cv2.GaussianBlur((b['mask'] * 255).astype(np.uint8), (3, 3), 0.6)
        rgba = np.dstack([arr, alpha])
        out = Image.fromarray(rgba, 'RGBA')
        x0, y0, x1, y1 = b['bbox']
        out = out.crop((max(0, x0-4), max(0, y0-4), min(W, x1+4), min(H, y1+4)))
        out.save(SEG_DIR / f'{key}.png', format='PNG')
for k in seg_keys:
    cut_seg[k] = Image.open(SEG_DIR / f'{k}.png').convert('RGBA')
    print(k, 'size:', cut_seg[k].size)

# Mirror to get symmetric right-side limb segments
for lkey in ('upper_arm_l', 'forearm_l', 'thigh_l', 'shin_l'):
    rkey = lkey.replace('_l', '_r')
    cut_seg[rkey] = cut_seg[lkey].transpose(Image.Transpose.FLIP_LEFT_RIGHT)

# Reuse AI complete non-limb parts from first batch, scaled to smaller cute scale (~61% of previous!)
def load_old_scaled(name, target_w=None, target_h=None):
    im = Image.open(SRC_PARTS / f'{name}.png').convert('RGBA')
    if target_w:
        return im.resize((int(target_w), max(1, int(round(im.height * target_w / im.width)))), Image.Resampling.LANCZOS)
    return im.resize((max(1, int(round(im.width * target_h / im.height))), int(target_h)), Image.Resampling.LANCZOS)

head_im = load_old_scaled('head', target_w=106)
body_im = load_old_scaled('body', target_w=72)
ear_l_im = load_old_scaled('ear_l', target_w=38)
ear_r_im = ear_l_im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
tail_im = load_old_scaled('tail', target_w=28)

def scale_seg_h(im, h):
    return im.resize((max(1, int(round(im.width * h / im.height))), int(h)), Image.Resampling.LANCZOS)

all_parts = {
    'head': head_im, 'body': body_im, 'ear_l': ear_l_im, 'ear_r': ear_r_im, 'tail': tail_im,
    'upper_arm_l': scale_seg_h(cut_seg['upper_arm_l'], 30),
    'upper_arm_r': scale_seg_h(cut_seg['upper_arm_r'], 30),
    'forearm_l': scale_seg_h(cut_seg['forearm_l'], 32),
    'forearm_r': scale_seg_h(cut_seg['forearm_r'], 32),
    'thigh_l': scale_seg_h(cut_seg['thigh_l'], 32),
    'thigh_r': scale_seg_h(cut_seg['thigh_r'], 32),
    'shin_l': scale_seg_h(cut_seg['shin_l'], 36),
    'shin_r': scale_seg_h(cut_seg['shin_r'], 36),
}

for k, im in all_parts.items():
    im.save(NORM / f'{k}.png', format='PNG')

# Rig hierarchy spec with parent chains:
#   body root (origin 0,0 at body center):
#     hip_l anchor (-15, 24) -> thigh_l -> knee offset (0, thigh_len*(1-0.16)) relative to thigh pivot rotated by hip angle -> shin_l
#     shoulder_l anchor (-30, -15) -> upper_arm_l -> elbow offset (0, u_len*(1-0.16)) rotated by shoulder angle -> forearm_l (local extra elbow bend angle)
#   Ears attached to head (head pivot at neck (0, -24) with piv at (0.5w, 0.88h))
spec2 = {
    'tail':       {'file': 'tail.png', 'piv': [0.14, 0.76], 'parent': 'body', 'joint': [30, 13], 'base_angle': 0, 'layer': 0},
    'thigh_l':    {'file': 'thigh_l.png', 'piv': [0.50, 0.16], 'parent': 'body', 'joint': [-15, 24], 'base_angle': 4, 'layer': 1},
    'thigh_r':    {'file': 'thigh_r.png', 'piv': [0.50, 0.16], 'parent': 'body', 'joint': [15, 24], 'base_angle': -4, 'layer': 1},
    'shin_l':     {'file': 'shin_l.png', 'piv': [0.50, 0.15], 'parent': 'thigh_l', 'joint_from_parent': [0.0, 0.85], 'base_angle': -4, 'layer': 2},
    'shin_r':     {'file': 'shin_r.png', 'piv': [0.50, 0.15], 'parent': 'thigh_r', 'joint_from_parent': [0.0, 0.85], 'base_angle': 4, 'layer': 2},
    'body':       {'file': 'body.png', 'piv': [0.5, 0.5], 'parent': 'body_root', 'joint': [0, 0], 'base_angle': 0, 'layer': 3},
    'ear_l':      {'file': 'ear_l.png', 'piv': [0.50, 0.78], 'parent': 'head_rot', 'joint': [-24, -64], 'base_angle': -12, 'layer': 4},
    'ear_r':      {'file': 'ear_r.png', 'piv': [0.50, 0.78], 'parent': 'head_rot', 'joint': [24, -64], 'base_angle': 12, 'layer': 4},
    'head':       {'file': 'head.png', 'piv': [0.5, 0.88], 'parent': 'head_pivot', 'joint': [0, -24], 'base_angle': 0, 'layer': 5},
    'upper_arm_l':{'file': 'upper_arm_l.png', 'piv': [0.5, 0.16], 'parent': 'body', 'joint': [-28, -14], 'base_angle': 10, 'layer': 6},
    'upper_arm_r':{'file': 'upper_arm_r.png', 'piv': [0.5, 0.16], 'parent': 'body', 'joint': [28, -14], 'base_angle': -10, 'layer': 6},
    'forearm_l':  {'file': 'forearm_l.png', 'piv': [0.5, 0.15], 'parent': 'upper_arm_l', 'joint_from_parent': [0.0, 0.84], 'base_angle': 0, 'layer': 7},
    'forearm_r':  {'file': 'forearm_r.png', 'piv': [0.5, 0.15], 'parent': 'upper_arm_r', 'joint_from_parent': [0.0, 0.84], 'base_angle': 0, 'layer': 7},
}
(NORM / 'rig2_spec.json').write_text(json.dumps({'parts': spec2, 'bodyCenter': [0, 0], 'neckLocal': [0, -24], 'elbowChildFrac': 0.84, 'kneeChildFrac': 0.85}, ensure_ascii=False, indent=2), encoding='utf-8')

# Render verification sheet (3 poses: idle full legs visible, wave with shoulder+elbow 2-bone chain, walk stride with hip+knee)
def draw_rig(canvas, cx, cy, st):
    # st: body dy, lean, sy, head_rot, ear_l, ear_r, sh_l, el_l, sh_r, el_r, hip_l, kn_l, hip_r, kn_r, tail
    neck_l = (0.0, -24.0)
    def xform_parent(pt, origin, ang, parent_x, parent_y, dx=0.0, dy=0.0, lean=0.0, sy=1.0):
        # local point relative to origin in parent local coords
        q = (origin[0] + (pt[0]-origin[0])*1.0, origin[1] + (pt[1]-origin[1])*sy)
        q = rot_pt(q, origin, ang)
        return (parent_x + q[0] - origin[0]*0, parent_y + q[1])

    # Simpler explicit FK chain:
    # body transform: p_local -> screen: scale y then rotate lean then translate (cx+dx, cy+dy)
    def body_to_screen(pt):
        r = math.radians(st['lean'])
        lx, ly = pt[0], pt[1]*st['sy']
        # CCW visual rotation (matches PIL rotate(lean)):
        rx = lx*math.cos(r) + ly*math.sin(r)
        ry = -lx*math.sin(r) + ly*math.cos(r)
        return (cx + st['dx'] + rx, cy + st['dy'] + ry)

    def head_rot_local(pt):
        return rot_pt(pt, neck_l, st['head_rot'])

    # Compute upper_arm pivot world & its rotated elbow offset in screen coords
    def limb_chain(anchor_local, base_deg, seg_ang, child_local_frac, seg2_ang, seg2_piv_frac):
        # Part 1 drawn at body_to_screen(anchor_local), rotation = base_deg + seg_ang + lean
        # For any point relative to part1 local (offset from pivot): in local coords offset o=(ox, oy); after part1 rotation ang_p1:
        ang1 = base_deg + seg_ang + st['lean']
        # Joint from parent in part1 local coords is (frac_x*w, frac_y*h) minus pivot (piv_x*w, piv_y*h):
        return ang1

    # Explicit per-chain FK computing world pivot & world angle of each part:
    placed = {}

    def place_part(name, wpos, ang_pil):
        im = all_parts[name]
        sp = spec2[name]
        lpx, lpy = sp['piv'][0]*im.width, sp['piv'][1]*im.height
        rot = im.rotate(ang_pil, resample=Image.Resampling.BICUBIC, center=(lpx, lpy))
        canvas.alpha_composite(rot, (int(round(wpos[0]-lpx)), int(round(wpos[1]-lpy))))

    def local_vec_after_rot(ox, oy, ang_pil):
        # Vector (ox, oy) rotated by PIL angle ang_pil (CCW): (ox*c + oy*s, -ox*s + oy*c)
        r = math.radians(ang_pil)
        return (ox*math.cos(r) + oy*math.sin(r), -ox*math.sin(r) + oy*math.cos(r))

    # Order by layer ascending
    for name, sp in sorted(spec2.items(), key=lambda kv: kv[1]['layer']):
        par = sp['parent']
        if par == 'body':
            wpos = body_to_screen(sp['joint'])
            ang = sp['base_angle'] + st.get(name, 0.0) + st['lean']
        elif par == 'body_root':
            wpos = body_to_screen(sp['joint'])
            ang = sp['base_angle'] + st['lean']
        elif par == 'head_rot':
            wpos = body_to_screen(head_rot_local(sp['joint']))
            ang = sp['base_angle'] + st.get(name, 0.0) + st['head_rot'] + st['lean']
        elif par == 'head_pivot':
            wpos = body_to_screen(neck_l)
            ang = st['head_rot'] + st['lean']
        elif par.startswith('upper_arm_'):
            # parent pivot in parent local coords offset = joint_from_parent*dim - piv*dim
            pim = all_parts[par]
            psp = spec2[par]
            ox = (sp['joint_from_parent'][0] - psp['piv'][0]) * pim.width
            oy = (sp['joint_from_parent'][1] - psp['piv'][1]) * pim.height
            p_piv_world, p_ang_pil = placed[par]
            vec = local_vec_after_rot(ox, oy, p_ang_pil)
            wpos = (p_piv_world[0] + vec[0], p_piv_world[1] + vec[1])
            # child angle = parent's relative angle (excluding shared base if we want absolute angle controlled) -> relative angle is st[child]+base_child
            # Use parent's angle + relative bend only (plus base orientation already inside parent angle):
            ang = p_ang_pil + sp['base_angle'] + st.get(name, 0.0)
        elif par.startswith('thigh_'):
            pim = all_parts[par]
            psp = spec2[par]
            ox = (sp['joint_from_parent'][0] - psp['piv'][0]) * pim.width
            oy = (sp['joint_from_parent'][1] - psp['piv'][1]) * pim.height
            p_piv_world, p_ang_pil = placed[par]
            vec = local_vec_after_rot(ox, oy, p_ang_pil)
            wpos = (p_piv_world[0] + vec[0], p_piv_world[1] + vec[1])
            ang = p_ang_pil + sp['base_angle'] + st.get(name, 0.0)
        else:
            raise ValueError(par)
        place_part(name, wpos, ang)
        placed[name] = (wpos, ang)

sheet = Image.new('RGBA', (380*3, 420), (36, 110, 130, 255))
pose_list = [
    ('idle', {'dx':0,'dy':0,'lean':0,'sy':1.0,'head_rot':3,'ear_l':0,'ear_r':0,'tail':8,'thigh_l':0,'thigh_r':0,'shin_l':0,'shin_r':0,'upper_arm_l':0,'forearm_l':0,'upper_arm_r':0,'forearm_r':0}),
    ('wave', {'dx':0,'dy':-3,'lean':-4,'sy':1.02,'head_rot':-8,'ear_l':-8,'ear_r':10,'tail':20,'thigh_l':0,'thigh_r':0,'shin_l':0,'shin_r':0,'upper_arm_l':-35,'forearm_l':-45,'upper_arm_r':0,'forearm_r':0}),
    ('walk', {'dx':0,'dy':-2,'lean':-7,'sy':1.0,'head_rot':-4,'ear_l':-5,'ear_r':6,'tail':14,'thigh_l':-22,'thigh_r':22,'shin_l':18,'shin_r':4,'upper_arm_l':18,'forearm_l':-20,'upper_arm_r':-18,'forearm_r':-20}),
]
# Note sign conventions: PIL angle positive = CCW visually; check wave looks like raising arm outward! (upper_arm_l negative raises outward-left up!)
for i, (nm, st) in enumerate(pose_list):
    c = Image.new('RGBA', (380, 420), (0,0,0,0))
    # Center pig vertically nicely: neck y = -24..feet ~ +90 => draw body center at (190, 210)
    draw_rig(c, 190, 205, st)
    sheet.alpha_composite(c, (i*380, 0))
    ImageDraw.Draw(sheet).text((i*380+12, 392), f'{nm} (two-bone shoulder+elbow, hip+knee)', fill=(255,255,255,255))
sheet.convert('RGB').save(str(OUT_ROOT / 'rig2-joints-preview.png'), format='PNG')
print('rig2 spec + 2-bone preview saved OK')

prev = Image.new('RGB', (800, 400), (245, 200, 225))
for i, k in enumerate(seg_keys):
    th = cut_seg[k].copy(); th.thumbnail((180, 180))
    prev.paste(th, (i*200 + (200-th.width)//2, 100), th)
prev.save(str(SEG_DIR / 'segments-cut-preview.png'), format='PNG')

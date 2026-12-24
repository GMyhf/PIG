"""Blender 5.2：PIG 3D 装甲猪 —— 零件导入 / 材质顶点色 / 骨架权重 / 动作序列帧渲染

用法（无头）：
  blender -b --python blender_pig3d.py -- --mode still  --ear flop --skin a --pose rest --tag x
  blender -b --python blender_pig3d.py -- --mode frames --ear flop --skin a --anims idle,roll --res 448 --samples 32

坐标：SDF(x 左, y 上, z 前) → Blender(x, -z, y)。骨架所有骨骼统一「头朝上 +Z、Z 轴朝前(-Y)」，
因此姿态欧拉角含义固定：
  rot X = 俯仰（+ 鼻子向下）   rot Y = 偏航（+ 脸转向猪的左侧）   rot Z = 绕身体长轴翻滚
  loc   = (左右, 向上, 向前)     scale 仅用等比（子骨骼继承，避免变形）
"""
import argparse
import json
import math
import os
import sys
import time
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Vector

ROOT = Path(r'D:\Work\PIG\design\assets\pig3d')
MESH = ROOT / 'mesh'
CFG = json.loads((ROOT / 'pig3d_config.json').read_text(encoding='utf-8'))
YC, ZC = CFG['yc'], CFG['zc']
LEGS = CFG['legs']

argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
ap = argparse.ArgumentParser()
ap.add_argument('--mode', default='still')          # still | frames
ap.add_argument('--ear', default='flop')           # flop | perk | fold
ap.add_argument('--skin', default='a')             # a 粉白装甲 | b 夜紫装甲
ap.add_argument('--anims', default='')             # 逗号分隔；空 = 全部
ap.add_argument('--pose', default='rest')
ap.add_argument('--tag', default='still')
ap.add_argument('--meta-key', default='')
ap.add_argument('--res', type=int, default=448)
ap.add_argument('--samples', type=int, default=32)
ap.add_argument('--cam', default='pet')            # pet | front | side | back | iso | top
ap.add_argument('--az', type=float, default=10.0)   # pet 机位的方位角：10 = 正面朝向用户；35 = 四分之三侧身（面向画面左侧）
ap.add_argument('--scale', type=float, default=3.5)   # 正面机位实测：3.4 时跳跃顶点离画布上沿只剩 14px，3.5 留出余量
ap.add_argument('--every', type=int, default=1)
ap.add_argument('--outdir', default='')
ap.add_argument('--px', default='')                 # probe 模式：逗号分隔的像素坐标 "x,y;x,y"
args = ap.parse_args(argv)
rad = math.radians


# ---------------- 基础工具 ----------------
def srgb_lin(hx):
    hx = hx.lstrip('#')
    vals = [int(hx[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    return [(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4) for v in vals]


def sstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def to_bl(p):
    return (p[0], -p[2], p[1])


def import_obj(fn):
    before = set(bpy.data.objects)
    bpy.ops.wm.obj_import(filepath=str(MESH / fn), up_axis='Y', forward_axis='NEGATIVE_Z')
    new = [o for o in bpy.data.objects if o not in before]
    o = new[0]
    o.name = Path(fn).stem
    # 导入器把轴向转换放在物体旋转上，必须先应用变换，否则网格局部坐标不是 SDF 坐标
    bpy.ops.object.select_all(action='DESELECT')
    o.select_set(True)
    bpy.context.view_layer.objects.active = o
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    for p in o.data.polygons:
        p.use_smooth = True
    return o


def co_sdf(obj):
    me = obj.data
    co = np.empty(len(me.vertices) * 3, dtype=np.float32)
    me.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3).astype(np.float64)
    return co[:, 0], co[:, 2], -co[:, 1]


def set_vcol(obj, col):
    me = obj.data
    n = len(me.vertices)
    rgba = np.column_stack([col.astype(np.float32), np.ones(n, dtype=np.float32)])
    ca = me.color_attributes.new(name='Col', type='FLOAT_COLOR', domain='POINT')
    ca.data.foreach_set('color', rgba.ravel())
    me.color_attributes.active_color = ca
    me.color_attributes.render_color_index = list(me.color_attributes).index(ca)


def make_mat(name, base_hex, rough=0.5, coat=0.0, emit_hex=None, emit=0.0, vcol=False, sss=0.0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = srgb_lin(base_hex) + [1.0]
    bsdf.inputs['Roughness'].default_value = rough
    if coat and 'Coat Weight' in bsdf.inputs:
        bsdf.inputs['Coat Weight'].default_value = coat
        bsdf.inputs['Coat Roughness'].default_value = 0.08
    if emit_hex:
        bsdf.inputs['Emission Color'].default_value = srgb_lin(emit_hex) + [1.0]
        bsdf.inputs['Emission Strength'].default_value = emit
    if sss and 'Subsurface Weight' in bsdf.inputs:
        bsdf.inputs['Subsurface Weight'].default_value = sss
        bsdf.inputs['Subsurface Radius'].default_value = (1.0, 0.42, 0.35)
        bsdf.inputs['Subsurface Scale'].default_value = 0.08
    if vcol:
        vc = nt.nodes.new('ShaderNodeVertexColor')
        vc.layer_name = 'Col'
        nt.links.new(vc.outputs['Color'], bsdf.inputs['Base Color'])
    return mat


def assign_weights(obj, weights):
    names = list(weights)
    W = np.stack([np.asarray(weights[k], dtype=np.float64) for k in names], axis=1)
    W = W / np.maximum(W.sum(axis=1, keepdims=True), 1e-9)
    for gi, name in enumerate(names):
        vg = obj.vertex_groups.new(name=name)
        w = W[:, gi]
        idx = np.nonzero(w > 0.004)[0]
        if len(idx) == 0:
            continue
        q = np.round(w[idx] * 50).astype(int)
        for level in np.unique(q):
            sel = idx[q == level]
            vg.add(sel.tolist(), float(level) / 50.0, 'REPLACE')


def tube_mesh(points, radii, nphi=14):
    P = np.asarray(points, dtype=np.float64)
    n = len(P)
    T = np.gradient(P, axis=0)
    T /= np.maximum(np.linalg.norm(T, axis=1, keepdims=True), 1e-9)
    N = np.zeros_like(P)
    ref = np.array([0.0, 0.0, 1.0])
    if abs(np.dot(ref, T[0])) > 0.9:
        ref = np.array([0.0, 1.0, 0.0])
    v = ref - np.dot(ref, T[0]) * T[0]
    N[0] = v / np.linalg.norm(v)
    for i in range(1, n):
        v = N[i - 1] - np.dot(N[i - 1], T[i]) * T[i]
        N[i] = v / np.linalg.norm(v)
    W = np.cross(T, N)
    phis = np.linspace(0.0, 2.0 * math.pi, nphi, endpoint=False)
    verts = []
    for i in range(n):
        for phi in phis:
            verts.append(P[i] + radii[i] * (math.cos(phi) * W[i] + math.sin(phi) * N[i]))
    faces = []
    for i in range(n - 1):
        for j in range(nphi):
            j2 = (j + 1) % nphi
            a0, b0 = i * nphi + j, i * nphi + j2
            a1, b1 = (i + 1) * nphi + j, (i + 1) * nphi + j2
            faces.append((a0, b0, b1))
            faces.append((a0, b1, a1))
    c0 = len(verts)
    verts.append(P[0] - T[0] * radii[0] * 0.9)
    c1 = len(verts)
    verts.append(P[-1] + T[-1] * radii[-1] * 0.9)
    for j in range(nphi):
        j2 = (j + 1) % nphi
        faces.append((c0, j, j2))
        last = (n - 1) * nphi
        faces.append((c1, last + j2, last + j))
    return verts, faces


def new_mesh_obj(name, verts, faces, mat):
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in verts], [], faces)
    me.update()
    for p in me.polygons:
        p.use_smooth = True
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    me.materials.append(mat)
    return o


# ---------------- 场景 ----------------
t_start = time.time()
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

SKINS = {
    'a': dict(top='#E9EDF2', trim='#2E8B92', dark='#343A40', core_base='#E6FBFF', core_emit='#3FE0FF', suit='#3A4048'),
    'b': dict(top='#2B3038', trim='#FF8FB1', dark='#1B1E23', core_base='#FFE3F1', core_emit='#FF6FD2', suit='#22262C'),
}
SK = SKINS[args.skin]
C_SKIN = np.array(srgb_lin('#F4B4A2'))
C_SNOUT = np.array(srgb_lin('#EE8B9D'))
C_NOSTRIL = np.array(srgb_lin('#B6435E'))
C_EAR = np.array(srgb_lin('#EE8598'))
C_SUIT = np.array(srgb_lin(SK['suit']))

mat_skin = make_mat('Skin', '#F4B4A2', rough=0.50, vcol=True, sss=0.0)
mat_tail = make_mat('Tail', '#EE8B9D', rough=0.50, sss=0.0)
MATS = {
    'white': make_mat('ArmorWhite', SK['top'], rough=0.34, coat=0.4),
    'teal': make_mat('ArmorTeal', SK['trim'], rough=0.32, coat=0.4),
    'dark': make_mat('ArmorDark', SK['dark'], rough=0.45),
    'core': make_mat('ArmorCore', SK['core_base'], rough=0.20, emit_hex=SK['core_emit'], emit=2.5),
}
mat_core = MATS['core']
mat_eye = make_mat('Eye', '#181022', rough=0.06, coat=1.0)


def np_sd_ellipsoid(x, y, z, rx, ry, rz):
    k0 = np.sqrt((x / rx) ** 2 + (y / ry) ** 2 + (z / rz) ** 2)
    k1 = np.sqrt((x / (rx * rx)) ** 2 + (y / (ry * ry)) ** 2 + (z / (rz * rz)) ** 2)
    return k0 * (k0 - 1.0) / np.maximum(k1, 1e-8)


def np_region(rtype, rp, X, Y, Z):
    """装甲区域 SDF 的 numpy 版（与 pig3d_sdf.d_region 同式），用于给皮肤染深色内衬。"""
    rp = list(rp) + [0.0] * (18 - len(rp))
    if rtype == 0:
        qx = np.abs(X - rp[0]) - rp[3] + rp[6]
        qy = np.abs(Y - rp[1]) - rp[4] + rp[6]
        qz = np.abs(Z - rp[2]) - rp[5] + rp[6]
        o = np.sqrt(np.maximum(qx, 0) ** 2 + np.maximum(qy, 0) ** 2 + np.maximum(qz, 0) ** 2)
        return o + np.minimum(np.maximum(qx, np.maximum(qy, qz)), 0) - rp[6]
    if rtype == 1:
        return np_sd_ellipsoid(X - rp[0], Y - rp[1], Z - rp[2], rp[3], rp[4], rp[5])
    if rtype == 2:
        return np.maximum(np.maximum(rp[2] - Y, Y - rp[3]), np.sqrt((X - rp[0]) ** 2 + (Z - rp[1]) ** 2) - rp[4])
    if rtype == 3:
        return np.maximum(np.sqrt((X - rp[0]) ** 2 + (Y - rp[1]) ** 2) - rp[2], rp[3] - Z)
    if rtype == 4:
        d = np_sd_ellipsoid(X - rp[0], Y - rp[1], Z - rp[2], rp[3], rp[4], rp[5])
        d = np.maximum(d, -np_sd_ellipsoid(X - rp[6], Y - rp[7], Z - rp[8], rp[9], rp[10], rp[11]))
        if rp[15] > 0:
            d = np.maximum(d, -np_sd_ellipsoid(X - rp[12], Y - rp[13], Z - rp[14], rp[15], rp[16], rp[17]))
            d = np.maximum(d, -np_sd_ellipsoid(X + rp[12], Y - rp[13], Z - rp[14], rp[15], rp[16], rp[17]))
        return d
    if rtype == 5:
        dx = np.abs(X - rp[0])
        dy = np.abs(Y - rp[1])
        h = np.maximum(dx, np.maximum(0.5 * dx + 0.8660254 * dy, np.abs(0.8660254 * dy - 0.5 * dx))) - rp[2]
        return np.maximum(h, rp[3] - Z)
    return np.maximum(np.maximum(np.abs(Y - rp[0]) - rp[1], rp[2] - np.abs(X)), np.abs(Z) - rp[3])

parts = {}   # name -> object
for pd in CFG['parts']:
    o = import_obj(pd['file'])
    kind = pd['kind']
    if kind == 'skin':
        o.data.materials.append(mat_skin)
        X, Y, Z = co_sdf(o)
        col = np.tile(C_SKIN, (len(X), 1))
        snout_r = np.sqrt((X / CFG['snout_label_rx']) ** 2 + ((Y - CFG['snout_y']) / CFG['snout_label_ry']) ** 2)
        w_front = sstep(CFG['snout_label_min_z'] - 0.04, CFG['snout_label_min_z'] + 0.02, Z)
        w = ((1.0 - sstep(0.86, 1.06, snout_r)) * w_front)[:, None]
        col = col * (1 - w) + C_SNOUT * w
        for sx in (-1, 1):
            rr = np.sqrt(((X - sx * CFG['nostril_x']) / CFG['nostril_rx']) ** 2 + ((Y - CFG['snout_y']) / CFG['nostril_ry']) ** 2)
            wn = ((1.0 - sstep(0.72, 1.12, rr)) * (1.0 - sstep(CFG['nostril_max_z'] - 0.01, CFG['nostril_max_z'] + 0.03, Z)) * 0.85)[:, None]
            col = col * (1 - wn) + C_NOSTRIL * wn
        # 深色内衬：装甲覆盖区（边缘外 3.5cm 渐变）的皮肤染成深灰，露脸/肚皮/脚掌保持粉色
        w_suit = np.zeros(len(X))
        for pd in CFG['parts']:
            if pd.get('kind') == 'armor' and pd.get('mat') != 'dark':
                d = np_region(pd['rtype'], pd['rp'], X, Y, Z)
                w_suit = np.maximum(w_suit, 1.0 - sstep(0.0, 0.035, d))
        col = col * (1 - w_suit[:, None]) + C_SUIT * w_suit[:, None]
        set_vcol(o, col)
        # 腿权重（解析）：离腿轴越近、越靠下权重越大
        legw = np.zeros((len(X), len(LEGS)))
        for li, leg in enumerate(LEGS):
            r = np.hypot(X - leg['x'], Z - leg['z'])
            gate = 1.0 - sstep(leg['r_top'] * 1.15, leg['r_top'] * 1.85, r)
            legw[:, li] = gate * (1.0 - sstep(0.28, 0.52, Y))
        tot = legw.sum(axis=1)
        legw *= np.where(tot > 1.0, 1.0 / np.maximum(tot, 1e-9), 1.0)[:, None]
        wts = {'body': 1.0 - legw.sum(axis=1)}
        for li, leg in enumerate(LEGS):
            wts['leg_' + leg['name']] = legw[:, li]
        assign_weights(o, wts)
    elif kind == 'tail':
        o.data.materials.append(mat_tail)
        pts = np.array(CFG['tail']['pts'])
        X, Y, Z = co_sdf(o)
        q = np.column_stack([X, Y, Z])
        best = np.full(len(q), 1e9)
        u = np.zeros(len(q))
        for j in range(len(pts) - 1):
            a, b = pts[j], pts[j + 1]
            ab = b - a
            t = np.clip(((q - a) @ ab) / max(float(ab @ ab), 1e-12), 0.0, 1.0)
            d = np.linalg.norm(q - (a + t[:, None] * ab), axis=1)
            m = d < best
            best[m] = d[m]
            u[m] = (j + t[m]) / (len(pts) - 1)
        pos = u * 4.0 - 0.5
        k0 = np.clip(np.floor(pos), 0, 3).astype(int)
        k1 = np.clip(k0 + 1, 0, 3)
        f = np.clip(pos - k0, 0.0, 1.0)
        wts = {f'tail_{k + 1}': np.zeros(len(q)) for k in range(4)}
        for k in range(4):
            wts[f'tail_{k + 1}'] += np.where(k0 == k, 1.0 - f, 0.0) + np.where(k1 == k, f, 0.0)
        assign_weights(o, wts)
    elif kind == 'armor':
        o.data.materials.append(MATS[pd['mat']])
        n = len(o.data.vertices)
        assign_weights(o, {pd['bone']: np.ones(n)})
    parts[o.name] = o

# 耳朵（选定款式）
EAR = CFG['ears'][args.ear]
for tag in ('L', 'R'):
    ed = EAR[tag]
    o = import_obj(ed['file'])
    o.data.materials.append(mat_skin)
    S = np.array(ed['S'])
    W = np.array(ed['W'])
    N = np.array(ed['N'])
    widths = np.array(ed['widths'])
    hs_in = np.array(ed['hs_in'])
    cup = np.array(ed['cup'])
    X, Y, Z = co_sdf(o)
    q = np.column_stack([X, Y, Z])
    d2 = ((q[:, None, :] - S[None, :, :]) ** 2).sum(axis=2)
    bi = np.argmin(d2, axis=1)
    rel = q - S[bi]
    lx = (rel * W[bi]).sum(axis=1)
    ly = (rel * N[bi]).sum(axis=1)
    u = bi / (len(S) - 1)
    w_i = widths[bi]
    inner = (ly > (0.25 * hs_in[bi] - cup[bi] * (1.0 - (lx / np.maximum(w_i, 1e-6)) ** 2))) & (np.abs(lx) < 0.80 * w_i) & (u > 0.26) & (u < 0.93)
    col = np.tile(C_SKIN, (len(q), 1))
    col[inner] = C_EAR
    set_vcol(o, col)
    w2 = sstep(0.30, 0.62, u)
    assign_weights(o, {f'ear_{tag}1': 1.0 - w2, f'ear_{tag}2': w2})
    parts[o.name] = o

# ---------------- 骨架 ----------------
arm_data = bpy.data.armatures.new('PigRig')
arm = bpy.data.objects.new('PigRig', arm_data)
scene.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm
bpy.ops.object.mode_set(mode='EDIT')


def add_bone(name, head_sdf, parent=None, length=0.25):
    eb = arm_data.edit_bones.new(name)
    h = Vector(to_bl(head_sdf))
    eb.head = h
    eb.tail = h + Vector((0.0, 0.0, length))
    eb.align_roll(Vector((0.0, -1.0, 0.0)))
    if parent:
        eb.parent = arm_data.edit_bones[parent]
    return eb


add_bone('root', (0.0, 0.0, 0.0))
add_bone('body', (0.0, YC, ZC), 'root', 0.35)
for leg in LEGS:
    add_bone('leg_' + leg['name'], (leg['x'], 0.50, leg['z']), 'body', 0.2)
for tag in ('L', 'R'):
    S = EAR[tag]['S']
    add_bone(f'ear_{tag}1', S[0], 'body', 0.15)
    add_bone(f'ear_{tag}2', S[len(S) // 2], f'ear_{tag}1', 0.15)
TP = CFG['tail']['pts']
for k in range(4):
    add_bone(f'tail_{k + 1}', TP[k * 21], 'body' if k == 0 else f'tail_{k}', 0.12)
bpy.ops.object.mode_set(mode='OBJECT')
for pb in arm.pose.bones:
    pb.rotation_mode = 'XYZ'

for o in parts.values():
    mod = o.modifiers.new('Armature', 'ARMATURE')
    mod.object = arm

# ---------------- 外置道具（笔记本 / 环绕数据块，随 body 骨骼矩阵刚性跟随） ----------------
def _body_delta_matrix():
    pb = arm.pose.bones['body']
    return arm.matrix_world @ pb.matrix @ pb.bone.matrix_local.inverted()


def _box_verts_sdf(cx, cy, cz, sx, sy, sz, rot_x_deg=0.0):
    hx, hy, hz = sx / 2.0, sy / 2.0, sz / 2.0
    local = [(-hx, -hy, -hz), (hx, -hy, -hz), (hx, hy, -hz), (-hx, hy, -hz),
             (-hx, -hy, hz), (hx, -hy, hz), (hx, hy, hz), (-hx, hy, hz)]
    R = Matrix.Rotation(rad(rot_x_deg), 4, 'X')
    T = Vector(to_bl((cx, cy, cz)))
    out = []
    for v in local:
        b = R @ Vector(to_bl(v))
        out.append(b + T)
    faces = [(0, 1, 2, 3), (4, 7, 6, 5), (0, 4, 5, 1), (1, 5, 6, 2), (2, 6, 7, 3), (4, 0, 3, 7)]
    return out, faces


def _octa_verts(r):
    v = [(r, 0, 0), (-r, 0, 0), (0, r, 0), (0, -r, 0), (0, 0, r), (0, 0, -r)]
    f = [(0, 2, 4), (2, 1, 4), (1, 3, 4), (3, 0, 4), (2, 0, 5), (1, 2, 5), (3, 1, 5), (0, 3, 5)]
    return v, f


mat_lap_shell = make_mat('LaptopShell', '#5E748C', rough=0.32, coat=0.5)
mat_lap_key = make_mat('LaptopKeys', '#202832', rough=0.50)
mat_lap_scr = make_mat('LaptopScreen', '#7CEBFF', rough=0.20, emit_hex='#3FD8FF', emit=1.2)
mat_orb = make_mat('MemOrb', '#BFF8FF', rough=0.18, emit_hex='#4FE8FF', emit=4.5)

LAPTOP_OBJS = []
_lap_specs = [
    ('LaptopBase', (0.0, 0.06, 1.30), (1.08, 0.06, 0.60), 0.0, mat_lap_shell),
    ('LaptopKeys', (0.0, 0.095, 1.25), (0.88, 0.018, 0.40), 0.0, mat_lap_key),
    ('LaptopLid', (0.0, 0.27, 1.58), (1.08, 0.42, 0.06), 14.0, mat_lap_shell),
]
for nm, cen, sz, rx, mtl in _lap_specs:
    v, f = _box_verts_sdf(cen[0], cen[1], cen[2], sz[0], sz[1], sz[2], rx)
    o = new_mesh_obj(nm, v, f, mtl)
    bev = o.modifiers.new('SoftBevel', 'BEVEL')
    bev.width = 0.014
    bev.segments = 2
    LAPTOP_OBJS.append(o)
# 屏幕发光面板：贴在盖子朝猪一侧（局部 y=-0.034 朝猪面）
v, f = _box_verts_sdf(0.0, 0.0, 0.0, 0.94, 0.012, 0.33, 0.0)
scr_local = [Vector(vv) for vv in v]
R_lid = Matrix.Rotation(rad(14.0), 4, 'X')
T_lid = Vector(to_bl((0.0, 0.27, 1.58)))
scr_world = []
for vv in scr_local:
    # vv 是以屏幕中心为原点的 Blender 向量（局部 y 轴沿盖子厚度方向）
    p_world = T_lid + (R_lid @ Vector((vv.x, -0.034 + vv.y, vv.z)))
    scr_world.append(p_world)
scr_obj = new_mesh_obj('LaptopScreenFace', scr_world, f, mat_lap_scr)
LAPTOP_OBJS.append(scr_obj)
# 背部小猪核心发光圆徽（简单的扁圆柱）
bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=0.13, depth=0.02, location=(0, 0, 0))
logo_obj = bpy.context.active_object
logo_obj.name = 'LaptopLogo'
logo_obj.data.materials.append(mat_core)
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
# 移到盖子外侧中心并跟盖子一起转 14 度
for vtx in logo_obj.data.vertices:
    pv = Vector((vtx.co.x, vtx.co.y, vtx.co.z))
    # 圆柱原沿 Z，绕 X 转 90 度立起来贴在盖子外侧（盖子外侧朝向 -pig = +SDF z）
    pv = Matrix.Rotation(rad(90), 4, 'X') @ pv
    pv = R_lid @ pv + T_lid + (R_lid @ Vector((0.0, 0.034, 0.0)))
    vtx.co = pv
LAPTOP_OBJS.append(logo_obj)

ORBIT_OBJS = []
for k in range(3):
    v, f = _octa_verts(0.145)
    o = new_mesh_obj(f'OrbitCube_{k}', v, f, mat_orb)
    ORBIT_OBJS.append(o)


def update_props(pose_spec):
    prop = pose_spec.get('prop')
    M = _body_delta_matrix()
    for o in LAPTOP_OBJS:
        o.hide_render = (prop != 'laptop')
    if prop == 'laptop':
        sit_drop = pose_spec.get('body', {}).get('loc', (0.0, 0.0, 0.0))[1]
        for o in LAPTOP_OBJS:
            o.matrix_world = Matrix.Translation((0.0, 0.0, sit_drop * 0.25)) @ LAPTOP_REST[o]
    else:
        for o in LAPTOP_OBJS:
            o.matrix_world = LAPTOP_REST[o]
    orb_col = pose_spec.get('orbit_color') or SK['core_emit']
    bsdf_o = mat_orb.node_tree.nodes.get('Principled BSDF')
    bsdf_o.inputs['Emission Color'].default_value = srgb_lin(orb_col) + [1.0]
    bsdf_o.inputs['Base Color'].default_value = srgb_lin(orb_col) + [1.0]
    oa = float(pose_spec.get('orbit', 0.0))
    for k, o in enumerate(ORBIT_OBJS):
        o.hide_render = (prop != 'orbit')
        if prop == 'orbit':
            ang = oa + k * (2.0 * math.pi / 3.0)
            # 绕身体胸前环行（SDF 空间），再随 body 矩阵平移（但不随 body 360 打转跑太远，保持绕身体自身转）
            ox = 0.82 * math.cos(ang)
            oz = 1.24 + 0.30 * math.sin(ang)
            oy = 0.80 + 0.14 * math.sin(ang * 2.0)
            loc_bl = Vector(to_bl((ox, oy, oz)))
            body_m = M @ Matrix.Translation(loc_bl)
            o.matrix_world = body_m @ Matrix.Rotation(ang * 2.0, 4, 'Z') @ Matrix.Diagonal((1.0, 1.0, 1.0, 1.0))


LAPTOP_REST = {o: o.matrix_world.copy() for o in LAPTOP_OBJS}
for o in LAPTOP_OBJS + ORBIT_OBJS:
    o.hide_render = True

# ---------------- 眼睛（跟随 body 骨骼的独立小件） ----------------
EYE_OBJS = {}
EYE_R = CFG['eye_radius']


def face_frame(normal_sdf, pos_sdf):
    n = Vector(to_bl(normal_sdf)).normalized()
    up = Vector((0.0, 0.0, 1.0))
    x = up.cross(n).normalized()
    y = n.cross(x).normalized()
    p = Vector(to_bl(pos_sdf))
    return Matrix(((x.x, y.x, n.x, p.x), (x.y, y.y, n.y, p.y), (x.z, y.z, n.z, p.z), (0.0, 0.0, 0.0, 1.0)))


def arc_pts(sign, half=0.085, bulge=0.06, base=-0.025, n=18):
    pts, rads = [], []
    for i in range(n):
        a = -half + 2 * half * i / (n - 1)
        pts.append((a, base + sign * bulge * (1.0 - (a / half) ** 2), 0.0))
        rads.append(0.016 + 0.012 * math.sin(math.pi * i / (n - 1)) ** 0.6)
    return pts, rads


for side in (0, 1):
    nrm = CFG['eye_normals'][side]
    cen = CFG['eye_centers'][side]
    surf = CFG['eye_surfaces'][side]
    off = Vector(to_bl(nrm)).normalized() * 0.006
    base_pos = Vector(to_bl(surf)) + off
    # Blender(x, y, z) → SDF(x, z, -y) 再交给 face_frame（它内部会 to_bl 回去）
    frame_surf = face_frame(nrm, (base_pos.x, base_pos.z, -base_pos.y))
    frame_cen = face_frame(nrm, cen)
    EYE_OBJS[side] = {}
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=EYE_R, location=(0, 0, 0))
    bead = bpy.context.active_object
    bead.name = f'Eye_{side}_bead'
    for p in bead.data.polygons:
        p.use_smooth = True
    bead.data.materials.append(mat_eye)
    EYE_OBJS[side]['bead'] = (bead, frame_cen)
    for mode, (pts, rads) in {
        'arc': arc_pts(+1.0),
        'sleep': arc_pts(-1.0, bulge=0.05, base=0.022),
        'line': ([(a, 0.0, 0.0) for a in np.linspace(-0.088, 0.088, 12)], [0.023] * 12),
    }.items():
        v, f = tube_mesh(pts, rads)
        EYE_OBJS[side][mode] = (new_mesh_obj(f'Eye_{side}_{mode}', v, f, mat_eye), frame_surf)
    xobjs = []
    for sgn in (1.0, -1.0):
        p2 = [(-0.075, -0.075 * sgn, 0.0), (0.0, 0.0, 0.0), (0.075, 0.075 * sgn, 0.0)]
        v, f = tube_mesh(p2, [0.023, 0.026, 0.023])
        xobjs.append(new_mesh_obj(f'Eye_{side}_x{sgn}', v, f, mat_eye))
    EYE_OBJS[side]['x'] = (xobjs, frame_surf)

EYE_SCALE = {'bead': (1.0, 1.0, 1.0), 'wide': (1.12, 1.12, 1.12), 'half': (1.0, 0.55, 1.0)}


def update_eyes(spec):
    mode = spec.get('mode', 'bead')
    # 'wide' / 'half' 是圆珠眼的缩放变体，不是独立网格键（此前单独写进 EYE_SCALE 却没映射回 bead，导致倾听/思考两眼全空）
    base_mode = 'bead' if mode in EYE_SCALE else mode
    body_pb = arm.pose.bones['body']
    M = arm.matrix_world @ body_pb.matrix @ body_pb.bone.matrix_local.inverted()
    for side in (0, 1):
        for m, (obj, rest) in EYE_OBJS[side].items():
            objs = obj if isinstance(obj, list) else [obj]
            show = (m == base_mode)
            for o in objs:
                o.hide_render = not show
            if show:
                sx, sy, sz = EYE_SCALE.get(mode, (1.0, 1.0, 1.0))
                for o in objs:
                    o.matrix_world = M @ rest @ Matrix.Diagonal((sx, sy, sz, 1.0))


def update_core(spec):
    if not spec:
        return
    hexc, strength = spec
    bsdf = mat_core.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Emission Color'].default_value = srgb_lin(hexc) + [1.0]
    bsdf.inputs['Emission Strength'].default_value = strength


# ---------------- 姿态 ----------------
def P(**kw):
    p = {'body': {}, 'legs': {}, 'ears': {}, 'tail': [None] * 4, 'eyes': {'mode': 'bead'}, 'core': None, 'prop': None}
    p.update(kw)
    return p


ROLL_TABLE = CFG['roll_center_y']


def roll_center(phi_deg):
    phi = phi_deg % 360.0
    i = int(phi // 2)
    f = phi / 2.0 - i
    a = ROLL_TABLE[i]
    b = ROLL_TABLE[min(i + 1, len(ROLL_TABLE) - 1)]
    return a * (1 - f) + b * f


def smooth(u):
    u = min(1.0, max(0.0, u))
    return u * u * (3 - 2 * u)


def apply_pose(p):
    b = arm.pose.bones['body']
    spec = p.get('body') or {}
    rx, ry, rz = spec.get('rot', (0.0, 0.0, 0.0))
    b.rotation_euler = (rad(rx), rad(ry), rad(rz))
    lx, lup, lfwd = spec.get('loc', (0.0, 0.0, 0.0))
    b.location = (lx, lup, lfwd)
    s = spec.get('scale', 1.0)
    b.scale = (s, s, s)
    for leg in LEGS:
        fore, side = (p.get('legs') or {}).get(leg['name'], (0.0, 0.0))
        pb = arm.pose.bones['leg_' + leg['name']]
        sgn = 1.0 if leg['x'] > 0 else -1.0
        pb.rotation_euler = (rad(-fore), 0.0, rad(sgn * side))
    ear_damp = 0.35 if args.ear == 'fold' else 1.0   # 垂耳动作摆动幅度收敛，避免耳朵往上翘成立耳
    for tag, sgn in (('L', 1.0), ('R', -1.0)):
        e = (p.get('ears') or {}).get(tag) or ((0.0, 0.0), (0.0, 0.0))
        ex1, ey1 = e[0][0] * ear_damp, e[0][1] * ear_damp
        ex2, ey2 = e[1][0] * ear_damp, e[1][1] * ear_damp
        arm.pose.bones[f'ear_{tag}1'].rotation_euler = (rad(ex1), 0.0, rad(sgn * ey1))
        arm.pose.bones[f'ear_{tag}2'].rotation_euler = (rad(ex2), 0.0, rad(sgn * ey2))
    tl = p.get('tail') or [None] * 4
    for k in range(4):
        v = tl[k] or (0.0, 0.0)
        arm.pose.bones[f'tail_{k + 1}'].rotation_euler = (rad(v[0]), rad(v[1]), 0.0)
    bpy.context.view_layer.update()
    update_eyes(p.get('eyes') or {'mode': 'bead'})
    update_core(p.get('core'))
    update_props(p)


# ---------------- 动作库（t ∈ [0,1)） ----------------
SPLOOT = {'fl': (62, 30), 'fr': (62, 30), 'bl': (-62, 30), 'br': (-62, 30)}
SLEEP_DROP = -0.255


def anim_idle(t):
    s = math.sin(2 * math.pi * t)
    return P(
        body=dict(scale=1.0 + 0.012 * s, rot=(1.2 * s, 0.0, 0.0)),
        ears={'L': ((2.0 * s, 0.0), (3.0 * math.sin(2 * math.pi * t - 0.8), 0.0)),
              'R': ((2.0 * s, 0.0), (3.0 * math.sin(2 * math.pi * t - 0.8), 0.0))},
        tail=[(2.0 * s, 9.0 * math.sin(2 * math.pi * t * 2 - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'line' if 0.70 <= t < 0.78 else 'bead'},
        core=(SK['core_emit'], 2.2),
    )


def anim_listen(t):
    s = math.sin(2 * math.pi * t)
    return P(
        body=dict(loc=(0.0, 0.02 + 0.008 * s, 0.0), rot=(-6.0 + 1.0 * s, 0.0, 0.0), scale=1.02),
        ears={'L': ((-8.0, 5.0 + 2.0 * s), (-4.0, 2.0 * s)), 'R': ((-8.0, 5.0 + 2.0 * s), (-4.0, 2.0 * s))},
        tail=[(3.0, 6.0 * math.sin(2 * math.pi * t - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'wide'},
        core=(SK['core_emit'], 3.6),
    )


def anim_think(t):
    s = math.sin(2 * math.pi * t)
    return P(
        body=dict(loc=(0.0, 0.008 * s, 0.0), rot=(5.0 + 1.5 * s, 2.5 * math.sin(2 * math.pi * t * 2), 0.0)),
        ears={'L': ((10.0, 0.0), (6.0, 0.0)), 'R': ((10.0, 0.0), (6.0, 0.0))},
        tail=[(4.0, 14.0 * math.sin(2 * math.pi * t * 4 - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'half'},
        core=(SK['core_emit'], 2.0 + 4.0 * abs(math.sin(2 * math.pi * t * 2))),
    )


def anim_happy(t):
    hop = math.sin(math.pi * t)
    return P(
        body=dict(loc=(0.0, 0.30 * hop, 0.0), rot=(-8.0 * hop, 0.0, 0.0), scale=1.0 - 0.06 * math.cos(2 * math.pi * t)),
        legs={'fl': (12.0 * hop, 0.0), 'fr': (12.0 * hop, 0.0), 'bl': (-12.0 * hop, 0.0), 'br': (-12.0 * hop, 0.0)},
        ears={'L': ((-10.0 * hop, 14.0 * hop), (-6.0 * hop, 6.0 * hop)), 'R': ((-10.0 * hop, 14.0 * hop), (-6.0 * hop, 6.0 * hop))},
        tail=[(6.0, 18.0 * math.sin(2 * math.pi * t * 3 - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'arc'},
        core=('#7CFFB2', 5.0),
    )


def anim_roll(t):
    a, b = 0.10, 0.84
    if t < a:
        u, tuck = 0.0, smooth(t / a)
    elif t < b:
        u, tuck = (t - a) / (b - a), 1.0
    else:
        u, tuck = 1.0, 1.0 - smooth((t - b) / (1.0 - b))
    phi = 360.0 * smooth(u)
    cy = roll_center(phi) if tuck > 0 else YC
    cy = YC + (cy - YC) * tuck
    wob = math.sin(2 * math.pi * u * 2)
    return P(
        body=dict(loc=(0.0, cy - YC, 0.0), rot=(0.0, 0.0, phi), scale=1.0 - 0.04 * tuck * (1.0 - u) + 0.03 * math.sin(math.pi * min(1.0, max(0.0, (t - b) / (1.0 - b))))),
        legs={'fl': (-58.0 * tuck, -6.0 * tuck), 'fr': (-58.0 * tuck, -6.0 * tuck), 'bl': (58.0 * tuck, -6.0 * tuck), 'br': (58.0 * tuck, -6.0 * tuck)},
        ears={'L': ((-6.0, 12.0 + 8.0 * wob), (0.0, 8.0 * wob)), 'R': ((-6.0, 12.0 + 8.0 * wob), (0.0, 8.0 * wob))},
        tail=[(8.0 * tuck, 10.0 * math.sin(2 * math.pi * u * 2 - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'arc' if (t < b or t > 0.92) else 'line'},
        core=(SK['core_emit'], 4.0),
    )


def anim_sleep(t):
    s = math.sin(2 * math.pi * t)
    return P(
        body=dict(loc=(0.0, SLEEP_DROP, 0.0), rot=(0.0, 0.0, 4.0 + 0.8 * s), scale=1.0 + 0.022 * s),
        legs=dict(SPLOOT),
        ears={'L': ((16.0, -3.0), (8.0, 0.0)), 'R': ((16.0, -3.0), (8.0, 0.0))},
        tail=[(-6.0, 3.0 * s)] * 4,
        eyes={'mode': 'sleep'},
        core=(SK['core_emit'], 0.7 + 0.5 * s),
    )


def anim_wake(t):
    if t < 0.40:
        u = smooth(t / 0.40)
        body = dict(loc=(0.0, SLEEP_DROP + (SLEEP_DROP * -0.55) * u, 0.0), rot=(-12.0 * u, 0.0, 4.0 * (1 - u)), scale=1.0 + 0.08 * u)
        legs = {k: (v[0] * (1 - u), v[1] * (1 - u)) for k, v in SPLOOT.items()}
        ears = {'L': ((16.0 - 26.0 * u, 0.0), (8.0 - 14.0 * u, 0.0)), 'R': ((16.0 - 26.0 * u, 0.0), (8.0 - 14.0 * u, 0.0))}
        tail = [(6.0 * u, 0.0)] * 4
        eyes = {'mode': 'sleep' if u < 0.5 else 'line'}
    elif t < 0.75:
        u = (t - 0.40) / 0.35
        sh = math.sin(2 * math.pi * 3 * u) * (1.0 - 0.5 * u)
        body = dict(loc=(0.0, SLEEP_DROP * 0.45, 0.0), rot=(-6.0 * (1 - u), 9.0 * sh, 0.0), scale=1.05)
        legs = {k: (0.0, 0.0) for k in SPLOOT}
        ears = {'L': ((-6.0, 8.0 * sh), (0.0, 6.0 * sh)), 'R': ((-6.0, 8.0 * sh), (0.0, 6.0 * sh))}
        tail = [(6.0, 12.0 * sh)] * 4
        eyes = {'mode': 'arc'}
    else:
        u = smooth((t - 0.75) / 0.25)
        body = dict(loc=(0.0, SLEEP_DROP * 0.45 * (1 - u) + 0.06 * math.sin(math.pi * u), 0.0), rot=(0.0, 0.0, 0.0), scale=1.05 - 0.05 * u)
        legs = {k: (0.0, 0.0) for k in SPLOOT}
        ears = {'L': ((0.0, 0.0), (0.0, 0.0)), 'R': ((0.0, 0.0), (0.0, 0.0))}
        tail = [(2.0, 6.0 * math.sin(2 * math.pi * u))] * 4
        eyes = {'mode': 'bead'}
    return P(body=body, legs=legs, ears=ears, tail=tail, eyes=eyes, core=(SK['core_emit'], 3.0))


def anim_error(t):
    d = 1.0 - t
    sh = math.sin(2 * math.pi * t * 3) * d
    return P(
        body=dict(loc=(0.0, -0.035 * d, 0.0), rot=(7.0 * d, 8.0 * sh, 0.0), scale=1.0 - 0.02 * d),
        ears={'L': ((20.0 * d, -4.0 * d), (10.0 * d, 0.0)), 'R': ((20.0 * d, -4.0 * d), (10.0 * d, 0.0))},
        tail=[(-10.0 * d, 0.0)] * 4,
        eyes={'mode': 'x'},
        core=('#FF4D6A', 4.0),
    )


def anim_walk(t):
    s = math.sin(2 * math.pi * t)
    c = math.cos(2 * math.pi * t)
    return P(
        body=dict(loc=(0.0, 0.045 * abs(s), 0.0), rot=(3.0 * s, 0.0, 3.5 * c)),
        legs={'fl': (38.0 * s, 0.0), 'br': (38.0 * s, 0.0), 'fr': (-38.0 * s, 0.0), 'bl': (-38.0 * s, 0.0)},
        ears={'L': ((-4.0 * s, 3.0), (5.0 * math.sin(2 * math.pi * t - 0.9), 0.0)),
              'R': ((4.0 * s, 3.0), (5.0 * math.sin(2 * math.pi * t - 0.9), 0.0))},
        tail=[(3.0, 12.0 * math.sin(2 * math.pi * t * 2 - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'bead'},
        core=(SK['core_emit'], 2.4),
    )


def anim_lie(t):
    """从站立过渡到趴睡（进入休息时播放一次，之后落到 sleep 循环）。"""
    u = smooth(t)
    ears = ((16.0 * u, -3.0 * u), (8.0 * u, 0.0))
    return P(
        body=dict(loc=(0.0, SLEEP_DROP * u, 0.0), rot=(0.0, 0.0, 4.0 * u), scale=1.0),
        legs={k: (v[0] * u, v[1] * u) for k, v in SPLOOT.items()},
        ears={'L': ears, 'R': ears},
        tail=[(-6.0 * u, 0.0)] * 4,
        eyes={'mode': 'bead' if u < 0.55 else 'sleep'},
        core=(SK['core_emit'], 2.2 - 1.5 * u),
    )


def anim_pace(t):
    """原地打转思考：绕竖直偏航轴 360° 转圈踱步，首尾无缝。"""
    step = math.sin(2 * math.pi * 4 * t)
    bob = 0.022 * abs(step)
    return P(
        body=dict(loc=(0.0, bob, 0.0), rot=(6.0, 360.0 * t, 3.0 * math.sin(2 * math.pi * 2 * t)), scale=1.0),
        legs={'fl': (24.0 * step, 0.0), 'br': (24.0 * step, 0.0), 'fr': (-24.0 * step, 0.0), 'bl': (-24.0 * step, 0.0)},
        ears={'L': ((6.0, 4.0), (4.0, 0.0)), 'R': ((6.0, -4.0), (4.0, 0.0))},
        tail=[(4.0, 12.0 * math.sin(2 * math.pi * 4 * t - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'half'},
        core=(SK['core_emit'], 2.4 + 2.0 * abs(math.sin(2 * math.pi * 2 * t))),
    )


def anim_work(t):
    """坐下来抱电脑办公：后臀坐下、前蹄在笔记本键盘上交替敲击、认真盯屏。"""
    k1 = math.sin(2 * math.pi * 6 * t)
    k2 = math.sin(2 * math.pi * 6 * t + math.pi)
    s = math.sin(2 * math.pi * t)
    return P(
        body=dict(loc=(0.0, -0.21 + 0.006 * s, 0.06), rot=(12.0 + 1.4 * s, 1.8 * math.sin(2 * math.pi * 2 * t), 0.0), scale=1.0),
        legs={'fl': (56.0 + 6.0 * k1, 8.0), 'fr': (56.0 + 6.0 * k2, -8.0),
              'bl': (-26.0, 36.0), 'br': (-26.0, 36.0)},
        ears={'L': ((8.0, 2.0 * s), (4.0, 0.0)), 'R': ((8.0, -2.0 * s), (4.0, 0.0))},
        tail=[(-4.0, 8.0 * math.sin(2 * math.pi * 2 * t - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'line' if 0.84 <= t < 0.90 else 'bead'},
        core=('#5CE6FF', 3.4),
        prop='laptop',
    )


def anim_mem(t):
    """Memory Core：捧起记忆光球、数据块绕身体环行检索。"""
    s = math.sin(2 * math.pi * t)
    return P(
        body=dict(loc=(0.0, 0.012 * s, 0.0), rot=(3.0 + 2.0 * s, 6.0 * math.sin(2 * math.pi * t), 0.0), scale=1.0),
        legs={'fl': (54.0 + 4.0 * s, -8.0), 'fr': (54.0 + 4.0 * s, 8.0), 'bl': (0.0, 0.0), 'br': (0.0, 0.0)},
        ears={'L': ((-6.0, 3.0), (-4.0, 0.0)), 'R': ((-6.0, -3.0), (-4.0, 0.0))},
        tail=[(4.0, 10.0 * s) for _ in range(4)],
        eyes={'mode': 'wide'},
        core=('#4FE8FF', 4.2),
        prop='orbit', orbit=2.0 * math.pi * t, orbit_color='#4FE8FF',
    )


def anim_search(t):
    """Search Core：举蹄探索、左右张望寻找信息。"""
    look = math.sin(2 * math.pi * t)
    probe = math.sin(4 * math.pi * t)
    return P(
        body=dict(loc=(0.0, 0.01 * abs(probe), 0.0), rot=(-4.0, 26.0 * look, 2.0 * look), scale=1.02),
        legs={'fl': (42.0 + 14.0 * probe, 10.0), 'fr': (8.0, 0.0), 'bl': (0.0, 0.0), 'br': (0.0, 0.0)},
        ears={'L': ((-10.0, 6.0), (-6.0, 0.0)), 'R': ((4.0, -4.0), (4.0, 0.0))},
        tail=[(4.0, 12.0 * math.sin(4 * math.pi * t - 0.5 * k)) for k in range(4)],
        eyes={'mode': 'wide'},
        core=('#62B8FF', 3.8),
    )


def anim_policy(t):
    """Policy / 审批：端正举手请求用户拍板，琥珀色核心呼吸提示。"""
    s = math.sin(2 * math.pi * t)
    return P(
        body=dict(loc=(0.0, 0.015 + 0.008 * s, 0.0), rot=(-5.0, 0.0, 2.0 * s), scale=1.03),
        legs={'fl': (104.0 + 6.0 * s, 4.0), 'fr': (6.0, 0.0), 'bl': (0.0, 0.0), 'br': (0.0, 0.0)},
        ears={'L': ((-8.0, 5.0), (-4.0, 0.0)), 'R': ((8.0, -4.0), (6.0, 0.0))},
        tail=[(2.0, 5.0 * s) for _ in range(4)],
        eyes={'mode': 'wide'},
        core=('#FFB020', 3.2 + 1.8 * abs(s)),
    )


def anim_charge(t):
    """Energy Core 充能：趴坐闭眼充能，翠绿能量光点环绕。"""
    s = math.sin(2 * math.pi * t)
    return P(
        body=dict(loc=(0.0, SLEEP_DROP * 0.72 + 0.008 * s, 0.0), rot=(-4.0, 0.0, 0.0), scale=1.0 + 0.015 * s),
        legs={k: (v[0] * 0.72, v[1] * 0.9) for k, v in SPLOOT.items()},
        ears={'L': ((10.0, -2.0), (4.0, 0.0)), 'R': ((10.0, 2.0), (4.0, 0.0))},
        tail=[(-4.0, 4.0 * s) for _ in range(4)],
        eyes={'mode': 'arc'},
        core=('#3DFF9E', 2.5 + 2.5 * (0.5 + 0.5 * s)),
        prop='orbit', orbit=2.0 * math.pi * t, orbit_color='#3DFF9E',
    )


def anim_run(t):
    """全方向奔跑：前倾冲刺、大跨步对角飞奔、垂耳向后弹跳。"""
    ph = 2 * math.pi * 2 * t
    s = math.sin(ph)
    c = math.cos(2 * math.pi * t)
    air = abs(math.sin(math.pi * 4 * t))
    return P(
        body=dict(loc=(0.0, 0.07 * air - 0.01, 0.0), rot=(17.0 + 3.0 * math.sin(ph), 0.0, 4.5 * c), scale=1.0),
        legs={'fl': (54.0 * s, 0.0), 'br': (48.0 * s, 0.0), 'fr': (-54.0 * s, 0.0), 'bl': (-48.0 * s, 0.0)},
        ears={'L': ((16.0 + 10.0 * air, 3.0), (10.0 * air, 0.0)), 'R': ((16.0 + 10.0 * air, -3.0), (10.0 * air, 0.0))},
        tail=[(10.0 + 8.0 * math.sin(ph - 0.4 * k), 4.0) for k in range(4)],
        eyes={'mode': 'bead'},
        core=(SK['core_emit'], 3.4),
    )


ANIMS = {
    'idle': (32, 20, anim_idle),
    'listen': (20, 20, anim_listen),
    'think': (20, 20, anim_think),
    'happy': (28, 24, anim_happy),
    'roll': (32, 24, anim_roll),
    'lie': (16, 20, anim_lie),
    'sleep': (28, 20, anim_sleep),
    'wake': (24, 24, anim_wake),
    'error': (20, 20, anim_error),
    'walk': (16, 20, anim_walk),
    'pace': (28, 20, anim_pace),
    'work': (24, 24, anim_work),
    'mem': (24, 20, anim_mem),
    'search': (20, 20, anim_search),
    'policy': (20, 20, anim_policy),
    'charge': (24, 20, anim_charge),
    'run': (16, 24, anim_run),
}
POSES = {'rest': P(), 'sleep': anim_sleep(0.0), 'roll_mid': anim_roll(0.45), 'roll_side': anim_roll(0.28),
         'happy': anim_happy(0.5), 'think': anim_think(0.0), 'error': anim_error(0.2), 'walk': anim_walk(0.25),
         'listen': anim_listen(0.0), 'wake': anim_wake(0.5), 'lie': anim_lie(0.5), 'lie_end': anim_lie(1.0),
         'roll_a': anim_roll(0.15), 'roll_b': anim_roll(0.35), 'roll_c': anim_roll(0.55), 'roll_d': anim_roll(0.70),
         'roll_e': anim_roll(0.85), 'happy_land': anim_happy(0.92), 'wake_end': anim_wake(0.95), 'think_b': anim_think(0.5),
         'pace': anim_pace(0.12), 'work': anim_work(0.2), 'mem': anim_mem(0.2), 'search': anim_search(0.2),
         'policy': anim_policy(0.2), 'charge': anim_charge(0.2), 'run': anim_run(0.25)}

# ---------------- 灯光 / 相机 / 渲染 ----------------
def area_light(name, loc, energy, size, color='#FFFFFF'):
    ld = bpy.data.lights.new(name, 'AREA')
    ld.energy = energy
    ld.size = size
    ld.color = srgb_lin(color)
    lo = bpy.data.objects.new(name, ld)
    scene.collection.objects.link(lo)
    lo.location = loc
    direction = Vector((0.0, 0.0, YC)) - Vector(loc)
    lo.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    return lo


area_light('KeySoftbox', (3.2, -5.2, 5.4), 280, 5.0)
area_light('FillSoftbox', (-4.4, -4.2, 3.2), 210, 5.5, '#FFF2EC')
area_light('RimSoftbox', (0.0, 5.0, 5.0), 250, 4.5, '#F5EEFF')
area_light('FrontBounce', (0.0, -6.5, 1.0), 130, 6.0, '#FFF6F2')

world = bpy.data.worlds.new('StudioWorld')
scene.world = world
world.use_nodes = True
bg = world.node_tree.nodes.get('Background')
bg.inputs['Color'].default_value = srgb_lin('#F5F1FD') + [1.0]
bg.inputs['Strength'].default_value = 1.0

cam_data = bpy.data.cameras.new('PigCam')
cam_data.type = 'ORTHO'
cam = bpy.data.objects.new('PigCam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam

CAMS = {
    'pet': dict(az=10.0, el=14.0, target=(0.0, -0.05, 1.12)),   # 正面朝向用户（原来 32° 侧身被用户嫌怪）
    'front': dict(az=0.0, el=5.0, target=(0.0, 0.0, 1.08)),
    'side': dict(az=90.0, el=5.0, target=(0.0, 0.0, 1.08)),
    'back': dict(az=180.0, el=10.0, target=(0.0, 0.0, 1.08)),
    'iso': dict(az=40.0, el=28.0, target=(0.0, -0.05, 1.05)),
    'top': dict(az=25.0, el=65.0, target=(0.0, 0.0, 1.0)),
}


def set_cam(name, scale=None):
    c = CAMS[name]
    az = rad(args.az if name == 'pet' else c['az'])
    el = rad(c['el'])
    tgt = Vector(c['target'])
    loc = tgt + 9.0 * Vector((math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)))
    cam.location = loc
    cam_data.ortho_scale = scale if scale else args.scale
    cam.rotation_euler = (tgt - loc).to_track_quat('-Z', 'Y').to_euler()


scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = args.samples
scene.cycles.use_adaptive_sampling = True
scene.cycles.adaptive_threshold = 0.035
scene.cycles.use_denoising = True
scene.cycles.denoiser = 'OPENIMAGEDENOISE'
scene.render.film_transparent = True
scene.render.resolution_x = args.res
scene.render.resolution_y = args.res
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGBA'
scene.render.image_settings.color_depth = '8'
scene.render.use_persistent_data = True
scene.view_settings.view_transform = 'Standard'
scene.view_settings.look = 'None'
scene.view_settings.exposure = 0.0


def render_to(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)


print(f'[pig3d] scene built in {time.time() - t_start:.1f}s, parts={len(parts)}', flush=True)

if args.mode == 'still':
    out = Path(args.outdir) if args.outdir else ROOT / 'preview'
    apply_pose(POSES[args.pose])
    set_cam(args.cam)
    render_to(out / f'{args.tag}.png')
    print('[pig3d] still done', flush=True)
elif args.mode == 'frames':
    names = [n for n in args.anims.split(',') if n] or list(ANIMS)
    if args.outdir:
        out = Path(args.outdir)
    else:
        suffix = '' if abs(args.az - 10.0) < 0.5 else f'_az{int(round(args.az))}'
        out = ROOT / 'frames' / f'{args.skin}_{args.ear}{suffix}'
    set_cam('pet')
    frag_anims = {}
    t0 = time.time()
    done = 0
    for name in names:
        n, fps, fn = ANIMS[name]
        frag_anims[name] = dict(frames=n, fps=fps)
        for i in range(n):
            if i % args.every != 0:
                continue
            apply_pose(fn(i / n))
            render_to(out / name / f'{i:03d}.png')
            done += 1
        print(f'[pig3d] {name}: {n} frames ({time.time() - t0:.0f}s total)', flush=True)
        # 每完成一个动作立即原子落盘分片，避免崩溃丢进度或并发抢写 meta.json
        mkey = args.meta_key or '_'.join(names)
        fp = out / f'meta_fragment_{mkey}.json'
        tmp_fp = out / f'meta_fragment_{mkey}.json.tmp.{os.getpid()}'
        tmp_fp.write_text(json.dumps({'anims': frag_anims, 'res': args.res, 'skin': args.skin, 'ear': args.ear, 'az': args.az}, indent=1), encoding='utf-8')
        tmp_fp.replace(fp)
    print(f'[pig3d] frames done: {done} renders in {time.time() - t0:.0f}s', flush=True)
elif args.mode == 'turn':
    # 转向过渡帧：方位角 0..35 每 3° 一帧（负角度由播放器镜像），idle / walk 各一套姿态
    out = ROOT / 'frames' / f'{args.skin}_{args.ear}_turn'
    az_list = [round(float(a), 2) for a in np.arange(0.0, 35.01, 3.0)]
    poses = {'idle': POSES['rest'], 'walk': anim_walk(0.25)}
    meta = {'anims': {}, 'az': az_list, 'res': args.res, 'skin': args.skin, 'ear': args.ear}
    t0 = time.time()
    for pname, pose in poses.items():
        apply_pose(pose)
        for i, az in enumerate(az_list):
            args.az = az
            set_cam('pet')
            render_to(out / pname / f'{i:03d}.png')
        meta['anims'][pname] = dict(frames=len(az_list), fps=24)
        print(f'[pig3d] turn/{pname}: {len(az_list)} frames ({time.time() - t0:.0f}s)', flush=True)
    (out / 'meta.json').write_text(json.dumps(meta, indent=1), encoding='utf-8')
    print(f'[pig3d] turn done in {time.time() - t0:.0f}s', flush=True)
elif args.mode == 'probe':
    apply_pose(POSES[args.pose])
    set_cam(args.cam)
    bpy.context.view_layer.update()
    dg = bpy.context.evaluated_depsgraph_get()
    mw = cam.matrix_world
    d = (mw.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
    for item in [s for s in args.px.split(';') if s]:
        px, py = [float(v) for v in item.split(',')]
        o = mw @ Vector(((px / args.res - 0.5) * args.scale, (0.5 - py / args.res) * args.scale, -1.0))
        hit, loc, nrm, idx, obj, mat = scene.ray_cast(dg, o, d)
        if hit:
            print(f'[probe] px=({px:.0f},{py:.0f}) obj={obj.name} loc_bl=({loc.x:.3f},{loc.y:.3f},{loc.z:.3f}) '
                  f'sdf=({loc.x:.3f},{loc.z:.3f},{-loc.y:.3f})', flush=True)
            ca = obj.data.color_attributes.get('Col')
            if ca is not None:
                poly = obj.data.polygons[idx]
                cols = [tuple(round(c, 3) for c in ca.data[vi].color[:3]) for vi in poly.vertices]
                print(f'[probe]   face verts={list(poly.vertices)} colors={cols}', flush=True)
                X, Y, Z = co_sdf(obj)
                for vi in poly.vertices:
                    rr = math.sqrt(((X[vi] - CFG['nostril_x']) / CFG['nostril_rx']) ** 2 + ((Y[vi] - CFG['snout_y']) / CFG['nostril_ry']) ** 2)
                    print(f'[probe]   v{vi} sdf=({X[vi]:.3f},{Y[vi]:.3f},{Z[vi]:.3f}) rr={rr:.2f}', flush=True)
        else:
            print(f'[probe] px=({px:.0f},{py:.0f}) miss', flush=True)

"""PIG 3D 装甲猪 SDF 建模（基于昨天的圆滚滚小猪管线改造）

坐标（SDF 空间）：x = 猪的左侧(+)/右侧(-)，y = 上，z = 前；地面 y = 0。
与昨天的圆滚滚小猪相比的改造：
  1) 只有四条腿（无手臂），腿仍是圆台 + 与肚皮平滑过渡；
  2) 身体在 ±x / ±y / ±z 六个方向做「削平切面」（smax 平面切削），保留圆润轮廓但有硬朗面板；
  3) 装甲板：头顶甲、背甲（带中缝）、左右肩甲、左右臀甲、四条腿护环、胸口核心灯；
     每块甲 = 身体外表面外扩 t 的壳 ∩ 区域；白甲下垫一层更大的紫色包边；
  4) 耳朵三种候选（flop 垂耳 / perk 立耳 / fold 加大折耳），尾巴独立成件便于骨骼摆动。

输出：design/assets/pig3d/mesh/*.obj + pig3d_config.json（Blender 端绑定/上色/渲染用）
"""
import json
import math
import sys
import time
from pathlib import Path

import numpy as np
from numba import njit, prange
import trimesh
from skimage.measure import marching_cubes

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_pig_sdf as core  # noqa: E402  复用 smin/smax/sd_superellipsoid/sd_round_cone/sd_ellipsoid/catmull_rom

smin = core.smin
smax = core.smax
sd_superellipsoid = core.sd_superellipsoid
sd_round_cone = core.sd_round_cone
sd_ellipsoid = core.sd_ellipsoid
catmull_rom = core.catmull_rom

OUT = Path(r'D:\Work\PIG\design\assets\pig3d')
MESH = OUT / 'mesh'
MESH.mkdir(parents=True, exist_ok=True)

# ---------------- 身体参数 ----------------
YC, ZC = 1.02, -0.02
RX, RY, RZ, NPOW = 0.89, 0.82, 1.04, 2.20
FLAT_X, FLAT_Y, FLAT_Z = 0.845, 0.775, 0.985   # 削平切面（比椭球极值小 4~6cm）
FLAT_K = 0.06

LEGS = [
    dict(name='fl', x=0.33, z=0.48, y_bot=0.03, y_top=0.80, r_bot=0.150, r_top=0.188),
    dict(name='fr', x=-0.33, z=0.48, y_bot=0.03, y_top=0.80, r_bot=0.150, r_top=0.188),
    dict(name='bl', x=0.44, z=-0.48, y_bot=0.03, y_top=0.78, r_bot=0.135, r_top=0.162),
    dict(name='br', x=-0.44, z=-0.48, y_bot=0.03, y_top=0.78, r_bot=0.135, r_top=0.162),
]

SNOUT_Y = 0.88
SNOUT_RX, SNOUT_RY, SNOUT_RZ, SNOUT_N = 0.31, 0.205, 0.20, 2.4
NOSTRIL_X, NOSTRIL_RX, NOSTRIL_RY = 0.108, 0.046, 0.071
EYE_X, EYE_Y, EYE_R = 0.36, 1.20, 0.081


@njit(inline='always')
def d_body_only(x, y, z):
    yc = 1.02
    taper = 1.0 - 0.05 * max(0.0, (yc - y) / 0.82) ** 1.6
    bx = x / taper
    d = sd_superellipsoid(bx, y - yc, z + 0.02, 0.89, 0.82, 1.04, 2.20)
    # 削平切面：六个方向的平面切削（smax 保留圆润过渡）
    d = smax(d, abs(x) - 0.845, 0.06)
    d = smax(d, abs(y - yc) - 0.775, 0.06)
    d = smax(d, abs(z + 0.02) - 0.985, 0.06)
    return d


@njit(inline='always')
def d_skin(x, y, z, snout_cz, eye_sock_z):
    d = d_body_only(x, y, z)
    legs_d = 1e9
    for sx in (-1.0, 1.0):
        d1 = sd_round_cone(x, y, z, sx * 0.33, 0.03, 0.48, sx * 0.33, 0.80, 0.48, 0.150, 0.188)
        d1 = smax(d1, -y, 0.028)
        d2 = sd_round_cone(x, y, z, sx * 0.44, 0.03, -0.48, sx * 0.44, 0.78, -0.48, 0.135, 0.162)
        d2 = smax(d2, -y, 0.028)
        legs_d = min(min(d1, d2), legs_d)
    d = smin(d, legs_d, 0.080)

    d_snout = sd_superellipsoid(x, y - 0.88, z - snout_cz, 0.31, 0.205, 0.20, 2.4)
    d = smin(d, d_snout, 0.055)

    for sx in (-1.0, 1.0):
        rr_x = (x - sx * 0.108) / 0.046
        rr_y = (y - 0.88) / 0.071
        rxy = math.sqrt(rr_x * rr_x + rr_y * rr_y)
        dz_b = max((snout_cz + 0.05) - z, z - 1.55)
        d_cyl = max((rxy - 1.0) * 0.045, dz_b)
        d = smax(d, -d_cyl, 0.020)

    for sx in (-1.0, 1.0):
        d_sock = sd_ellipsoid(x - sx * 0.36, y - 1.20, z - eye_sock_z, 0.089, 0.089, 0.085)
        d = smax(d, -d_sock, 0.014)
    return d


@njit(parallel=True)
def eval_skin_grid(snout_cz, eye_sock_z, xs, ys, zs):
    nx, ny, nz = len(xs), len(ys), len(zs)
    grid = np.empty((nx, ny, nz), dtype=np.float32)
    for i in prange(nx):
        for j in range(ny):
            for k in range(nz):
                grid[i, j, k] = d_skin(xs[i], ys[j], zs[k], snout_cz, eye_sock_z)
    return grid


@njit(inline='always')
def d_region(rtype, rp, x, y, z):
    if rtype == 0:  # 圆角盒 rp = (cx, cy, cz, hx, hy, hz, r)
        qx = abs(x - rp[0]) - rp[3] + rp[6]
        qy = abs(y - rp[1]) - rp[4] + rp[6]
        qz = abs(z - rp[2]) - rp[5] + rp[6]
        ox = max(qx, 0.0)
        oy = max(qy, 0.0)
        oz = max(qz, 0.0)
        return math.sqrt(ox * ox + oy * oy + oz * oz) + min(max(qx, max(qy, qz)), 0.0) - rp[6]
    elif rtype == 1:  # 椭球区域
        return sd_ellipsoid(x - rp[0], y - rp[1], z - rp[2], rp[3], rp[4], rp[5])
    elif rtype == 2:  # 腿护环 rp = (lx, lz, y_lo, y_hi, R)
        return max(max(rp[2] - y, y - rp[3]), math.sqrt((x - rp[0]) ** 2 + (z - rp[1]) ** 2) - rp[4])
    elif rtype == 3:  # 沿 z 的圆盘 rp = (cx, cy, radius, z_min)
        return max(math.sqrt((x - rp[0]) ** 2 + (y - rp[1]) ** 2) - rp[2], rp[3] - z)
    elif rtype == 4:  # 椭球 A 减去椭球 B（开口），再减左右镜像的椭球 C（耳孔）；rp[15] <= 0 表示无 C
        d = sd_ellipsoid(x - rp[0], y - rp[1], z - rp[2], rp[3], rp[4], rp[5])
        d = max(d, -sd_ellipsoid(x - rp[6], y - rp[7], z - rp[8], rp[9], rp[10], rp[11]))
        if rp[15] > 0.0:
            d = max(d, -sd_ellipsoid(x - rp[12], y - rp[13], z - rp[14], rp[15], rp[16], rp[17]))
            d = max(d, -sd_ellipsoid(x + rp[12], y - rp[13], z - rp[14], rp[15], rp[16], rp[17]))
        return d
    elif rtype == 5:  # 沿 z 的六棱柱 rp = (cx, cy, R, z_min)
        dx = abs(x - rp[0])
        dy = abs(y - rp[1])
        h = max(dx, max(0.5 * dx + 0.8660254 * dy, abs(0.8660254 * dy - 0.5 * dx))) - rp[2]
        return max(h, rp[3] - z)
    else:  # 6: 侧边绑带 rp = (y0, hy, x_min, z_max)
        return max(max(abs(y - rp[0]) - rp[1], rp[2] - abs(x)), abs(z) - rp[3])


@njit(parallel=True)
def eval_plate_grid(snout_cz, eye_sock_z, rtype, rp, t, solid, grooves, xs, ys, zs):
    """装甲板 = 皮肤外表面外扩 t 的壳 ∩ 区域（solid=1 时为实体块，只保留体外部分）；
    grooves 每行 = (axis, pos, half_w, lo, hi) 切缝，axis<0 表示无；axis=0 沿 z 方向（x=pos），axis=1 沿 x 方向（z=pos）。"""
    nx, ny, nz = len(xs), len(ys), len(zs)
    grid = np.empty((nx, ny, nz), dtype=np.float32)
    for i in prange(nx):
        for j in range(ny):
            for k in range(nz):
                x, y, z = xs[i], ys[j], zs[k]
                d = d_skin(x, y, z, snout_cz, eye_sock_z)
                if solid > 0.5:
                    dp = smax(d_region(rtype, rp, x, y, z), -(d + 0.06), 0.02)
                else:
                    shell = smax(d - t, -(d + 0.03), 0.015)
                    dp = smax(shell, d_region(rtype, rp, x, y, z), 0.03)
                for gi in range(grooves.shape[0]):
                    g0 = grooves[gi, 0]
                    if g0 >= 0.0:
                        if g0 < 0.5:      # 沿 z 方向的缝（x = pos），lo/hi 为 z 范围
                            g = max(abs(x - grooves[gi, 1]) - grooves[gi, 2], grooves[gi, 3] - z, z - grooves[gi, 4])
                        elif g0 < 1.5:    # 沿 x 方向的缝（z = pos），lo/hi 为 x 范围
                            g = max(abs(z - grooves[gi, 1]) - grooves[gi, 2], grooves[gi, 3] - x, x - grooves[gi, 4])
                        else:             # 沿 y 方向的缝（y = pos），lo/hi 为 x 范围
                            g = max(abs(y - grooves[gi, 1]) - grooves[gi, 2], grooves[gi, 3] - x, x - grooves[gi, 4])
                        dp = max(dp, -g)
                grid[i, j, k] = dp
    return grid


def mc_mesh(grid, xs, ys, zs, taubin=8, keep_all=False):
    verts, faces, _, _ = marching_cubes(
        grid, level=0.0, spacing=(xs[1] - xs[0], ys[1] - ys[0], zs[1] - zs[0]), gradient_direction='ascent')
    verts = verts + np.array([xs[0], ys[0], zs[0]])
    m = trimesh.Trimesh(vertices=verts, faces=faces, process=True)
    comps = m.split(only_watertight=False)
    if len(comps) > 1:
        if keep_all:   # 装甲板被切缝分成几块时全部保留（否则会丢掉两侧的甲片）
            m = trimesh.util.concatenate([c for c in comps if len(c.faces) > 150])
        else:
            m = max(comps, key=lambda c: len(c.faces))
    if taubin:
        trimesh.smoothing.filter_taubin(m, lamb=0.5, nu=0.53, iterations=taubin)
    return m


@njit
def d_body_py(x, y, z):
    return d_body_only(x, y, z)


def front_z_surface(x, y, sign=1.0):
    """身体（不含鼻子/眼窝）在 (x, y) 处的表面 z（sign=+1 前表面，-1 后表面）。"""
    lo, hi = 0.0, 1.8 * sign
    for _ in range(48):
        mid = 0.5 * (lo + hi)
        if d_body_py(x, y, mid) > 0:
            hi = mid
        else:
            lo = mid
    return 0.5 * (lo + hi)


def grad_body(x, y, z, h=1e-3):
    gx = d_body_py(x + h, y, z) - d_body_py(x - h, y, z)
    gy = d_body_py(x, y + h, z) - d_body_py(x, y - h, z)
    gz = d_body_py(x, y, z + h) - d_body_py(x, y, z - h)
    n = math.sqrt(gx * gx + gy * gy + gz * gz)
    return [gx / n, gy / n, gz / n]


# ---------------- 耳朵（三种候选） ----------------
EAR_STYLES = {
    'flop': dict(  # 圆润垂耳：先立起再向外折下，贴着脑袋侧面
        ctrl=[[0.46, 1.58, 0.14], [0.66, 1.77, 0.20], [0.85, 1.71, 0.28], [0.93, 1.48, 0.34], [0.95, 1.28, 0.38]],
        width_max=0.235, width_base=0.22, width_pow=0.55, h_in=0.036, h_out=0.058, cup=0.050,
        n_guess=(0.42, 0.10, 0.90)),
    'perk': dict(  # 小三角立耳：向上向外翘，内侧粉
        ctrl=[[0.44, 1.62, 0.12], [0.55, 1.86, 0.14], [0.66, 2.07, 0.17], [0.75, 2.24, 0.20]],
        width_max=0.265, width_base=0.30, width_pow=0.60, h_in=0.038, h_out=0.062, cup=0.060,
        n_guess=(0.10, 0.10, 0.99)),
    'fold': dict(  # 加大版折耳（昨天的版本放大 1.3 倍）
        ctrl=[[0.50, 1.55, 0.22], [0.70, 1.83, 0.30], [0.93, 1.78, 0.36], [1.03, 1.50, 0.42], [1.05, 1.24, 0.45]],
        width_max=0.200, width_base=0.20, width_pow=0.55, h_in=0.036, h_out=0.058, cup=0.040,
        n_guess=(0.80, 0.05, 0.60)),
}


def sweep_ear(sx, style, nu=72, nphi=44, e=2.2):
    st = EAR_STYLES[style]
    ctrl = np.array([[sx * p[0], p[1], p[2]] for p in st['ctrl']], dtype=np.float64)
    S = catmull_rom(ctrl, nu)
    us = np.linspace(0.0, 1.0, nu)
    T = np.gradient(S, axis=0)
    T /= np.linalg.norm(T, axis=1, keepdims=True)
    N = np.zeros_like(S)
    n0 = np.array([sx * st['n_guess'][0], st['n_guess'][1], st['n_guess'][2]], dtype=np.float64)
    v = n0 - np.dot(n0, T[0]) * T[0]
    N[0] = v / np.linalg.norm(v)
    for i in range(1, nu):  # 平行输运：内侧朝向全程不扭转
        v = N[i - 1] - np.dot(N[i - 1], T[i]) * T[i]
        N[i] = v / np.linalg.norm(v)
    W = np.cross(T, N)

    base = st['width_base']
    widths = st['width_max'] * (np.sin(np.pi * (base + (1.0 - base) * us)) ** st['width_pow'])
    widths = np.maximum(widths, 0.014)
    hs_in = st['h_in'] * (1.0 - 0.25 * us)
    hs_out = st['h_out'] * (1.0 - 0.25 * us)
    cup_i = st['cup'] * (np.sin(np.pi * np.clip(us * 1.05, 0.0, 1.0)) ** 0.75)

    phis = np.linspace(0.0, 2.0 * math.pi, nphi, endpoint=False)
    verts = []
    for i in range(nu):
        w = widths[i]
        for phi in phis:
            cx, cy = math.cos(phi), math.sin(phi)
            sxc = math.copysign(abs(cx) ** (2.0 / e), cx)
            syc = math.copysign(abs(cy) ** (2.0 / e), cy)
            t_b = 0.5 + 0.5 * syc
            h_loc = hs_out[i] * (1.0 - t_b) + hs_in[i] * t_b
            p = S[i] + W[i] * (w * sxc) + N[i] * (h_loc * syc - cup_i[i] * (1.0 - sxc * sxc))
            verts.append(p)
    faces = []
    for i in range(nu - 1):
        for j in range(nphi):
            j2 = (j + 1) % nphi
            a0, b0 = i * nphi + j, i * nphi + j2
            a1, b1 = (i + 1) * nphi + j, (i + 1) * nphi + j2
            faces.append([a0, b0, b1])
            faces.append([a0, b1, a1])
    root_c = len(verts)
    verts.append(S[0] - (S[1] - S[0]) * 0.6)
    tip_c = len(verts)
    verts.append(S[-1] + (S[-1] - S[-2]) * 0.5)
    for j in range(nphi):
        j2 = (j + 1) % nphi
        faces.append([root_c, j, j2])
        last = (nu - 1) * nphi
        faces.append([tip_c, last + j2, last + j])

    m = trimesh.Trimesh(vertices=np.array(verts), faces=np.array(faces), process=True)
    m.fix_normals()
    data = dict(S=S, W=W, N=N, widths=widths, hs_in=hs_in, hs_out=hs_out, cup=cup_i)
    return m, data


# ---------------- 尾巴 ----------------
def make_tail(rump_z):
    origin_z = rump_z - 0.04
    pts = [np.array([0.0, 1.02, rump_z + 0.10]), np.array([0.0, 1.02, origin_z + 0.02])]
    axis = np.array([0.26, 0.24, -0.93])
    axis = axis / np.linalg.norm(axis)
    e1 = np.cross(axis, np.array([0.0, 1.0, 0.0]))
    e1 = e1 / np.linalg.norm(e1)
    e2 = np.cross(axis, e1)
    origin = np.array([0.0, 1.02, origin_z])
    for k in range(1, 40):
        tt = k / 39.0
        ang = tt * 1.85 * math.pi
        rad = 0.10 * (1.0 - 0.28 * tt)
        pts.append(origin + axis * (0.10 * tt) + rad * (math.cos(ang) * e1 + math.sin(ang) * e2))
    return catmull_rom(np.array(pts)[::4], 84)


def sweep_tube(P, radii, nphi=22):
    n = len(P)
    T = np.gradient(P, axis=0)
    T /= np.linalg.norm(T, axis=1, keepdims=True)
    N = np.zeros_like(P)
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
            faces.append([a0, b0, b1])
            faces.append([a0, b1, a1])
    c0 = len(verts)
    verts.append(P[0] - T[0] * radii[0] * 0.6)
    c1 = len(verts)
    verts.append(P[-1] + T[-1] * radii[-1] * 0.8)
    for j in range(nphi):
        j2 = (j + 1) % nphi
        faces.append([c0, j, j2])
        last = (n - 1) * nphi
        faces.append([c1, last + j2, last + j])
    m = trimesh.Trimesh(vertices=np.array(verts), faces=np.array(faces), process=True)
    m.fix_normals()
    return m


# ---------------- 装甲定义（v2：真穿戴式盔甲，替代第一版「贴片」装甲） ----------------
def plate_defs():
    """每块甲 = 名称 / 材质 / 绑定骨骼 / 区域类型 / 区域参数 / 厚度 / 是否实体 / 切缝列表。
    材质：white 珍珠白主甲、teal 青绿镶边与配件、dark 深灰绑带、core 发光核心。
    做法：主甲厚 0.07~0.095 且边缘倒角，镶边只比主甲薄一层并略大一圈（只在甲片边缘露出来），
    皮肤在甲片覆盖区染成深灰内衬 —— 这样看起来是一套穿在身上的盔甲，而不是贴在皮肤上的薄片。"""
    P = []

    def add(name, mat, bone, rtype, rp, t, solid=False, grooves=()):
        rp = list(rp) + [0.0] * (18 - len(rp))
        P.append(dict(name=name, mat=mat, bone=bone, rtype=rtype, rp=rp, t=float(t), solid=bool(solid),
                      grooves=[list(g) for g in grooves]))

    # 头盔：罩住头顶/后脑/两颊，露脸开口 + 耳孔（耳朵从头盔里伸出来）；两侧各三条散热缝 + 顶部两条接缝
    add('helmet', 'white', 'body', 4,
        [0, 1.35, 0.30, 0.95, 0.78, 0.72,
         0, 0.98, 1.05, 0.72, 0.44, 0.60,
         0.56, 1.78, 0.14, 0.24, 0.24, 0.24], 0.085,
        grooves=[(0, 0.22, 0.010, -0.35, 0.45), (0, -0.22, 0.010, -0.35, 0.45),
                 (1, 0.30, 0.010, 0.50, 1.00), (1, 0.30, 0.010, -1.00, -0.50),
                 (1, 0.42, 0.010, 0.50, 1.00), (1, 0.42, 0.010, -1.00, -0.50),
                 (1, 0.54, 0.010, 0.50, 1.00), (1, 0.54, 0.010, -1.00, -0.50)])
    add('helmet_trim', 'teal', 'body', 4,
        [0, 1.35, 0.30, 0.985, 0.815, 0.755,
         0, 0.98, 1.05, 0.685, 0.405, 0.565,
         0.56, 1.78, 0.14, 0.205, 0.205, 0.205], 0.050)
    add('helmet_fin', 'teal', 'body', 0, [0, 1.90, 0.10, 0.04, 0.14, 0.34, 0.02], 0.0, solid=True)
    # 胸甲 + 六边形发光核心
    add('chest', 'white', 'body', 4,
        [0, 0.60, 0.88, 0.60, 0.28, 0.40,
         0, 0.90, 1.02, 0.42, 0.30, 0.38], 0.075,
        grooves=[(0, 0.30, 0.010, 0.82, 1.35), (0, -0.30, 0.010, 0.82, 1.35), (2, 0.42, 0.010, -0.52, 0.52)])
    add('chest_trim', 'teal', 'body', 4,
        [0, 0.60, 0.88, 0.635, 0.315, 0.435,
         0, 0.90, 1.02, 0.385, 0.265, 0.345], 0.045)
    add('core_frame', 'teal', 'body', 5, [0, 0.50, 0.160, 0.5], 0.090)
    add('core', 'core', 'body', 5, [0, 0.50, 0.110, 0.5], 0.115)
    # 肩甲（上片压下片）、臀甲
    for sx, tag in ((1, 'l'), (-1, 'r')):
        add(f'pauldron_upper_{tag}', 'white', 'body', 1, [sx * 0.86, 1.06, 0.42, 0.30, 0.22, 0.36], 0.095)
        add(f'pauldron_lower_{tag}', 'white', 'body', 1, [sx * 0.88, 0.76, 0.46, 0.32, 0.24, 0.38], 0.075,
            grooves=[(2, 0.78, 0.010, 0.60 * sx if sx > 0 else -1.20, 1.20 if sx > 0 else -0.60)])
        add(f'pauldron_trim_{tag}', 'teal', 'body', 1, [sx * 0.88, 0.76, 0.46, 0.355, 0.275, 0.415], 0.045)
        add(f'hip_{tag}', 'white', 'body', 1, [sx * 0.87, 0.84, -0.46, 0.30, 0.28, 0.36], 0.080)
        add(f'hip_trim_{tag}', 'teal', 'body', 1, [sx * 0.87, 0.84, -0.46, 0.335, 0.315, 0.395], 0.045)
    # 背甲（三条散热槽）+ 背包
    add('back', 'white', 'body', 1, [0, 1.40, -0.62, 0.62, 0.44, 0.46], 0.070,
        grooves=[(1, -0.55, 0.012, -0.30, 0.30), (1, -0.68, 0.012, -0.30, 0.30), (1, -0.81, 0.012, -0.30, 0.30)])
    add('back_trim', 'teal', 'body', 1, [0, 1.40, -0.62, 0.655, 0.475, 0.495], 0.045)
    add('backpack', 'white', 'body', 0, [0, 1.26, -1.04, 0.36, 0.24, 0.15, 0.05], 0.0, solid=True)
    for sx, tag in ((1, 'l'), (-1, 'r')):
        add(f'backpack_pod_{tag}', 'teal', 'body', 0, [sx * 0.40, 1.24, -1.00, 0.09, 0.18, 0.12, 0.04], 0.0, solid=True)
    add('backpack_glow', 'core', 'body', 0, [0, 1.26, -1.20, 0.20, 0.05, 0.03, 0.01], 0.0, solid=True)
    # 腿甲：白色护腿 + 青绿束带 + 膝甲，脚掌露粉
    for lg in LEGS:
        add(f'greave_{lg["name"]}', 'white', f'leg_{lg["name"]}', 2, [lg['x'], lg['z'], 0.12, 0.42, 0.36], 0.055)
        add(f'band_{lg["name"]}', 'teal', f'leg_{lg["name"]}', 2, [lg['x'], lg['z'], 0.06, 0.13, 0.36], 0.075)
        add(f'knee_{lg["name"]}', 'teal', f'leg_{lg["name"]}', 1,
            [lg['x'], 0.34, lg['z'] + 0.20, 0.11, 0.10, 0.11], 0.088)
    # 侧边绑带（把前后甲连成一套）
    add('strap', 'dark', 'body', 6, [1.02, 0.045, 0.52, 0.75], 0.030)
    # 背包天线
    add('antenna', 'dark', 'body', 0, [0.30, 1.60, -1.02, 0.022, 0.17, 0.022, 0.01], 0.0, solid=True)
    return P


def surface_point(d, t=0.0):
    """从身体中心沿方向 d 找到皮肤表面点，再沿该方向外推 t（用于把螺栓放在甲片外表面）。"""
    c = np.array([0.0, YC, ZC])
    d = np.asarray(d, dtype=np.float64)
    d = d / np.linalg.norm(d)
    lo, hi = 0.0, 2.0
    for _ in range(48):
        mid = 0.5 * (lo + hi)
        p = c + d * mid
        if d_body_py(p[0], p[1], p[2]) > 0:
            hi = mid
        else:
            lo = mid
    return c + d * (0.5 * (lo + hi) + t)


BOLTS = [   # (方向, 所在甲片厚度)
    ((0.42, 0.55, 0.72), 0.085), ((-0.42, 0.55, 0.72), 0.085),      # 头盔前额两侧
    ((0.90, 0.42, 0.10), 0.085), ((-0.90, 0.42, 0.10), 0.085),      # 头盔两侧
    ((0.45, -0.42, 0.79), 0.075), ((-0.45, -0.42, 0.79), 0.075),    # 胸甲两角
    ((0.93, -0.02, 0.36), 0.095), ((-0.93, -0.02, 0.36), 0.095),    # 肩甲上片
    ((0.55, 0.62, -0.56), 0.070), ((-0.55, 0.62, -0.56), 0.070),    # 背甲两角
    ((0.92, -0.18, -0.34), 0.080), ((-0.92, -0.18, -0.34), 0.080),  # 臀甲
]
BOLT_R = 0.034


def bolt_defs():
    """螺栓 = 以甲片外表面为球心的小球区域，壳厚比甲片多 0.028 —— 任何朝向的甲片都能用。"""
    out = []
    for i, (d, t) in enumerate(BOLTS):
        p = surface_point(d, t)
        out.append(dict(name=f'bolt_{i:02d}', mat='dark', bone='body', rtype=1,
                        rp=[float(p[0]), float(p[1]), float(p[2]), BOLT_R, BOLT_R, BOLT_R],
                        t=float(t + 0.028), solid=False, grooves=[]))
    return out


def region_bounds(rtype, rp, pad=0.14):
    if rtype in (0, 1, 4):
        return ((rp[0] - rp[3] - pad, rp[0] + rp[3] + pad), (rp[1] - rp[4] - pad, rp[1] + rp[4] + pad), (rp[2] - rp[5] - pad, rp[2] + rp[5] + pad))
    if rtype == 2:
        return ((rp[0] - rp[4] - pad, rp[0] + rp[4] + pad), (rp[2] - pad, rp[3] + pad), (rp[1] - rp[4] - pad, rp[1] + rp[4] + pad))
    if rtype in (3, 5):
        return ((rp[0] - rp[2] - pad, rp[0] + rp[2] + pad), (rp[1] - rp[2] - pad, rp[1] + rp[2] + pad), (rp[3] - pad, 1.35))
    return ((-1.05, 1.05), (rp[0] - rp[1] - pad, rp[0] + rp[1] + pad), (-rp[3] - pad, rp[3] + pad))


def axis_samples(lo, hi, voxel):
    n = max(8, int(math.ceil((hi - lo) / voxel)) + 1)
    return np.linspace(lo, hi, n)


def build_plate(pd, snout_cz, eye_sock_z, voxel=None):
    if voxel is None:
        small = pd['name'].startswith(('core', 'band', 'backpack_pod', 'backpack_glow', 'helmet_fin', 'strap'))
        voxel = 0.0125 if small else 0.0175   # 大块甲片用粗一点的体素，渲染快且面数少
    bx, by, bz = region_bounds(pd['rtype'], pd['rp'])
    xs, ys, zs = axis_samples(*bx, voxel), axis_samples(*by, voxel), axis_samples(*bz, voxel)
    rp = np.array(pd['rp'], dtype=np.float64)
    g = np.full((8, 5), -1.0, dtype=np.float64)
    for i, gg in enumerate(pd['grooves'][:8]):
        g[i] = gg
    grid = eval_plate_grid(snout_cz, eye_sock_z, pd['rtype'], rp, pd['t'], 1.0 if pd['solid'] else 0.0, g, xs, ys, zs)
    return mc_mesh(grid, xs, ys, zs, taubin=4, keep_all=True)


def main():
    t0 = time.time()
    cfg = dict(yc=YC, zc=ZC, rx=RX, ry=RY, rz=RZ, npow=NPOW,
               flat=[FLAT_X, FLAT_Y, FLAT_Z], legs=LEGS,
               snout_y=SNOUT_Y, snout_label_rx=0.292, snout_label_ry=0.198,
               nostril_x=NOSTRIL_X, nostril_rx=0.049, nostril_ry=0.074,
               eye_radius=EYE_R, parts=[])

    # 先用临时参数求前表面，再定鼻子/眼窝位置（两轮迭代即可收敛）
    fz = front_z_surface(0.0, SNOUT_Y)
    snout_cz = fz - 0.02
    eye_surf = front_z_surface(EYE_X, EYE_Y)
    eye_sock_z = eye_surf + 0.054
    snout_front_plane = snout_cz + SNOUT_RZ
    eye_bead_z = eye_surf - 0.006
    rump_z = front_z_surface(0.0, YC, sign=-1.0)
    cfg.update(snout_cz=snout_cz, snout_front_plane=snout_front_plane,
               snout_label_min_z=snout_front_plane - 0.11,
               nostril_max_z=snout_front_plane - 0.045,
               eye_centers=[[EYE_X, EYE_Y, eye_bead_z], [-EYE_X, EYE_Y, eye_bead_z]],
               eye_surfaces=[[EYE_X, EYE_Y, eye_surf], [-EYE_X, EYE_Y, eye_surf]],
               eye_normals=[grad_body(EYE_X, EYE_Y, eye_surf), grad_body(-EYE_X, EYE_Y, eye_surf)],
               rump_z=rump_z)
    print(f'snout_cz={snout_cz:.3f} front_plane={snout_front_plane:.3f} eye_z={eye_bead_z:.3f} rump_z={rump_z:.3f}')

    # 1) 皮肤主体（身体 + 四腿 + 鼻子 + 鼻孔 + 眼窝）
    xs = np.linspace(-1.00, 1.00, 208)
    ys = np.linspace(-0.05, 1.90, 200)
    zs = np.linspace(-1.12, 1.24, 240)
    grid = eval_skin_grid(snout_cz, eye_sock_z, xs, ys, zs)
    body = mc_mesh(grid, xs, ys, zs, taubin=8)
    body.export(str(MESH / 'skin_body.obj'), file_type='obj')
    cfg['parts'].append(dict(file='skin_body.obj', kind='skin', bone='body'))
    print(f'skin_body: {len(body.faces)} faces watertight={body.is_watertight} ({time.time()-t0:.1f}s)')

    # 2) 装甲（v2 真穿戴式盔甲）
    for old in MESH.glob('armor_*.obj'):
        old.unlink()
    for pd in plate_defs():
        m = build_plate(pd, snout_cz, eye_sock_z)
        fn = f'armor_{pd["name"]}.obj'
        m.export(str(MESH / fn), file_type='obj')
        cfg['parts'].append(dict(file=fn, kind='armor', mat=pd['mat'], bone=pd['bone'], name=pd['name'],
                                 rtype=pd['rtype'], rp=pd['rp'], solid=pd['solid'], t=pd['t']))
        print(f'{fn}: {len(m.faces)} faces')
    # 螺栓：逐个建好后合并成一个网格（深色铆钉，绑定 body）
    bolt_meshes = [build_plate(pd, snout_cz, eye_sock_z, voxel=0.010) for pd in bolt_defs()]
    bm = trimesh.util.concatenate(bolt_meshes)
    bm.export(str(MESH / 'armor_bolts.obj'), file_type='obj')
    cfg['parts'].append(dict(file='armor_bolts.obj', kind='armor', mat='dark', bone='body', name='bolts',
                             rtype=1, rp=[0.0, 0.0, 0.0, 0.001, 0.001, 0.001], solid=False, t=0.1))
    print(f'armor_bolts.obj: {len(bm.faces)} faces ({len(bolt_meshes)} bolts)')

    # 3) 耳朵（三种候选）
    cfg['ears'] = {}
    for style in EAR_STYLES:
        cfg['ears'][style] = {}
        for sx, tag in ((1, 'L'), (-1, 'R')):
            m, data = sweep_ear(sx, style)
            fn = f'ear_{style}_{tag}.obj'
            m.export(str(MESH / fn), file_type='obj')
            cfg['ears'][style][tag] = dict(
                file=fn,
                S=data['S'].tolist(), W=data['W'].tolist(), N=data['N'].tolist(),
                widths=data['widths'].tolist(), hs_in=data['hs_in'].tolist(),
                hs_out=data['hs_out'].tolist(), cup=data['cup'].tolist())
            print(f'{fn}: {len(m.faces)} faces watertight={m.is_watertight}')

    # 4) 尾巴
    tail_pts = make_tail(rump_z)
    tail_rads = np.linspace(0.036, 0.025, len(tail_pts))
    tail = sweep_tube(tail_pts, tail_rads)
    tail.export(str(MESH / 'tail.obj'), file_type='obj')
    cfg['parts'].append(dict(file='tail.obj', kind='tail', bone='tail'))
    cfg['tail'] = dict(pts=tail_pts.tolist(), rads=tail_rads.tolist())
    print(f'tail: {len(tail.faces)} faces watertight={tail.is_watertight}')

    # 5) 打滚支撑表：身体(去掉腿) + 装甲 + 耳朵 在绕长轴旋转 deg 度后，中心应保持的高度
    body_v = np.asarray(body.vertices)
    support_pts = [body_v[body_v[:, 1] > 0.50]]
    for fn in MESH.glob('armor_*.obj'):
        if fn.name.startswith(('armor_greave_', 'armor_band_', 'armor_knee_')):   # 腿甲跟着腿骨走，不计入身体支撑
            continue
        support_pts.append(np.asarray(trimesh.load(str(fn), process=False).vertices))
    pts = np.vstack(support_pts)   # 不含耳朵：耳朵在打滚时由骨骼外翻避让
    u = pts[:, 0]
    v = pts[:, 1] - YC
    table = []
    for deg in range(0, 361, 2):
        phi = math.radians(deg)
        table.append(round(float(-(u * math.sin(phi) + v * math.cos(phi)).min()), 4))
    cfg['roll_center_y'] = table
    # 电源钮落点：胸甲右侧（正面机位下清晰可见）
    cfg['power_spot_sdf'] = [0.40, 0.60, front_z_surface(0.40, 0.60) + 0.075]
    print(f'roll table: belly={table[0]:.3f} side={table[45]:.3f} back={table[90]:.3f}')

    (OUT / 'pig3d_config.json').write_text(json.dumps(cfg, indent=1), encoding='utf-8')
    print(f'config saved. total {time.time()-t0:.1f}s')


if __name__ == '__main__':
    main()

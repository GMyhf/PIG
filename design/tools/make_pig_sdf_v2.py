"""SDF pig base (round frustum 4 legs, chubby body, recessed snout holes, eye sockets, curl tail)
+ true forward-folded thin shell ear meshes (cupped inner pocket, pink on inner layer only).
Outputs body OBJ, ear L/R OBJs, and ear inner-surface samples NPZ for Blender fusion & material slots.
"""
import math
import time
from pathlib import Path
import numpy as np
from numba import njit, prange
import trimesh
from skimage.measure import marching_cubes

import build_pig_sdf as core

OUT = Path(r'D:\Work\PIG\design\assets\pig-logo-front')
D3 = OUT / '3d'
D3.mkdir(exist_ok=True)
smin = core.smin
smax = core.smax
sd_superellipsoid = core.sd_superellipsoid
sd_round_cone = core.sd_round_cone
sd_ellipsoid = core.sd_ellipsoid
sd_segment_tube = core.sd_segment_tube
catmull_rom = core.catmull_rom


def make_ear_solid_clean(sx, nu=56, nv=44):
    """Clean closed folded shell solid.
    Hinge line on top-side skull -> folds FORWARD (+Z) & outward (+/-X) & droops down,
    cupped cross-section creates a forward-facing concave inner pocket framed by a rolled skin rim.
    """
    def H(v):
        return np.array([sx*(0.53 + 0.18*v), 1.65 - 0.03*v, 0.05 + 0.02*v])

    # Displacement from hinge: rises slightly over fold ridge then curls forward (+Z) and down (-Y)
    d_ctrl = np.array([
        [0.0, 0.0, 0.0],
        [sx*0.06, 0.045, 0.12],
        [sx*0.13, -0.11, 0.25],
        [sx*0.16, -0.35, 0.33],
    ])

    def D(u):
        P = d_ctrl
        Pp = np.vstack([2*P[0]-P[1], P, 2*P[-1]-P[-2]])
        segs = len(P) - 1
        uu = u * segs
        idx = min(int(uu), segs - 1)
        t = uu - idx
        p0, p1, p2, p3 = Pp[idx], Pp[idx+1], Pp[idx+2], Pp[idx+3]
        return 0.5 * ((2*p1) + (-p0+p2)*t + (2*p0-5*p1+4*p2-p3)*t*t + (-p0+3*p1-3*p2+p3)*t*t*t)

    # Inner pocket normal points forward & slightly inward toward midline so pocket faces viewer
    N_front = np.array([-sx*0.14, 0.10, 0.99])
    N_front = N_front / np.linalg.norm(N_front)

    def mid_point(u, v):
        # arch free edge in u: near |v|~1 pull u inward so outer free corners are rounded petal, not square
        u_arch = u * (1.0 - 0.30 * (abs(v)**2.4) * (u**3))
        v_eff = v * (1.0 - 0.30*(u_arch**1.3))
        h = H(v_eff)
        d = D(u_arch)
        cup = 0.072 * (math.sin(math.pi * min(1.0, u_arch*1.06)) ** 0.75)
        return h + d - N_front * (cup * (1.0 - v*v))

    u_grid = np.linspace(0.0, 1.0, nu)
    v_grid = np.linspace(-1.0, 1.0, nv)
    Q = np.zeros((nu, nv, 3))
    N = np.zeros((nu, nv, 3))
    for i, u in enumerate(u_grid):
        for j, v in enumerate(v_grid):
            Q[i, j] = mid_point(u, v)
    for i in range(nu):
        i0, i1 = max(0, i-1), min(nu-1, i+1)
        for j in range(nv):
            j0, j1 = max(0, j-1), min(nv-1, j+1)
            du = Q[i1, j] - Q[i0, j]
            dv = Q[i, j1] - Q[i, j0]
            n = np.cross(dv, du)
            n = n/np.linalg.norm(n) if np.linalg.norm(n) > 1e-12 else N_front.copy()
            if np.dot(n, N_front) < 0:
                n = -n
            N[i, j] = n

    half_h = 0.032
    verts, faces = [], []
    inner_idx = np.zeros((nu, nv), dtype=int)
    outer_idx = np.zeros((nu, nv), dtype=int)
    for i in range(nu):
        for j in range(nv):
            inner_idx[i, j] = len(verts); verts.append(Q[i, j] + N[i, j]*half_h)
            outer_idx[i, j] = len(verts); verts.append(Q[i, j] - N[i, j]*half_h)
    for i in range(nu-1):
        for j in range(nv-1):
            a, b, c, d = inner_idx[i, j], inner_idx[i+1, j], inner_idx[i+1, j+1], inner_idx[i, j+1]
            faces.append([a, d, c]); faces.append([a, c, b])
            a, b, c, d = outer_idx[i, j], outer_idx[i+1, j], outer_idx[i+1, j+1], outer_idx[i, j+1]
            faces.append([a, b, c]); faces.append([a, c, d])
    perim = []
    for j in range(nv):
        perim.append((0, j))
    for i in range(1, nu):
        perim.append((i, nv-1))
    for j in range(nv-2, -1, -1):
        perim.append((nu-1, j))
    for i in range(nu-2, 0, -1):
        perim.append((i, 0))
    Pn = len(perim)
    prev_loop = [inner_idx[i, j] for (i, j) in perim]
    for ring_step in range(1, 4):
        phi = ring_step * (math.pi / 4.0)
        off_n = math.cos(phi) * half_h
        push_r = math.sin(phi) * half_h * 0.85
        cur = []
        for (i, j) in perim:
            radial = Q[i, j] - Q[nu//2, nv//2]
            radial = radial - np.dot(radial, N[i, j]) * N[i, j]
            rn = np.linalg.norm(radial)
            radial = radial/rn if rn > 1e-8 else np.array([1.0, 0.0, 0.0])
            pt = Q[i, j] + N[i, j]*off_n + radial*push_r
            cur.append(len(verts)); verts.append(pt)
        for k in range(Pn):
            k2 = (k + 1) % Pn
            a, b, c, d = prev_loop[k], prev_loop[k2], cur[k2], cur[k]
            faces.append([a, c, b]); faces.append([a, d, c])
        prev_loop = cur
    # connect last ring (phi=pi, off_n=-half_h) to outer loop -> they are identical! Stitch outer grid directly via prev_loop
    out_loop = [outer_idx[i, j] for (i, j) in perim]
    # outer boundary vertices are at Q - N*half_h which equals ring_step=4 positions except push_r=0 -> stitch 1-to-1 quads
    for k in range(Pn):
        k2 = (k + 1) % Pn
        a, b, c, d = prev_loop[k], prev_loop[k2], out_loop[k2], out_loop[k]
        faces.append([a, c, b]); faces.append([a, d, c])

    m = trimesh.Trimesh(vertices=np.array(verts), faces=np.array(faces), process=True)
    m.fix_normals()
    dp = (Q + N*half_h).reshape(-1, 3)
    dn = N.reshape(-1, 3)
    uu = np.repeat(u_grid, nv)
    vv = np.tile(v_grid, nu)
    return m, dp, dn, uu, vv


# 3D corkscrew tail on rump (body rear at y~0.95, z~-0.80)
_tail_list = [np.array([0.0, 0.95, -0.72]), np.array([0.0, 0.95, -0.88])]
axis = np.array([0.26, 0.25, -0.93]); axis = axis / np.linalg.norm(axis)
e1 = np.cross(axis, np.array([0.0, 1.0, 0.0])); e1 = e1 / np.linalg.norm(e1)
e2 = np.cross(axis, e1)
origin = np.array([0.0, 0.95, -0.88])
for k in range(1, 40):
    tt = k / 39.0
    ang = tt * 1.85 * math.pi
    rad = 0.104 * (1.0 - 0.28 * tt)
    pt = origin + axis * (0.11 * tt) + rad * (math.cos(ang)*e1 + math.sin(ang)*e2)
    _tail_list.append(pt)
TAIL_PTS = catmull_rom(np.array(_tail_list)[::4], 84)
TAIL_RADS = np.linspace(0.035, 0.025, len(TAIL_PTS))


@njit(parallel=True)
def eval_sdf_grid(tail_pts, tail_rads, xs, ys, zs):
    nx, ny, nz = len(xs), len(ys), len(zs)
    grid = np.empty((nx, ny, nz), dtype=np.float32)
    for i in prange(nx):
        for j in range(ny):
            for k in range(nz):
                x, y, z = xs[i], ys[j], zs[k]
                yc = 1.02
                taper = 1.0 - 0.05 * max(0.0, (yc - y) / 0.82) ** 1.6
                bx = x / taper
                d_body = sd_superellipsoid(bx, y - yc, z - (-0.02), 0.89, 0.82, 0.80, 2.20)

                legs_d = 1e9
                for sx in (-1.0, 1.0):
                    # Front pair: inner x=+-0.34, forward z=+0.28, round frustum r_foot=0.158 -> r_top=0.190
                    d1 = sd_round_cone(x, y, z, sx*0.33, 0.03, 0.23, sx*0.33, 0.78, 0.23, 0.150, 0.185)
                    d1 = smax(d1, -y, 0.028)
                    d2 = sd_round_cone(x, y, z, sx*0.44, 0.03, -0.26, sx*0.44, 0.74, -0.26, 0.135, 0.160)
                    d2 = smax(d2, -y, 0.028)
                    legs_d = min(min(d1, d2), legs_d)
                d = smin(d_body, legs_d, 0.080)

                # Snout oval pad smoothly blended into face (y=0.86)
                d_snout = sd_superellipsoid(x, y - 0.86, z - 0.85, 0.305, 0.205, 0.19, 2.4)
                d = smin(d, d_snout, 0.055)
                # Real nostril bores with rounded lips
                for sx in (-1.0, 1.0):
                    rr_x = (x - sx*0.108) / 0.046
                    rr_y = (y - 0.86) / 0.071
                    rxy = math.sqrt(rr_x*rr_x + rr_y*rr_y)
                    dz_b = max(0.95 - z, z - 1.32)
                    d_cyl = max((rxy - 1.0)*0.045, dz_b)
                    d = smax(d, -d_cyl, 0.020)

                # Eye sockets
                for sx in (-1.0, 1.0):
                    d_sock = sd_ellipsoid(x - sx*0.36, y - 1.16, z - 0.80, 0.098, 0.098, 0.085)
                    d = smax(d, -d_sock, 0.014)

                if z < -0.60 and abs(x) < 0.30 and y > 0.70 and y < 1.25:
                    d_tail = sd_segment_tube(x, y, z, tail_pts, tail_rads, len(tail_rads) - 1)
                    d = smin(d, d_tail, 0.032)

                grid[i, j, k] = d
    return grid


def main():
    t0 = time.time()
    xs = np.linspace(-1.08, 1.08, 224)
    ys = np.linspace(-0.06, 2.02, 214)
    zs = np.linspace(-1.25, 1.24, 258)
    grid = eval_sdf_grid(TAIL_PTS, TAIL_RADS, xs, ys, zs)
    verts, faces, _, _ = marching_cubes(grid, level=0.0, spacing=(xs[1]-xs[0], ys[1]-ys[0], zs[1]-zs[0]), gradient_direction='ascent')
    verts = verts + np.array([xs[0], ys[0], zs[0]])
    m = trimesh.Trimesh(vertices=verts, faces=faces, process=True)
    comps = m.split(only_watertight=False)
    if len(comps) > 1:
        m = max(comps, key=lambda c: len(c.faces))
    trimesh.smoothing.filter_taubin(m, lamb=0.5, nu=0.53, iterations=8)
    m.export(str(D3 / 'pig-sdf-base.obj'), file_type='obj')
    print(f'Body base OBJ: {len(m.faces)} faces, watertight={m.is_watertight}, euler={m.euler_number}, {time.time()-t0:.1f}s')

    L = make_ear_solid_clean(-1)
    R = make_ear_solid_clean(1)
    print('Ear shells watertight L/R:', L[0].is_watertight, R[0].is_watertight, 'faces:', len(L[0].faces))
    L[0].export(str(D3 / 'pig-ear-folded-L.obj'), file_type='obj')
    R[0].export(str(D3 / 'pig-ear-folded-R.obj'), file_type='obj')
    np.savez_compressed(
        D3 / 'ear-inner-samples.npz',
        posL=L[1], nL=L[2], uL=L[3], vL=L[4],
        posR=R[1], nR=R[2], uR=R[3], vR=R[4],
        tail_pts=TAIL_PTS, tail_rads=TAIL_RADS,
    )
    print('Saved folded ear OBJs and inner surface samples NPZ.')


if __name__ == '__main__':
    main()

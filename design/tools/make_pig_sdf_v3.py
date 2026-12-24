"""SDF pig v3: elongated plump body (rz=1.04), 4 round-frustum legs spread fore/aft,
surface-projected snout/eyes/nostrils, rump-attached curl tail, and folded shell ears whose entire flap
hangs OUTSIDE the skull surface (verified positive clearance via body SDF) with inner pink pocket.
Exports base OBJs + pig-config.json + ear-inner-samples.npz for Blender v3 finishing.
"""
import json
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

# Body parameters (elongated front-to-back)
RX, RY, RZ, YC, ZC, NPOW = 0.89, 0.82, 1.04, 1.02, -0.02, 2.20


def d_body_np(x, y, z):
    taper = 1.0 - 0.05 * max(0.0, (YC - y) / RY) ** 1.6
    bx = x / taper
    px, py, pz = abs(bx/RX), abs((y-YC)/RY), abs((z-ZC)/RZ)
    s = px**NPOW + py**NPOW + pz**NPOW
    r = s ** (1.0/NPOW)
    gx = (r**(1-NPOW))*(px**(NPOW-1)/RX) if px > 1e-9 else 0.0
    gy = (r**(1-NPOW))*(py**(NPOW-1)/RY) if py > 1e-9 else 0.0
    gz = (r**(1-NPOW))*(pz**(NPOW-1)/RZ) if pz > 1e-9 else 0.0
    gn = math.sqrt(gx*gx + gy*gy + gz*gz)
    return (r - 1.0) / max(gn, 1e-6)


def front_z_surface(x, y):
    lo, hi = 0.0, 1.8
    for _ in range(40):
        mid = 0.5*(lo+hi)
        if d_body_np(x, y, mid) > 0:
            hi = mid
        else:
            lo = mid
    return 0.5*(lo+hi)


SNOUT_Y = 0.88
SNOUT_FRONT_Z = front_z_surface(0.0, SNOUT_Y)
SNOUT_CENTER_Z = SNOUT_FRONT_Z - 0.02   # pad center slightly behind skin, half-depth 0.20 -> front at +0.18 proud
SNOUT_HALF_D = 0.20
SNOUT_FRONT_PLANE = SNOUT_CENTER_Z + SNOUT_HALF_D  # ~1.20

EYE_X, EYE_Y = 0.36, 1.20
EYE_Z_SURF = front_z_surface(EYE_X, EYE_Y)
EYE_BEAD_Z = EYE_Z_SURF - 0.006
EYE_SOCKET_Z = EYE_Z_SURF + 0.048

# Tail rump rear surface at y=1.02, x=0
RUMP_Z = front_z_surface(0.0, 1.02)  # front positive
# find negative z surface via bisect on -z
lo, hi = 0.0, -2.0
for _ in range(40):
    mid = 0.5*(lo+hi)
    if d_body_np(0.0, 1.02, mid) > 0:
        hi = mid
    else:
        lo = mid
RUMP_BACK_Z = 0.5*(lo+hi)


@njit(parallel=True)
def eval_sdf_grid(snout_cz, eye_z_surf, eye_sock_z, tail_pts, tail_rads, xs, ys, zs):
    nx, ny, nz = len(xs), len(ys), len(zs)
    grid = np.empty((nx, ny, nz), dtype=np.float32)
    for i in prange(nx):
        for j in range(ny):
            for k in range(nz):
                x, y, z = xs[i], ys[j], zs[k]
                yc = 1.02
                taper = 1.0 - 0.05 * max(0.0, (yc - y) / 0.82) ** 1.6
                bx = x / taper
                d_body = sd_superellipsoid(bx, y - yc, z - (-0.02), 0.89, 0.82, 1.04, 2.20)

                # 4 round-frustum legs spread fore/aft for elongated body
                legs_d = 1e9
                for sx in (-1.0, 1.0):
                    d1 = sd_round_cone(x, y, z, sx*0.33, 0.03, 0.48, sx*0.33, 0.80, 0.48, 0.150, 0.188)
                    d1 = smax(d1, -y, 0.028)
                    d2 = sd_round_cone(x, y, z, sx*0.44, 0.03, -0.48, sx*0.44, 0.78, -0.48, 0.135, 0.162)
                    d2 = smax(d2, -y, 0.028)
                    legs_d = min(min(d1, d2), legs_d)
                d = smin(d_body, legs_d, 0.080)

                # Snout oval pad blended into elongated front face
                d_snout = sd_superellipsoid(x, y - 0.88, z - snout_cz, 0.31, 0.205, 0.20, 2.4)
                d = smin(d, d_snout, 0.055)

                # Real recessed nostril bores
                for sx in (-1.0, 1.0):
                    rr_x = (x - sx*0.108) / 0.046
                    rr_y = (y - 0.88) / 0.071
                    rxy = math.sqrt(rr_x*rr_x + rr_y*rr_y)
                    dz_b = max((snout_cz + 0.05) - z, z - 1.55)
                    d_cyl = max((rxy - 1.0)*0.045, dz_b)
                    d = smax(d, -d_cyl, 0.020)

                # Eye socket dimples
                for sx in (-1.0, 1.0):
                    d_sock = sd_ellipsoid(x - sx*0.36, y - 1.20, z - eye_sock_z, 0.098, 0.098, 0.085)
                    d = smax(d, -d_sock, 0.014)

                # Tail on rump
                if z < -0.85 and abs(x) < 0.32 and y > 0.70 and y < 1.30:
                    d_tail = sd_segment_tube(x, y, z, tail_pts, tail_rads, len(tail_rads) - 1)
                    d = smin(d, d_tail, 0.032)

                grid[i, j, k] = d
    return grid


def make_ear_from_spine(sx, nu=64, nv=42):
    """Build folded thin-shell ear along a spine that hangs OUTSIDE skull surface (d_body clearance ~0.2)."""
    ctrl = np.array([
        [sx*0.47, 1.62, 0.04],    # hinge root inside skull (depth ~0.106)
        [sx*0.72, 1.82, 0.16],    # fold peak arching up off head
        [sx*0.80, 1.70, 0.48],    # sweeping forward & outward clear of forehead
        [sx*0.86, 1.48, 0.68],    # drooping down outside front-side
        [sx*0.82, 1.35, 0.74],    # rounded free tip
    ], dtype=np.float64)
    S = catmull_rom(ctrl, nu)
    us = np.linspace(0.0, 1.0, nu)

    W = np.zeros((nu, 3)); Nv = np.zeros((nu, 3)); T = np.zeros((nu, 3))
    for i in range(nu):
        i0, i1 = max(0, i-1), min(nu-1, i+1)
        t = S[i1] - S[i0]
        t = t / np.linalg.norm(t)
        n_guess = np.array([-sx*0.14, 0.24, 0.96])  # inner pocket faces forward toward viewer
        n = n_guess - np.dot(n_guess, t)*t
        n = n / np.linalg.norm(n)
        w = np.cross(t, n); w = w / np.linalg.norm(w)
        T[i], Nv[i], W[i] = t, n, w

    # leaf halfwidth profile (narrow root, broad upper-mid flap, rounded tapering tip)
    widths = 0.145 * (np.sin(np.pi*(0.20 + 0.80*us)) ** 0.62)
    widths = np.maximum(widths, 0.020)
    v_grid = np.linspace(-1.0, 1.0, nv)

    Q = np.zeros((nu, nv, 3))
    for i, u in enumerate(us):
        cup = 0.058 * (math.sin(math.pi * min(1.0, u*1.05)) ** 0.75)  # side edges curl forward around pink pocket
        for j, v in enumerate(v_grid):
            Q[i, j] = S[i] + W[i]*(v*widths[i]) - Nv[i]*(cup*(1.0 - v*v))

    # local inner-pocket normals from grid derivatives
    N = np.zeros_like(Q)
    for i in range(nu):
        i0, i1 = max(0, i-1), min(nu-1, i+1)
        for j in range(nv):
            j0, j1 = max(0, j-1), min(nv-1, j+1)
            du = Q[i1, j] - Q[i0, j]; dv = Q[i, j1] - Q[i, j0]
            n = np.cross(dv, du)
            n = n/np.linalg.norm(n) if np.linalg.norm(n) > 1e-12 else Nv[i]
            if np.dot(n, Nv[i]) < 0:
                n = -n
            N[i, j] = n

    # verify minimum clearance of exposed ear points against body SDF (only u >= 0.18)
    clearances = []
    for i in range(nu):
        if us[i] < 0.18:
            continue
        for j in range(nv):
            q = Q[i, j]
            clearances.append(d_body_np(q[0], q[1], q[2]))
    min_clear = float(min(clearances))
    print(f'Ear {sx}: min exposed mid-surface clearance to head = {min_clear:.3f} (bowl center minus cup accounted in Q)')
    assert min_clear > 0.07, f'Ear still too close to head: {min_clear}'

    # Build closed watertight shell solid (same topology as verified version)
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
            radial = Q[i, j] - S[i]
            radial = radial - np.dot(radial, N[i, j]) * N[i, j]
            rn = np.linalg.norm(radial)
            radial = radial/rn if rn > 1e-8 else W[i].copy()
            pt = Q[i, j] + N[i, j]*off_n + radial*push_r
            cur.append(len(verts)); verts.append(pt)
        for k in range(Pn):
            k2 = (k + 1) % Pn
            a, b, c, d = prev_loop[k], prev_loop[k2], cur[k2], cur[k]
            faces.append([a, c, b]); faces.append([a, d, c])
        prev_loop = cur
    out_loop = [outer_idx[i, j] for (i, j) in perim]
    for k in range(Pn):
        k2 = (k + 1) % Pn
        a, b, c, d = prev_loop[k], prev_loop[k2], out_loop[k2], out_loop[k]
        faces.append([a, c, b]); faces.append([a, d, c])

    m = trimesh.Trimesh(vertices=np.array(verts), faces=np.array(faces), process=True)
    m.fix_normals()
    dp = (Q + N*half_h).reshape(-1, 3)
    dn = N.reshape(-1, 3)
    uu = np.repeat(us, nv)
    vv = np.tile(v_grid, nu)
    return m, dp, dn, uu, vv


def make_tail(rump_z):
    # rump_z is negative (~-1.05)
    origin_z = rump_z - 0.04
    _tail_list = [np.array([0.0, 1.02, rump_z + 0.10]), np.array([0.0, 1.02, origin_z + 0.02])]
    axis = np.array([0.26, 0.24, -0.93]); axis = axis / np.linalg.norm(axis)
    e1 = np.cross(axis, np.array([0.0, 1.0, 0.0])); e1 = e1 / np.linalg.norm(e1)
    e2 = np.cross(axis, e1)
    origin = np.array([0.0, 1.02, origin_z])
    for k in range(1, 40):
        tt = k / 39.0
        ang = tt * 1.85 * math.pi
        rad = 0.10 * (1.0 - 0.28 * tt)
        pt = origin + axis * (0.10 * tt) + rad * (math.cos(ang)*e1 + math.sin(ang)*e2)
        _tail_list.append(pt)
    return catmull_rom(np.array(_tail_list)[::4], 84)


def main():
    t0 = time.time()
    tail_pts = make_tail(RUMP_BACK_Z)
    tail_rads = np.linspace(0.035, 0.025, len(tail_pts))

    xs = np.linspace(-1.12, 1.12, 232)
    ys = np.linspace(-0.06, 2.06, 218)
    zs = np.linspace(-1.48, 1.50, 306)
    grid = eval_sdf_grid(SNOUT_CENTER_Z, EYE_Z_SURF, EYE_SOCKET_Z, tail_pts, tail_rads, xs, ys, zs)
    verts, faces, _, _ = marching_cubes(grid, level=0.0, spacing=(xs[1]-xs[0], ys[1]-ys[0], zs[1]-zs[0]), gradient_direction='ascent')
    verts = verts + np.array([xs[0], ys[0], zs[0]])
    m = trimesh.Trimesh(vertices=verts, faces=faces, process=True)
    comps = m.split(only_watertight=False)
    if len(comps) > 1:
        m = max(comps, key=lambda c: len(c.faces))
    trimesh.smoothing.filter_taubin(m, lamb=0.5, nu=0.53, iterations=8)
    m.export(str(D3 / 'pig-sdf-base.obj'), file_type='obj')
    print(f'Body OBJ saved ({len(m.faces)} faces, watertight={m.is_watertight}, euler={m.euler_number})')

    L = make_ear_from_spine(-1)
    R = make_ear_from_spine(1)
    print('Ear shells watertight:', L[0].is_watertight, R[0].is_watertight)
    L[0].export(str(D3 / 'pig-ear-folded-L.obj'), file_type='obj')
    R[0].export(str(D3 / 'pig-ear-folded-R.obj'), file_type='obj')
    np.savez_compressed(
        D3 / 'ear-inner-samples.npz',
        posL=L[1], nL=L[2], uL=L[3], vL=L[4],
        posR=R[1], nR=R[2], uR=R[3], vR=R[4],
    )

    snout_front_plane = SNOUT_FRONT_PLANE
    cfg = {
        'snout_y_sdf': SNOUT_Y,
        'snout_label_rx': 0.29, 'snout_label_ry': 0.196,
        'snout_label_min_z_sdf': snout_front_plane - 0.11,
        'nostril_x_sdf': 0.108, 'nostril_rx': 0.049, 'nostril_ry': 0.074,
        'nostril_max_z_sdf': snout_front_plane - 0.045,
        'nostril_min_z_sdf': SNOUT_CENTER_Z + 0.03,
        'eye_centers_sdf': [[-EYE_X, EYE_Y, EYE_BEAD_Z], [EYE_X, EYE_Y, EYE_BEAD_Z]],
        'eye_radius': 0.081,
        'tail_bounds_sdf_min': [float(v) for v in tail_pts.min(axis=0) - 0.08],
        'tail_bounds_sdf_max': [float(v) for v in tail_pts.max(axis=0) + 0.08],
        'camera_target_height_sdf': 1.02,
        'camera_ortho_scale': 2.68,
    }
    (D3 / 'pig-config.json').write_text(json.dumps(cfg, indent=2), encoding='utf-8')
    print('Config saved:', json.dumps(cfg, ensure_ascii=False))
    print(f'Done in {time.time()-t0:.1f}s')


if __name__ == '__main__':
    main()

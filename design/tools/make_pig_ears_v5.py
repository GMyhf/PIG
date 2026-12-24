"""Plump folded ear cushion v6:
- Junction line runs OUTWARD & UP (inner-lower root to outer-higher lobe).
- Inner pink pocket faces INWARD-down-forward (inside fold mouth), so from outside side view outer face is uniform skin.
"""
import math
from pathlib import Path
import numpy as np
import trimesh
import build_pig_sdf as core
import make_pig_sdf_v3 as b3

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')
catmull_rom = core.catmull_rom


def make_ear(sx, nu=88, nphi=56):
    # Inner-low to outer-high fold/junction line
    ctrl = np.array([
        [sx*0.48, 1.56, 0.10],     # inner-lower root on fold crease
        [sx*0.70, 1.80, 0.16],     # fold ridge rises OUTWARD & UP
        [sx*0.88, 1.66, 0.34],     # lobe folds over outward-down
        [sx*0.84, 1.50, 0.44],     # curled free tip tucked forward-down (deep fold hook)
    ], dtype=np.float64)
    S = catmull_rom(ctrl, nu)
    us = np.linspace(0.0, 1.0, nu)

    # Inner pocket normal points INWARD (-x toward midline), slightly DOWN, and forward (+Z) into fold mouth
    n_target = np.array([sx*0.86, 0.48, -0.16], dtype=np.float64)  # outward+up+slightly back: front dot negative
    n_target /= np.linalg.norm(n_target)

    T = np.zeros((nu, 3)); N = np.zeros((nu, 3)); W = np.zeros((nu, 3))
    for i in range(nu):
        i0, i1 = max(0, i-1), min(nu-1, i+1)
        t = S[i1] - S[i0]; t /= np.linalg.norm(t)
        n = n_target - np.dot(n_target, t)*t
        n /= np.linalg.norm(n)
        w = np.cross(t, n); w /= np.linalg.norm(w)
        T[i], N[i], W[i] = t, n, w

    widths = 0.160 * (np.sin(np.pi*(0.20 + 0.80*us)) ** 0.55)
    widths = np.maximum(widths, 0.012)

    phis = np.linspace(0.0, 2*math.pi, nphi, endpoint=False)
    verts = []
    for i in range(nu):
        u = us[i]
        w = widths[i]
        h_in, h_out = 0.032, 0.058
        cup = 0.042 * math.sin(math.pi * min(1.0, u*1.05)) ** 0.8
        for j, phi in enumerate(phis):
            nx = math.sin(phi); ny = math.cos(phi)
            e = 2.2
            cx = math.copysign(abs(nx)**(2.0/e), nx)
            cy = math.copysign(abs(ny)**(2.0/e), ny)
            h_loc = h_out*(0.5 - 0.5*cy) + h_in*(0.5 + 0.5*cy)
            cup_off = -cup*(1.0 - nx*nx) * max(0.0, 0.5 + 0.5*cy)**2
            off = W[i]*(w*cx) + N[i]*(h_loc*cy + cup_off)
            verts.append(S[i] + off)

    faces = []
    for i in range(nu - 1):
        for j in range(nphi):
            j2 = (j + 1) % nphi
            a, b = i*nphi + j, i*nphi + j2
            c, d = (i+1)*nphi + j, (i+1)*nphi + j2
            faces.append([a, b, d]); faces.append([a, d, c])
    root_c = len(verts); verts.append(S[0] - T[0]*0.03)
    tip_c = len(verts); verts.append(S[-1] + T[-1]*0.03)
    for j in range(nphi):
        j2 = (j + 1) % nphi
        faces.append([root_c, j2, j])
        last = (nu - 1)*nphi
        faces.append([tip_c, last + j, last + j2])

    m = trimesh.Trimesh(vertices=np.array(verts), faces=np.array(faces), process=True)
    m.fix_normals()

    inner_pos, inner_n, inner_tu, inner_tv, inner_w = [], [], [], [], []
    for i in range(nu):
        u = us[i]
        cup = 0.042 * math.sin(math.pi * min(1.0, u*1.05)) ** 0.8
        p_in = S[i] + N[i]*(0.032 - cup*0.85)
        inner_pos.append(p_in); inner_n.append(N[i]); inner_tu.append(T[i]); inner_tv.append(W[i]); inner_w.append(widths[i])

    return m, np.array(inner_pos), np.array(inner_n), np.array(inner_tu), np.array(inner_tv), S, np.array(inner_w)


def main():
    L = make_ear(-1)
    R = make_ear(1)
    for tag, E in [('L', L), ('R', R)]:
        pos = E[1]
        u_idx = np.linspace(0, 1, len(pos))
        exposed = pos[u_idx >= 0.22]
        cl = min(b3.d_body_np(q[0], q[1], q[2]) for q in exposed)
        print(f'Ear {tag} inner-surface min head clearance (u>=0.25): {cl:.3f}')
        assert cl > 0.03, f'inner ear penetrates head on {tag}: {cl}'
    print('Ears watertight:', L[0].is_watertight, R[0].is_watertight)
    assert L[0].is_watertight and R[0].is_watertight
    L[0].export(str(D3 / 'pig-ear-folded-L.obj'), file_type='obj')
    R[0].export(str(D3 / 'pig-ear-folded-R.obj'), file_type='obj')
    np.savez_compressed(
        D3 / 'ear-v5-frames.npz',
        posL=L[1], nL=L[2], tuL=L[3], tvL=L[4], sL=L[5], wL=L[6],
        posR=R[1], nR=R[2], tuR=R[3], tvR=R[4], sR=R[5], wR=R[6],
    )
    print('New ear v6 OBJs & frames exported OK.')


if __name__ == '__main__':
    main()

"""Build plump rounded-pillow folded droopy ears (superellipse pillow cross-section along head-hugging spine)
and export ear OBJs + dense inner-surface frame samples (pos, normal, tangent_u, tangent_v) for smooth vertex-color baking.
Reuses existing elongated body base OBJ from make_pig_sdf_v3.py (pig-sdf-base.obj on disk).
"""
import math
from pathlib import Path
import numpy as np
import trimesh

import make_pig_sdf_v3 as body3d  # reuse catmull_rom, d_body_np

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')


def make_pillow_ear(sx, nu=84, nphi=56):
    # Head-hugging droopy fold spine verified to sit ~0.06-0.10 outside skull surface (tight natural fold crease)
    ctrl = np.array([
        [sx*0.46, 1.58, 0.06],   # root deep inside upper-side skull
        [sx*0.65, 1.73, 0.16],   # fold roll over upper-side crown
        [sx*0.80, 1.54, 0.32],   # curving outward & down along cheek side
        [sx*0.85, 1.34, 0.40],   # rounded drooping tip resting near cheek side
    ], dtype=np.float64)
    S = body3d.catmull_rom(ctrl, nu)
    us = np.linspace(0.0, 1.0, nu)

    # Smooth frames with parallel transport to avoid twist artifacts
    T = np.zeros((nu, 3))
    N = np.zeros((nu, 3))  # inner pocket normal: forward & slightly outward
    W = np.zeros((nu, 3))  # width direction across pillow
    n_prev = None
    for i in range(nu):
        i0, i1 = max(0, i-1), min(nu-1, i+1)
        t = S[i1] - S[i0]
        t = t / np.linalg.norm(t)
        if n_prev is None:
            n_g = np.array([sx*0.30, 0.16, 0.94])
        else:
            n_g = n_prev
        n = n_g - np.dot(n_g, t)*t
        n = n / np.linalg.norm(n)
        w = np.cross(t, n)
        w = w / np.linalg.norm(w)
        T[i], N[i], W[i] = t, n, w
        n_prev = n

    # Plump leaf halfwidth profile: nice broad rounded body tapering into smooth dome tip
    widths = 0.178 * (np.sin(np.pi*(0.20 + 0.80*us)) ** 0.55)
    widths = np.maximum(widths, 0.012)

    phis = np.linspace(0.0, 2.0*math.pi, nphi, endpoint=False)
    verts = []
    # inner surface reference curve & frames saved per (u, phi)
    inner_ref_pos = []
    inner_ref_n = []
    inner_ref_tu = []
    inner_ref_tv = []

    for i in range(nu):
        u = us[i]
        w = widths[i]
        # gentle forward curve of cross-section (plump pillow, not deep saucer)
        cup = 0.016 * math.sin(math.pi * u)
        # smooth thickness variation along inner (+N) vs outer (-N) side
        for j, phi in enumerate(phis):
            nx = math.sin(phi)
            ny = math.cos(phi)
            # superellipse exponent 2.2 -> plump rounded cushion cross section
            sx_c = math.copysign(abs(nx)**(2.0/2.2), nx)
            sy_c = math.copysign(abs(ny)**(2.0/2.2), ny)
            t_blend = 0.5 + 0.5*sy_c  # 1 on inner side, 0 on outer side
            h_local = 0.056*(1 - t_blend) + 0.044*t_blend  # outer back 0.056 half-thick, inner face 0.044
            offset = W[i]*(w*sx_c) + N[i]*(h_local*sy_c - cup*(1.0 - nx*nx))
            p = S[i] + offset
            verts.append(p)

    faces = []
    for i in range(nu - 1):
        for j in range(nphi):
            j2 = (j + 1) % nphi
            a = i*nphi + j
            b = i*nphi + j2
            c = (i+1)*nphi + j
            d = (i+1)*nphi + j2
            faces.append([a, b, d])
            faces.append([a, d, c])
    # End caps: center fans (root embedded in head, tip closed smoothly with slightly extended rounded dome point)
    root_c = len(verts)
    verts.append(S[0] - T[0]*0.03)
    tip_c = len(verts)
    verts.append(S[-1] + T[-1]*0.035)
    for j in range(nphi):
        j2 = (j + 1) % nphi
        faces.append([root_c, j2, j])
        last = (nu - 1)*nphi
        faces.append([tip_c, last + j, last + j2])

    m = trimesh.Trimesh(vertices=np.array(verts), faces=np.array(faces), process=True)
    m.fix_normals()

    # Dense inner reference frame samples along inner surface midline (points on inner surface where color lives)
    # Sample inner surface along phi around ny=1 (inner crest) with offsets +-v*width*0.55 across width to get tangent_v
    M_pos, M_n, M_tu, M_tv = [], [], [], []
    for i in range(nu):
        u = us[i]
        # inner midline point (ny=1): offset = N*h_in - N*cup*1 -> S + N*(h_in - cup)
        cup = 0.016 * math.sin(math.pi * u)
        h_in = 0.044
        p_mid = S[i] + N[i]*(h_in - cup)
        # verify normal on inner surface approx N[i]
        M_pos.append(p_mid)
        M_n.append(N[i])
        M_tu.append(T[i])
        M_tv.append(W[i])
    return m, np.array(M_pos), np.array(M_n), np.array(M_tu), np.array(M_tv)


def main():
    L = make_pillow_ear(-1)
    R = make_pillow_ear(1)
    print('Pillow ears watertight:', L[0].is_watertight, R[0].is_watertight, 'volumes:', round(L[0].volume, 4), round(R[0].volume, 4))
    L[0].export(str(D3 / 'pig-ear-folded-L.obj'), file_type='obj')
    R[0].export(str(D3 / 'pig-ear-folded-R.obj'), file_type='obj')
    np.savez_compressed(
        D3 / 'ear-inner-frames.npz',
        posL=L[1], nL=L[2], tuL=L[3], tvL=L[4],
        posR=R[1], nR=R[2], tuR=R[3], tvR=R[4],
    )
    print('Saved ear OBJs & inner frame samples.')


if __name__ == '__main__':
    main()

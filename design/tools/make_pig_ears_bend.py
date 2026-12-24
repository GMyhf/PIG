"""Isometric 3-phase fold ear: rises up from skull -> bends 150 deg -> hangs straight down-outward.
Fixed bend-plane axis B_axis -> ZERO twist by construction. Inner channel normal outward(+x), slight up, backward(-z).
Exports closed watertight ear shell OBJs + inner-surface triangulated mesh with param coords (u, v_cross).
"""
import math
from pathlib import Path
import numpy as np
import trimesh
import make_pig_sdf_v3 as b3

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')


def sstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t*t*(3.0 - 2.0*t)


def make_bend_ear(sx, nu=96, nphi=56):
    S0 = np.array([sx*0.565, 1.52, 0.30], dtype=float)
    dir0 = np.array([sx*0.24, 0.97, 0.05]); dir0 /= np.linalg.norm(dir0)
    F_dir = np.array([sx*0.86, 0.0, -0.51], dtype=float)
    F_dir = F_dir - np.dot(F_dir, dir0)*dir0; F_dir /= np.linalg.norm(F_dir)
    B_axis = np.cross(dir0, F_dir); B_axis /= np.linalg.norm(B_axis)

    L = 0.62
    ss = np.linspace(0.0, L, nu)
    us = ss / L
    phis = math.radians(8) + math.radians(142)*sstep(0.14, 0.38, ss)
    C = np.zeros((nu, 3))
    C[0] = S0
    for i in range(1, nu):
        ds = ss[i] - ss[i-1]
        pm = 0.5*(phis[i]+phis[i-1])
        Tm = math.cos(pm)*dir0 + math.sin(pm)*F_dir
        C[i] = C[i-1] + ds*Tm

    # cross-section frames: width axis B_axis constant, inner thickness axis idir toward circle center
    Idir = np.zeros((nu, 3))
    for i in range(nu):
        phi = phis[i]
        v = math.sin(phi)*dir0 - math.cos(phi)*F_dir
        Idir[i] = v / np.linalg.norm(v)

    widths = 0.158 * (np.sin(np.pi*(0.20 + 0.80*us)) ** 0.55)
    widths = np.maximum(widths, 0.012)
    h_in, h_out = 0.034, 0.055

    phis_c = np.linspace(0.0, 2*math.pi, nphi, endpoint=False)
    verts = []
    for i in range(nu):
        w = widths[i]
        for phi_c in phis_c:
            cx = math.cos(phi_c)     # width coordinate (-1..1) along B_axis
            cy = math.sin(phi_c)     # thickness coordinate (-1 outer back .. +1 inner lining along Idir)
            e = 2.2
            sx_c = math.copysign(abs(cx)**(2.0/e), cx)
            sy_c = math.copysign(abs(cy)**(2.0/e), cy)
            t_blend = 0.5 + 0.5*sy_c
            h_loc = h_out*(1.0 - t_blend) + h_in*t_blend
            p = C[i] + B_axis*(w*sx_c) + Idir[i]*(h_loc*sy_c)
            verts.append(p)

    faces = []
    for i in range(nu - 1):
        for j in range(nphi):
            j2 = (j + 1) % nphi
            a0, b0 = i*nphi + j, i*nphi + j2
            a1, b1 = (i+1)*nphi + j, (i+1)*nphi + j2
            faces.append([a0, b0, b1])
            faces.append([a0, b1, a1])
    root_c = len(verts); verts.append(C[0] - (C[1] - C[0])*0.6)
    tip_c = len(verts); verts.append(C[-1] + (C[-1] - C[-2])*0.5)
    for j in range(nphi):
        j2 = (j + 1) % nphi
        faces.append([root_c, j, j2])
        last = (nu - 1)*nphi
        faces.append([tip_c, last + j2, last + j])

    m = trimesh.Trimesh(vertices=np.array(verts), faces=np.array(faces), process=True)
    m.fix_normals()

    # Inner lining surface triangulated mesh (points at C + Idir*h_in along cross-section inner face for u_param)
    # Parametrize inner surface by u in [0,1] and v in [-1,1] across width:
    nv_in = 48
    in_v = np.zeros((nu, nv_in, 3))
    in_uv = np.zeros((nu, nv_in, 2))
    for i in range(nu):
        w = widths[i]
        for k, vpar in enumerate(np.linspace(-1.0, 1.0, nv_in)):
            # point on inner elliptical lining surface at width offset vpar*w
            cx = vpar * 0.95
            # solve ellipse y from x on superellipse (simple ellipse approx):
            t_w = min(0.98, abs(cx))
            y_norm = math.sqrt(max(0.0, 1.0 - t_w*t_w)) ** (2.0/2.2)
            off = B_axis*(cx*w) + Idir[i]*(h_in*y_norm)
            in_v[i, k] = C[i] + off
            in_uv[i, k] = [us[i], vpar]
    ifaces = []
    for i in range(nu-1):
        for k in range(nv_in-1):
            p00, p10 = i*nv_in+k, (i+1)*nv_in+k
            p01, p11 = i*nv_in+k+1, (i+1)*nv_in+k+1
            ifaces.append([p00, p10, p11]); ifaces.append([p00, p11, p01])
    iv_flat = in_v.reshape(-1, 3)
    iuv_flat = in_uv.reshape(-1, 2)
    inner_mesh = trimesh.Trimesh(vertices=iv_flat, faces=np.array(ifaces), process=False)

    # Clearance check for inner lining where pink will be drawn (u in [0.45, 0.88])
    m_mask = (iuv_flat[:, 0] >= 0.45) & (iuv_flat[:, 0] <= 0.88)
    qs = iv_flat[m_mask]
    min_c = min(b3.d_body_np(q[0], q[1], q[2]) for q in qs)
    print(f'Bend ear sx={sx}: peak_y={C[:,1].max():.3f}, tip_y={C[-1,1]:.3f}, watertight={m.is_watertight}, pink-zone inner clearance={min_c:.3f}')
    assert m.is_watertight, 'ear shell not watertight'
    assert min_c > 0.01, f'inner lining too close/inside head: {min_c}'
    return m, inner_mesh, iuv_flat


def main():
    L = make_bend_ear(-1)
    R = make_bend_ear(1)
    L[0].export(str(D3 / 'pig-ear-folded-L.obj'), file_type='obj')
    R[0].export(str(D3 / 'pig-ear-folded-R.obj'), file_type='obj')
    np.savez_compressed(
        D3 / 'ear-curtain-inner.npz',
        vL=L[1].vertices, fL=L[1].faces, abL=L[2],
        vR=R[1].vertices, fR=R[1].faces, abR=R[2],
    )
    print('Bend ear OBJs and inner surface data saved OK.')


if __name__ == '__main__':
    main()

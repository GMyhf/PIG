"""Twist-free ear with hinge curve wrapping ON skull surface whose side-view (YZ) projection is an exact straight green line.
Flap columns extend radially outward from head center (convex geometry -> never re-enters head).
Exports closed ear shell OBJs + exact inner-surface triangulated mesh with per-vertex (a, b) coords.
"""
import math
from pathlib import Path
import numpy as np
import trimesh
import make_pig_sdf_v3 as b3

D3 = Path(r'D:\Work\PIG\design\assets\pig-logo-front\3d')
O_CENTER = np.array([0.0, 1.02, -0.02])


def x_on_surface(y, z, sx, target_d=-0.04):
    # Find positive x on given side where d_body(x, y, z) = target_d (convex in x -> unique positive root on outer flank)
    # Find bracketing x range by sampling
    xs = np.linspace(0.02, 1.2, 120)
    vals = [b3.d_body_np(float(sx*xx), float(y), float(z)) for xx in xs]
    # Find last sign change from negative (inside) to positive (outside)
    for i in range(len(xs)-1):
        if vals[i] <= 0 and vals[i+1] > 0:
            lo, hi = xs[i], xs[i+1]
            for _ in range(28):
                m = 0.5*(lo+hi)
                if b3.d_body_np(sx*m, y, z) > target_d:
                    hi = m
                else:
                    lo = m
            return sx*(0.5*(lo+hi))
    raise RuntimeError(f'Point (y={y:.3f}, z={z:.3f}) is outside head YZ silhouette; reduce chord half_span')


def make_ear(sx, na=64, nb=48):
    # Exact green line in side-view (y, z) plane: front-up slope dy/dz = 0.78/0.62
    g_c = np.array([1.55, 0.33])        # (y, z) center of chord in YZ
    g_dir = np.array([0.78, 0.62]); g_dir /= np.linalg.norm(g_dir)
    half_span = 0.165                   # chord half-length in YZ (total length ~0.44)

    av = np.linspace(-1.0, 1.0, na)
    bv = np.linspace(0.0, 1.0, nb)
    H = np.zeros((na, 3))
    for i, a in enumerate(av):
        yz = g_c + (a*half_span)*g_dir
        x_val = x_on_surface(yz[0], yz[1], sx, -0.045)
        H[i] = np.array([x_val, yz[0], yz[1]], dtype=float)  # sits just under skin surface

    # Verify side-view projection lies on exact green line
    yz_h = H[:, 1:3]
    # residual perpendicular distance to line g_c + t*g_dir
    rel = yz_h - g_c
    perp = np.abs(rel[:, 0]*g_dir[1] - rel[:, 1]*g_dir[0])
    max_proj_err = float(perp.max())

    # Column outward radial direction (fan slightly outward from head center, never re-enters convex body)
    Dcol = H - O_CENTER[None, :]
    Dcol /= np.linalg.norm(Dcol, axis=1, keepdims=True)

    # Fixed inner pocket target normal per column (outward + up-ish, slight backward so front barely sees inner pink)
    Nt = np.array([sx*0.85, 0.32, -0.36]); Nt /= np.linalg.norm(Nt)
    Ncol = np.zeros_like(Dcol)
    for i in range(na):
        n = Nt - np.dot(Nt, Dcol[i])*Dcol[i]
        # blend toward outward radial for nice orientation while preserving outward component
        n = n/np.linalg.norm(n)
        Ncol[i] = n

    # Flap profile along b: extends radially outward along Dcol with gentle fold bend (curls toward +Ncol at tip -> inner pocket cup)
    L_drop = 0.28
    Q = np.zeros((na, nb, 3))
    for i, a in enumerate(av):
        for j, b in enumerate(bv):
            # radial extension + gentle outward arch mid-flap + tip curl toward Ncol for fold lip
            lift = 0.035*math.sin(math.pi*b) + 0.055*(b**2.2)
            cup = -0.018*(1.0 - a*a)*math.sin(math.pi*b)  # tiny center recess on inner side for pocket depth
            Q[i, j] = H[i] + Dcol[i]*(L_drop*b) + Ncol[i]*(lift + cup)

    # Grid normals (inner side along +Ncol)
    Nrm = np.zeros_like(Q)
    for i in range(na):
        i0, i1 = max(0, i-1), min(na-1, i+1)
        for j in range(nb):
            j0, j1 = max(0, j-1), min(nb-1, j+1)
            da = Q[i1, j] - Q[i0, j]
            db = Q[i, j1] - Q[i, j0]
            n = np.cross(da, db)
            n /= np.linalg.norm(n)
            if np.dot(n, Ncol[i]) < 0:
                n = -n
            Nrm[i, j] = n

    half_h = 0.033
    verts, faces = [], []
    ii = np.zeros((na, nb), dtype=int)
    oi = np.zeros((na, nb), dtype=int)
    for i in range(na):
        for j in range(nb):
            ii[i, j] = len(verts); verts.append(Q[i, j] + Nrm[i, j]*half_h)
            oi[i, j] = len(verts); verts.append(Q[i, j] - Nrm[i, j]*half_h)
    for i in range(na-1):
        for j in range(nb-1):
            a0, a1, b0, b1 = ii[i,j], ii[i+1,j], ii[i,j+1], ii[i+1,j+1]
            faces.append([a0, a1, b1]); faces.append([a0, b1, b0])
            a0, a1, b0, b1 = oi[i,j], oi[i+1,j], oi[i,j+1], oi[i+1,j+1]
            faces.append([a0, b0, b1]); faces.append([a0, b1, a1])
    perim = []
    for i in range(na): perim.append((i, 0))
    for j in range(1, nb): perim.append((na-1, j))
    for i in range(na-2, -1, -1): perim.append((i, nb-1))
    for j in range(nb-2, 0, -1): perim.append((0, j))
    Pn = len(perim)
    prev_loop = [ii[i, j] for (i, j) in perim]
    for ring_step in range(1, 4):
        phi = ring_step*(math.pi/4.0)
        off_n = math.cos(phi)*half_h
        push_r = 0.0  # pure normal offset -> never self-intersects
        cur = []
        for (i, j) in perim:
            radial = Q[i, j] - Q[na//2, nb//2]
            radial -= np.dot(radial, Nrm[i, j])*Nrm[i, j]
            rn = np.linalg.norm(radial)
            radial = radial/rn if rn > 1e-8 else Dcol[i]
            cur.append(len(verts)); verts.append(Q[i, j] + Nrm[i, j]*off_n + radial*push_r)
        for k in range(Pn):
            k2 = (k+1) % Pn
            faces.append([prev_loop[k], cur[k], cur[k2]])
            faces.append([prev_loop[k], cur[k2], prev_loop[k2]])
        prev_loop = cur
    out_loop = [oi[i, j] for (i, j) in perim]
    for k in range(Pn):
        k2 = (k+1) % Pn
        faces.append([prev_loop[k], out_loop[k], out_loop[k2]])
        faces.append([prev_loop[k], out_loop[k2], prev_loop[k2]])

    m = trimesh.Trimesh(vertices=np.array(verts), faces=np.array(faces), process=True)
    m.fix_normals()

    iv = (Q + Nrm*half_h).reshape(-1, 3)
    ab = np.column_stack([np.repeat(av, nb), np.tile(bv, na)])
    ifaces = []
    for i in range(na-1):
        for j in range(nb-1):
            p00, p10, p01, p11 = i*nb+j, (i+1)*nb+j, i*nb+j+1, (i+1)*nb+j+1
            ifaces.append([p00, p10, p11]); ifaces.append([p00, p11, p01])
    inner_mesh = trimesh.Trimesh(vertices=iv, faces=np.array(ifaces), process=False)

    # Clearance on inner mesh points with b>=0.16
    m_b = ab[:, 1] >= 0.16
    qs = iv[m_b]
    min_c = min(b3.d_body_np(q[0], q[1], q[2]) for q in qs)
    print(f'sx={sx}: max_proj_err_to_green_line={max_proj_err:.2e}, watertight={m.is_watertight}, min_inner_head_clear(b>=0.16)={min_c:.3f}')
    assert m.is_watertight
    assert min_c > 0.02, f'inner surface too close/inside head: {min_c}'
    return m, inner_mesh, ab


def main():
    L = make_ear(-1)
    R = make_ear(1)
    L[0].export(str(D3 / 'pig-ear-folded-L.obj'), file_type='obj')
    R[0].export(str(D3 / 'pig-ear-folded-R.obj'), file_type='obj')
    np.savez_compressed(
        D3 / 'ear-curtain-inner.npz',
        vL=L[1].vertices, fL=L[1].faces, abL=L[2],
        vR=R[1].vertices, fR=R[1].faces, abR=R[2],
    )
    print('Curtain ear OBJs and inner surface data exported.')


if __name__ == '__main__':
    main()

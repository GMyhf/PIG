"""Sculpt a seamless smooth vinyl-toy pig via SDF (smooth-min blends) + Marching Cubes + Taubin smooth.
Key traits per user feedback & reference sheet:
- Legs are rounded truncated cones (frusta) smoothly filleted INTO the belly (not ellipsoids).
- Body is a plump super-quadric form (fuller cheeks, softer squared roundness), not a plain ellipsoid.
- Ears droop down & outward as curved cupped flaps smoothly blended into the head.
- Real recessed nostril bores with rounded lips; eye sockets with subtle inset groove.
"""
import math
import time
from pathlib import Path
import numpy as np
from numba import njit, prange
import trimesh
from skimage.measure import marching_cubes
import fast_simplification

OUT = Path(r'D:\Work\PIG\design\assets\pig-logo-front')
D3 = OUT / '3d'
D3.mkdir(exist_ok=True)


# ---------------- SDF math ----------------
@njit(inline='always')
def smin(a, b, k):
    h = max(k - abs(a - b), 0.0) / k
    return min(a, b) - h * h * k * 0.25


@njit(inline='always')
def smax(a, b, k):
    return -smin(-a, -b, k)


@njit(inline='always')
def sd_ellipsoid(px, py, pz, rx, ry, rz):
    k0 = math.sqrt((px/rx)**2 + (py/ry)**2 + (pz/rz)**2)
    k1 = math.sqrt((px/(rx*rx))**2 + (py/(ry*ry))**2 + (pz/(rz*rz))**2)
    if k0 < 1e-8:
        return -min(rx, ry, rz)
    return k0 * (k0 - 1.0) / max(k1, 1e-8)


@njit(inline='always')
def sd_superellipsoid(px, py, pz, rx, ry, rz, n):
    ax = abs(px) / rx
    ay = abs(py) / ry
    az = abs(pz) / rz
    s = (ax**n + ay**n + az**n)
    if s < 1e-12:
        return -min(rx, ry, rz)
    r = s ** (1.0 / n)
    # gradient of r: (1/n)*s^(1/n-1) * n*|p|^ (n-1)/rad^n = s^(1/n-1)*... compute F=r-1 gradient via chain
    # F(p) = (sum(|pi|/ri)^n)^(1/n) - 1
    # dF/dx = r^(1-n) * (ax^(n-1)/rx) * sign(px)  (for ax>0)
    gx = (r ** (1.0 - n)) * ((ax ** (n - 1.0)) / rx) if ax > 1e-9 else 0.0
    gy = (r ** (1.0 - n)) * ((ay ** (n - 1.0)) / ry) if ay > 1e-9 else 0.0
    gz = (r ** (1.0 - n)) * ((az ** (n - 1.0)) / rz) if az > 1e-9 else 0.0
    gnorm = math.sqrt(gx*gx + gy*gy + gz*gz)
    return (r - 1.0) / max(gnorm, 1e-6)


@njit(inline='always')
def sd_round_cone(px, py, pz, ax, ay, az, bx, by, bz, r1, r2):
    # IQ exact round cone SDF (2D cross section + z radial)
    bax, bay, baz = bx-ax, by-ay, bz-az
    # project into 2D (radial dist in xz around leg axis, dy along y)
    # Use 2D form on plane containing y axis: qx = length in (x,z) relative to leg center line? General 3D version:
    # l2 = dot(ba,ba), rr = r1 - r2, a2 = l2 - rr*rr, il2 = 1/l2
    l2 = bax*bax + bay*bay + baz*baz
    rr = r1 - r2
    a2 = l2 - rr*rr
    il2 = 1.0 / l2
    # pa = p - a, y = dot(pa, ba)
    pax, pay, paz = px-ax, py-ay, pz-az
    y = pax*bax + pay*bay + paz*baz
    # z_vec = pa*l2 - ba*y ; length squared
    zx = pax*l2 - bax*y
    zy = pay*l2 - bay*y
    zz = paz*l2 - baz*y
    z = math.sqrt(zx*zx + zy*zy + zz*zz)
    x = math.sqrt(max(z - math.sqrt(max(a2, 1e-12))*r1, 0.0))  # not used in branch below? IQ uses specific formulation
    # Standard IQ formulation:
    x2 = (math.sqrt(max(z - a2*0.0, 0.0)))  # placeholder overwritten below
    # IQ exact:
    # float2 pa -> (length(pa_xz_proj)?) -> Use the canonical 2D helper by mapping into 2D plane of leg axis:
    # canonical 2D: q = (z_dist_in_plane, y_dist)? We'll use exact IQ sdRoundCone 2D with q = (radial_perp_dist, y_along_axis)
    # where perp distance to axis:
    t_axis = max(0.0, min(1.0, y / l2))
    cx, cy, cz = ax + bax*t_axis, ay + bay*t_axis, az + baz*t_axis
    dx, dy, dz = px-cx, py-cy, pz-cz
    # radial perp distance in 3D (only valid since leg axis is near-vertical; use exact projection via 2D plane containing point & axis)
    # Let axis unit u = (bax,bay,baz)/sqrt(l2). For vertical-ish legs exact projection:
    ul = math.sqrt(l2)
    ux, uy, uz = bax/ul, bay/ul, baz/ul
    # axial coordinate along u from a:
    s_ax = pax*ux + pay*uy + paz*uz
    # perpendicular vector p - u*s_ax
    vx, vy, vz = pax - ux*s_ax, pay - uy*s_ax, paz - uz*s_ax
    rho = math.sqrt(vx*vx + vy*vy + vz*vz)
    # Now in 2D (s_ax, rho): segment from (0, r1) to (ul, r2) with round caps radius r1 at (0,0), r2 at (ul,0):
    # Exact capsule-cone (round cone) distance via 2D formula:
    # b = (ul, 0), a = (0,0), radii r1, r2 -> use 2D formula:
    # ba = (ul, 0), pa2 = (s_ax, rho)
    # Let s = r1 - r2 (can be negative), l2 = ul*ul
    # h = clamp((s_ax*ul + rho*(r1 - r2) ... easier exact 2D segment + variable radius via closest point on line of cone boundary):
    # Use exact 2D IQ roundcone:
    qx, qy = s_ax, rho
    b2x, b2y = ul, 0.0
    pax2, pay2 = qx, qy  # relative to a=(0,0)
    # IQ 2D sdRoundCone(pa, ba, r1, r2):
    l2_2 = b2x*b2x + b2y*b2y
    rr2 = r1 - r2
    a2_2 = l2_2 - rr2*rr2
    il2_2 = 1.0 / l2_2
    y2 = pax2*b2x + pay2*b2y
    zz2 = (pax2*l2_2 - b2x*y2)**2 + (pay2*l2_2 - b2y*y2)**2
    z2 = math.sqrt(zz2)
    xx2 = math.sqrt(max(z2*l2_2 - math.sqrt(max(a2_2, 0.0))*r1*l2_2, 0.0)) if False else 0.0
    # Write clean canonical IQ 2D without z square confusion:
    # pa = (x,y) = (qx, qy); ba = (ul, 0)
    # yb = dot(pa, ba) = qx*ul ; zb = |pa*l2 - ba*yb| = ul^2 * qy
    yb = qx * ul
    zb = ul*ul * qy
    # x = sqrt(zb - sqrt(a2_2)*r1) ... IQ source:
    # return (p.y < 0.0) ? ... Let's use exact IQ code directly:
    # pa = vec2(qx, qy), ba = vec2(ul, 0)
    # x = length(pa) ; simplified branch-safe implementation:
    # distance to cone frustum surface + caps computed directly:
    # closest param on center axis segment [0, ul]:
    tc = max(0.0, min(ul, qx))
    rc = r1 + (r2 - r1) * (tc / ul)
    # signed radial diff relative to interpolated radius is approximate; use exact cone-plane distance for middle part:
    # cone side line through (0, r1) and (ul, r2): r1*ul - (r2-r1)*qx + ul*qy? normal (r1-r2, ul)
    d_plane = (r1 - r2)*qx + ul*qy - r1*ul  # sign test at (0,0): -r1*ul <0 inside!
    d_plane /= math.sqrt((r1-r2)**2 + ul*ul)
    # check inside cone side strip (0 <= projection along axis <= ul)
    # exact roundcone from IQ simplified using precomputed unit vectors:
    # Cone axis unit u=(1,0) in (qx,qy). Slope sin = (r1-r2)/len_side, cos = ul/len_side.
    ls = math.sqrt((r1-r2)**2 + ul*ul)
    sin_a = (r1 - r2) / ls
    cos_a = ul / ls
    # interior angle beta at apex: distance to infinite cone rounded by r:
    # For point (qx, qy), distance to side lines = (qx*sin_a + qy*cos_a - r1*? ) -- our d_plane above is exact distance to side plane!
    # Corner at bottom (qx=0, radius r1): signed dist outside corner circle:
    d_corner_bot = math.sqrt(max(qx*qx + (qy-r1)**2, 0.0)) - r1 if qy > r1 else -r1
    # Simpler and robust: use exact SDF of truncated cone via max(plane1, plane2) rounded by caps:
    # Top cap plane at qx=ul, bottom cap plane at qx=0:
    d_box_like = max(d_plane, max(-qx, qx - ul))
    # exact euclidean distance to convex polygon of trapezoid (corners (0,0)? polygon vertices (0,-r1),(ul,-r2),(ul,r2),(0,r1)) -> 2D convex polygon SDF exact!
    # Compute point-in-polygon and min distance to 4 edges (mirror y=qy >=0):
    # 4 edges: bottom y=-r (mirror handled by qy>=0), side plane, top plane, and axis segment inside -> convex poly is convex so exact!
    d_poly = -1e9
    # halfspaces: -qx <= 0, qx - ul <= 0, qy - (r1 + (r2-r1)*qx/ul) <= 0 (linearized), and qy >= 0 -> inside max of signed planes:
    h1 = -qx
    h2 = qx - ul
    h3 = d_plane
    # for convex polygon max(h1,h2,h3) is exact INSIDE (negative), outside compute exact distance to closest edge segment:
    if h1 <= 0.0 and h2 <= 0.0 and h3 <= 0.0 and qy <= r1 + (r2-r1)*(qx/ul):
        # inside: negative distance to nearest boundary edge (plane normals unit)
        n1 = -1.0  # plane x=0 normal +x? -qx distance to x=0 is qx
        d_in = min(qx, min(ul - qx, -h3))
        d_poly = -d_in
    else:
        # distance to each of the 4 polygon segments in 2D: (0,0)->(ul,0)? boundary is (0,r1)->(ul,r2), (ul,r2)->(ul,0), (ul,0)->(0,0), (0,0)->(0,r1)
        # For SDF we only care surface of solid of revolution (polygon boundary including bottom/top discs at qx=0 and qx=ul)
        # polygon vertices: (0,0), (ul,0), (ul,r2), (0,r1)
        # 4 segments:
        # seg A (0,0)->(ul,0) is axis interior (never nearest outside), skip! only non-axis edges: top cap qx=ul (y 0..r2), bottom cap qx=0 (y 0..r1), side (0,r1)->(ul,r2)
        # closest on segment 1: bottom cap (0,0)-(0,r1): since qy>=0, closest = (0, min(qy, r1))
        by = min(qy, r1)
        dA = math.hypot(qx, qy - by)
        # segment 2: top cap (ul,0)-(ul,r2)
        ty = min(qy, r2)
        dB = math.hypot(qx - ul, qy - ty)
        # segment 3: side (0,r1)-(ul,r2)
        ts = max(0.0, min(1.0, ((qx)*(ul) + (qy-r1)*(r2-r1)) / (ul*ul + (r2-r1)*(r2-r1))))
        sx = ts * ul
        sy = r1 + ts * (r2 - r1)
        dC = math.hypot(qx - sx, qy - sy)
        # inside check above
        d_poly = min(dA, min(dB, dC))
        # note for convex body outside, min distance to non-axis boundary segments is exact if point projection outside axis interior, and when closest is axis interior point is inside -> handled above
    return d_poly


@njit(inline='always')
def sd_segment_tube(px, py, pz, pts, rads, nseg):
    best = 1e9
    for i in range(nseg):
        ax, ay, az = pts[i, 0], pts[i, 1], pts[i, 2]
        bx, by, bz = pts[i+1, 0], pts[i+1, 1], pts[i+1, 2]
        vx, vy, vz = bx-ax, by-ay, bz-az
        wx, wy, wz = px-ax, py-ay, pz-az
        l2 = vx*vx + vy*vy + vz*vz
        t = 0.0
        if l2 > 1e-12:
            t = max(0.0, min(1.0, (wx*vx + wy*vy + wz*vz)/l2))
        cx, cy, cz = ax + t*vx, ay + t*vy, az + t*vz
        r = rads[i]*(1.0-t) + rads[i+1]*t
        d = math.sqrt((px-cx)**2 + (py-cy)**2 + (pz-cz)**2) - r
        if d < best:
            best = d
    return best


# Precompute ear spine frames and tail polyline in python, pass arrays to numba
def catmull_rom(points, n_samples):
    P = np.asarray(points, dtype=np.float64)
    # pad endpoints
    Pp = np.vstack([2*P[0]-P[1], P, 2*P[-1]-P[-2]])
    segs = len(P) - 1
    out = []
    for s in range(n_samples):
        u = (s / (n_samples - 1)) * segs
        idx = min(int(u), segs - 1)
        t = u - idx
        p0, p1, p2, p3 = Pp[idx], Pp[idx+1], Pp[idx+2], Pp[idx+3]
        pt = 0.5 * ((2*p1) + (-p0 + p2)*t + (2*p0 - 5*p1 + 4*p2 - p3)*t*t + (-p0 + 3*p1 - 3*p2 + p3)*t*t*t)
        out.append(pt)
    return np.array(out)


def build_ear_sweep(sx):
    # Root on top-side of skull, folding FORWARD (+Z) and OUTWARD (+/-X) and drooping DOWN
    ctrl = np.array([
        [sx*0.44, 1.52, 0.00],   # root inside head upper side
        [sx*0.66, 1.67, 0.07],   # raised fold ridge just above crown curve
        [sx*0.86, 1.56, 0.13],   # outside skull curve -> visible floppy flap
        [sx*0.95, 1.38, 0.17],   # hanging down outside head side (head halfwidth ~0.81 at this height)
        [sx*0.96, 1.27, 0.19],   # rounded drooping tip
    ])
    N = 72
    S = catmull_rom(ctrl, N)
    us = np.linspace(0, 1, N)
    W = np.zeros_like(S)
    Nv = np.zeros_like(S)
    T = np.zeros_like(S)
    widths = np.zeros(N)
    hs = np.zeros(N)
    for i in range(N):
        if i == 0:
            t = S[1] - S[0]
        elif i == N - 1:
            t = S[-1] - S[-2]
        else:
            t = S[i+1] - S[i-1]
        t = t / np.linalg.norm(t)
        # inner cup normal points outward (sx*0.58) and forward (0.80) -> visible pink pocket from front AND side
        n_guess = np.array([sx*0.38, 0.05, 0.92])
        n = n_guess - np.dot(n_guess, t)*t
        n = n / np.linalg.norm(n)
        w_dir = np.cross(t, n)
        w_dir = w_dir / np.linalg.norm(w_dir)
        T[i] = t
        Nv[i] = n
        W[i] = w_dir
        # tapered petal: narrower root, widest at u~0.38, tapering to soft drooping tip (not round disc!)
        u = us[i]
        widths[i] = 0.148 * (math.sin(math.pi * (0.20 + 0.80*u)) ** 0.58)
        widths[i] = max(widths[i], 0.022)
        hs[i] = 0.074 * (1.0 - 0.26*u)
    params = np.column_stack([widths, hs])
    mn = S.min(axis=0) - np.array([0.35, 0.35, 0.35])
    mx = S.max(axis=0) + np.array([0.35, 0.35, 0.35])
    return S, W, Nv, params, mn, mx


EAR_L = build_ear_sweep(-1)
EAR_R = build_ear_sweep(1)


@njit(inline='always')
def sd_ear(px, py, pz, S, W, Nv, params, n):
    best = 1e9
    for i in range(n - 1):
        ax, ay, az = S[i, 0], S[i, 1], S[i, 2]
        bx, by, bz = S[i+1, 0], S[i+1, 1], S[i+1, 2]
        vx, vy, vz = bx-ax, by-ay, bz-az
        wx, wy, wz = px-ax, py-ay, pz-az
        l2 = vx*vx + vy*vy + vz*vz
        t = 0.0
        if l2 > 1e-12:
            t = max(0.0, min(1.0, (wx*vx + wy*vy + wz*vz)/l2))
        cx, cy, cz = ax + t*vx, ay + t*vy, az + t*vz
        # interpolated frame
        wxd = W[i, 0]*(1-t) + W[i+1, 0]*t
        wyd = W[i, 1]*(1-t) + W[i+1, 1]*t
        wzd = W[i, 2]*(1-t) + W[i+1, 2]*t
        nxd = Nv[i, 0]*(1-t) + Nv[i+1, 0]*t
        nyd = Nv[i, 1]*(1-t) + Nv[i+1, 1]*t
        nzd = Nv[i, 2]*(1-t) + Nv[i+1, 2]*t
        wn = math.sqrt(wxd*wxd + wyd*wyd + wzd*wzd)
        nn = math.sqrt(nxd*nxd + nyd*nyd + nzd*nzd)
        wxd /= wn; wyd /= wn; wzd /= wn
        nxd /= nn; nyd /= nn; nzd /= nn
        rx = px-cx; ry = py-cy; rz = pz-cz
        lx = rx*wxd + ry*wyd + rz*wzd
        ly = rx*nxd + ry*nyd + rz*nzd
        lz = rx*vx + ry*vy + rz*vz  # component along segment direction (nonzero near caps)
        seg_l = math.sqrt(l2)
        lz_norm = lz / max(seg_l, 1e-6)  # normalized beyond-end offset
        w = params[i, 0]*(1-t) + params[i+1, 0]*t
        h = params[i, 1]*(1-t) + params[i+1, 1]*t
        # cup concavity: inner surface (+ly side) slightly cupped: shift effective ly by cup sag
        lx_n = lx / max(w, 0.02)
        cup = 0.028 * lx_n * lx_n   # edges rise forward, center recessed -> concave inner pocket
        ly_c = ly - cup if ly > 0.0 else ly
        # rounded rectangular/lens cross section via superellipse power ~2.3
        p = 2.3
        rxy = (abs(lx_n)**p + abs(ly_c/max(h, 0.02))**p) ** (1.0 / p)
        # 3D cap distance using IQ ellipsoid formula in scaled coords with cap radius ~w*0.55 for lz
        c_cap = max(w * 0.65, 0.03)
        lz_c = lz / (seg_l + 1e-9)  # distance beyond segment ends in world units
        k0 = math.sqrt(lx_n*lx_n + (ly_c/max(h, 0.02))**2 + (lz_c / (w*0.75))**2)
        k1 = math.sqrt((lx/(w*w))**2 + (ly_c/(h*h))**2 + (lz_c/((w*0.75)*(w*0.75)))**2)
        if k0 < 1e-6:
            d = -min(h, w)
        else:
            d = k0 * (k0 - 1.0) / max(k1, 1e-6)
        # add outer roundness correction factor (approx ellipsoid radial scale)
        d = d * min(1.0, (min(w, h) / max(w*0.75, h)))
        if d < best:
            best = d
    return best


# Tail polyline (smooth curl on rump -Z)
# Build a clean 3D corkscrew tail: stem from rump + 1.25-turn helix around tilted axis
import math as _m
_tail_list = [np.array([0.0, 0.88, -0.72]), np.array([0.0, 0.88, -0.87])]
# helix in local coords: axis dir A (outward & slightly right/up so side view sees curl opening)
axis = np.array([0.30, 0.28, -0.91])
axis = axis / np.linalg.norm(axis)
e1 = np.cross(axis, np.array([0.0, 1.0, 0.0])); e1 = e1 / np.linalg.norm(e1)
e2 = np.cross(axis, e1)
origin = np.array([0.0, 0.88, -0.88])
for k in range(1, 40):
    tt = k / 39.0
    ang = tt * 2.35 * _m.pi
    rad = 0.088 * (1.0 - 0.32 * tt)
    pt = origin + axis * (0.085 * tt) + rad * (_m.cos(ang)*e1 + _m.sin(ang)*e2)
    _tail_list.append(pt)
_tail_arr = np.array(_tail_list)
# smooth slightly via Catmull-Rom on the sampled polyline for clean tube
TAIL_PTS = catmull_rom(_tail_arr[::4], 84)
TAIL_RADS = np.linspace(0.036, 0.025, len(TAIL_PTS))


@njit(parallel=True)
def eval_sdf_grid(S_earL, W_earL, Nv_earL, p_earL, S_earR, W_earR, Nv_earR, p_earR,
                  tail_pts, tail_rads, xs, ys, zs):
    nx, ny, nz = len(xs), len(ys), len(zs)
    grid = np.empty((nx, ny, nz), dtype=np.float32)
    for i in prange(nx):
        for j in range(ny):
            for k in range(nz):
                x, y, z = xs[i], ys[j], zs[k]
                # Body: superellipsoid plump rounded-square cross-section (n=2.45), fuller lower cheek, slight front flatten
                # gentle vertical taper below mid (chin tucks toward belly)
                yc = 0.93
                taper = 1.0 - 0.06 * max(0.0, (yc - y) / 0.77) ** 1.6
                bx = x / taper
                d_body = sd_superellipsoid(bx, y - yc, z - (-0.02), 0.89, 0.77, 0.80, 2.12)
                # four round-frustum legs (sd_round_cone exact frustum + flat cut at ground with rounded bevel)
                legs_d = 1e9
                # front pair (inner, slightly bigger)
                for sx in (-1.0, 1.0):
                    d1 = sd_round_cone(x, y, z, sx*0.35, 0.04, 0.45, sx*0.35, 0.62, 0.45, 0.160, 0.198)
                    d1 = smax(d1, -y, 0.012)  # flat foot bottom at y=0 with small rounded edge
                    # back pair (slightly wider out, peeking behind front legs)
                    d2 = sd_round_cone(x, y, z, sx*0.57, 0.04, -0.40, sx*0.57, 0.58, -0.40, 0.150, 0.178)
                    d2 = smax(d2, -y, 0.012)
                    legs_d = min(min(d1, d2), legs_d)
                d = smin(d_body, legs_d, 0.115)  # big smooth fillet blend legs into belly!

                # Snout oval pad smoothly blended into face
                d_snout = sd_superellipsoid(x, y - 0.79, z - 0.85, 0.305, 0.205, 0.19, 2.4)
                d = smin(d, d_snout, 0.055)
                # Real nostril bores (recessed holes with rounded lips)
                for sx in (-1.0, 1.0):
                    # capsule/elliptic bore along Z from z=0.89 to z=1.25
                    d_bore = sd_ellipsoid(x - sx*0.105, y - 0.79, max(0.0, abs(z - 1.05) - 0.16), 0.043, 0.066, 0.03)
                    # use simple capped elliptic cylinder approximation:
                    rr_x = (x - sx*0.108) / 0.046
                    rr_y = (y - 0.79) / 0.071
                    rxy = math.sqrt(rr_x*rr_x + rr_y*rr_y)
                    dz_b = max(0.89 - z, z - 1.32)
                    d_cyl = max((rxy - 1.0)*0.045, dz_b)
                    d = smax(d, -d_cyl, 0.020)

                # Ears (droop flaps) smooth union
                inL = (x > -1.25 and x < -0.05 and y > 0.85 and y < 2.0 and z > -0.35 and z < 0.75)
                if inL:
                    d_eL = sd_ear(x, y, z, S_earL, W_earL, Nv_earL, p_earL, len(S_earL))
                    d = smin(d, d_eL, 0.045)
                inR = (x < 1.25 and x > 0.05 and y > 0.85 and y < 2.0 and z > -0.35 and z < 0.75)
                if inR:
                    d_eR = sd_ear(x, y, z, S_earR, W_earR, Nv_earR, p_earR, len(S_earR))
                    d = smin(d, d_eR, 0.045)

                # Eye sockets: shallow dimple groove around bead eyes (eye sphere centers computed for mesh separately)
                for sx in (-1.0, 1.0):
                    ex = sx*0.36
                    ey = 1.09
                    ez = 0.768  # groove sphere center slightly forward of surface
                    d_sock = sd_ellipsoid(x - ex, y - ey, z - ez, 0.098, 0.098, 0.085)
                    d = smax(d, -d_sock, 0.014)

                # Tail smooth curl unioned into rump
                if z < -0.60 and abs(x) < 0.30 and y > 0.62 and y < 1.15:
                    d_tail = sd_segment_tube(x, y, z, tail_pts, tail_rads, len(tail_rads) - 1)
                    d = smin(d, d_tail, 0.032)

                grid[i, j, k] = d
    return grid


def material_labels(points):
    """Assign material id per face centroid: 0=skin, 1=snout pink, 2=inner ear pink, 3=nostril interior, 4=tail pink."""
    x, y, z = points[:, 0], points[:, 1], points[:, 2]
    lbl = np.zeros(len(points), dtype=np.int32)

    # inner ear: inside either ear sweep inner cup region
    for sx in (-1, 1):
        S, W, Nv, params, mn, mx = EAR_L if sx < 0 else EAR_R
        # vectorized: find nearest sample point among dense ear spine (64 samples)
        # compute local coords to 64 samples and take those with min radial-normalized dist
        best_score = np.full(len(points), 1e9)
        best_idx = np.zeros(len(points), dtype=np.int32)
        for i in range(len(S)):
            d2 = (x - S[i, 0])**2 + (y - S[i, 1])**2 + (z - S[i, 2])**2
            m = d2 < best_score
            best_score[m] = d2[m]
            best_idx[m] = i
        # gather local coords at best sample
        Cx = S[best_idx, 0]; Cy = S[best_idx, 1]; Cz = S[best_idx, 2]
        lx = (x-Cx)*W[best_idx, 0] + (y-Cy)*W[best_idx, 1] + (z-Cz)*W[best_idx, 2]
        ly = (x-Cx)*Nv[best_idx, 0] + (y-Cy)*Nv[best_idx, 1] + (z-Cz)*Nv[best_idx, 2]
        w = params[best_idx, 0]; h = params[best_idx, 1]
        u_approx = best_idx / (len(S) - 1)
        inner = (ly > h*0.18) & (np.abs(lx) < w*0.82) & (u_approx > 0.10) & (u_approx < 0.88) & (x*sx > 0.25)
        lbl[inner] = 2

    # tail pink
    tail_mask = (z < -0.86) & (np.abs(x) < 0.14) & (y > 0.76) & (y < 1.02)
    lbl[tail_mask] = 4

    # snout pink oval on snout cap (front of face)
    snout_norm = (x / 0.285)**2 + ((y - 0.79) / 0.195)**2
    snout_mask = (snout_norm < 1.0) & (z > 0.92)
    lbl[snout_mask] = 1

    # nostril interior overrides to darker rose inside bore depth
    for sx in (-1, 1):
        rr_x = (x - sx*0.105) / 0.044
        rr_y = (y - 0.79) / 0.068
        hole_in = (rr_x**2 + rr_y**2 < 1.0) & (z < 0.975) & (z > 0.80)
        lbl[hole_in] = 3
    return lbl


def main():
    t0 = time.time()
    xs = np.linspace(-1.12, 1.12, 232, dtype=np.float64)
    ys = np.linspace(-0.06, 1.88, 200, dtype=np.float64)
    zs = np.linspace(-1.25, 1.22, 256, dtype=np.float64)
    print('grid shape:', len(xs), len(ys), len(zs), 'voxels:', len(xs)*len(ys)*len(zs))

    SL, WL, NL, PL, _, _ = EAR_L
    SR, WR, NR, PR, _, _ = EAR_R
    grid = eval_sdf_grid(SL, WL, NL, PL, SR, WR, NR, PR, TAIL_PTS, TAIL_RADS, xs, ys, zs)
    print(f'SDF evaluated in {time.time()-t0:.1f}s, min={grid.min():.3f}')

    t1 = time.time()
    # skimage expects axis order matching grid (x,y,z)
    verts, faces, _, _ = marching_cubes(grid, level=0.0, spacing=(xs[1]-xs[0], ys[1]-ys[0], zs[1]-zs[0]), gradient_direction='ascent')
    verts = verts + np.array([xs[0], ys[0], zs[0]])
    m = trimesh.Trimesh(vertices=verts, faces=faces, process=True)
    print(f'marching cubes: {len(m.vertices)} verts, {len(m.faces)} faces in {time.time()-t1:.1f}s')

    # keep largest connected component (drop any stray crumbs)
    comps = m.split(only_watertight=False)
    if len(comps) > 1:
        m = max(comps, key=lambda c: len(c.faces))
        print('kept largest component:', len(m.faces), 'faces from', len(comps), 'components')

    # Taubin smoothing removes voxel stair-step without shrinking nostrils/ears
    trimesh.smoothing.filter_taubin(m, lamb=0.5, nu=0.53, iterations=8)
    print('after taubin watertight:', m.is_watertight, 'euler:', m.euler_number)

    # Save smooth unified base OBJ for Blender finishing (Voxel Remesh + Subsurf + Materials + Cycles + GLB export)
    m.export(str(D3 / 'pig-sdf-base.obj'), file_type='obj')
    print('saved base OBJ:', D3 / 'pig-sdf-base.obj')
    return

if __name__ == '__main__':
    main()

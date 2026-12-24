"""Build smooth PBR 3D model of the meme pig (.glb) with trimesh, matching the three-view sheet."""
from pathlib import Path
import numpy as np
import trimesh
from trimesh.transformations import rotation_matrix as rot_m

OUT = Path(r'D:\Work\PIG\design\assets\pig-logo-front')
OUT_3D = OUT / '3d'
OUT_3D.mkdir(exist_ok=True)


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_rgba(hx):
    hx = hx.lstrip('#')
    r, g, b = [int(hx[i:i+2], 16)/255.0 for i in (0, 2, 4)]
    return [srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b), 1.0]


def pbr(hx, rough=0.48, metal=0.0):
    return trimesh.visual.material.PBRMaterial(
        baseColorFactor=np.array(hex_rgba(hx), dtype=float),
        roughnessFactor=rough, metallicFactor=metal,
    )


SKIN = pbr('#F2AB9B', rough=0.62)        # warm creamy peach-pink matching three-view
SNOUT = pbr('#F08D9B', rough=0.42)       # rosy pink snout
INNER_EAR = pbr('#EF8C9C', rough=0.48)   # pink inner ear
NOSTRIL = pbr('#A63450', rough=0.60)     # deep rose nostril
EYE = pbr('#1E1628', rough=0.08)         # glossy black-purple bean eyes


def superellipsoid(a, b, c, e1=1.0, e2=1.0, nu=64, nv=96):
    u = np.linspace(-np.pi/2 + 1e-5, np.pi/2 - 1e-5, nu)
    v = np.linspace(-np.pi, np.pi, nv, endpoint=False)
    U, V = np.meshgrid(u, v, indexing='ij')

    def spow(x, e):
        return np.sign(x) * (np.abs(x) ** e)

    x = a * spow(np.cos(U), e1) * spow(np.cos(V), e2)
    y = b * spow(np.sin(U), e1)
    z = c * spow(np.cos(U), e1) * spow(np.sin(V), e2)
    verts = np.column_stack([x.ravel(), y.ravel(), z.ravel()])
    faces = []
    for i in range(nu - 1):
        for j in range(nv):
            j2 = (j + 1) % nv
            p0, p1 = i * nv + j, i * nv + j2
            p2, p3 = (i + 1) * nv + j, (i + 1) * nv + j2
            faces.append([p0, p1, p2])
            faces.append([p1, p3, p2])
    b_idx = len(verts)
    verts = np.vstack([verts, [[0, -b, 0], [0, b, 0]]])
    for j in range(nv):
        j2 = (j + 1) % nv
        faces.append([b_idx, j2, j])
        top_row = (nu - 1) * nv
        faces.append([b_idx + 1, top_row + j, top_row + j2])
    m = trimesh.Trimesh(vertices=verts, faces=np.array(faces), process=True)
    m.remove_unreferenced_vertices()
    m.fix_normals()
    return m


def tube_along_curve(pts, radius, sides=24):
    pts = np.asarray(pts, dtype=float)
    n = len(pts)
    tangents = np.zeros_like(pts)
    tangents[1:-1] = pts[2:] - pts[:-2]
    tangents[0] = pts[1] - pts[0]
    tangents[-1] = pts[-1] - pts[-2]
    tangents /= np.linalg.norm(tangents, axis=1, keepdims=True)
    up = np.array([0.0, 1.0, 0.0])
    if abs(np.dot(tangents[0], up)) > 0.9:
        up = np.array([1.0, 0.0, 0.0])
    normal = np.cross(tangents[0], up)
    normal /= np.linalg.norm(normal)
    frames = []
    for t in tangents:
        normal = normal - np.dot(normal, t) * t
        normal /= np.linalg.norm(normal)
        frames.append((normal, np.cross(t, normal)))
    angles = np.linspace(0, 2*np.pi, sides, endpoint=False)
    verts = []
    for p, (nn, bn) in zip(pts, frames):
        verts.append(p[None, :] + radius * (np.cos(angles)[:, None]*nn[None, :] + np.sin(angles)[:, None]*bn[None, :]))
    verts = np.vstack(verts)
    faces = []
    for i in range(n - 1):
        for j in range(sides):
            j2 = (j + 1) % sides
            a0, a1 = i*sides + j, i*sides + j2
            b0, b1 = (i+1)*sides + j, (i+1)*sides + j2
            faces.append([a0, a1, b0])
            faces.append([a1, b1, b0])
    start_c = len(verts)
    end_c = start_c + 1
    verts = np.vstack([verts, pts[0:1], pts[-1:]])
    for j in range(sides):
        j2 = (j + 1) % sides
        faces.append([start_c, j2, j])
        last = (n-1)*sides
        faces.append([end_c, last + j, last + j2])
    m = trimesh.Trimesh(vertices=verts, faces=np.array(faces), process=True)
    m.fix_normals()
    return m


def transform(mesh, R=None, T=None, S=None):
    m = mesh.copy()
    M = np.eye(4)
    if S is not None:
        M = np.diag(list(S) + [1.0])
    if R is not None:
        Mr = np.eye(4); Mr[:3, :3] = R
        M = Mr @ M
    if T is not None:
        Mt = np.eye(4); Mt[:3, 3] = T
        M = Mt @ M
    m.apply_transform(M)
    return m


scene = trimesh.Scene()
parts = []

# 1. Plump bean body
body = superellipsoid(0.86, 0.83, 0.99, e1=1.0, e2=1.0, nu=96, nv=144)
body.apply_translation([0, 0.90, 0])
parts.append(('Body', body, SKIN))

# 2. Four stubby rounded legs: inner front pair + slightly wider back pair (4 visible from front like sheet)
leg_specs = [
    ('Leg_LF', -0.28, 0.22, 0.54), ('Leg_RF', 0.28, 0.22, 0.54),
    ('Leg_LB', -0.62, 0.22, -0.44), ('Leg_RB', 0.62, 0.22, -0.44),
]
for name, lx, ly, lz in leg_specs:
    leg = superellipsoid(0.185, 0.24, 0.20, e1=0.88, e2=0.88, nu=56, nv=64)
    leg.apply_translation([lx, ly, lz])
    parts.append((name, leg, SKIN))

# 3. Snout oval pad
snout = superellipsoid(0.30, 0.21, 0.15, e1=0.92, e2=0.96, nu=72, nv=96)
snout.apply_translation([0, 0.81, 0.96])
parts.append(('Snout', snout, SNOUT))

# 4. Nostrils
for sx in (-1, 1):
    ring = trimesh.creation.torus(major_radius=0.060, minor_radius=0.016, major_sections=64, minor_sections=24)
    ring = transform(ring, S=(1.0, 1.38, 0.8), T=(sx*0.104, 0.81, 1.093))
    parts.append((f'NostrilRim_{"L" if sx<0 else "R"}', ring, SNOUT))
    cav = superellipsoid(0.049, 0.070, 0.012, e1=1.0, e2=1.0, nu=40, nv=48)
    cav.apply_translation([sx*0.104, 0.81, 1.091])
    parts.append((f'NostrilHole_{"L" if sx<0 else "R"}', cav, NOSTRIL))

# 5. Glossy bean eyes
for sx in (-1, 1):
    x, y = sx * 0.36, 1.09
    z_surf = 0.99 * np.sqrt(max(0.0, 1 - (x/0.86)**2 - ((y-0.90)/0.83)**2))
    eye = trimesh.creation.icosphere(subdivisions=5, radius=0.082)
    eye.apply_translation([x, y, z_surf - 0.012])
    parts.append((f'Eye_{"L" if sx<0 else "R"}', eye, EYE))

# 6. Soft floppy ears angled outward & drooping slightly forward
for sx in (-1, 1):
    theta = np.deg2rad(68 if sx < 0 else -68)  # long axis nearly horizontal outward -> floppy side ears, not horns
    phi = np.deg2rad(-10)                      # slight droop forward tilt
    psi = np.deg2rad(-42 if sx < 0 else 42)     # normal faces outward X + forward Z
    R = rot_m(theta, [0, 0, 1])[:3, :3] @ rot_m(psi, [0, 1, 0])[:3, :3]
    R = rot_m(phi, [1, 0, 0])[:3, :3] @ R

    ear = superellipsoid(0.22, 0.25, 0.085, e1=1.0, e2=1.0, nu=64, nv=80)
    yy = ear.vertices[:, 1].copy()
    ear.vertices[:, 0] *= (1.0 - 0.15 * (yy / 0.25))
    pos = np.array([-0.65 if sx < 0 else 0.65, 1.50, 0.06])
    ear = transform(ear, R=R, T=pos)
    parts.append((f'EarOuter_{"L" if sx<0 else "R"}', ear, SKIN))

    pad = superellipsoid(0.15, 0.175, 0.042, e1=1.0, e2=1.0, nu=48, nv=64)
    yy = pad.vertices[:, 1].copy()
    pad.vertices[:, 0] *= (1.0 - 0.16 * (yy / 0.175))
    pad_pos = pos + R @ np.array([0.0, 0.0, 0.056])
    pad = transform(pad, R=R, T=pad_pos)
    parts.append((f'EarInner_{"L" if sx<0 else "R"}', pad, INNER_EAR))

# 7. Curly tail: short stem from rump + clean non-overlapping spiral corkscrew
t = np.linspace(0, 1.85*np.pi, 180)
tmax = t[-1]
rr = 0.105 * (1.0 - 0.45 * t / tmax)
tx = rr * np.cos(t + 0.8)
ty = 0.86 + rr * np.sin(t + 0.8)
tz = -1.01 - 0.085 * (t / tmax)
helix_pts = np.column_stack([tx, ty, tz])
# stem from inside rump to first spiral point
s0 = np.array([0.0, 0.86, -0.88])
s1 = helix_pts[0]
stem_pts = np.linspace(s0, s1, 24)
tail_stem = tube_along_curve(stem_pts, radius=0.033, sides=24)
tail_helix = tube_along_curve(helix_pts, radius=0.029, sides=24)
tail = trimesh.util.concatenate([tail_stem, tail_helix])
parts.append(('TailCurl', tail, SNOUT))

min_y = min(m.bounds[0][1] for _, m, _ in parts)
for name, m, mat in parts:
    m.apply_translation([0, -min_y, 0])
    m.visual = trimesh.visual.TextureVisuals(material=mat)
    scene.add_geometry(m, node_name=name, geom_name=name)

glb_path = OUT_3D / 'pig-meme-model.glb'
scene.export(str(glb_path), file_type='glb')

loaded = trimesh.load(str(glb_path), force='scene')
print('Exported GLB:', glb_path, f'{glb_path.stat().st_size/1024:.1f} KB', 'geometries:', len(loaded.geometry))
print('bounds:', loaded.bounds.round(3).tolist())

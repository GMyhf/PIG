import math
import struct
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

BASE = Path(__file__).resolve().parent
OUT = BASE / "voxel"
OUT.mkdir(parents=True, exist_ok=True)

F_REG = r"C:\Windows\Fonts\HarmonyOS_Sans_SC_Regular.ttf"
F_BOLD = r"C:\Windows\Fonts\HarmonyOS_Sans_SC_Bold.ttf"
F_MONO = r"C:\Windows\Fonts\consola.ttf"
F_MONO_B = r"C:\Windows\Fonts\consolab.ttf"


def rgb(h):
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))


# Palette (from PIG visual tokens)
C_BODY = rgb("#F2F0EB")
C_EAR_IN = rgb("#CFC9BD")
C_EYE = rgb("#171715")
C_NOSE_DIM = rgb("#55534E")
C_PINK = rgb("#DFB7A8")
C_BASE = rgb("#4F4E4A")
C_RING_BLUE = rgb("#1D4ED8")
C_RING_RED = rgb("#B42318")
C_NEUTRAL = rgb("#B9B4AA")


def add_box(g, x0, x1, y0, y1, z0, z1, col):
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            for z in range(z0, z1 + 1):
                g[(x, y, z)] = col


def add_ear_pair(g, inner_col, base_y=22):
    # Tall upright ear plates: height 4, thickness 2 in z, crisp white outer border with inner-ear inset on front face z=10
    for mirror in (False, True):
        mx = (lambda v: 19 - v) if mirror else (lambda v: v)
        layers = [
            (base_y, [3, 4, 5, 6]),
            (base_y + 1, [3, 4, 5]),
            (base_y + 2, [4, 5]),
            (base_y + 3, [4]),
        ]
        for y, xs in layers:
            for xv in xs:
                for z in (9, 10):
                    g[(mx(xv), y, z)] = C_BODY
        # Inner ear triangle on front face (z=10), surrounded by white border
        for (xv, y) in ((4, base_y), (5, base_y), (4, base_y + 1)):
            g[(mx(xv), y, 10)] = inner_col


def build_v1():
    """方砖体素 · 微猪（20x20x20 纯方形主体）"""
    g = {}
    # Base ring with chamfered corners
    for x in range(2, 18):
        for z in range(2, 18):
            if (x in (2, 17)) and (z in (2, 17)):
                continue
            for y in (0, 1):
                g[(x, y, z)] = C_BASE
    add_box(g, 0, 19, 2, 21, 0, 19, C_BODY)
    add_ear_pair(g, C_EAR_IN, base_y=22)
    # Eyes: 1x2 vertical bars
    for x in (6, 13):
        for y in (13, 14):
            g[(x, y, 19)] = C_EYE
    # Narrow low nostrils: 1x2 bars separated by 2 white columns
    for x in (8, 11):
        for y in (8, 9):
            g[(x, y, 19)] = C_NOSE_DIM
    return g


def build_v2():
    """方砖体素 · 立体粉鼻"""
    g = {}
    for x in range(2, 18):
        for z in range(2, 18):
            if (x in (2, 17)) and (z in (2, 17)):
                continue
            for y in (0, 1):
                g[(x, y, z)] = C_BASE
    add_box(g, 0, 19, 2, 21, 0, 19, C_BODY)
    add_ear_pair(g, C_PINK, base_y=22)
    # Eyes slightly higher to leave room for 3D snout
    for x in (6, 13):
        for y in (14, 15):
            g[(x, y, 19)] = C_EYE
    # Protruding snout: z=20 full 8x5, z=21 chamfered corners
    add_box(g, 6, 13, 7, 11, 20, 20, C_PINK)
    for x in range(6, 14):
        for y in range(7, 12):
            if x in (6, 13) and y in (7, 11):
                continue
            g[(x, y, 21)] = C_PINK
    # Nostrils embedded in front face of snout
    for x in (8, 11):
        for y in (8, 9):
            g[(x, y, 21)] = C_EYE
    return g


def sphere_surface_z(g, x, y):
    zs = [z for (xx, yy, z) in g.keys() if xx == x and yy == y]
    return max(zs) if zs else None


def build_v3():
    """体素圆球 · 微猪（对照组：体素画风但身体为圆球）"""
    g = {}
    cx, cy, cz = 9.5, 11.5, 9.5
    r = 10.15
    for x in range(20):
        for y in range(1, 23):
            for z in range(20):
                d2 = (x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2
                if d2 <= r * r:
                    g[(x, y, z)] = C_BODY
    # Dark silicone base ring (compact pedestal, not wide saucer)
    for x in range(2, 18):
        for z in range(2, 18):
            if (x - cx) ** 2 + (z - cz) ** 2 <= 4.6 ** 2:
                for y in (0, 1):
                    g[(x, y, z)] = C_BASE
    # Upright ear plates on top of sphere
    for mirror in (False, True):
        mx = (lambda v: 19 - v) if mirror else (lambda v: v)
        layers = [
            (21, [3, 4, 5, 6]),
            (22, [3, 4, 5]),
            (23, [4, 5]),
            (24, [4]),
        ]
        for y, xs in layers:
            for xv in xs:
                for z in (9, 10):
                    g[(mx(xv), y, z)] = C_BODY
        for (xv, y) in ((4, 21), (5, 21), (4, 22)):
            g[(mx(xv), y, 10)] = C_EAR_IN

    # Strictly recolor existing surface voxels (inset flush on sphere, never protruding)
    for x in (6, 13):
        for y in (12, 13):
            sz = sphere_surface_z(g, x, y)
            if sz is not None:
                g[(x, y, sz)] = C_EYE
    for x in (8, 11):
        for y in (8, 9):
            sz = sphere_surface_z(g, x, y)
            if sz is not None:
                g[(x, y, sz)] = C_NOSE_DIM
    return g


def with_state_v2(state):
    g = dict(build_v2())
    if state in ("blink", "suspended", "happy", "panic"):
        # Reset eye area to body color first
        for x in (5, 6, 7, 12, 13, 14):
            for y in range(13, 17):
                if (x, y, 19) in g:
                    g[(x, y, 19)] = C_BODY
    if state == "blink":
        for x in (6, 13):
            g[(x, 14, 19)] = C_EYE
    elif state == "suspended":
        for x in (6, 13):
            g[(x, 14, 19)] = C_EYE
        # Small neutral status cube on top-right shoulder
        g[(17, 22, 17)] = C_NEUTRAL
    elif state == "happy":
        for cx in (6, 13):
            g[(cx - 1, 14, 19)] = C_EYE
            g[(cx, 15, 19)] = C_EYE
            g[(cx + 1, 14, 19)] = C_EYE
    elif state == "listening":
        # Blue voxel halo frame on the floor around the base
        for x in range(-3, 23):
            for z in range(-3, 23):
                if x in (-3, 22) or z in (-3, 22):
                    g[(x, 0, z)] = C_RING_BLUE
    elif state == "panic":
        for x in (6, 13):
            g[(x, 14, 19)] = C_EYE
        for x in range(-3, 23):
            for z in range(-3, 23):
                if x in (-3, 22) or z in (-3, 22):
                    g[(x, 0, z)] = C_RING_RED
    return g


# ---------------- VOX export (MagicaVoxel format 150) ----------------

def write_vox(g, path):
    xs = [p[0] for p in g]
    ys = [p[1] for p in g]
    zs = [p[2] for p in g]
    minx, maxx = min(xs), max(xs)
    miny, maxy = min(ys), max(ys)
    minz, maxz = min(zs), max(zs)

    palette = []
    pal_index = {}
    vox_entries = []
    for (x, y, z), c in sorted(g.items(), key=lambda kv: (kv[0][1], kv[0][2], kv[0][0])):
        if c not in pal_index:
            palette.append(c)
            pal_index[c] = len(palette)  # 1-based
        # MagicaVoxel coords: x right, y depth (front at low y), z up
        mx = x - minx
        my = maxz - z
        mz = y - miny
        vox_entries.append((mx, my, mz, pal_index[c]))

    size_x = maxx - minx + 1
    size_y = maxz - minz + 1
    size_z = maxy - miny + 1

    def chunk(cid, content=b"", children=b""):
        return cid + struct.pack("<II", len(content), len(children)) + content + children

    size_c = chunk(b"SIZE", struct.pack("<iii", size_x, size_y, size_z))
    xyzi_raw = struct.pack("<i", len(vox_entries)) + b"".join(bytes(e) for e in vox_entries)
    xyzi_c = chunk(b"XYZI", xyzi_raw)
    pal_bytes = bytearray()
    for i in range(256):
        if i < len(palette):
            r, gg, b = palette[i]
            pal_bytes += bytes((r, gg, b, 255))
        else:
            pal_bytes += bytes((0, 0, 0, 255))
    rgba_c = chunk(b"RGBA", bytes(pal_bytes))
    main_c = chunk(b"MAIN", b"", size_c + xyzi_c + rgba_c)
    data = b"VOX " + struct.pack("<i", 150) + main_c
    Path(path).write_bytes(data)


# ---------------- OBJ export (with .mtl materials) ----------------

def write_obj(g, path):
    path = Path(path)
    mtl_name = path.with_suffix(".mtl").name
    colors = sorted(set(g.values()))
    mat_names = {c: f"mat_{c[0]:02x}{c[1]:02x}{c[2]:02x}" for c in colors}
    mtl_lines = []
    for c in colors:
        r, gg, b = [v / 255.0 for v in c]
        mtl_lines.append(f"newmtl {mat_names[c]}\nKd {r:.4f} {gg:.4f} {b:.4f}\nKa 0.1 0.1 0.1\nKs 0.0 0.0 0.0\n")
    path.with_suffix(".mtl").write_text("".join(mtl_lines), encoding="utf-8")

    faces_def = [
        ((0, 1, 0), [(0, 1, 0), (1, 1, 0), (1, 1, 1), (0, 1, 1)]),
        ((0, -1, 0), [(0, 0, 1), (1, 0, 1), (1, 0, 0), (0, 0, 0)]),
        ((0, 0, 1), [(0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)]),
        ((0, 0, -1), [(0, 1, 0), (1, 1, 0), (1, 0, 0), (0, 0, 0)]),
        ((1, 0, 0), [(1, 0, 1), (1, 0, 0), (1, 1, 0), (1, 1, 1)]),
        ((-1, 0, 0), [(0, 0, 0), (0, 0, 1), (0, 1, 1), (0, 1, 0)]),
    ]
    lines = [f"mtllib {mtl_name}\n"]
    vid = 1
    last_col = None
    # Map y-up and front to standard OBJ (x right, y up, z toward viewer)
    for (x, y, z), c in sorted(g.items()):
        for n, verts in faces_def:
            nb = (x + n[0], y + n[1], z + n[2])
            if nb in g:
                continue
            if c != last_col:
                lines.append(f"usemtl {mat_names[c]}\n")
                last_col = c
            for dx, dy, dz in verts:
                lines.append(f"v {x+dx} {y+dy} {z+dz}\n")
            lines.append(f"f {vid} {vid+1} {vid+2} {vid+3}\n")
            vid += 4
    path.write_text("".join(lines), encoding="utf-8")


# ---------------- Software 3D Voxel Renderer ----------------

NORMALS = {
    "top": np.array((0, 1, 0), dtype=float),
    "front": np.array((0, 0, 1), dtype=float),
    "right": np.array((1, 0, 0), dtype=float),
}

QUAD_VERTS = {
    "top": [(0, 1, 0), (1, 1, 0), (1, 1, 1), (0, 1, 1)],
    "front": [(0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)],
    "right": [(1, 0, 1), (1, 0, 0), (1, 1, 0), (1, 1, 1)],
}

FACE_LIGHT = {"top": 1.02, "front": 0.96, "right": 0.86}
AO_CURVE = [1.0, 0.96, 0.93, 0.90]


def render_voxel_view(g, canvas, box_x, box_y, box_w, box_h, az_deg=32, el_deg=26, padding=0.86, ground=True):
    """
    Draw voxel dict onto RGBA Image `canvas` inside logical box (box_x, box_y, box_w, box_h).
    canvas is already supersampled; caller passes SS factor via box coords matching canvas pixels.
    Here box_x..box_h are in canvas pixel coordinates directly.
    """
    az = math.radians(az_deg)
    el = math.radians(el_deg)
    v = np.array([math.sin(az) * math.cos(el), math.sin(el), math.cos(az) * math.cos(el)], dtype=float)
    r = np.array([math.cos(az), 0.0, -math.sin(az)], dtype=float)
    u = np.cross(v, r)

    occupied = set(g.keys())

    def is_occ(p):
        return (int(p[0]), int(p[1]), int(p[2])) in occupied

    # Collect visible exposed faces
    visible_faces = []
    for (x, y, z), col in g.items():
        # Cube center depth for back-to-front sorting
        cdepth = (x + 0.5) * v[0] + (y + 0.5) * v[1] + (z + 0.5) * v[2]
        for fname, n in NORMALS.items():
            if np.dot(n, v) <= 1e-6:
                continue
            if (x + int(n[0]), y + int(n[1]), z + int(n[2])) in occupied:
                continue
            verts = [(x + dx, y + dy, z + dz) for (dx, dy, dz) in QUAD_VERTS[fname]]
            # Compute AO per vertex
            aos = []
            base_air = np.array([x, y, z]) + n
            for (dx, dy, dz) in QUAD_VERTS[fname]:
                off = (dx, dy, dz)
                # tangent axes (non-normal axes)
                tang_axes = [i for i in range(3) if int(n[i]) == 0]
                d0 = -1 if off[tang_axes[0]] == 0 else 1
                d1 = -1 if off[tang_axes[1]] == 0 else 1
                p_side0 = base_air.copy()
                p_side0[tang_axes[0]] += d0
                p_side1 = base_air.copy()
                p_side1[tang_axes[1]] += d1
                p_corner = p_side0 + p_side1 - base_air
                s0 = 1 if is_occ(p_side0) else 0
                s1 = 1 if is_occ(p_side1) else 0
                cor = 1 if is_occ(p_corner) else 0
                occ_cnt = s0 + s1 + (cor if (s0 == 0 and s1 == 0) else 0)
                aos.append(AO_CURVE[occ_cnt])
            proj = []
            for pt3 in verts:
                p = np.array(pt3, dtype=float)
                proj.append((float(np.dot(p, r)), float(-np.dot(p, u))))
            visible_faces.append((cdepth, fname, col, proj, aos))

    if not visible_faces:
        return

    visible_faces.sort(key=lambda item: item[0])

    all_x = [px for f in visible_faces for (px, py) in f[3]]
    all_y = [py for f in visible_faces for (px, py) in f[3]]
    minx, maxx = min(all_x), max(all_x)
    miny, maxy = min(all_y), max(all_y)
    span_x = max(maxx - minx, 1e-6)
    span_y = max(maxy - miny, 1e-6)

    scale = min((box_w * padding) / span_x, (box_h * padding) / span_y)
    midx, midy = (minx + maxx) / 2.0, (miny + maxy) / 2.0

    def to_screen(px, py):
        sx = box_x + box_w / 2.0 + (px - midx) * scale
        sy = box_y + box_h / 2.0 + (py - midy) * scale
        return (sx, sy)

    # Ground contact shadow (soft blurred ellipse below model bbox bottom)
    if ground:
        sh_layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        sd = ImageDraw.Draw(sh_layer)
        bottom_y = box_y + box_h / 2.0 + (maxy - midy) * scale
        cx_sh = box_x + box_w / 2.0
        ew = span_x * scale * 0.40
        eh = max(box_h * 0.035, span_x * scale * 0.045)
        sd.ellipse((cx_sh - ew, bottom_y - eh * 1.4, cx_sh + ew, bottom_y + eh * 0.8), fill=(40, 36, 30, 46))
        sh_layer = sh_layer.filter(ImageFilter.GaussianBlur(radius=max(2.0, scale * 0.32)))
        canvas.alpha_composite(sh_layer)

    draw = ImageDraw.Draw(canvas)
    for _, fname, col, proj, aos in visible_faces:
        pts = [to_screen(px, py) for (px, py) in proj]
        bright = [FACE_LIGHT[fname] * a for a in aos]

        def c_at(b):
            return (
                min(255, max(0, int(round(col[0] * b)))),
                min(255, max(0, int(round(col[1] * b)))),
                min(255, max(0, int(round(col[2] * b)))),
                255,
            )

        # Anti-anisotropy diagonal choice
        if abs((bright[0] + bright[2]) - (bright[1] + bright[3])) < 1e-6 or (bright[0] + bright[2]) > (bright[1] + bright[3]):
            draw.polygon([pts[0], pts[1], pts[2]], fill=c_at((bright[0] + bright[1] + bright[2]) / 3.0))
            draw.polygon([pts[0], pts[2], pts[3]], fill=c_at((bright[0] + bright[2] + bright[3]) / 3.0))
        else:
            draw.polygon([pts[0], pts[1], pts[3]], fill=c_at((bright[0] + bright[1] + bright[3]) / 3.0))
            draw.polygon([pts[1], pts[2], pts[3]], fill=c_at((bright[1] + bright[2] + bright[3]) / 3.0))


def main():
    models = [
        ("V1", "V-1 方砖体素 · 微猪", "20×20×20 纯方块身体 + 立体小耳", "身体就是方方正正的大积木，克制两点鼻孔；", "最像桌面模块摆件，积木块面感强。", build_v1()),
        ("V2", "V-2 方砖体素 · 立体粉鼻", "方形身体 + 凸出 2 格体素的 3D 粉鼻", "鼻子是一颗真正凸出来的体素块，不只是涂色；", "一眼认出是小猪，3D 体素味最足、最讨喜。", build_v2()),
        ("V3", "V-3 体素圆球 · 微猪", "对照组：体素画风，但身体是圆球", "如果你说的“纯方形”指纯方块画风而非方身体，", "这版圆滚滚体素球可做直接对照。", build_v3()),
    ]

    # Export 3D asset files (.vox and .obj/.mtl)
    for key, *_rest, g in models:
        write_vox(g, OUT / f"pet-{key}.vox")
        write_obj(g, OUT / f"pet-{key}.obj")

    W, H = 1560, 850
    SS = 2
    canvas = Image.new("RGBA", (W * SS, H * SS), (244, 242, 237, 255))
    d = ImageDraw.Draw(canvas)

    def font(path, size):
        return ImageFont.truetype(path, int(round(size * SS)))

    def txt(x, y, s, size=12.5, color="#171715", weight="reg", anchor="ls"):
        # Mixed CJK / Latin font runs
        runs = []
        cur = ""
        cur_asc = None
        for ch in s:
            asc = ord(ch) < 128
            if cur_asc is None or asc == cur_asc:
                cur += ch
                cur_asc = asc
            else:
                runs.append((cur, cur_asc))
                cur = ch
                cur_asc = asc
        if cur:
            runs.append((cur, cur_asc))
        fonts = []
        widths = []
        for t, asc in runs:
            if weight in ("mono", "monob") and asc:
                f = font(F_MONO if weight == "mono" else F_MONO_B, size)
            else:
                f = font(F_BOLD if weight in ("bold", "monob") else F_REG, size)
            fonts.append(f)
            widths.append(d.textlength(t, font=f))
        tw = sum(widths)
        sx = x * SS
        if anchor[0] == "m":
            sx -= tw / 2.0
        elif anchor[0] == "r":
            sx -= tw
        for (t, _), f in zip(runs, fonts):
            d.text((sx, y * SS), t, font=f, fill=rgb(color) + (255,), anchor="l" + anchor[1])
            sx += d.textlength(t, font=f)

    def rrect(x, y, w, h, r, fill, outline=None, ow=1):
        d.rounded_rectangle(
            (x * SS, y * SS, (x + w) * SS, (y + h) * SS),
            radius=r * SS,
            fill=rgb(fill) + (255,) if fill else None,
            outline=rgb(outline) + (255,) if outline else None,
            width=max(1, int(round(ow * SS))),
        )

    def view(cid_model, lx, ly, lw, lh, az=32, el=26, pad=0.86, ground=True):
        render_voxel_view(cid_model, canvas, lx * SS, ly * SS, lw * SS, lh * SS, az_deg=az, el_deg=el, padding=pad, ground=ground)

    # Header
    txt(48, 56, "体素（Voxel）宠物形象方向对比 — 真三维体素模型渲染（非 SVG）", 25, weight="bold")
    txt(48, 82, "每个候选都是 3D 体素网格堆成的立体模型，已同时导出 .vox（MagicaVoxel 源文件）与 .obj（Windows 3D 查看器可直接旋转查看）", 13, color="#4F4E4A")
    txt(W - 48, 56, "PIG / VOXEL PET STUDY", 12, color="#64625C", weight="mono", anchor="rs")
    txt(W - 48, 78, "v0.1 · 探索小样未定稿", 12, color="#64625C", anchor="rs")
    d.line([(48 * SS, 98 * SS), ((W - 48) * SS, 98 * SS)], fill=rgb("#171715") + (255,), width=int(1.5 * SS))

    card_w = 472
    gap = 20
    start_x = (W - (3 * card_w + 2 * gap)) / 2
    card_y = 118

    for i, (key, title, tag, desc1, desc2, g) in enumerate(models):
        x = start_x + i * (card_w + gap)
        y = card_y
        rrect(x, y, card_w, 508, 4, "#FFFFFF", "#D8D4CB", 1)
        txt(x + 20, y + 35, title, 19, weight="bold")
        txt(x + 20, y + 58, tag, 12, color="#64625C")

        # Big 3/4 hero view
        st_x, st_y, st_w, st_h = x + 18, y + 72, card_w - 36, 272
        rrect(st_x, st_y, st_w, st_h, 3, "#EAE7E0")
        txt(st_x + 12, st_y + 22, "3/4 立体视角（等轴测投影）", 11, color="#64625C")
        view(g, st_x + 20, st_y + 24, st_w - 40, st_h - 34, az=28, el=19, pad=0.88)

        # Description
        txt(x + 20, y + 372, desc1, 12.5, color="#4F4E4A")
        txt(x + 20, y + 393, desc2, 12.5, color="#4F4E4A")

        # Bottom mini views: front elevation + compact pixel size test
        line_y = y + 412
        d.line([(x * SS, line_y * SS), ((x + card_w) * SS, line_y * SS)], fill=rgb("#EAE7E0") + (255,), width=SS)
        # Front orthographic view on small tile
        rrect(x + 18, line_y + 10, 90, 76, 3, "#F4F2ED")
        view(g, x + 20, line_y + 12, 86, 72, az=0, el=0, pad=0.86, ground=False)
        txt(x + 118, line_y + 38, "正面平视", 12, weight="bold")
        txt(x + 118, line_y + 59, "五官对称校验", 11, color="#64625C")

        # Compact small size on stage (text placed cleanly to the left of tile, no overlap)
        rrect(x + card_w - 86, line_y + 10, 68, 76, 3, "#EAE7E0")
        view(g, x + card_w - 84, line_y + 14, 64, 68, az=28, el=19, pad=0.9, ground=False)
        txt(x + card_w - 98, line_y + 38, "小尺寸", 11.5, weight="bold", anchor="rs")
        txt(x + card_w - 98, line_y + 59, "≈64px 效果", 10.5, color="#64625C", anchor="rs")

    # Bottom band: states on V-2
    band_y = 646
    band_h = 178
    rrect(48, band_y, W - 96, band_h, 4, "#FFFFFF", "#D8D4CB", 1)
    txt(70, band_y + 42, "体素状态表情示例", 17, weight="bold")
    txt(70, band_y + 72, "以 V-2 立体粉鼻款为例：", 12.5, color="#4F4E4A")
    txt(70, band_y + 94, "表情直接由体素块切换，", 12.5, color="#4F4E4A")
    txt(70, band_y + 116, "不是贴图叠加。", 12.5, color="#4F4E4A")
    txt(70, band_y + 148, "可做实时 3D 或预渲染序列帧", 11.5, color="#64625C")

    states = [
        ("idle", "待机"),
        ("blink", "眨眼帧"),
        ("listening", "聆听（蓝光环）"),
        ("suspended", "无模型挂起"),
        ("happy", "完成笑眼"),
        ("panic", "急停（红环）"),
    ]
    st_w = 176
    st_start = 330
    for i, (st, label) in enumerate(states):
        sx = st_start + i * st_w
        rrect(sx, band_y + 14, 140, 112, 3, "#EAE7E0")
        view(with_state_v2(st), sx + 8, band_y + 18, 124, 102, az=24, el=17, pad=0.9)
        txt(sx + 70, band_y + 152, label, 12.5, weight="bold", anchor="ms")

    out_img = canvas.convert("RGB").resize((W, H), Image.Resampling.LANCZOS)
    # Save 1.5x sharper version from supersampled source for crisp text viewing
    out_hi = canvas.convert("RGB").resize((int(W * 1.5), int(H * 1.5)), Image.Resampling.LANCZOS)
    out_hi.save(OUT / "voxel-pet-study.png")
    out_img.save(OUT / "voxel-pet-study-1x.png")

    # Also save individual hero renders (white/warm paper background, 900x900)
    for key, _title, _tag, _d1, _d2, g in models:
        im = Image.new("RGBA", (900, 900), (244, 242, 237, 255))
        render_voxel_view(g, im, 40, 40, 820, 820, az_deg=26, el_deg=18, padding=0.86)
        im.convert("RGB").save(OUT / f"pet-{key}-render.png")

    print("Done. Files in", OUT)


if __name__ == "__main__":
    main()

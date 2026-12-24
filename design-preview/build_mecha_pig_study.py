import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_voxel_study import render_voxel_view, write_vox, write_obj, rgb

BASE = Path(__file__).resolve().parent
OUT = BASE / "mecha"
OUT.mkdir(parents=True, exist_ok=True)

F_REG = r"C:\Windows\Fonts\HarmonyOS_Sans_SC_Regular.ttf"
F_BOLD = r"C:\Windows\Fonts\HarmonyOS_Sans_SC_Bold.ttf"
F_MONO = r"C:\Windows\Fonts\consola.ttf"
F_MONO_B = r"C:\Windows\Fonts\consolab.ttf"

# Mecha palette
ARMOR = rgb("#ECE8DF")       # Warm ceramic white armor
ARMOR_DK = rgb("#D6D1C6")    # Secondary armor / chin / underside
GUNMETAL = rgb("#383B40")    # Gunmetal frame & panel seams
STEEL = rgb("#9BA2AB")       # Titanium mechanical parts
STEEL_LT = rgb("#C8CFD8")    # Bright steel rivets / plates
DARK = rgb("#1D1F23")        # Deep cavities, hooves, vents
BLUE = rgb("#2563EB")        # PIG blue energy accent
CYAN = rgb("#38BDF8")        # Optical lens light core
AMBER = rgb("#E8930C")       # Amber status indicator
COPPER = rgb("#B87333")      # Copper hydraulic accent (sparingly)


def box(g, x0, x1, y0, y1, z0, z1, col):
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            for z in range(z0, z1 + 1):
                g[(x, y, z)] = col


def sym_box(g, x0, x1, y0, y1, z0, z1, col):
    """Add box on right (x0..x1, require 0 <= x0 <= x1) and mirror on left."""
    box(g, x0, x1, y0, y1, z0, z1, col)
    box(g, -x1, -x0, y0, y1, z0, z1, col)


def del_box(g, x0, x1, y0, y1, z0, z1):
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            for z in range(z0, z1 + 1):
                g.pop((x, y, z), None)


def armored_shell(g, x0, x1, y0, y1, z0, z1, seam_fn, col=ARMOR, core_col=GUNMETAL):
    """Fill core in gunmetal, paint outer shell in armor color except dark panel seams."""
    box(g, x0, x1, y0, y1, z0, z1, core_col)
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            for z in range(z0, z1 + 1):
                on_surface = x in (x0, x1) or y in (y0, y1) or z in (z0, z1)
                if on_surface and not seam_fn(x, y, z):
                    g[(x, y, z)] = col


def add_lens_eye(g, cx, cy, z_face):
    """5x5 gunmetal mount, 4 corner rivets, 3x3 steel ring, glowing cyan optical core."""
    for dx in range(-2, 3):
        for dy in range(-2, 3):
            g[(cx + dx, cy + dy, z_face)] = GUNMETAL
    # Corner rivets on mount (protrude 1)
    for dx in (-2, 2):
        for dy in (-2, 2):
            g[(cx + dx, cy + dy, z_face + 1)] = STEEL_LT
    # Steel barrel ring at z_face+1
    for dx in range(-1, 2):
        for dy in range(-1, 2):
            if dx == 0 and dy == 0:
                continue
            g[(cx + dx, cy + dy, z_face + 1)] = STEEL
    # Optical core slightly recessed at z_face+1 center -> glowing cyan
    g[(cx, cy, z_face + 1)] = CYAN
    # Second core ring accent at z_face center behind? (covered) — keep crisp


def add_mech_snout(g, cy, z_face, half_w=6, half_h=3):
    """Layered metallic snout assembly with deep recessed nostril intakes and rivets."""
    # Flange mount plate
    for x in range(-(half_w + 1), half_w + 2):
        for y in range(cy - half_h - 1, cy + half_h + 2):
            g[(x, y, z_face + 1)] = GUNMETAL
    # Snout body layers z_face+2 .. z_face+3
    for z in (z_face + 2, z_face + 3):
        for x in range(-half_w, half_w + 1):
            for y in range(cy - half_h, cy + half_h + 1):
                # Chamfer outer corners of the snout housing
                if abs(x) == half_w and abs(y - cy) == half_h:
                    continue
                g[(x, y, z)] = STEEL
    # Front rim plate at z_face+4 with holes left open for nostrils
    front_z = z_face + 4
    for x in range(-half_w, half_w + 1):
        for y in range(cy - half_h, cy + half_h + 1):
            if abs(x) == half_w and abs(y - cy) == half_h:
                continue
            # Nostril openings (2 columns wide each, 3 tall)
            in_left_hole = (-4 <= x <= -3) and ((cy - 1) <= y <= (cy + 1))
            in_right_hole = (3 <= x <= 4) and ((cy - 1) <= y <= (cy + 1))
            if in_left_hole or in_right_hole:
                # Remove body at front_z and leave deep dark interior at z_face+2
                g.pop((x, y, front_z), None)
                g[(x, y, z_face + 2)] = DARK
                continue
            # Rivets on front plate corners/edges
            is_rivet = (abs(x) == half_w - 1 and abs(y - cy) == half_h - 1)
            g[(x, y, front_z)] = DARK if is_rivet else STEEL_LT
    # Status LED bar above snout on flange (blue)
    for x in range(-2, 3):
        g[(x, cy + half_h + 1, z_face + 2)] = BLUE


def add_mech_ear(g, base_y, side_sign=1):
    """Hinged mechanical ear fin, rising vertically and angled slightly outward."""
    # Joint base block (gunmetal) on head top
    sym_box(g, 6, 11, base_y, base_y + 2, -2, 3, GUNMETAL)
    # Outer hinge axle pin (bright steel)
    sym_box(g, 12, 12, base_y + 1, base_y + 1, -1, 2, STEEL_LT)
    # Ear fin stepped plates: inner gunmetal skeleton + front armor face
    fin_layers = [
        (base_y + 3, base_y + 4, 6, 10, -1, 2),
        (base_y + 5, base_y + 6, 7, 11, 0, 2),
        (base_y + 7, base_y + 8, 8, 11, 0, 1),
    ]
    for y0, y1, x0, x1, z0, z1 in fin_layers:
        sym_box(g, x0, x1, y0, y1, z0, z1, GUNMETAL)
        # Front armor plate on z1 face
        for xx in range(x0, x1 + 1):
            for yy in range(y0, y1 + 1):
                for z in range(z0, z1 + 1):
                    pass
        # Explicit both sides coloring
        for (lo, hi) in ((x0, x1), (-x1, -x0)):
            for xx in range(lo, hi + 1):
                for yy in range(y0, y1 + 1):
                    g[(xx, yy, z1)] = ARMOR
                    if xx in (lo, hi):
                        g[(xx, yy, z1)] = STEEL
    # Blue tip beacon at very top of ear fin
    sym_box(g, 9, 10, base_y + 9, base_y + 9, 0, 1, BLUE)


def add_leg(g, side, z0):
    """Jointed mechanical leg with hydraulic piston, knee pin, armor thigh plate and split hoof."""
    # Hoof (dark) y=0..2 with split-toe groove at center column
    xc = 7  # leg center column for right side
    for xx in range(5, 10):
        for zz in range(z0 - 1, z0 + 5):
            for yy in range(0, 3):
                g[(side * xx, yy, zz)] = DARK
    # Steel hoof cap rim at y=2
    for xx in (5, 9):
        for zz in range(z0 - 1, z0 + 5):
            g[(side * xx, 2, zz)] = STEEL
    # Split hoof notch: carve 2 front layers at center x=xc for y=0..1
    for zz in (z0 + 3, z0 + 4):
        for yy in (0, 1):
            g.pop((side * xc, yy, zz), None)
    # Hydraulic shin piston (steel 3x3) y=3..7
    box(g, side * 6 if side > 0 else -8, side * 8 if side > 0 else -6, 3, 7, z0, z0 + 2, STEEL)
    # Lower collar gunmetal
    box(g, side * 5 if side > 0 else -9, side * 9 if side > 0 else -5, 7, 7, z0 - 1, z0 + 3, GUNMETAL)
    # Knee joint block y=8..10
    for xx in range(5, 10):
        for zz in range(z0 - 1, z0 + 4):
            for yy in range(8, 11):
                g[(side * xx, yy, zz)] = GUNMETAL
    # Knee side pin (steel accent at outer side)
    g[(side * 10, 9, z0 + 1)] = STEEL_LT
    # Upper thigh housing y=11..15
    for xx in range(5, 10):
        for zz in range(z0 - 1, z0 + 4):
            for yy in range(11, 16):
                g[(side * xx, yy, zz)] = GUNMETAL
    # Thigh outer armor plate at x=side*10
    for zz in range(z0 - 1, z0 + 4):
        for yy in range(11, 15):
            g[(side * 10, yy, zz)] = ARMOR if yy != 13 else ARMOR_DK


# ---------------- Model M-1: Quadruped Mecha Pig (方形躯干四足机械猪) ----------------

def build_m1():
    g = {}
    # Legs (front z0=5, rear z0=-11), mirrored left/right
    for side in (1, -1):
        add_leg(g, side, 5)
        add_leg(g, side, -11)

    # Torso core + armored side & top plates (dark gunmetal seams exposed)
    def torso_seam(x, y, z):
        # Panel seams at y=20 horizontal band edges & vertical gaps z=-2, z=9
        if z in (-3, 8) and 16 <= y <= 28:
            return True
        if y == 29 and abs(x) < 10:
            return False
        return False

    armored_shell(g, -11, 11, 15, 29, -15, 12, torso_seam, ARMOR, GUNMETAL)
    # Top dorsal armor plates slightly proud on y=30 with blue spine light strip
    for (za, zb) in ((-14, -4), (-2, 6), (8, 11)):
        box(g, -10, 10, 30, 30, za, zb, ARMOR)
    # Gunmetal spine rail + blue energy light segments along back
    box(g, -1, 1, 31, 31, -13, 10, GUNMETAL)
    for za in (-11, -5, 1, 7):
        box(g, -1, 1, 31, 31, za, za + 1, BLUE)

    # Side cooling vents (steel fins) on rear flank plates
    for side in (1, -1):
        for zz in (-12, -10, -8):
            box(g, side * 12, side * 12, 20, 25, zz, zz, STEEL)
        # Small amber side marker light
        g[(side * 12, 27, 9)] = AMBER

    # Mechanical curly tail at rear (segmented coil of steel & gunmetal)
    tail_pts = [
        (0, 25, -16), (0, 25, -17), (0, 26, -18), (0, 27, -18),
        (0, 28, -17), (0, 28, -16), (0, 27, -15), (0, 27, -16),
    ]
    for i, p in enumerate(tail_pts):
        g[p] = STEEL if i % 2 == 0 else GUNMETAL

    # Neck collar ring at z=11..13
    box(g, -10, 10, 16, 31, 11, 12, GUNMETAL)

    # Big blocky mecha pig head: x -13..13, y 15..39, z 11..32
    def head_seam(x, y, z):
        # Horizontal brow seam above eyes, vertical cheek seams, top cross seams
        if y == 33:
            return True
        if z == 32 and abs(x) in (11,):
            return True
        if y == 39 and (abs(x) == 0 or z in (18, 27)):
            return True
        if abs(x) == 13 and (z == 21 or y == 26):
            return True
        return False

    armored_shell(g, -13, 13, 15, 39, 11, 32, head_seam, ARMOR, GUNMETAL)
    # Chin / lower jaw armor in ARMOR_DK
    box(g, -11, 11, 15, 16, 32, 32, ARMOR_DK)

    # Cheek pods with embedded blue tech strip (no protruding specks above silhouette)
    sym_box(g, 14, 14, 18, 26, 20, 29, ARMOR)
    sym_box(g, 15, 15, 20, 25, 22, 28, GUNMETAL)
    for zz in (23, 25, 27):
        sym_box(g, 15, 15, 21, 24, zz, zz, STEEL)
    sym_box(g, 15, 15, 25, 25, 23, 27, BLUE)

    # Forehead sensor plate & small amber telemetry light
    box(g, -4, 4, 35, 37, 33, 33, STEEL)
    box(g, -1, 1, 36, 36, 34, 34, AMBER)

    # Eyes (lens modules) at x = ±7, y = 29, z_face = 32
    add_lens_eye(g, 7, 29, 32)
    add_lens_eye(g, -7, 29, 32)

    # Heavy mechanical snout centered cy=22, z_face=32 (protrudes to z=36)
    add_mech_snout(g, cy=22, z_face=32, half_w=6, half_h=3)

    # Mechanical ear fins on top
    add_mech_ear(g, base_y=40)

    return g


# ---------------- Model M-2: Desktop Gimbal Mecha Pig Head (桌面万向节机甲猪首) ----------------

def build_m2():
    g = {}
    # Heavy chamfered base pedestal y=0..4
    for x in range(-14, 15):
        for z in range(-14, 15):
            # chamfer corners
            if abs(x) > 10 and abs(z) > 10 and (abs(x) - 10 + abs(z) - 10) > 4:
                continue
            for y in range(0, 5):
                col = GUNMETAL
                if y == 0:
                    col = DARK
                elif y == 3 and (abs(x) >= 13 or abs(z) >= 13):
                    col = BLUE  # glowing blue ring strip around base
                elif y == 4:
                    col = STEEL
                g[(x, y, z)] = col

    # Gimbal neck ring y=5..11 (stepped metallic rotating joint)
    for y in range(5, 12):
        r = 9 if y in (5, 6, 10, 11) else 8
        for x in range(-r, r + 1):
            for z in range(-r, r + 1):
                # octagonal footprint
                if abs(x) + abs(z) > r + 4:
                    continue
                col = GUNMETAL if y not in (7, 8, 9) else STEEL
                # silver bolts around ring at y=8
                if y == 8 and (abs(x) == r or abs(z) == r) and (abs(x) % 3 == 0):
                    col = STEEL_LT
                g[(x, y, z)] = col

    # Heavy armored mecha head: x -14..14, y 12..40, z -11..15 (front face z=15)
    def head_seam(x, y, z):
        if y == 33 and z >= -10:
            return True
        if z == 15 and abs(x) in (11,):
            return True
        if y == 40 and (abs(x) == 0 or z in (-4, 6)):
            return True
        if abs(x) == 14 and (z == 2 or y == 26):
            return True
        return False

    armored_shell(g, -14, 14, 12, 40, -11, 15, head_seam, ARMOR, GUNMETAL)
    # Jaw / chin block under snout
    armored_shell(g, -9, 9, 10, 13, 4, 17, lambda x, y, z: y == 12 and abs(x) < 8, ARMOR_DK, GUNMETAL)

    # Angular cheek pods with embedded blue strip on outer band
    sym_box(g, 15, 15, 16, 28, -2, 12, ARMOR)
    sym_box(g, 16, 16, 18, 26, 0, 10, GUNMETAL)
    for zz in (2, 5, 8):
        sym_box(g, 16, 16, 20, 23, zz, zz, STEEL)
    sym_box(g, 16, 16, 25, 25, 2, 8, BLUE)

    # Forehead tech plate with blue accent stripe
    box(g, -5, 5, 35, 38, 16, 16, STEEL)
    box(g, -3, 3, 36, 37, 17, 17, GUNMETAL)
    box(g, -2, 2, 37, 37, 17, 17, BLUE)

    # Eyes: slightly bigger lens housing 7x7 outer bezel for heavy look
    for cx in (-8, 8):
        for dx in range(-3, 4):
            for dy in range(-3, 4):
                if abs(dx) == 3 and abs(dy) == 3:
                    continue
                g[(cx + dx, 29 + dy, 15)] = GUNMETAL
    add_lens_eye(g, 8, 29, 16)
    add_lens_eye(g, -8, 29, 16)

    # Heavy snout
    add_mech_snout(g, cy=22, z_face=15, half_w=6, half_h=3)

    # Ear fins
    add_mech_ear(g, base_y=41)

    return g


# ---------------- Model M-3: Mecha Pig Ball Pod (球形机甲猪球舱) ----------------

def build_m3():
    g = {}
    cx, cy, cz = 0.0, 21.0, 0.0
    R = 17.2
    # Armored voxel sphere with meridian & latitude panel seams
    for x in range(-18, 19):
        for y in range(3, 40):
            for z in range(-18, 19):
                d = math_dist(x - cx, y - cy, z - cz)
                if d <= R:
                    g[(x, y, z)] = GUNMETAL
                    on_surface = d > R - 1.35
                    if on_surface:
                        # Spherical seams: equator tilt, meridian lines at x=0, z=0, latitude at y=cy
                        seam = (abs(y - cy) < 0.65) or (abs(x) < 0.65 and z < 6) or (abs(z) < 0.65 and y > cy + 8)
                        g[(x, y, z)] = GUNMETAL if seam else ARMOR

    # Blue equatorial status light arc on front-left/right sides (voxels colored BLUE on shell)
    for (x, y, z) in list(g.keys()):
        d = math_dist(x - cx, y - cy, z - cz)
        if R - 1.4 < d <= R and abs(y - cy - 5) < 0.7 and z < -3:
            g[(x, y, z)] = BLUE

    # Four short mechanical landing legs / skid struts tucked under sphere
    for sx in (-1, 1):
        for sz in (-1, 1):
            lx = sx * 10
            lz = sz * 10
            # pad foot
            box(g, lx - 3, lx + 3, 0, 2, lz - 3, lz + 3, DARK)
            box(g, lx - 3, lx + 3, 2, 2, lz - 3, lz + 3, STEEL)
            # angled hydraulic strut from pad to sphere lower hull
            for i in range(8):
                yy = 3 + i
                # interpolate inward toward sphere center
                t = i / 7.0
                xx = int(round(lx * (1 - 0.22 * t)))
                zz = int(round(lz * (1 - 0.22 * t)))
                box(g, xx - 2, xx + 2, yy, yy, zz - 2, zz + 2, GUNMETAL if i % 3 == 0 else STEEL)

    # Front faceplate armor disc (flat octagonal armor panel on front of sphere around z ~ 14)
    for x in range(-14, 15):
        for y in range(7, 36):
            if abs(x) + abs(y - 21) > 23:
                continue
            # find front-most surface voxel in this column
            zs = [z for (xx, yy, z) in g.keys() if xx == x and yy == y]
            if not zs:
                continue
            zmax = max(zs)
            # Only lay flat front armor panel where zmax close to front arc so it sits flush-ish
            if zmax >= 10:
                g[(x, y, zmax)] = ARMOR_DK if y < 12 else ARMOR

    # Lens eyes on front (embedded into front face at consistent z_face=14)
    # Flatten small mounting area at eye positions for clean lens seats
    for ex in (-9, 9):
        for dx in range(-3, 4):
            for dy in range(-3, 4):
                # carve into sphere slightly to make flat seat at z=14
                for zz in range(12, 19):
                    g.pop((ex + dx, 28 + dy, zz), None)
    add_lens_eye(g, 9, 28, 14)
    add_lens_eye(g, -9, 28, 14)

    # Mechanical snout protruding from front face
    add_mech_snout(g, cy=19, z_face=14, half_w=6, half_h=3)

    # Mech ear fins on upper sphere surface (base_y around 35, shifted z slightly back? add_mech_ear uses z ~ -2..3)
    # Build ear bases down to y=33 so they connect into sphere top
    sym_box(g, 6, 11, 33, 37, -2, 3, GUNMETAL)
    add_mech_ear(g, base_y=37)

    return g


def math_dist(a, b, c):
    return (a * a + b * b + c * c) ** 0.5


def main():
    models = [
        ("M1", "M-1 四足机甲猪", "方形装甲躯干 + 四条机械关节腿 + 分叉猪蹄", "有腿能站，机械关节、金属猪蹄、卷尾、装甲缝齐全；", "体型最像一头真正的机器猪，体素机甲感强。", build_m1()),
        ("M2", "M-2 桌面机甲猪首", "重装机甲猪头 + 万向节金属颈环 + 发光底座", "没有四条腿，不占地也不乱跑；厚重装甲护颊、散热格栅、", "镜头眼与立体猪鼻，适合常驻桌面角落。", build_m2()),
        ("M3", "M-3 球形机甲猪球", "球形机甲舱 + 四根收缩液压支脚 + 分段装甲", "保留“猪球”的圆润球体外轮廓，但全身是硬机甲装甲、", "机械耳翼与短液压支脚，像小型球形战斗/工程机甲。", build_m3()),
    ]

    for key, *_rest, g in models:
        write_vox(g, OUT / f"pet-{key}.vox")
        write_obj(g, OUT / f"pet-{key}.obj")

    W, H = 1600, 950
    SS = 2
    canvas = Image.new("RGBA", (W * SS, H * SS), (244, 242, 237, 255))
    d = ImageDraw.Draw(canvas)

    def font(path, size):
        return ImageFont.truetype(path, int(round(size * SS)))

    def txt(x, y, s, size=12.5, color="#171715", weight="reg", anchor="ls"):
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
        fonts, widths = [], []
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

    def view(g, lx, ly, lw, lh, az=34, el=20, pad=0.88, ground=True):
        render_voxel_view(g, canvas, lx * SS, ly * SS, lw * SS, lh * SS, az_deg=az, el_deg=el, padding=pad, ground=ground)

    # Header
    txt(48, 56, "机械猪 · 体素（Voxel）3D 方向探索 — 三种机甲构型（非 SVG）", 25, weight="bold")
    txt(48, 82, "统一机械语言：陶瓷白分块装甲 + 枪灰骨架接缝 + 钛银液压件 + 内凹双孔金属猪鼻 + 同心镜头眼 + 钴蓝状态灯 · 附 .vox 与 .obj 模型", 13, color="#4F4E4A")
    txt(W - 48, 56, "PIG / VOXEL MECHA PIG", 12, color="#64625C", weight="mono", anchor="rs")
    txt(W - 48, 78, "v0.2 · 探索小样未定稿", 12, color="#64625C", anchor="rs")
    d.line([(48 * SS, 98 * SS), ((W - 48) * SS, 98 * SS)], fill=rgb("#171715") + (255,), width=int(1.5 * SS))

    card_w = 488
    gap = 18
    start_x = (W - (3 * card_w + 2 * gap)) / 2
    card_y = 116

    for i, (key, title, tag, d1, d2, g) in enumerate(models):
        x = start_x + i * (card_w + gap)
        y = card_y
        rrect(x, y, card_w, 590, 4, "#FFFFFF", "#D8D4CB", 1)
        txt(x + 20, y + 36, title, 20, weight="bold")
        txt(x + 20, y + 61, tag, 12, color="#64625C")

        # Hero 3/4 view
        st_x, st_y, st_w, st_h = x + 16, y + 74, card_w - 32, 300
        rrect(st_x, st_y, st_w, st_h, 3, "#EAE7E0")
        txt(st_x + 12, st_y + 22, "3/4 立体视角", 11, color="#64625C")
        view(g, st_x + 18, st_y + 24, st_w - 36, st_h - 34, az=32, el=20, pad=0.88)

        txt(x + 20, y + 402, d1, 12.5, color="#4F4E4A")
        txt(x + 20, y + 424, d2, 12.5, color="#4F4E4A")

        # Bottom row: front orthographic + side orthographic views
        line_y = y + 444
        d.line([(x * SS, line_y * SS), ((x + card_w) * SS, line_y * SS)], fill=rgb("#EAE7E0") + (255,), width=SS)
        # Front view
        rrect(x + 18, line_y + 10, 104, 104, 3, "#F4F2ED")
        view(g, x + 20, line_y + 12, 100, 100, az=0, el=4, pad=0.88, ground=False)
        txt(x + 18, line_y + 126, "", 10)
        # Side view (az=90 shows left/right side -> az=75 3/4 rear-side or pure az=90 right side)
        rrect(x + 136, line_y + 10, 104, 104, 3, "#F4F2ED")
        view(g, x + 138, line_y + 12, 100, 100, az=90, el=4, pad=0.88, ground=False)
        # Labels under each small tile, plus right text block
        txt(x + 70, line_y + 129, "正面", 11.5, weight="bold", anchor="ms")
        txt(x + 188, line_y + 129, "侧面", 11.5, weight="bold", anchor="ms")
        txt(x + 258, line_y + 46, "正交双视图", 12.5, weight="bold")
        txt(x + 258, line_y + 70, "左：正前轮廓与五官", 11.5, color="#64625C")
        txt(x + 258, line_y + 92, "右：侧装甲与机械结构", 11.5, color="#64625C")
        # Note cards are 576 tall: line_y+129 = y+573 slightly at edge! adjust below

    # Fix card footer spacing by making cards taller (use H larger and card_h 600)
    # (rebuild cleanly below with exact heights)

    # Bottom note band
    band_y = 726
    band_h = 194
    rrect(48, band_y, W - 96, band_h, 4, "#FFFFFF", "#D8D4CB", 1)
    txt(70, band_y + 38, "共同机械细节特写（取自 M-1）", 16, weight="bold")
    # Render zoomed details of M1 on right: snout closeup, leg closeup, rear tail+flank
    # Standalone component dioramas (built cleanly on their own armor plates, no sliced cutoffs)
    snout_demo = {}
    box(snout_demo, -9, 9, -5, 5, -2, 0, ARMOR)
    add_mech_snout(snout_demo, cy=0, z_face=0, half_w=6, half_h=3)

    leg_demo = {}
    add_leg(leg_demo, 1, 0)
    box(leg_demo, 4, 11, 15, 16, -3, 4, ARMOR)  # neat hip armor cap
    box(leg_demo, 10, 10, 11, 14, -1, 3, ARMOR)

    ear_demo = {}
    armored_shell(ear_demo, -13, 13, 0, 3, -4, 6, lambda x, y, z: y == 3 and z == 1, ARMOR, GUNMETAL)
    add_mech_ear(ear_demo, base_y=4)

    details = [
        (snout_demo, "金属猪鼻组件", "多层钢框 + 内凹鼻孔 + 铆钉"),
        (leg_demo, "液压关节腿与分叉猪蹄", "膝关节销钉 + 猪蹄分叉槽"),
        (ear_demo, "铰链机械耳翼（成对）", "转轴销 + 外倾装甲耳片 + 蓝灯"),
    ]
    dx0 = 400
    for i, (sub, t1, t2) in enumerate(details):
        sx = dx0 + i * 370
        rrect(sx, band_y + 20, 170, 136, 3, "#EAE7E0")
        view(sub, sx + 6, band_y + 22, 158, 130, az=26, el=20, pad=0.88, ground=False)
        txt(sx + 184, band_y + 68, t1, 13.5, weight="bold")
        txt(sx + 184, band_y + 96, t2, 11.5, color="#4F4E4A")

    out_hi = canvas.convert("RGB").resize((int(W * 1.5), int(H * 1.5)), Image.Resampling.LANCZOS)
    out_hi.save(OUT / "mecha-pig-study.png")
    canvas.convert("RGB").resize((W, H), Image.Resampling.LANCZOS).save(OUT / "mecha-pig-study-1x.png")

    for key, _t, _tag, _d1, _d2, g in models:
        im = Image.new("RGBA", (960, 960), (244, 242, 237, 255))
        render_voxel_view(g, im, 40, 40, 880, 880, az_deg=30, el_deg=19, padding=0.88)
        im.convert("RGB").save(OUT / f"pet-{key}-render.png")

    print("Done mecha study in", OUT)


if __name__ == "__main__":
    main()

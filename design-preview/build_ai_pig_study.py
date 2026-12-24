import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_voxel_study import render_voxel_view, write_vox, write_obj, rgb

BASE = Path(__file__).resolve().parent
OUT = BASE / "ai-pig"
OUT.mkdir(parents=True, exist_ok=True)

F_REG = r"C:\Windows\Fonts\HarmonyOS_Sans_SC_Regular.ttf"
F_BOLD = r"C:\Windows\Fonts\HarmonyOS_Sans_SC_Bold.ttf"
F_MONO = r"C:\Windows\Fonts\consola.ttf"
F_MONO_B = r"C:\Windows\Fonts\consolab.ttf"

# Normal pig pink palette + AI tech accents
PINK = rgb("#F4B8C4")        # Normal cute pig pink body
PINK_DK = rgb("#E58EA4")     # Deeper pink: snout / inner ear
PINK_SEAM = rgb("#DE9EB0")   # Soft rose armor seam
PINK_LIGHT = rgb("#FAD0D9")  # Light pink accent
HOOF = rgb("#5A3B44")        # Dark rosy-brown hoof sole / cap (or dark gray)
HOOF_DARK = rgb("#2A2C33")

GUNMETAL = rgb("#363A42")
STEEL = rgb("#9FA7B2")
STEEL_LT = rgb("#CFD6DF")
SCREEN_BG = rgb("#171E2E")   # Deep navy-black screen
VISOR_BG = rgb("#20242E")    # Dark glossy visor
EYE_CYAN = rgb("#67E8F9")    # Bright glowing cyan eye
EYE_ICE = rgb("#C4F9FF")     # Ice highlight cyan
BLUE = rgb("#2563EB")
SKY = rgb("#38BDF8")
WHITE = rgb("#FFFFFF")
PUPIL = rgb("#1D212B")
GREEN = rgb("#34D399")


def box(g, x0, x1, y0, y1, z0, z1, col):
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            for z in range(z0, z1 + 1):
                g[(x, y, z)] = col


def sym_box(g, x0, x1, y0, y1, z0, z1, col):
    box(g, x0, x1, y0, y1, z0, z1, col)
    box(g, -x1, -x0, y0, y1, z0, z1, col)


def pink_shell(g, x0, x1, y0, y1, z0, z1, seam_fn):
    box(g, x0, x1, y0, y1, z0, z1, PINK)
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            for z in range(z0, z1 + 1):
                if (x in (x0, x1) or y in (y0, y1) or z in (z0, z1)) and seam_fn(x, y, z):
                    g[(x, y, z)] = PINK_SEAM


# 3x5 pixel font (1 = pixel on)
GLYPHS = {
    "A": ["010", "101", "111", "101", "101"],
    "I": ["111", "010", "010", "010", "111"],
    "P": ["110", "101", "110", "100", "100"],
    "G": ["111", "100", "101", "101", "111"],
}


def draw_text_on_z(g, text, x_center, y_top, z, col, scale=1):
    """Draw pixel text centered horizontally at x_center, top row at y_top, on plane z (facing +z)."""
    # Compute total width in scaled pixels
    glyph_ws = []
    for ch in text:
        if ch == " ":
            glyph_ws.append(2 * scale)
        else:
            rows = GLYPHS[ch]
            w = (len(rows[0]) if ch != "I_custom" else 1) * scale
            if ch == "I":
                w = 1 * scale  # slim I so 'AI' fits tighter and cleaner
            glyph_ws.append(w)
    gap = scale
    total_w = sum(glyph_ws) + gap * (len(text) - 1)
    x0 = x_center - total_w // 2
    cx_cur = x0
    for ch, w in zip(text, glyph_ws):
        if ch != " ":
            rows = GLYPHS[ch]
            for r_i, row in enumerate(rows):
                chars = [row[1]] if ch == "I" else list(row)
                for c_i, bit in enumerate(chars):
                    if bit == "1":
                        for sx in range(scale):
                            for sy in range(scale):
                                g[(cx_cur + c_i * scale + sx, y_top - r_i * scale - sy, z)] = col
        cx_cur += w + gap


def draw_side_ai_badge(g, x_back, x_front, y_top, z_front_start, col):
    """Draw compact 'AI' pixel badge on side plane (flush when x_back == x_front)."""
    for y in range(y_top + 1, y_top - 6, -1):
        for z in range(z_front_start + 1, z_front_start - 7, -1):
            g[(x_back, y, z)] = SCREEN_BG
    zc = z_front_start
    for ch in "AI":
        rows = GLYPHS[ch]
        if ch == "I":
            for ri in range(5):
                g[(x_back, y_top - ri, zc)] = SCREEN_BG
                g[(x_front, y_top - ri, zc)] = col
            zc -= 2
        else:
            for ri, rstr in enumerate(rows):
                for ci, bit in enumerate(rstr):
                    if bit == "1":
                        g[(x_back, y_top - ri, zc - ci)] = SCREEN_BG
                        g[(x_front, y_top - ri, zc - ci)] = col
            zc -= (len(rows[0]) + 1)


def build_base_pig(leg_front_mode="ground"):
    """Pink mechanical pig body on ground (legs + torso + big head + pink ears).
    Returns (g, torso_top, head_front_z).
    """
    g = {}
    torso_top = 30
    head_front = 30

    # Rear legs on ground
    for side in (1, -1):
        build_cute_leg(g, side, z0=-11, raised=False)
    # Front legs
    for side in (1, -1):
        if leg_front_mode == "ground":
            build_cute_leg(g, side, z0=5, raised=False)

    # Torso: x -12..12, y 11..30, z -16..12
    pink_shell(g, -12, 12, 11, torso_top, -16, 12, lambda x, y, z: (z in (-4, 5) and 12 <= y <= 29) or (y == 29 and abs(x) == 0))
    # Pink chest patch on torso front below neck
    box(g, -7, 7, 12, 15, 12, 12, PINK_LIGHT)

    # Neck joint gunmetal ring
    box(g, -10, 10, 15, 29, 10, 12, GUNMETAL)

    # Head: x -14..14, y 12..39, z 8..30
    pink_shell(g, -14, 14, 12, 39, 8, head_front, lambda x, y, z: (y == 38 and abs(x) > 2 and z < 25) or (abs(x) == 14 and z == 13 and y < 34))
    # Soft pink belly/chin accent
    box(g, -9, 9, 12, 13, head_front, head_front, PINK_LIGHT)

    # Pink upright ears (base at y=40, z around 17..20, center z of head ~19)
    for mirror in (False, True):
        mx = (lambda v: -v) if mirror else (lambda v: v)
        # Steel hinge block at base of ear
        for xx in range(5, 11):
            for zz in (17, 18, 19):
                g[(mx(xx), 40, zz)] = STEEL
        layers = [
            (40, 4, 12, 16, 20),
            (41, 5, 11, 16, 20),
            (42, 6, 10, 17, 20),
            (43, 7, 9, 17, 20),
            (44, 8, 8, 18, 19),
        ]
        for y, a, b, z0, z1 in layers:
            for xv in range(a, b + 1):
                for z in range(z0, z1 + 1):
                    g[(mx(xv), y, z)] = PINK
            # Inner pink triangle on front face z=20
            for xv in range(a + 1, b):
                g[(mx(xv), y, 20)] = PINK_DK

    return g, torso_top, head_front


def build_cute_leg(g, side, z0, raised=False):
    # Hoof y=0..2 with split-toe notch at center column x=7
    for xx in range(5, 10):
        for zz in range(z0 - 1, z0 + 5):
            for yy in range(0, 3):
                col = HOOF_DARK if yy == 0 else HOOF
                g[(side * xx, yy, zz)] = col
    # Split toe slot
    for zz in (z0 + 3, z0 + 4):
        for yy in (0, 1):
            g.pop((side * 7, yy, zz), None)
    # Silver piston shin y=3..7
    box(g, min(side * 6, side * 8), max(side * 6, side * 8), 3, 7, z0, z0 + 2, STEEL)
    # Gunmetal joint band y=7..8
    box(g, min(side * 5, side * 9), max(side * 5, side * 9), 7, 8, z0 - 1, z0 + 3, GUNMETAL)
    # Pink thigh armor y=9..12
    for xx in range(5, 10):
        for zz in range(z0 - 1, z0 + 4):
            for yy in range(9, 13):
                g[(side * xx, yy, zz)] = PINK
    # Silver hip pin on outer side
    g[(side * 10, 10, z0 + 1)] = STEEL_LT


def add_pink_snout(g, cy, z_face, half_w=5, half_h=2, protrude=3):
    """Cute pink pig snout with recessed dark nostrils."""
    body_z_start = z_face + 1
    front_z = z_face + protrude
    # Back layers solid rose pink
    for z in range(body_z_start, front_z):
        for x in range(-half_w, half_w + 1):
            for y in range(cy - half_h, cy + half_h + 1):
                # Soft chamfer corners
                if abs(x) == half_w and abs(y - cy) == half_h:
                    continue
                g[(x, y, z)] = PINK_DK
    # Front face layer with nostril holes
    for x in range(-half_w, half_w + 1):
        for y in range(cy - half_h, cy + half_h + 1):
            if abs(x) == half_w and abs(y - cy) == half_h:
                continue
            # Nostrils 2 wide x 2 tall (or 3 tall) symmetric around 0
            left_nose = (-3 <= x <= -2) and ((cy - 1) <= y <= cy)
            right_nose = (2 <= x <= 3) and ((cy - 1) <= y <= cy)
            if left_nose or right_nose:
                g.pop((x, y, front_z), None)
                g[(x, y, front_z - 1)] = rgb("#6B3446")
            else:
                g[(x, y, front_z)] = PINK_DK


def add_visor_cute_eyes(g, z_visor):
    """Dark glossy rounded visor on front of pink head + huge glowing cyan cute eyes."""
    for x in range(-11, 12):
        for y in range(21, 34):
            # Rounded corners on visor
            if abs(x) >= 10 and (y == 21 or y == 33):
                continue
            g[(x, y, z_visor)] = VISOR_BG
    # Two big glowing cyan eyes (5 wide x 6 tall rounded rect), protruding 1 voxel to z_visor+1
    for cx in (-6, 6):
        for dx in range(-2, 3):
            for dy in range(-3, 3):
                if abs(dx) == 2 and (dy == -3 or dy == 2):
                    continue
                g[(cx + dx, 27 + dy, z_visor + 1)] = EYE_CYAN
        # Cute bright highlight pixel at upper-left of each eye
        g[(cx - 1, 28, z_visor + 1)] = WHITE


def add_antenna(g, x, base_y, z, height=7):
    box(g, x - 1, x + 1, base_y, base_y + 1, z - 1, z + 1, GUNMETAL)
    box(g, x, x, base_y + 2, base_y + height - 1, z, z, STEEL)
    box(g, x, x, base_y + height, base_y + height + 1, z, z, SKY)


# ---------------- C-1: Laptop on back + big glowing visor eyes ----------------

def build_c1():
    g, bt, hf = build_base_pig("ground")
    add_visor_cute_eyes(g, hf)
    add_pink_snout(g, cy=18, z_face=hf, half_w=5, half_h=2, protrude=3)

    # Signal antenna on right side of head top (between ear and center)
    add_antenna(g, x=-3, base_y=40, z=12, height=6)

    # Harness straps around torso (flush on outer side x=±12 and bottom)
    for z_band in (-10, -1):
        for y in range(11, 31):
            g[(12, y, z_band)] = GUNMETAL
            g[(-12, y, z_band)] = GUNMETAL
        for x in range(-12, 13):
            g[(x, bt, z_band)] = GUNMETAL

    # Laptop base (saddle) on back y=bt+1..bt+2
    yb = bt + 1  # 31
    box(g, -9, 9, yb, yb, -12, -1, GUNMETAL)
    box(g, -9, 9, yb + 1, yb + 1, -12, -1, STEEL_LT)  # aluminum deck
    # Keyboard dark keys on y=yb+2 (rows z = -10, -8, -6)
    for z in (-10, -8, -6):
        for x in range(-7, 8):
            if x % 2 == 0:
                g[(x, yb + 2, z)] = GUNMETAL
    # Trackpad flush silver-gray at z -4..-2
    for x in range(-3, 4):
        for z in (-4, -3, -2):
            g[(x, yb + 1, z)] = STEEL

    # Hinge
    box(g, -8, 8, yb + 1, yb + 2, -12, -12, GUNMETAL)

    # Laptop lid (tilts slightly backward as it rises, facing +z)
    # dy = 0..16 -> y = yb+2 .. yb+18 (33..49)
    for dy in range(0, 17):
        y = (yb + 2) + dy
        zb = -12 - (dy * 4) // 17  # leans back up to 4 voxels
        # Back shell in silver, front layer z=zb+1 in bezel/screen
        for x in range(-9, 10):
            g[(x, y, zb)] = STEEL_LT if dy > 0 else STEEL
        for x in range(-9, 10):
            is_bezel = (abs(x) >= 8 or dy in (0, 1, 15, 16))
            g[(x, y, zb + 1)] = GUNMETAL if is_bezel else SCREEN_BG
        # Back-of-lid small blue logo dot on zb (outer back face normal -z is hidden from front, still valid 3D)

    # Screen content: bright AI letters (2x pixel) + voice waveform bars on front screen layer
    # For text on slightly stepped lid, draw per voxel at its own row's z_front = zb+1!
    def screen_px(x, y_abs):
        dy = y_abs - (yb + 2)
        zb = -12 - (dy * 4) // 17
        g[(x, y_abs, zb + 1)] = SKY

    # Draw 'A' (6 wide x 10 tall at scale 2) and 'I' slim (2 wide x 10 tall) centered
    # Screen center y for text: rows yb+8 .. yb+15
    a_glyph = GLYPHS["A"]
    y_top_txt = yb + 14
    # A spans width 6: x from -6 to -1 (cols), center x=0 layout: A at x=-6..-1, I at x=2..3 -> total -6..3 (slightly left) -> shift +1: A at -5..0, I at 3..4 (centered ~0)
    for r in range(5):
        for c in range(3):
            if a_glyph[r][c] == "1":
                for sx in range(2):
                    for sy in range(2):
                        screen_px(-5 + c * 2 + sx, y_top_txt - r * 2 - sy)
    # I stem (2 wide x 10 tall) at x=3..4
    for sy in range(10):
        screen_px(3, y_top_txt - sy)
        screen_px(4, y_top_txt - sy)
    # Clean bottom chat line on screen so it never overlaps the AI letters above
    for xx in range(-6, 7):
        if xx != 0:
            screen_px(xx, yb + 3)

    # AI glowing pixel badge on visible right flank of torso
    draw_side_ai_badge(g, 12, 12, y_top=23, z_front_start=8, col=SKY)

    return g


# ---------------- C-2: Pink face big shiny eyes + AI headset + holding laptop ----------------

def build_c2():
    g, bt, hf = build_base_pig("ground")
    # Big glossy black cute eyes on pink face (5 wide x 6 tall rounded, with white sparkle + cyan bottom glow)
    for cx in (-7, 7):
        for dx in range(-2, 3):
            for dy in range(-3, 3):
                if abs(dx) == 2 and (dy == -3 or dy == 2):
                    continue
                g[(cx + dx, 29 + dy, hf + 1)] = PUPIL
        # Big white highlight at upper-left inside pupil
        g[(cx - 1, 30, hf + 1)] = WHITE
        g[(cx, 30, hf + 1)] = WHITE
        g[(cx - 1, 29, hf + 1)] = WHITE
        # Tiny cyan reflection at lower right
        g[(cx + 1, 27, hf + 1)] = EYE_CYAN

    # Pink snout (placed higher so mini laptop below never blocks it)
    add_pink_snout(g, cy=21, z_face=hf, half_w=5, half_h=2, protrude=3)

    # AI Headset: headband arch behind ears (z = 11..12), ear cups at x=±15..17, boom mic
    for x in range(-14, 15):
        for z in (11, 12):
            g[(x, 40, z)] = GUNMETAL
    sym_box(g, 14, 15, 30, 39, 11, 12, GUNMETAL)
    sym_box(g, 15, 16, 24, 32, 8, 15, GUNMETAL)
    sym_box(g, 17, 17, 26, 30, 10, 13, STEEL_LT)
    sym_box(g, 17, 17, 27, 29, 11, 12, SKY)
    # Boom microphone from right earcup forward-down toward snout (kept neat & short)
    mic_path = [
        (16, 25, 14), (16, 24, 16), (15, 23, 18), (14, 23, 20), (13, 22, 22), (12, 22, 24),
    ]
    for (x, y, z) in mic_path:
        g[(x, y, z)] = GUNMETAL
    # Mic tip glowing cyan cover near snout side
    g[(11, 22, 25)] = SKY
    g[(11, 23, 25)] = SKY

    # Chest-mounted mechanical arm holding a compact mini laptop low on belly (top below snout!)
    # Robot support arm from lower chest bracket forward
    box(g, -2, 2, 11, 14, 12, 16, GUNMETAL)
    box(g, -1, 1, 11, 12, 16, 30, STEEL)
    box(g, -4, 4, 10, 11, 28, 32, GUNMETAL)  # support cradle under laptop

    # Compact laptop base at y=8..9, z=31..41, x=-8..8
    box(g, -8, 8, 8, 8, 31, 41, GUNMETAL)
    box(g, -8, 8, 9, 9, 31, 41, STEEL_LT)
    # Tiny keyboard keys on y=10
    for z in (33, 35, 37):
        for x in range(-6, 7):
            if x % 2 == 0:
                g[(x, 10, z)] = GUNMETAL
    # Laptop lid at z=41 (inner bezel facing pig) and z=42 (back cover facing viewer), y=10..16 (top=16 well below snout bottom=19)
    box(g, -8, 8, 10, 16, 41, 41, GUNMETAL)
    box(g, -8, 8, 10, 16, 42, 42, STEEL_LT)
    # Glowing AI emblem on outer back cover (dark patch flush at z=42, letters at z=42 flush so crisp and clean!)
    for xx in range(-5, 6):
        for yy in range(10, 17):
            g[(xx, yy, 42)] = GUNMETAL
    # 'A' 3x5 at x=-4..-2, y_top=15 -> y=15..11; 'I' slim at x=1, y=15..11 -> centered across -4..1
    for r in range(5):
        for c, bit in enumerate(GLYPHS["A"][r]):
            if bit == "1":
                g[(-4 + c, 15 - r, 42)] = SKY
    for r in range(5):
        g[(1, 15 - r, 42)] = SKY
    # Tiny cyan accent bar on lid bottom row
    box(g, -4, 2, 10, 10, 42, 42, SKY)

    # Flush AI pixel badge on visible right flank of torso
    draw_side_ai_badge(g, 12, 12, y_top=23, z_front_start=8, col=SKY)

    return g


# ---------------- C-3: Goggle eyes + PC backpack + floating AI screen + circuits ----------------

def build_c3():
    g, bt, hf = build_base_pig("ground")

    # Compact AR goggle visor (rounded dark panel x -11..11, y 23..33) framed by silver rim
    for x in range(-12, 13):
        for y in range(22, 34):
            if abs(x) == 12 and (y == 22 or y == 33):
                continue
            is_rim = abs(x) == 12 or y in (22, 33)
            g[(x, y, hf)] = STEEL_LT if is_rim else VISOR_BG
    # Big glowing cyan rounded eyes inside goggles
    for cx in (-6, 6):
        for dx in range(-2, 3):
            for dy in range(-3, 3):
                if abs(dx) == 2 and (dy == -3 or dy == 2):
                    continue
                g[(cx + dx, 27 + dy, hf + 1)] = EYE_CYAN
        g[(cx - 1, 28, hf + 1)] = WHITE

    # Forehead AI camera sensor module above visor
    box(g, -3, 3, 35, 38, hf + 1, hf + 1, GUNMETAL)
    box(g, -1, 1, 36, 37, hf + 2, hf + 2, STEEL)
    g[(0, 36, hf + 2)] = SKY
    g[(0, 37, hf + 2)] = SKY

    add_pink_snout(g, cy=18, z_face=hf, half_w=5, half_h=2, protrude=3)

    # Glowing blue circuit traces on visible right flank (x=13 raised thin traces + node pads)
    # Torso outer x=12: place circuit traces at x=13
    circuit_pts = set()
    # Horizontal traces + 90 deg bends with square nodes
    for z in range(-13, 8):
        circuit_pts.add((23, z))
    for y in range(18, 28):
        circuit_pts.add((y, -6))
    for y in range(16, 23):
        circuit_pts.add((y, 3))
    for z in range(-11, -5):
        circuit_pts.add((17, z))
    for (y, z) in circuit_pts:
        g[(13, y, z)] = SKY
    # Node pads (bright blue 2x2 or single blue squares)
    for (y, z) in ((23, -13), (23, 8), (28, -6), (16, 3), (17, -11)):
        g[(13, y, z)] = BLUE
        g[(13, y + 1, z)] = BLUE

    # PC compute backpack on back: x -10..10, y 31..45, z -13..4
    box(g, -10, 10, 31, 45, -13, 4, GUNMETAL)
    # Armor shell panels on top and sides of backpack (dark tech chassis with silver edges)
    box(g, -10, 10, 45, 45, -13, 4, STEEL)
    # Pink accent stripe on backpack matching pig body
    box(g, -10, 10, 43, 44, -12, 3, PINK)
    # Cooling vent grilles on right side (x=10) rear part
    for z in (-11, -9, -7, -5):
        for y in range(33, 41):
            g[(10, y, z)] = HOOF_DARK
    # Side mini status screen on backpack (x=11..12 facing +x, clearly visible in 3/4 view!)
    box(g, 11, 11, 34, 41, -2, 3, STEEL)
    box(g, 11, 11, 35, 40, -1, 2, SCREEN_BG)
    box(g, 12, 12, 34, 41, -2, -2, STEEL)
    box(g, 12, 12, 34, 41, 3, 3, STEEL)
    box(g, 12, 12, 34, 34, -1, 2, STEEL)
    box(g, 12, 12, 41, 41, -1, 2, STEEL)
    # Draw 'AI' on x=12 plane facing +x (y_top=39, z from 2 down to -1): compact 1x5 'A' + 'I'
    # A tiny 3x3 pixel A + I on 4-wide area:
    # Use simple vertical LED bars + screen status bar to keep clean at small scale
    for z, col in ((2, SKY), (0, SKY), (-1, GREEN)):
        for y in (36, 37, 38):
            g[(12, y, z)] = col
    g[(12, 39, 2)] = WHITE

    # LED indicator row on top back edge (x=-6..6 at y=46)
    for xx, col in zip((-6, -4, -2, 0, 2, 4, 6), (SKY, BLUE, SKY, GREEN, SKY, BLUE, SKY)):
        g[(xx, 46, -11)] = col

    # Top carry handle arch (steel)
    box(g, -5, 5, 48, 48, -5, -4, GUNMETAL)
    sym_box(g, 4, 5, 46, 47, -5, -4, GUNMETAL)

    # Antenna on backpack rear-left
    add_antenna(g, x=-7, base_y=45, z=-9, height=8)

    # Harness straps under backpack
    for y in range(11, 31):
        g[(12, y, -12)] = GUNMETAL
        g[(-12, y, -12)] = GUNMETAL

    # Floating AI holographic mini screen beside front-right of pig (x=18..30, y=23..34, z=29..30 facing +z)
    # Outer cyan tech frame
    for x in range(17, 31):
        for y in range(22, 35):
            is_border = x in (17, 30) or y in (22, 34)
            if is_border and (x in (17, 30)) and (y in (22, 34)):
                continue
            g[(x, y, 29)] = SKY if is_border else GUNMETAL
            g[(x, y, 30)] = SKY if is_border else SCREEN_BG
    # Chat bubble icon + pixel AI lines inside hologram screen (on z=30 replacing SCREEN_BG, or z=31 raised glow pixels)
    # Chat bubble rounded rect outline in EYE_CYAN on z=30
    for x in range(20, 28):
        for y in range(26, 32):
            if (x in (20, 27) or y in (26, 31)):
                g[(x, y, 30)] = EYE_CYAN
    # 3 dots inside bubble on z=31 (proud bright pixels)
    for x in (21, 23, 26):
        pass
    for x in (22, 24, 26):
        pass
    # Draw 3 dots inside bubble interior x in 21..26: use x=22,24,26? 26 border; bubble interior x=21..26 -> dots at 22,24,25? Let's widen bubble slightly:
    for x in range(19, 29):
        for y in range(25, 32):
            if (x in (19, 28) or y in (25, 31)):
                g[(x, y, 30)] = EYE_CYAN
            else:
                g[(x, y, 30)] = SCREEN_BG
    for x in (21, 23, 25):
        g[(x, 28, 31)] = WHITE
    # Little chat bubble tail
    g[(21, 24, 30)] = EYE_CYAN
    g[(20, 24, 30)] = EYE_CYAN
    # Bottom status bar inside hologram
    for x in range(21, 27):
        g[(x, 23, 30)] = SKY

    # Floating glow pixels beneath hologram to signal levitation
    for (x, y, z) in ((21, 19, 29), (26, 20, 30), (24, 17, 29), (28, 18, 30)):
        g[(x, y, z)] = SKY

    return g


def main():
    models = [
        ("PA1", "P-A1 背小笔记本 · 大眼屏显", "粉色机械猪身 + 超大发光蓝眼黑面罩 + 背上打开的小笔记本",
         "笔记本屏幕有发光 AI 字与对话条，键盘齐全；粉猪鼻、粉内耳、信号天线。",
         "最直观同时体现「机械猪 + 电脑 + AI 助手」。", build_c1()),
        ("PA2", "P-A2 托小电脑 · AI 耳机萌眼", "粉嫩猪脸 + 大黑瞳高光萌眼 + 戴麦克风耳机 + 随身小电脑",
         "胸口机械臂托着小笔记本（背盖发光 AI 标），戴 AI 语音耳麦，",
         "最有亲和力与“萌宠”感，像在陪你干活的小猪助手。", build_c2()),
        ("PA3", "P-A3 背算力包 · 悬浮 AI 副屏", "护目镜大眼 + 背迷你电脑主机包 + 悬浮全息副屏 + 电路纹",
         "背包带散热口与状态灯，身侧蓝色电路走线，旁边飘着 AI 对话全息屏。",
         "硬核 AI 算力与科技感最强的一款。", build_c3()),
    ]

    for key, *_rest, g in models:
        write_vox(g, OUT / f"{key}.vox")
        write_obj(g, OUT / f"{key}.obj")

    W, H = 1640, 950
    SS = 2
    canvas = Image.new("RGBA", (W * SS, H * SS), (244, 242, 237, 255))
    d = ImageDraw.Draw(canvas)

    def font(path, size):
        return ImageFont.truetype(path, int(round(size * SS)))

    def txt(x, y, s, size=12.5, color="#171715", weight="reg", anchor="ls"):
        runs, cur, cur_asc = [], "", None
        for ch in s:
            asc = ord(ch) < 128
            if cur_asc is None or asc == cur_asc:
                cur += ch
                cur_asc = asc
            else:
                runs.append((cur, cur_asc))
                cur, cur_asc = ch, asc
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
            radius=r * SS, fill=rgb(fill) + (255,) if fill else None,
            outline=rgb(outline) + (255,) if outline else None, width=max(1, int(round(ow * SS))),
        )

    def view(g, lx, ly, lw, lh, az=32, el=18, pad=0.9, ground=True):
        render_voxel_view(g, canvas, lx * SS, ly * SS, lw * SS, lh * SS, az_deg=az, el_deg=el, padding=pad, ground=ground)

    # Header
    txt(48, 56, "粉色 AI 机械猪 · 体素（Voxel）3D 探索（大眼睛 + 粉猪本色 + 携带电脑 + AI 助手元素）", 24, weight="bold")
    txt(48, 82, "全部按你的反馈重做：正常猪的粉色身体、大眼睛、携带电脑装备、屏幕/耳机/电路等 AI 助手元素 · 真三维体素模型，非 SVG", 13, color="#4F4E4A")
    txt(W - 48, 56, "PIG / AI MECHA PIG", 12, color="#64625C", weight="mono", anchor="rs")
    txt(W - 48, 78, "v0.3 · 探索小样未定稿", 12, color="#64625C", anchor="rs")
    d.line([(48 * SS, 98 * SS), ((W - 48) * SS, 98 * SS)], fill=rgb("#171715") + (255,), width=int(1.5 * SS))

    card_w = 502
    gap = 18
    start_x = (W - (3 * card_w + 2 * gap)) / 2
    card_y = 116

    for i, (key, title, tag, d1, d2, g) in enumerate(models):
        x = start_x + i * (card_w + gap)
        y = card_y
        rrect(x, y, card_w, 790, 4, "#FFFFFF", "#D8D4CB", 1)
        txt(x + 20, y + 36, title, 20, weight="bold")
        txt(x + 20, y + 62, tag, 12, color="#64625C")

        # Hero 3/4 view (bigger!)
        st_x, st_y, st_w, st_h = x + 16, y + 76, card_w - 32, 348
        rrect(st_x, st_y, st_w, st_h, 3, "#EAE7E0")
        txt(st_x + 12, st_y + 22, "3/4 立体视角（看向右侧装备）", 11, color="#64625C")
        view(g, st_x + 14, st_y + 24, st_w - 28, st_h - 32, az=28, el=16, pad=0.92)

        txt(x + 20, y + 450, d1, 12, color="#4F4E4A")
        txt(x + 20, y + 472, d2, 12, color="#4F4E4A")

        # Bottom views: front face view (close on face!) + side view
        line_y = y + 490
        d.line([(x * SS, line_y * SS), ((x + card_w) * SS, line_y * SS)], fill=rgb("#EAE7E0") + (255,), width=SS)
        # Head/face closeup front view: render full model from straight front az=0 el=8
        rrect(x + 18, line_y + 12, 224, 226, 3, "#F4F2ED")
        txt(x + 28, line_y + 32, "正前方看（看眼睛与电脑）", 11, color="#64625C")
        view(g, x + 24, line_y + 34, 212, 198, az=0, el=5, pad=0.92, ground=False)

        rrect(x + 256, line_y + 12, 228, 226, 3, "#F4F2ED")
        txt(x + 266, line_y + 32, "侧前方看（看携带装备）", 11, color="#64625C")
        view(g, x + 262, line_y + 34, 216, 198, az=58, el=16, pad=0.92, ground=False)

    # Bottom note
    txt(48, 932, "说明：模型已导出 .vox（MagicaVoxel 源文件）与 .obj（Windows 3D 查看器可旋转查看）。你可以指任意一款说“眼睛要 A1 的、电脑背法要 A2 的”这样混搭。", 12.5, color="#4F4E4A")

    out_hi = canvas.convert("RGB").resize((int(W * 1.5), int(H * 1.5)), Image.Resampling.LANCZOS)
    out_hi.save(OUT / "ai-mecha-pig-study.png")

    for key, *_rest, g in models:
        im = Image.new("RGBA", (1000, 1000), (244, 242, 237, 255))
        render_voxel_view(g, im, 30, 30, 940, 940, az_deg=26, el_deg=16, padding=0.9)
        im.convert("RGB").save(OUT / f"{key}-render.png")

    print("Done AI pig study in", OUT)


if __name__ == "__main__":
    main()

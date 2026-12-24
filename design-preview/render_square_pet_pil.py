import math
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageChops

BASE = Path(__file__).resolve().parent
OUT_DIR = BASE / "pet"
OUT_DIR.mkdir(parents=True, exist_ok=True)

F_REG = r"C:\Windows\Fonts\HarmonyOS_Sans_SC_Regular.ttf"
F_BOLD = r"C:\Windows\Fonts\HarmonyOS_Sans_SC_Bold.ttf"
F_MONO = r"C:\Windows\Fonts\consola.ttf"
F_MONO_B = r"C:\Windows\Fonts\consolab.ttf"

CANDIDATES = [
    {
        "id": "SA", "code": "S-A", "name": "直角纯方 · 微猪", "tag": "rx = 0 纯直角",
        "rx": 0, "ears": True, "pink": False,
        "desc": [
            "严格 90° 直角正方形主体，轮廓最干净硬朗。",
            "配梯形小耳与底部直边暗面带，模块感、",
            "几何构成感最强，最贴近 Grid / 方块语言。",
        ],
    },
    {
        "id": "SB", "code": "S-B", "name": "微圆角方砖 · 微猪", "tag": "rx = 0.05D 微倒圆",
        "rx": 5, "ears": True, "pink": False,
        "desc": [
            "仍是明确的正方形，只把四角做极轻微倒圆。",
            "弱化工业硬边割手感，像磨砂方砖小摆件，",
            "与文档里普通卡片 4px 小圆角的手感一致。",
        ],
    },
    {
        "id": "SC", "code": "S-C", "name": "微圆角方砖 · 粉鼻", "tag": "P-B 鼻盘方形化",
        "rx": 5, "ears": True, "pink": True,
        "desc": [
            "主体与 S-B 相同，换用暖陶粉方圆角鼻盘，",
            "耳内也带一点低饱和陶粉，一眼认出是小猪，",
            "宠物陪伴感最强；代价是卡通感略多一点。",
        ],
    },
    {
        "id": "SD", "code": "S-D", "name": "无耳纯方 · 极简方牌", "tag": "无凸起 100% 纯方轮廓",
        "rx": 0, "ears": False, "pink": False,
        "desc": [
            "连耳朵凸起都取消，外轮廓是毫无缺口的纯方。",
            "只靠眼点和靠下的小鼻孔暗示小猪神态，",
            "最极简克制；做小图标最抽象，近看才懂。",
        ],
    },
]


def hex_rgba(h, a=255):
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), a)


def rounded_poly_points(points, radius, steps=12):
    n = len(points)
    out = []
    for i in range(n):
        px, py = points[i]
        ax, ay = points[(i - 1) % n]
        bx, by = points[(i + 1) % n]
        v1x, v1y = ax - px, ay - py
        v2x, v2y = bx - px, by - py
        l1 = math.hypot(v1x, v1y)
        l2 = math.hypot(v2x, v2y)
        u1x, u1y = v1x / l1, v1y / l1
        u2x, u2y = v2x / l2, v2y / l2
        dot = max(-1.0, min(1.0, u1x * u2x + u1y * u2y))
        theta = math.acos(dot)
        d = 0.0 if theta < 1e-4 else min(radius / math.tan(theta / 2.0), l1 * 0.45, l2 * 0.45)
        p1 = (px + u1x * d, py + u1y * d)
        p2 = (px + u2x * d, py + u2y * d)
        out.append(p1)
        for s in range(1, steps + 1):
            t = s / steps
            mt = 1 - t
            x = mt * mt * p1[0] + 2 * mt * t * px + t * t * p2[0]
            y = mt * mt * p1[1] + 2 * mt * t * py + t * t * p2[1]
            out.append((x, y))
    return out


def render_pet_tile(cid, target_px, dark=False, state="idle", ss=3):
    cfg = next(c for c in CANDIDATES if c["id"] == cid)
    S = int(round(target_px * ss))
    k = S / 136.0

    def pt(x, y):
        return ((x + 68.0) * k, (y + 72.0) * k)

    def box(x0, y0, x1, y1):
        a = pt(x0, y0)
        b = pt(x1, y1)
        return (a[0], a[1], b[0], b[1])

    tile = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # Ground shadow
    sh_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sh_layer)
    sd.ellipse(box(-31, 52.5, 31, 60.5), fill=(23, 23, 21, 28))
    tile = Image.alpha_composite(tile, sh_layer)

    d = ImageDraw.Draw(tile)
    rx = cfg["rx"]

    # Rings behind body
    if state == "listening":
        col = hex_rgba("#7AA2FF" if dark else "#1D4ED8")
        d.rounded_rectangle(box(-56, -56, 56, 56), radius=(max(rx + 5, 5)) * k, outline=col, width=max(1, int(round(2.6 * k))))
    elif state == "panic":
        d.rounded_rectangle(box(-56, -56, 56, 56), radius=(max(rx + 5, 5)) * k, outline=hex_rgba("#B42318"), width=max(1, int(round(2.6 * k))))

    # Ears
    if cfg["ears"]:
        body_fill = hex_rgba("#E6E3DA" if dark else "#F2F0EB")
        body_stroke = hex_rgba("#B9B4AA" if dark else "#CFC9BD")
        ear_inner = hex_rgba("#DFB7A8" if cfg["pink"] else ("#BDB8AD" if dark else "#CFC9BD"))
        left_ear = [(-38, -45), (-38, -50), (-19, -50), (-19, -45)]
        # Build visible top part separately for smooth fill
        left_ear_full = rounded_poly_points([(-38, -45), (-38, -50), (-33.5, -63), (-23.5, -63), (-19, -50), (-19, -45)], 2.0)
        # Simpler symmetric shape for clean fill:
        left_ear_clean = rounded_poly_points([(-38, -48), (-38, -50), (-33.5, -63), (-23.5, -63), (-19, -50), (-19, -48)], 1.8)
        right_ear_clean = [(-x, y) for (x, y) in reversed(left_ear_clean)]
        d.polygon([pt(x, y) for (x, y) in left_ear_clean], fill=body_fill)
        d.polygon([pt(x, y) for (x, y) in right_ear_clean], fill=body_fill)

        left_in = rounded_poly_points([(-35.5, -49), (-35.5, -50), (-32.5, -59.5), (-26.5, -59.5), (-23.5, -50), (-23.5, -49)], 1.1)
        right_in = [(-x, y) for (x, y) in reversed(left_in)]
        d.polygon([pt(x, y) for (x, y) in left_in], fill=ear_inner)
        d.polygon([pt(x, y) for (x, y) in right_in], fill=ear_inner)

    # Body fill via mask
    body_fill_col = hex_rgba("#E6E3DA" if dark else "#F2F0EB")
    mask = Image.new("L", (S, S), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle(box(-50, -50, 50, 50), radius=rx * k, fill=255)
    body_layer = Image.new("RGBA", (S, S), body_fill_col)
    tile.paste(body_layer, (0, 0), mask)

    # Bottom hard-edge band clipped by body mask
    band_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bd = ImageDraw.Draw(band_layer)
    bd.rectangle(box(-50, 36, 50, 50), fill=hex_rgba("#CFC9BE" if dark else "#DFDAD0"))
    band_alpha = ImageChops.multiply(band_layer.getchannel("A"), mask)
    band_layer.putalpha(band_alpha)
    tile = Image.alpha_composite(tile, band_layer)

    # Ear outer outlines (only above body edge y=-50 so root is hidden cleanly by body)
    if cfg["ears"]:
        body_stroke = hex_rgba("#B9B4AA" if dark else "#CFC9BD")
        ed = ImageDraw.Draw(tile)
        w_out = max(1, int(round(1.1 * k)))
        # Draw open polylines along top and slopes, stopping just at y=-49.5 (body stroke covers junction)
        ed.line([pt(-38.0, -50.0), pt(-33.5, -63.0), pt(-23.5, -63.0), pt(-19.0, -50.0)], fill=body_stroke, width=w_out, joint="curve")
        ed.line([pt(38.0, -50.0), pt(33.5, -63.0), pt(23.5, -63.0), pt(19.0, -50.0)], fill=body_stroke, width=w_out, joint="curve")

    # Body outline crisp on top
    d = ImageDraw.Draw(tile)
    d.rounded_rectangle(
        box(-50, -50, 50, 50), radius=rx * k,
        outline=hex_rgba("#B9B4AA" if dark else "#CFC9BD"), width=max(1, int(round(1.2 * k)))
    )

    # Eyes
    eye_fill = hex_rgba("#171715")
    eye_h = 5.2
    eye_y = -4.5
    mode = "capsule"
    if state in ("suspended", "panic"):
        mode = "bar"
    elif state == "ready":
        mode = "happy"
    elif state == "listening":
        eye_h = 5.6
    elif state == "permission":
        eye_h = 6.1

    for cx in (-10.5, 10.5):
        if mode == "capsule":
            w = 3.6
            d.rounded_rectangle(box(cx - w / 2, eye_y - eye_h / 2, cx + w / 2, eye_y + eye_h / 2), radius=(w / 2) * k, fill=eye_fill)
        elif mode == "bar":
            d.rounded_rectangle(box(cx - 2.5, eye_y - 0.9, cx + 2.5, eye_y + 0.9), radius=0.9 * k, fill=eye_fill)
        elif mode == "happy":
            pts = []
            for s in range(13):
                t = s / 12
                mt = 1 - t
                x0, y0 = cx - 2.8, eye_y + 0.8
                qx, qy = cx, eye_y - 2.8
                x1, y1 = cx + 2.8, eye_y + 0.8
                pts.append(pt(mt * mt * x0 + 2 * mt * t * qx + t * t * x1, mt * mt * y0 + 2 * mt * t * qy + t * t * y1))
            d.line(pts, fill=eye_fill, width=max(1, int(round(2.1 * k))), joint="curve")

    # Nose
    if cfg["pink"]:
        d.rounded_rectangle(box(-12.5, 4.2, 12.5, 18.0), radius=4.2 * k, fill=hex_rgba("#DFB7A8"))
        for cx in (-4.4, 4.4):
            d.rounded_rectangle(box(cx - 1.3, 8.8, cx + 1.3, 13.4), radius=1.3 * k, fill=eye_fill)
    else:
        for cx in (-3.6, 3.6):
            d.rounded_rectangle(box(cx - 1.15, 9.4, cx + 1.15, 13.6), radius=1.15 * k, fill=hex_rgba("#55534E"))

    # Badges
    if state == "transcribing":
        d.rectangle(box(-38, 36.8, 6, 39.2), fill=eye_fill)
    elif state == "suspended":
        d.rounded_rectangle(box(33, -44, 44, -33), radius=1.5 * k, fill=hex_rgba("#EAE7E0"), outline=hex_rgba("#837F76"), width=max(1, int(k * 0.8)))
        d.rectangle(box(36, -39.6, 41, -38.2), fill=hex_rgba("#3F3E3A"))
    elif state == "permission":
        d.rounded_rectangle(box(32, -46, 46, -32), radius=2 * k, fill=hex_rgba("#F8ECD7"), outline=hex_rgba("#8A4B00"), width=max(1, int(k * 0.9)))
        d.rectangle(box(38.2, -43.2, 39.8, -38.0), fill=hex_rgba("#8A4B00"))
        d.rectangle(box(38.2, -36.8, 39.8, -35.2), fill=hex_rgba("#8A4B00"))
    elif state == "panic":
        d.rounded_rectangle(box(28, -47, 47, -37), radius=1.5 * k, fill=hex_rgba("#FBE7E4"))
        f = ImageFont.truetype(F_MONO_B, int(round(7.5 * k)))
        cx_px, cy_px = pt(37.5, -42)
        d.text((cx_px, cy_px), "!", font=f, fill=hex_rgba("#B42318"), anchor="mm")

    return tile.resize((target_px, target_px), Image.Resampling.LANCZOS)


def build_sheet():
    W, H = 1560, 810
    SS = 2
    img = Image.new("RGB", (W * SS, H * SS), hex_rgba("#F4F2ED")[:3])
    d = ImageDraw.Draw(img)

    def F(path, size):
        return ImageFont.truetype(path, int(round(size * SS)))

    def txt(x, y, s, size=12.5, color="#171715", weight="reg", anchor="ls"):
        fp_map = {"reg": F_REG, "bold": F_BOLD, "mono": F_MONO, "monob": F_MONO_B}
        # Mixed-run drawing so Chinese glyphs never fall back to tofu boxes in Consolas
        runs = []
        cur = ""
        cur_ascii = None
        for ch in s:
            is_ascii = ord(ch) < 128
            if cur_ascii is None or is_ascii == cur_ascii:
                cur += ch
                cur_ascii = is_ascii
            else:
                runs.append((cur, cur_ascii))
                cur = ch
                cur_ascii = is_ascii
        if cur:
            runs.append((cur, cur_ascii))
        fonts = []
        widths = []
        for text_part, is_asc in runs:
            if weight in ("mono", "monob") and is_asc:
                f = F(F_MONO if weight == "mono" else F_MONO_B, size)
            else:
                f = F(F_BOLD if weight in ("bold", "monob") else F_REG, size)
            fonts.append(f)
            widths.append(d.textlength(text_part, font=f))
        total_w = sum(widths)
        sx = x * SS
        if anchor[0] == "m":
            sx -= total_w / 2.0
        elif anchor[0] == "r":
            sx -= total_w
        ya = anchor[1]
        for (text_part, _), f in zip(runs, fonts):
            d.text((sx, y * SS), text_part, font=f, fill=hex_rgba(color)[:3], anchor="l" + ya)
            sx += d.textlength(text_part, font=f)

    def rrect(x, y, w, h, r, fill, outline=None, ow=1):
        d.rounded_rectangle(
            (x * SS, y * SS, (x + w) * SS, (y + h) * SS),
            radius=r * SS, fill=hex_rgba(fill)[:3] if fill else None,
            outline=hex_rgba(outline)[:3] if outline else None, width=max(1, int(round(ow * SS)))
        )

    def line(x0, y0, x1, y1, col, w=1):
        d.line((x0 * SS, y0 * SS, x1 * SS, y1 * SS), fill=hex_rgba(col)[:3], width=max(1, int(round(w * SS))))

    def paste_pet(cid, px_size, x, y, dark=False, state="idle"):
        t = render_pet_tile(cid, px_size, dark=dark, state=state, ss=3)
        # paste with alpha onto RGB via mask
        img.paste(t, (int(round(x * SS)), int(round(y * SS))), t)

    # Wait: paste_pet needs tile scaled by SS because main canvas is W*SS x H*SS!
    # So render pet tiles at px_size * SS directly.

    def place_pet(cid, logical_size, lx, ly, dark=False, state="idle"):
        t = render_pet_tile(cid, int(round(logical_size * SS)), dark=dark, state=state, ss=3)
        img.paste(t, (int(round(lx * SS)), int(round(ly * SS))), t)

    # Header
    txt(48, 56, "方形 Pet 造型方向对比（按你的想法：主体从圆球改为纯方形）", 25, weight="bold")
    txt(48, 82, "几何参数探索小样 · 均未定稿 · 沿用低鼻孔比例 DNA，底部改为贴合方形的直边硬色块暗面 · 精确矢量等比绘制", 13, color="#4F4E4A")
    txt(W - 48, 56, "PIG / SQUARE PET STUDY", 12, color="#64625C", weight="mono", anchor="rs")
    txt(W - 48, 78, "v0.1 · 待用户选定", 12, color="#64625C", weight="mono", anchor="rs")
    line(48, 98, W - 48, 98, "#171715", 1.5)

    card_w = 352
    gap = 16
    start_x = (W - (4 * card_w + 3 * gap)) / 2
    card_y = 118

    for idx, c in enumerate(CANDIDATES):
        x = start_x + idx * (card_w + gap)
        y = card_y
        rrect(x, y, card_w, 490, 4, "#FFFFFF", "#D8D4CB", 1)
        txt(x + 18, y + 34, c["code"], 19, weight="monob")
        txt(x + 64, y + 34, c["name"], 17, weight="bold")

        st_x, st_y, st_w, st_h = x + 16, y + 50, card_w - 32, 248
        rrect(st_x, st_y, st_w, st_h, 2, "#EAE7E0")
        txt(st_x + 10, st_y + 20, c["tag"], 10.5, color="#64625C", weight="mono")
        place_pet(c["id"], 190, x + card_w / 2 - 95, st_y + 26)

        for i, s in enumerate(c["desc"]):
            txt(x + 18, y + 330 + i * 22, s, 12.5, color="#4F4E4A")

        strip_y = y + 404
        line(x, strip_y, x + card_w, strip_y, "#EAE7E0", 1)
        place_pet(c["id"], 58, x + 14, strip_y + 1)
        txt(x + 84, strip_y + 34, "紧凑尺寸", 11.5, weight="bold")
        txt(x + 84, strip_y + 53, "≈44px 效果", 10.5, color="#64625C", weight="mono")

        dk_x = x + card_w - 92
        rrect(dk_x, strip_y + 12, 74, 56, 4, "#1F1F1D")
        place_pet(c["id"], 54, dk_x + 10, strip_y + 13, dark=True)
        txt(dk_x - 10, strip_y + 34, "深色底", 11.5, weight="bold", anchor="rs")
        txt(dk_x - 10, strip_y + 53, "不发光", 10.5, color="#64625C", anchor="rs")

    band_y = 628
    band_h = 154
    rrect(48, band_y, W - 96, band_h, 4, "#FFFFFF", "#D8D4CB", 1)
    txt(70, band_y + 44, "状态表情示例", 16, weight="bold")
    txt(70, band_y + 72, "以 S-A 为例（选定任一造型后", 12.5, color="#4F4E4A")
    txt(70, band_y + 92, "都会套用同一套状态规则）", 12.5, color="#4F4E4A")
    txt(70, band_y + 120, "徽标用浅底深字 · 不靠闪红光告警", 11.5, color="#64625C")

    states = [
        ("idle", "待机 Idle"),
        ("listening", "聆听中"),
        ("transcribing", "本地转写"),
        ("suspended", "无模型挂起"),
        ("permission", "待权限批准"),
        ("panic", "急停激活"),
    ]
    st_start_x = 486
    for i, (st, label) in enumerate(states):
        sx = st_start_x + i * 164
        rrect(sx, band_y + 16, 92, 92, 3, "#EAE7E0")
        place_pet("SA", 88, sx + 2, band_y + 18, state=st)
        txt(sx + 46, band_y + 128, label, 12, weight="bold", anchor="ms")

    out = img.resize((W, H), Image.Resampling.LANCZOS)
    # Upscale final by 1.5x? Instead output at 2x crisp for retina viewing:
    out2 = img.resize((int(W * 1.5), int(H * 1.5)), Image.Resampling.LANCZOS)
    out_path = OUT_DIR / "square-pet-study.png"
    out2.save(out_path)
    print("Saved PNG:", out_path, out2.size)
    for c in CANDIDATES:
        p = render_pet_tile(c["id"], 512, ss=2)
        bg = Image.new("RGBA", (512, 512), hex_rgba("#EAE7E0"))
        bg = Image.alpha_composite(bg, p)
        bg.convert("RGB").save(OUT_DIR / f"pet-{c['id']}-preview.png")


if __name__ == "__main__":
    build_sheet()

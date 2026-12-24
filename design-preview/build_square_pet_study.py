import math
from pathlib import Path

OUT_DIR = Path(__file__).resolve().parent / "pet"
OUT_DIR.mkdir(parents=True, exist_ok=True)

FONT_FAMILY = "'IBM Plex Sans', 'Source Han Sans SC', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif"
MONO_FAMILY = "'IBM Plex Mono', 'Consolas', monospace"


def rounded_poly(points, radius):
    """Convert a closed polygon into an SVG path with rounded corners."""
    n = len(points)
    segs = []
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
        if theta < 1e-4:
            d = 0.0
        else:
            d = radius / math.tan(theta / 2.0)
            d = min(d, l1 * 0.45, l2 * 0.45)
        p1 = (px + u1x * d, py + u1y * d)
        p2 = (px + u2x * d, py + u2y * d)
        segs.append((p1, (px, py), p2))
    parts = [f"M {segs[0][0][0]:.3f} {segs[0][0][1]:.3f}"]
    for p1, corner, p2 in segs:
        parts.append(f"L {p1[0]:.3f} {p1[1]:.3f} Q {corner[0]:.3f} {corner[1]:.3f} {p2[0]:.3f} {p2[1]:.3f}")
    parts.append("Z")
    return " ".join(parts)


CANDIDATES = [
    {
        "id": "SA",
        "code": "S-A",
        "name": "直角纯方 · 微猪",
        "tag": "rx = 0 纯直角",
        "rx": 0,
        "ears": True,
        "pink": False,
        "desc": [
            "严格 90° 直角正方形主体，轮廓最干净硬朗。",
            "配直角梯形小耳与底部直边暗面带，模块感、",
            "几何构成感最强，最贴近 Grid / 方块语言。",
        ],
    },
    {
        "id": "SB",
        "code": "S-B",
        "name": "微圆角方砖 · 微猪",
        "tag": "rx = 0.05D 微倒圆",
        "rx": 5,
        "ears": True,
        "pink": False,
        "desc": [
            "仍是明确的正方形，只把四角做极轻微倒圆。",
            "弱化工业硬边割手感，像磨砂方砖小摆件，",
            "与文档里普通卡片 4px 小圆角的手感一致。",
        ],
    },
    {
        "id": "SC",
        "code": "S-C",
        "name": "微圆角方砖 · 粉鼻",
        "tag": "P-B 鼻盘方形化",
        "rx": 5,
        "ears": True,
        "pink": True,
        "desc": [
            "主体与 S-B 相同，换用暖陶粉方圆角鼻盘，",
            "耳内也带一点低饱和陶粉，一眼认出是小猪，",
            "宠物陪伴感最强；代价是卡通感略多一点。",
        ],
    },
    {
        "id": "SD",
        "code": "S-D",
        "name": "无耳纯方 · 极简方牌",
        "tag": "无凸起 100% 纯方轮廓",
        "rx": 0,
        "ears": False,
        "pink": False,
        "desc": [
            "连耳朵凸起都取消，外轮廓是毫无缺口的纯方。",
            "只靠眼点和靠下的小鼻孔暗示小猪神态，",
            "最极简克制；做小图标最抽象，近看才懂。",
        ],
    },
]


def pet_svg(cid, size, uid, dark=False, state="idle"):
    cfg = next(c for c in CANDIDATES if c["id"] == cid)
    rx = cfg["rx"]
    body_fill = "#E6E3DA" if dark else "#F2F0EB"
    body_stroke = "#B9B4AA" if dark else "#CFC9BD"
    shade_fill = "#CFC9BE" if dark else "#DFDAD0"
    eye_fill = "#171715"
    nose_fill = "#55534E"
    ear_outer = body_fill
    ear_inner = "#DFB7A8" if cfg["pink"] else ("#BDB8AD" if dark else "#CFC9BD")

    cid_body = f"bodyclip-{uid}"
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="-68 -72 136 136">',
        "<defs>",
        f'<clipPath id="{cid_body}"><rect x="-50" y="-50" width="100" height="100" rx="{rx}"/></clipPath>',
        "</defs>",
    ]

    # Ground shadow (flat ellipse, no blur)
    parts.append('<ellipse cx="0" cy="56.5" rx="31" ry="4" fill="rgba(23,23,21,0.11)"/>')

    # Optional state rings behind body
    if state == "listening":
        ring_stroke = "#7AA2FF" if dark else "#1D4ED8"
        rrx = max(rx + 5, 5)
        parts.append(
            f'<rect x="-56" y="-56" width="112" height="112" rx="{rrx}" fill="none" stroke="{ring_stroke}" stroke-width="2.6"/>'
        )
    elif state == "panic":
        parts.append(
            f'<rect x="-56" y="-56" width="112" height="112" rx="{max(rx + 5, 5)}" fill="none" stroke="#B42318" stroke-width="2.6"/>'
        )

    # Ears (drawn first so body covers their roots cleanly)
    if cfg["ears"]:
        left_ear = [(-38, -50), (-19, -50), (-23.5, -63), (-33.5, -63)]
        right_ear = [(-x, y) for (x, y) in reversed(left_ear)]
        left_in = [(-35.5, -50), (-23.5, -50), (-26.5, -59.5), (-32.5, -59.5)]
        right_in = [(-x, y) for (x, y) in reversed(left_in)]
        parts.append(f'<path d="{rounded_poly(left_ear, 2.2)}" fill="{ear_outer}" stroke="{body_stroke}" stroke-width="1.1" stroke-linejoin="round"/>')
        parts.append(f'<path d="{rounded_poly(right_ear, 2.2)}" fill="{ear_outer}" stroke="{body_stroke}" stroke-width="1.1" stroke-linejoin="round"/>')
        parts.append(f'<path d="{rounded_poly(left_in, 1.2)}" fill="{ear_inner}"/>')
        parts.append(f'<path d="{rounded_poly(right_in, 1.2)}" fill="{ear_inner}"/>')

    # Square body
    parts.append(
        f'<rect x="-50" y="-50" width="100" height="100" rx="{rx}" fill="{body_fill}" stroke="{body_stroke}" stroke-width="1.2"/>'
    )
    # Hard-edge straight bottom shading band (clipped to body)
    parts.append(f'<g clip-path="url(#{cid_body})"><rect x="-50" y="36" width="100" height="14" fill="{shade_fill}"/></g>')

    # Eyes
    eye_h = 5.2
    eye_y = -4.5
    eye_shape = "capsule"
    if state in ("suspended", "quiet", "panic"):
        eye_shape = "bar"
    elif state == "ready":
        eye_shape = "happy"
    elif state == "listening":
        eye_h = 5.6
    elif state == "permission":
        eye_h = 6.1

    for cx in (-10.5, 10.5):
        if eye_shape == "capsule":
            w = 3.6
            parts.append(
                f'<rect x="{cx - w/2:.2f}" y="{eye_y - eye_h/2:.2f}" width="{w}" height="{eye_h:.2f}" rx="{w/2}" fill="{eye_fill}"/>'
            )
        elif eye_shape == "bar":
            parts.append(f'<rect x="{cx - 2.5}" y="{eye_y - 0.9}" width="5" height="1.8" rx="0.9" fill="{eye_fill}"/>')
        elif eye_shape == "happy":
            parts.append(
                f'<path d="M {cx-2.8} {eye_y+0.8} Q {cx} {eye_y-2.8} {cx+2.8} {eye_y+0.8}" fill="none" stroke="{eye_fill}" stroke-width="2.1" stroke-linecap="round"/>'
            )

    # Nose
    if cfg["pink"]:
        # Rounded-rect warm terracotta snout pad
        parts.append('<rect x="-12.5" y="4.2" width="25" height="13.8" rx="4.2" fill="#DFB7A8"/>')
        for cx in (-4.4, 4.4):
            parts.append(f'<rect x="{cx-1.3}" y="8.8" width="2.6" height="4.6" rx="1.3" fill="{eye_fill}"/>')
    else:
        for cx in (-3.6, 3.6):
            parts.append(f'<rect x="{cx-1.15}" y="9.4" width="2.3" height="4.2" rx="1.15" fill="{nose_fill}"/>')

    # State overlays (follow semantic badge tokens: bgTint + fg)
    if state == "transcribing":
        parts.append('<rect x="-38" y="36.8" width="44" height="2.4" fill="#171715"/>')
    elif state == "suspended":
        # neutral badge top-right
        parts.append('<rect x="33" y="-44" width="11" height="11" rx="1.5" fill="#EAE7E0" stroke="#837F76" stroke-width="1"/>')
        parts.append('<rect x="36" y="-39.6" width="5" height="1.4" fill="#3F3E3A"/>')
    elif state == "permission":
        parts.append('<rect x="32" y="-46" width="14" height="14" rx="2" fill="#F8ECD7" stroke="#8A4B00" stroke-width="1.1"/>')
        parts.append('<rect x="38.2" y="-43.2" width="1.6" height="5.2" fill="#8A4B00"/><rect x="38.2" y="-36.8" width="1.6" height="1.6" fill="#8A4B00"/>')
    elif state == "panic":
        parts.append('<rect x="28" y="-47" width="19" height="10" rx="1.5" fill="#FBE7E4"/>')
        parts.append(
            f'<text x="37.5" y="-39.6" text-anchor="middle" font-family="{MONO_FAMILY}" font-size="7" font-weight="700" fill="#B42318">!</text>'
        )

    parts.append("</svg>")
    return "".join(parts)


def build_standalone_candidate_svg(cid):
    # Standalone square-canvas SVG for direct viewing
    inner = pet_svg(cid, 256, f"standalone-{cid}")
    # Extract inner content of svg tag
    body = inner.split(">", 1)[1].rsplit("</svg>", 1)[0]
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="-68 -72 136 136">{body}</svg>\n'
    )


for c in CANDIDATES:
    (OUT_DIR / f"pet-{c['id']}.svg").write_text(build_standalone_candidate_svg(c["id"]), encoding="utf-8")

# Build full comparison sheet
W, H = 1560, 810
elems = [
    f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" font-family="{FONT_FAMILY}">',
    f'<rect width="{W}" height="{H}" fill="#F4F2ED"/>',
]

# Header
elems.append(
    f'<text x="48" y="56" font-size="25" font-weight="700" fill="#171715">方形 Pet 造型方向对比（按你的想法：主体从圆球改为纯方形）</text>'
)
elems.append(
    f'<text x="48" y="82" font-size="13" fill="#4F4E4A">几何参数探索小样 · 均未定稿 · 沿用低鼻孔比例 DNA，底部改为贴合方形的直边硬色块暗面 · 全部为精确矢量绘制</text>'
)
elems.append(
    f'<text x="{W-48}" y="56" text-anchor="end" font-family="{MONO_FAMILY}" font-size="12" fill="#64625C">PIG / SQUARE PET STUDY</text>'
)
elems.append(
    f'<text x="{W-48}" y="78" text-anchor="end" font-family="{MONO_FAMILY}" font-size="12" fill="#64625C">v0.1 · 待用户选定</text>'
)
elems.append(f'<line x1="48" y1="98" x2="{W-48}" y2="98" stroke="#171715" stroke-width="1.5"/>')

card_w = 352
gap = 16
start_x = (W - (4 * card_w + 3 * gap)) / 2
card_y = 118

for idx, c in enumerate(CANDIDATES):
    x = start_x + idx * (card_w + gap)
    y = card_y
    elems.append(
        f'<rect x="{x}" y="{y}" width="{card_w}" height="490" rx="4" fill="#FFFFFF" stroke="#D8D4CB" stroke-width="1"/>'
    )
    # Card header
    elems.append(
        f'<text x="{x+18}" y="{y+34}" font-family="{MONO_FAMILY}" font-size="19" font-weight="700" fill="#171715">{c["code"]}</text>'
    )
    elems.append(
        f'<text x="{x+64}" y="{y+34}" font-size="17" font-weight="700" fill="#171715">{c["name"]}</text>'
    )
    # Stage tile
    st_x, st_y, st_w, st_h = x + 16, y + 50, card_w - 32, 248
    elems.append(f'<rect x="{st_x}" y="{st_y}" width="{st_w}" height="{st_h}" rx="2" fill="#EAE7E0"/>')
    elems.append(
        f'<text x="{st_x+10}" y="{st_y+19}" font-family="{MONO_FAMILY}" font-size="10.5" fill="#64625C">{c["tag"]}</text>'
    )
    # Pet centered (slightly above exact center so ground shadow sits nicely)
    pet_markup = pet_svg(c["id"], 190, f"big-{c['id']}")
    elems.append(f'<g transform="translate({x + card_w/2 - 95}, {st_y + 30})">{pet_markup}</g>')

    # Descriptions
    for line_i, line in enumerate(c["desc"]):
        elems.append(
            f'<text x="{x+18}" y="{y+330 + line_i*22}" font-size="12.5" fill="#4F4E4A">{line}</text>'
        )

    # Bottom strip: compact 44px + dark mode preview
    strip_y = y + 404
    elems.append(f'<line x1="{x}" y1="{strip_y}" x2="{x+card_w}" y2="{strip_y}" stroke="#EAE7E0" stroke-width="1"/>')
    # Left compact preview
    small_markup = pet_svg(c["id"], 56, f"small-{c['id']}")
    elems.append(f'<g transform="translate({x+18}, {strip_y+6})">{small_markup}</g>')
    elems.append(
        f'<text x="{x+84}" y="{strip_y+34}" font-size="11.5" font-weight="600" fill="#171715">紧凑尺寸</text>'
    )
    elems.append(
        f'<text x="{x+84}" y="{strip_y+53}" font-family="{MONO_FAMILY}" font-size="10.5" fill="#64625C">≈44px 效果</text>'
    )
    # Right dark mode swatch
    dk_x = x + card_w - 92
    elems.append(f'<rect x="{dk_x}" y="{strip_y+12}" width="74" height="56" rx="4" fill="#1F1F1D"/>')
    dark_markup = pet_svg(c["id"], 54, f"dark-{c['id']}", dark=True)
    elems.append(f'<g transform="translate({dk_x+10}, {strip_y+13})">{dark_markup}</g>')
    elems.append(
        f'<text x="{dk_x-70}" y="{strip_y+34}" text-anchor="end" font-size="11.5" font-weight="600" fill="#171715">深色底</text>'
    )
    elems.append(
        f'<text x="{dk_x-70}" y="{strip_y+53}" text-anchor="end" font-size="10.5" fill="#64625C">不发光</text>'
    )

# Bottom strip: 6 states on S-A
band_y = 628
band_h = 154
elems.append(
    f'<rect x="48" y="{band_y}" width="{W-96}" height="{band_h}" rx="4" fill="#FFFFFF" stroke="#D8D4CB" stroke-width="1"/>'
)
elems.append(
    f'<text x="70" y="{band_y+44}" font-size="16" font-weight="700" fill="#171715">状态表情示例</text>'
)
elems.append(
    f'<text x="70" y="{band_y+70}" font-size="12.5" fill="#4F4E4A">以 S-A 为例（选定任一造型后都会套用同一套状态规则）</text>'
)
elems.append(
    f'<text x="70" y="{band_y+95}" font-size="12" fill="#64625C">规则：状态徽标用浅底深字，不靠闪烁红光和夸张表情传达告警</text>'
)

states = [
    ("idle", "待机 Idle"),
    ("listening", "聆听中"),
    ("transcribing", "本地转写中"),
    ("suspended", "无模型挂起"),
    ("permission", "待权限批准"),
    ("panic", "急停激活"),
]
st_start_x = 480
for i, (st, label) in enumerate(states):
    sx = st_start_x + i * 166
    # small stage
    elems.append(f'<rect x="{sx}" y="{band_y+18}" width="88" height="88" rx="3" fill="#EAE7E0"/>')
    m = pet_svg("SA", 86, f"st-{st}")
    elems.append(f'<g transform="translate({sx+1}, {band_y+19})">{m}</g>')
    elems.append(
        f'<text x="{sx+44}" y="{band_y+126}" text-anchor="middle" font-size="12" font-weight="600" fill="#171715">{label}</text>'
    )

elems.append("</svg>")
sheet_svg = "\n".join(elems)
(OUT_DIR / "square-pet-study.svg").write_text(sheet_svg, encoding="utf-8")

html = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>PIG Square Pet Study</title>
<style>
  html, body {{ margin: 0; padding: 0; background: #F4F2ED; overflow: hidden; }}
  svg {{ display: block; }}
</style>
</head>
<body>
{sheet_svg}
</body>
</html>
"""
(OUT_DIR / "square-pet-study.html").write_text(html, encoding="utf-8")
print("Generated:", OUT_DIR)

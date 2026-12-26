"""扫描 3D 装甲猪序列帧，生成 frames_meta.json 与动作总览图。

frames_meta.json 供桌面 Pet 播放器使用：
  union_bbox  所有动作所有帧的并集包围盒（alpha>8），播放器据此统一裁剪，保证动作之间位置不跳
  idle_bbox   待机动作的包围盒（气泡锚点用：耳尖 / 脚底）
  anchor_px   身体中心在渲染图中的像素位置（正交相机投影，参数与 blender_pig3d.py 的 pet 机位一致）
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(r'D:\Work\PIG\design\assets\pig3d\frames')
RES = 448
SCALE = 3.5                       # 必须与 blender_pig3d.py 的 --scale 默认值一致
AZ, EL = 10.0, 14.0               # 必须与 blender_pig3d.py 的 pet 机位一致（正面朝向用户）；--az 可覆盖
TARGET = (0.0, -0.05, 1.12)      # Blender 坐标（x, y, z 上）
BODY_CENTER = (0.0, 0.02, 1.02)  # SDF(0, 1.02, -0.02) → Blender(x, -z, y)
GROUND = (0.0, 0.0, 0.0)
SHOULDER_PLATE = (0.88, -0.46, 0.76)   # 左肩甲下片中心（侧面机位时的电源钮落点，备用）
CHEST_CORE = (0.0, -1.144, 0.52)       # 胸口核心 SDF(0, 0.52, 1.144)
CONFIG = Path(r'D:\Work\PIG\design\assets\pig3d\pig3d_config.json')


def power_spot():
    """电源钮落点（Blender 坐标）：取 SDF 建模时算好的胸甲右侧点。"""
    try:
        x, y, z = json.loads(CONFIG.read_text(encoding='utf-8'))['power_spot_sdf']
        return (x, -z, y)
    except Exception:
        return (0.40, -0.93, 0.60)


def project(p):
    az, el = math.radians(AZ), math.radians(EL)
    tgt = np.array(TARGET, dtype=float)
    loc = tgt + 9.0 * np.array([math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)])
    f = (tgt - loc) / np.linalg.norm(tgt - loc)
    r = np.cross(f, [0.0, 0.0, 1.0])
    r /= np.linalg.norm(r)
    u = np.cross(r, f)
    d = np.array(p, dtype=float) - tgt
    return [round(float(RES / 2 + (d @ r) / SCALE * RES), 2), round(float(RES / 2 - (d @ u) / SCALE * RES), 2)]


def alpha_bbox(im):
    a = np.asarray(im.getchannel('A'))
    ys, xs = np.nonzero(a > 8)
    if len(xs) == 0:
        return None
    return [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]


def build(d: Path, sheet=True):
    global RES, AZ, SCALE
    (d / 'ready.txt').unlink(missing_ok=True)
    meta_p = d / 'meta.json'
    meta = json.loads(meta_p.read_text(encoding='utf-8')) if meta_p.exists() else {'anims': {}}
    anims = dict(meta.get('anims') or {})
    frags = sorted(d.glob('meta_fragment_*.json'))
    if '--az' not in sys.argv:
        AZ = float(json.loads(frags[0].read_text(encoding='utf-8')).get('az', 10)) if frags else 10.0
    fp_merged = {name: dict(enumerate(points)) for name, points in meta.get('frame_points', {}).items()}
    for fp in frags:
        f = json.loads(fp.read_text(encoding='utf-8'))
        anims.update(f.get('anims') or {})
        for an_name, plist in (f.get('frame_points') or {}).items():
            arr_dst = fp_merged.setdefault(an_name, {})
            for idx_i, item_p in enumerate(plist or []):
                if item_p is not None:
                    arr_dst[int(idx_i)] = item_p
        for k in ('res', 'skin', 'ear', 'model', 'scale'):
            if k in f:
                meta[k] = f[k]
        if 'az' in f and abs(f['az'] - AZ) >= 0.01:
            raise ValueError(f'Unexpected camera angle in {fp}; expected {AZ}')
    meta['anims'] = anims
    meta_p.write_text(json.dumps(meta, indent=1), encoding='utf-8')
    RES = int(meta.get('res', RES))
    SCALE = float(meta.get('scale', 3.5))
    union = None
    per = {}
    for name, info in anims.items():
        b = None
        for i in range(info['frames']):
            f = d / name / f'{i:03d}.png'
            if not f.exists():
                raise FileNotFoundError(f)
            bb = alpha_bbox(Image.open(f).convert('RGBA'))
            if bb is None:
                raise ValueError(f'Empty frame: {f}')
            b = bb if b is None else [min(b[0], bb[0]), min(b[1], bb[1]), max(b[2], bb[2]), max(b[3], bb[3])]
        per[name] = b
        if b:
            union = b if union is None else [min(union[0], b[0]), min(union[1], b[1]), max(union[2], b[2]), max(union[3], b[3])]
    out = dict(res=meta.get('res', RES), scale=SCALE, az=AZ, el=EL, target=TARGET,
               union_bbox=union, idle_bbox=per.get('idle') or union,
               anchor_px=project(BODY_CENTER), ground_px=project(GROUND), anims=anims,
               frame_points={k: [v[i] if i in v else None for i in range(anims[k]['frames'])] for k, v in fp_merged.items() if k in anims})
    out['points_px'] = dict(shoulder_plate=project(SHOULDER_PLATE), chest_core=project(CHEST_CORE),
                            power_spot=project(power_spot()))
    if meta.get('model') == 'quadruped':
        out['model'] = meta['model']
        out['points_px'] = dict(power_spot=project((0., -1.139, .575)))
    (d / 'frames_meta.json').write_text(json.dumps(out, indent=1), encoding='utf-8')
    if not frags and not meta.get('frame_points'):
        print('  legacy frames without projections')
    print(f'{d.name}: union={union} idle={per.get("idle")} anchor={out["anchor_px"]} ground={out["ground_px"]}')
    if union[0] <= 0 or union[1] <= 0 or union[2] >= RES or union[3] >= RES:
        print('  !! 联合包围盒贴到画布边缘，动作可能被裁切，需要放大 ortho_scale')
    if sheet:
        C = 150
        names = list(anims)
        cols = max(anims[n]['frames'] for n in names)
        cols = min(cols, 12)
        sh = Image.new('RGB', (cols * C, len(names) * (C + 16)), (245, 241, 253))
        dr = ImageDraw.Draw(sh)
        for r, n in enumerate(names):
            nfr = anims[n]['frames']
            step = max(1, nfr // cols)
            for c in range(cols):
                i = min(nfr - 1, c * step)
                f = d / n / f'{i:03d}.png'
                if not f.exists():
                    continue
                im = Image.open(f).convert('RGBA').resize((C, C), Image.Resampling.LANCZOS)
                cell = Image.new('RGBA', (C, C), (245, 241, 253, 255))
                cell.alpha_composite(im)
                sh.paste(cell.convert('RGB'), (c * C, r * (C + 16) + 16))
            dr.text((5, r * (C + 16) + 2), f'{n}  {nfr}f @{anims[n]["fps"]}fps', fill=(40, 30, 80))
        sh.save(d / 'sheet.png')
        print(f'  sheet -> {d / "sheet.png"}')
    if fp_merged:
        for name, info in anims.items():
            points = out['frame_points'].get(name, [])
            if len(points) != info['frames'] or not all(
                p and len(p.get('foreheadQuad', [])) == 4 and len(p.get('powerSpotPx', [])) == 2
                for p in points
            ):
                raise ValueError(f'Incomplete projections: {d}/{name}')
    (d / 'ready.txt').write_text(f'{sum(a["frames"] for a in anims.values())} frames\n', encoding='utf-8')


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    if '--az' in sys.argv:
        AZ = float(sys.argv[sys.argv.index('--az') + 1])
        args = [a for a in args if a != sys.argv[sys.argv.index('--az') + 1]]
    targets = [Path(a) for a in args] or [p for p in ROOT.iterdir() if (p / 'meta.json').exists()]
    for t in targets:
        build(t)

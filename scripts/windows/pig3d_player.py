"""3D 装甲猪序列帧播放器（桌面 Pet 用）—— 垂耳/多机位奔跑增强版

- 帧来源（design/assets/pig3d/frames/）：
  - `<skin>_<ear>/`            正面机位 az=10（全套动作 + run）
  - `<skin>_<ear>_az50` / `_az90` / `_az135` / `_az175`  奔跑专用机位（斜前/正侧/斜后/正背面）
  - `<skin>_<ear>_az35`        可选侧身 idle/walk 机位（有则用，无则回退正面）
  - `<skin>_<ear>_turn`        可选转向过渡帧
- 桌面是前后左右空间：拖动时用 `set_heading(dx, dy)` 指定屏幕位移向量，奔跑时猪鼻朝向移动方向
  （向上拖 = 背对镜头向前跑 az~175；向下拖 = 迎面跑来 az~10；向左/右拖 = 侧向奔跑 + 镜像），停下后回到正面朝向用户。
- 所有机位共用同一个缩放比例与同一个身体中心锚点高度，切机位/动作做 0.25s 淡入淡出。
"""
import io
import json
import math
import threading
import time
from collections import OrderedDict
from pathlib import Path

from PIL import Image, ImageOps


class Pig3DPlayer:
    SIDE_SUFFIX = '_az35'
    TURN_SUFFIX = '_turn'
    AZ = {'front': 10.0, 'left': 35.0, 'right': -35.0}
    TURN_SPEED = 150.0
    RUN_AZ_CANDIDATES = (10.0, 50.0, 90.0, 135.0, 175.0)

    def __init__(self, frames_dir: Path, layer_w: int, layer_h: int, pad: int = 6):
        self.dir = Path(frames_dir)
        self.pad = pad
        self.layer_w, self.layer_h = layer_w, layer_h
        self.sets = {}
        # 命名内部集合（含奔跑机位集合，键唯一，缓存互不串帧）
        self.named_sets = {}
        self.run_sets = {}   # az(float) -> (skey, v)

        def _make_set(d: Path, meta: dict):
            x0, y0, x1, y1 = meta['union_bbox']
            return dict(dir=d, meta=meta, crop=(x0, y0, x1, y1), bw=x1 - x0, bh=y1 - y0)

        meta_p = self.dir / 'frames_meta.json'
        if not meta_p.exists():
            raise FileNotFoundError(str(meta_p))
        self.sets['front'] = _make_set(self.dir, json.loads(meta_p.read_text(encoding='utf-8')))
        self.named_sets['front'] = self.sets['front']

        # 可选侧身 az35
        d35 = Path(str(self.dir) + self.SIDE_SUFFIX)
        if (d35 / 'frames_meta.json').exists():
            m35 = json.loads((d35 / 'frames_meta.json').read_text(encoding='utf-8'))
            self.sets['left'] = _make_set(d35, m35)
            self.named_sets['left'] = self.sets['left']

        # 奔跑专用多机位
        for az in self.RUN_AZ_CANDIDATES:
            suffix = '' if az == 10.0 else f'_az{int(round(az))}'
            d = Path(str(self.dir) + suffix) if suffix else self.dir
            mp = d / 'frames_meta.json'
            if not mp.exists():
                continue
            m = json.loads(mp.read_text(encoding='utf-8'))
            if 'run' not in (m.get('anims') or {}):
                continue
            if az == 10.0:
                self.run_sets[10.0] = ('front', self.sets['front'])
            else:
                skey = f'run_az{int(round(az))}'
                v = _make_set(d, m)
                self.named_sets[skey] = v
                self.run_sets[float(az)] = (skey, v)

        # 转向过渡帧（可选）
        self.turn = None
        tdir = Path(str(self.dir) + self.TURN_SUFFIX)
        if (tdir / 'frames_meta.json').exists() and (tdir / 'meta.json').exists():
            tmeta = json.loads((tdir / 'frames_meta.json').read_text(encoding='utf-8'))
            traw = json.loads((tdir / 'meta.json').read_text(encoding='utf-8'))
            self.turn = _make_set(tdir, tmeta)
            self.turn['az'] = [float(a) for a in (traw.get('az') or [])]

        all_sets = dict(self.named_sets)
        if self.turn:
            all_sets['turn'] = self.turn
        inner_w, inner_h = layer_w - 2 * pad, layer_h - 2 * pad
        s = min(min(inner_w / v['bw'], inner_h / v['bh']) for v in all_sets.values())
        self.scale = s
        for v in all_sets.values():
            v['fw'] = max(2, int(round(v['bw'] * s)))
            v['fh'] = max(2, int(round(v['bh'] * s)))
            ax, ay = v['meta']['anchor_px']
            v['anchor_d'] = ((ax - v['crop'][0]) * s, (ay - v['crop'][1]) * s)
            ib = v['meta'].get('idle_bbox') or v['meta']['union_bbox']
            v['top'] = (ib[1] - v['crop'][1]) * s
            v['bottom'] = (ib[3] - v['crop'][1]) * s
            v['left'] = (ib[0] - v['crop'][0]) * s
            v['right'] = (ib[2] - v['crop'][0]) * s
            pts = v['meta'].get('points_px') or {}
            pp = pts.get('power_spot') or pts.get('shoulder_plate')
            v['plate_d'] = ((pp[0] - v['crop'][0]) * s, (pp[1] - v['crop'][1]) * s) if pp else None
            # 帧完整性校验（确保动作帧都已渲染完）
            for anim, info in v['meta']['anims'].items():
                for i in range(info['frames']):
                    if not (v['dir'] / anim / f'{i:03d}.png').exists():
                        raise FileNotFoundError(f'{v["dir"].name}/{anim}/{i:03d}.png')

        self.anims = self.sets['front']['meta']['anims']
        self.anchor_y_layer = pad + self.sets['front']['anchor_d'][1]

        self._store = {}
        self._decoded = OrderedDict()
        self._lock = threading.Lock()
        self._facing = 'front'
        self._az = self.AZ['front']
        self._turning = None
        self._anim = 'idle'
        self._loop = True
        self._plays = 0
        self._fallback = 'idle'
        self._speed = 1.0
        self._t0 = time.time()
        self._finished = False
        self.fade = 0.25
        self._gen = 0
        self._drawn_key = None
        self._last_img = None
        self._last_pos = (0, 0)
        self._prev_img = None
        self._prev_pos = (0, 0)
        self._fade_t0 = 0.0

        # 奔跑方向插值状态
        self._heading_az = 10.0
        self._heading_target = 10.0
        self._run_mirror = False
        self._run_mirror_target = False
        self._last_draw_t = time.time()
        threading.Thread(target=self._preload, daemon=True).start()

    # ---------- 帧加载 ----------
    def _encode(self, v, anim, i):
        try:
            im = Image.open(v['dir'] / anim / f'{i:03d}.png').convert('RGBA')
            im = im.crop(v['crop']).resize((v['fw'], v['fh']), Image.Resampling.LANCZOS)
        except Exception:
            im = Image.new('RGBA', (v['fw'], v['fh']), (0, 0, 0, 0))
        buf = io.BytesIO()
        im.save(buf, format='PNG', compress_level=3)
        return buf.getvalue()

    def _preload(self):
        priority = ['idle', 'pace', 'work', 'sleep', 'lie', 'listen', 'run', 'think',
                    'mem', 'search', 'policy', 'charge', 'happy', 'wake', 'error', 'roll', 'walk']
        for skey, v in list(self.named_sets.items()):
            anims = list(v['meta']['anims'].keys())
            order = [a for a in priority if a in anims] + [a for a in anims if a not in priority]
            for a in order:
                for i in range(v['meta']['anims'][a]['frames']):
                    with self._lock:
                        fr = self._store.get((skey, a))
                        if fr is not None and fr[i] is not None:
                            continue
                    try:
                        self._png(skey, v, a, i)
                    except Exception:
                        continue
                    time.sleep(0.003)
        if self.turn:
            for a in self.turn['meta']['anims']:
                for i in range(self.turn['meta']['anims'][a]['frames']):
                    try:
                        self._png('turn', self.turn, a, i)
                    except Exception:
                        pass
                    time.sleep(0.003)

    def _png(self, skey, v, anim, i):
        k = (skey, anim)
        n = v['meta']['anims'][anim]['frames']
        with self._lock:
            fr = self._store.get(k)
            if fr is None:
                fr = [None] * n
                self._store[k] = fr
            if fr[i] is not None:
                return fr[i]
        data = self._encode(v, anim, i)
        with self._lock:
            self._store[k][i] = data
        return data

    def _image(self, skey, v, anim, i, mirror):
        key = (skey, anim, i, mirror)
        with self._lock:
            im = self._decoded.get(key)
            if im is not None:
                self._decoded.move_to_end(key)
                return im
        im = Image.open(io.BytesIO(self._png(skey, v, anim, i))).convert('RGBA')
        if mirror:
            im = ImageOps.mirror(im)
        with self._lock:
            self._decoded[key] = im
            while len(self._decoded) > 32:
                self._decoded.popitem(last=False)
        return im

    # ---------- 播放控制 ----------
    def set_anim(self, anim, loop=True, plays=0, fallback='idle', restart=False, speed=1.0):
        if anim not in self.anims:
            # run 可能只在主目录有（正常都有），其余新动作若缺失则退到相近动作
            alias = {'pace': 'think', 'work': 'think', 'mem': 'happy', 'search': 'think',
                     'policy': 'listen', 'charge': 'sleep', 'run': 'walk'}
            anim = alias.get(anim, 'idle')
            if anim not in self.anims:
                anim = 'idle'
        if (anim != self._anim or restart or loop != self._loop or plays != self._plays
                or abs(speed - self._speed) > 1e-6):
            self._anim = anim
            self._loop = loop
            self._plays = plays
            self._fallback = fallback
            self._speed = float(speed)
            self._t0 = time.time()
            self._finished = False
            self._gen += 1

    def set_heading(self, dx, dy):
        """拖动位移向量：dx 屏幕向右为正，dy 屏幕向下为正。
        dy<0（向上/往屏幕深处跑）→ az 接近 180（背面朝用户）；dy>0（向下/朝用户跑）→ az 接近 10（正面朝用户）。
        dx<0 面朝画面左，dx>0 用镜像面朝画面右。"""
        if dx is None or (abs(dx) < 0.5 and abs(dy) < 0.5):
            self._heading_target = 10.0
            self._run_mirror_target = False
            return
        az_mag = math.degrees(math.atan2(abs(float(dx)), float(dy)))
        self._heading_target = max(10.0, min(175.0, az_mag))
        self._run_mirror_target = bool(dx > 0)

    def _current_az(self, now=None):
        now = time.time() if now is None else now
        tr = self._turning
        if tr is None:
            return self._az
        u = (now - tr['t0']) / tr['dur']
        if u >= 1.0:
            return tr['to']
        e = u * u * (3.0 - 2.0 * u)
        return tr['frm'] + (tr['to'] - tr['frm']) * e

    def set_facing(self, facing):
        if facing == 'right' and 'left' not in self.sets:
            facing = 'front'
        elif facing not in self.sets and facing != 'right':
            facing = 'front'
        self._facing = facing
        target = self.AZ.get(facing, 10.0)
        if self.turn is None:
            self._az = target
            return
        if self._turning is not None and abs(self._turning['to'] - target) < 0.5:
            return
        cur = self._current_az()
        self._az = cur
        if abs(target - cur) > 0.5:
            self._turning = dict(frm=cur, to=target, t0=time.time(),
                                 dur=max(0.20, abs(target - cur) / self.TURN_SPEED))

    @property
    def facing(self):
        return self._facing

    @property
    def anim(self):
        return self._anim

    @property
    def azimuth(self):
        return self._az

    def _frame_index(self, now):
        info = self.anims.get(self._anim) or self.anims['idle']
        n = info['frames']
        i = int(max(0.0, now - self._t0) * info['fps'] * self._speed)
        if self._loop:
            return i % n
        if self._plays > 0 and i >= n * self._plays:
            self._finished = True
            self._anim = self._fallback if self._fallback in self.anims else 'idle'
            self._loop = True
            self._plays = 0
            self._speed = 1.0
            self._t0 = now
            return self._frame_index(now)
        return min(i, n - 1)

    def _resolve(self):
        f = self._facing
        skey = 'left' if f == 'right' else f
        if skey not in self.sets:
            skey, f = 'front', 'front'
        return f, skey, self.sets[skey], (f == 'right')

    # ---------- 绘制 ----------
    def draw(self, layer, cx):
        now = time.time()
        dt = max(0.0, min(0.2, now - getattr(self, '_last_draw_t', now)))
        self._last_draw_t = now

        # 奔跑时平滑插值水平朝向角
        if abs(self._heading_az - self._heading_target) > 0.05:
            step = max(-650.0 * dt, min(650.0 * dt, self._heading_target - self._heading_az))
            self._heading_az += step
        else:
            self._heading_az = self._heading_target

        turning = (self._turning is not None) and self._anim != 'run'
        if turning:
            tr = self._turning
            u = (now - tr['t0']) / tr['dur']
            if u >= 1.0:
                self._az = tr['to']
                self._turning = None
                turning = False
            else:
                e = u * u * (3.0 - 2.0 * u)
                self._az = tr['frm'] + (tr['to'] - tr['frm']) * e

        if self._anim == 'run' and self.run_sets:
            anim_frame = self._frame_index(now)
            az_keys = sorted(self.run_sets.keys())
            best_az = min(az_keys, key=lambda k: abs(k - self._heading_az))
            skey, v = self.run_sets[best_az]
            mirror = self._run_mirror_target
            im = self._image(skey, v, 'run', min(anim_frame, v['meta']['anims']['run']['frames'] - 1), mirror)
            draw_anim, draw_idx = 'run', anim_frame
        elif turning:
            v = self.turn
            az_list = v['az']
            step = (az_list[1] - az_list[0]) if len(az_list) > 1 else 1.0
            idx = int(round((abs(self._az) - az_list[0]) / step)) if az_list else 0
            idx = max(0, min(len(az_list) - 1, idx))
            pose = 'walk' if self._anim in ('walk', 'run') else 'idle'
            skey, mirror = 'turn', (self._az < 0)
            im = self._image('turn', v, pose, idx, mirror)
            anim_frame = self._frame_index(now)
            draw_anim, draw_idx = pose, idx
        else:
            _, skey, v, mirror = self._resolve()
            anim_frame = self._frame_index(now)
            draw_anim, draw_idx = self._anim, anim_frame
            im = self._image(skey, v, draw_anim, draw_idx, mirror)

        adx, ady = v['anchor_d']
        if mirror:
            adx = v['fw'] - adx
        x = int(round(cx - adx))
        y = int(round(self.anchor_y_layer - ady))
        x = max(0, min(self.layer_w - v['fw'], x))
        y = max(0, min(self.layer_h - v['fh'], y))

        key = (skey, draw_anim, self._gen, turning, bool(mirror) if self._anim == 'run' else False)
        if key != self._drawn_key:
            if self._last_img is not None:
                self._prev_img = self._last_img
                self._prev_pos = self._last_pos
                self._fade_t0 = now
            self._drawn_key = key
        self._last_img = im
        self._last_pos = (x, y)

        if self._prev_img is not None:
            a = (now - self._fade_t0) / self.fade
            if a >= 1.0:
                self._prev_img = None
            else:
                a = max(0.0, min(1.0, a))
                base = Image.new('RGBA', layer.size, (0, 0, 0, 0))
                base.alpha_composite(self._prev_img, self._prev_pos)
                cur = Image.new('RGBA', layer.size, (0, 0, 0, 0))
                cur.alpha_composite(im, (x, y))
                layer.alpha_composite(Image.blend(base, cur, a), (0, 0))
                return self._info(v, draw_anim, min(draw_idx, (v['meta']['anims'].get(draw_anim) or {'frames': 1})['frames'] - 1) if draw_anim in (v['meta'].get('anims') or {}) else draw_idx, mirror, x, y, adx, ady, turning, cx)
        layer.alpha_composite(im, (x, y))
        return self._info(v, draw_anim, min(draw_idx, (v['meta']['anims'].get(draw_anim) or {'frames': 1})['frames'] - 1) if draw_anim in (v['meta'].get('anims') or {}) else draw_idx, mirror, x, y, adx, ady, turning, cx)

    def _frame_pt_to_layer(self, v, x, y, mirror, pt):
        if not pt:
            return None
        px, py = float(pt[0]), float(pt[1])
        x0, y0, x1, y1 = v['crop']
        bw, bh = max(1, (x1 - x0)), max(1, (y1 - y0))
        u = (px - x0) / bw * v['fw']
        if mirror:
            u = v['fw'] - u
        vx = y + (py - y0) / bh * v['fh']
        return (x + u, vx)

    def _info(self, v, anim, i, mirror, x, y, adx, ady, turning, cx):
        anchor = (x + adx, y + ady)
        # 逐帧 Blender 骨骼矩阵投影点（与当前真正贴出的帧严格对齐，不悬空）
        fp_map = v['meta'].get('frame_points') or {}
        fp_list = fp_map.get(anim) or []
        fp_cur = fp_list[i] if 0 <= i < len(fp_list) else None
        power_layer = self._frame_pt_to_layer(v, x, y, mirror, (fp_cur or {}).get('powerSpotPx')) if fp_cur else None
        quad_raw = (fp_cur or {}).get('foreheadQuad') if fp_cur else None
        quad_layer = [self._frame_pt_to_layer(v, x, y, mirror, q) for q in quad_raw] if quad_raw else None
        quad_vis = bool((fp_cur or {}).get('foreheadVis', False)) and quad_layer is not None and not turning and not mirror
        tv = self.sets.get('left' if self._facing == 'right' else self._facing) or self.sets['front']
        tm = (self._facing == 'right' and 'left' in self.sets)
        tadx, tady = tv['anchor_d']
        if tm:
            tadx = tv['fw'] - tadx
        tx = max(0, min(self.layer_w - tv['fw'], int(round(cx - tadx))))
        ty = max(0, min(self.layer_h - tv['fh'], int(round(self.anchor_y_layer - tady))))
        pdx, pdy = tv['plate_d'] if tv['plate_d'] else (tadx, tady)
        if tm:
            pdx = tv['fw'] - pdx
        left, right = (v['fw'] - v['right'], v['fw'] - v['left']) if mirror else (v['left'], v['right'])
        return dict(
            anim=self._anim, frame=i, facing=self._facing, turning=turning, azimuth=round(self._az, 1),
            anchor=anchor,
            top=y + v['top'], bottom=y + v['bottom'],
            plate=(power_layer if power_layer is not None else (tx + pdx, ty + pdy)),
            powerSpotLayer=power_layer,
            foreheadQuadLayer=quad_layer,
            foreheadVis=quad_vis,
            rect=(x + left, y + v['top'], x + right, y + v['bottom']),
            frame_rect=(x, y, x + v['fw'], y + v['fh']),
        )

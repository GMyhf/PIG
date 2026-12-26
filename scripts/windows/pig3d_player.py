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
    TURN_SPEED = 58.0
    RUN_AZ_CANDIDATES = (10.0, 50.0, 90.0, 135.0, 175.0)

    def __init__(self, frames_dir: Path, layer_w: int, layer_h: int, pad: int = 6, *, preload=True):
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
        self._facing_target_name = 'front'
        self._stand_az = 10.0
        self._stand_prev_canvas = None
        self._stand_prev_key = None
        self._stand_fade_t0 = 0.0
        self._tur_blend_cache = {}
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
        if preload:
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
            while len(self._decoded) > 320:
                self._decoded.popitem(last=False)
        return im

    # ---------- 播放控制 ----------
    def set_anim(self, anim, loop=True, plays=0, fallback='idle', restart=False, speed=1.0):
        if anim not in self.anims:
            alias = {'pace': 'think', 'work': 'think', 'mem': 'happy', 'search': 'think',
                     'policy': 'listen', 'charge': 'sleep', 'run': 'walk'}
            anim = alias.get(anim, 'idle')
            if anim not in self.anims:
                anim = 'idle'
        now = time.time()
        new_spd = float(speed)
        # 同一连续循环动作：仅调整播放速度（按相位重映射 _t0，绝不跳回第 0 帧，也不触发交叉重播）
        if anim == self._anim and loop == self._loop and plays == self._plays:
            if abs(new_spd - self._speed) > 1e-4:
                info = self.anims.get(self._anim) or self.anims['idle']
                fps_eff = max(1.0, info['fps'])
                phase_frames = max(0.0, (now - self._t0) * self._speed * fps_eff)
                self._t0 = now - phase_frames / (fps_eff * max(new_spd, 0.05))
                self._speed = new_spd
            self._fallback = fallback
            return
        self._anim = anim
        self._loop = loop
        self._plays = plays
        self._fallback = fallback
        self._speed = new_spd
        self._t0 = now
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

    def _ensure_stand_state(self):
        if not hasattr(self, '_stand_az'):
            self._stand_az = 10.0
        if not hasattr(self, '_facing_target_name'):
            self._facing_target_name = getattr(self, '_facing', 'front') or 'front'
        if not hasattr(self, '_tur_blend_cache'):
            self._tur_blend_cache = {}
        if not hasattr(self, '_last_stand_anim_key'):
            self._last_stand_anim_key = None
        if not hasattr(self, '_last_stand_out'):
            self._last_stand_out = None
        if not hasattr(self, '_fading_from'):
            self._fading_from = None
        if not hasattr(self, '_fading_t0'):
            self._fading_t0 = 0.0

    def _current_stand_az(self, now=None):
        self._ensure_stand_state()
        now = time.time() if now is None else now
        tr = self._turning
        if tr is None:
            return self._stand_az
        u = (now - tr['t0']) / max(tr['dur'], 1e-3)
        if u >= 1.0:
            return tr['to']
        e = u * u * (3.0 - 2.0 * u)
        return tr['frm'] + (tr['to'] - tr['frm']) * e

    def _current_az(self, now=None):
        return self._current_stand_az(now)

    STAND_TURN_MAP = {'front': 10.0, 'left': 34.0, 'right': -14.0}
    TURN_SPEED = 58.0

    def set_facing(self, facing):
        """幂等按目标朝向转身：重复设置同一目标绝不重置计时；速度柔和，过渡集连续插值无瞬变。"""
        self._ensure_stand_state()
        if facing not in ('front', 'left', 'right'):
            facing = 'front'
        if facing == self._facing_target_name:
            return
        self._facing_target_name = facing
        self._facing = facing
        target = self.STAND_TURN_MAP.get(facing, 10.0)
        now = time.time()
        if self.turn is None:
            self._stand_az = target
            self._az = target
            return
        cur = self._current_stand_az(now)
        if abs(target - cur) < 0.35:
            self._stand_az = target
            self._az = target
            self._turning = None
            return
        self._turning = dict(frm=cur, to=target, t0=now,
                             dur=max(0.70, abs(target - cur) / self.TURN_SPEED))

    @property
    def facing(self):
        return self._facing

    @property
    def anim(self):
        return self._anim

    @property
    def azimuth(self):
        return getattr(self, '_stand_az', 10.0)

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
        return 'front', 'front', self.sets['front'], False

    @staticmethod
    def _alpha_crossfade(im_a, im_b, t):
        """直接调用 PIL 原生 C 级 Image.blend（零类型转换，单张大图 <0.6ms）。"""
        if t <= 0.0005:
            return im_a
        if t >= 0.9995:
            return im_b
        return Image.blend(im_a, im_b, float(t))

    def _place_on_full_layer(self, im, v, cx):
        adx, ady = v['anchor_d']
        x = int(round(cx - adx))
        y = int(round(self.anchor_y_layer - ady))
        x = max(-20, min(self.layer_w - im.width + 20, x))
        y = max(0, min(self.layer_h - im.height, y))
        canvas = Image.new('RGBA', (self.layer_w, self.layer_h), (0, 0, 0, 0))
        canvas.paste(im, (x, y))  # empty destination, no blending needed
        return canvas, (x + adx, y + ady)

    def _turn_angle_blended_image(self, angle_idx, wb):
        self._ensure_stand_state()
        key = (int(angle_idx), int(round(wb * 64)))
        with self._lock:
            hit = self._tur_blend_cache.get(key)
        if hit is not None:
            return hit
        v = self.turn
        im0 = self._image('turn', v, 'pose0', angle_idx, False)
        im1 = self._image('turn', v, 'pose1', angle_idx, False)
        im = self._alpha_crossfade(im0, im1, wb) if wb > 0.001 else im0
        with self._lock:
            if len(self._tur_blend_cache) > 48:
                self._tur_blend_cache.clear()
            self._tur_blend_cache[key] = im
        return im

    def _turntable_layer_at_az(self, stand_az, wb, cx):
        """任意小数角度实时按相邻两角度权重融合整图层画面（绝不取整跳帧）。"""
        v = self.turn
        az_list = v['az']
        n = len(az_list)
        z = max(az_list[0], min(az_list[-1], float(stand_az)))
        if n < 2:
            im_c = self._turn_angle_blended_image(0, wb)
        else:
            k = 0
            for j in range(n - 1):
                if az_list[j] <= z <= az_list[j + 1]:
                    k = j
                    break
            else:
                k = 0 if z < az_list[0] else (n - 2)
            denom = max(1e-6, az_list[k + 1] - az_list[k])
            w = max(0.0, min(1.0, (z - az_list[k]) / denom))
            im_lo = self._turn_angle_blended_image(k, wb)
            im_c = im_lo
            if w > 0.001:
                im_hi = self._turn_angle_blended_image(k + 1, wb)
                im_c = self._alpha_crossfade(im_lo, im_hi, w)
        canvas, anchor = self._place_on_full_layer(im_c, v, cx)
        points = v['meta'].get('frame_points') or {}
        fp = None
        if points.get('pose0') and points.get('pose1'):
            lo, hi, t = (k, k + 1, w) if n > 1 else (0, 0, 0.0)
            a = self._mix_projection(points['pose0'][lo], points['pose0'][hi], t)
            b = self._mix_projection(points['pose1'][lo], points['pose1'][hi], t)
            fp = self._mix_projection(a, b, wb)
        return canvas, self._projection_on_layer(v, anchor, fp)

    def _projection_on_layer(self, v, anchor, fp, mirror=False):
        if not fp:
            return None
        x, y = (round(a - b) for a, b in zip(anchor, v['anchor_d']))

        def place(p):
            return self._frame_pt_to_layer(v, x, y, mirror, p)

        quad = [place(q) for q in fp['foreheadQuad']] if fp.get('foreheadVis') else []
        if mirror and quad:
            quad = [quad[i] for i in (1, 0, 3, 2)]
        return dict(powerSpotPx=place(fp.get('powerSpotPx')), foreheadQuad=quad,
                    foreheadVis=bool(quad))

    @staticmethod
    def _mix_projection(a, b, t):
        """Use exactly the image weights for projected points, including turntable breathing."""
        if t <= .0005:
            return a
        if t >= .9995:
            return b
        if not a or not b:
            return None

        def mix(p, q):
            if p and q:
                return tuple(x + t * (y - x) for x, y in zip(p, q))

        vis = a['foreheadVis'] and b['foreheadVis']
        return dict(powerSpotPx=mix(a.get('powerSpotPx'), b.get('powerSpotPx')),
                    foreheadVis=vis, foreheadQuad=[mix(p, q) for p, q in
                    zip(a['foreheadQuad'], b['foreheadQuad'])] if vis else [])

    def _run_canvas_for(self, az_key, anim_frame, mirror_flag, cx_use):
        _skey, v = self.run_sets[az_key]
        nfr = v['meta']['anims']['run']['frames']
        idx = min(anim_frame % max(1, nfr), nfr - 1)
        im = self._image(_skey, v, 'run', idx, bool(mirror_flag))
        adx, ady = v['anchor_d']
        x = max(-20, min(self.layer_w - im.width + 20, int(round(cx_use - adx))))
        y = max(0, min(self.layer_h - im.height, int(round(self.anchor_y_layer - ady))))
        c = Image.new('RGBA', (self.layer_w, self.layer_h), (0, 0, 0, 0))
        c.paste(im, (x, y))
        return c

    def _run_layer_at_heading(self, head_az, mirror_flag, anim_frame, cx_use):
        """在相邻两个奔跑机位之间按角度权重连续混合，消除机位硬切瞬变。"""
        keys = sorted(self.run_sets.keys())
        z = max(keys[0], min(keys[-1], float(head_az)))
        if len(keys) < 2:
            return self._run_canvas_for(keys[0], anim_frame, mirror_flag, cx_use), keys[0]
        k0, k1 = 0, 1
        for j in range(len(keys) - 1):
            if keys[j] <= z <= keys[j + 1]:
                k0, k1 = j, j + 1
                break
        else:
            k0, k1 = (0, 1) if z < keys[0] else (len(keys) - 2, len(keys) - 1)
        denom = max(1e-6, keys[k1] - keys[k0])
        w = max(0.0, min(1.0, (z - keys[k0]) / denom))
        if w < 0.002:
            return self._run_canvas_for(keys[k0], anim_frame, mirror_flag, cx_use), keys[k0]
        if w > 0.998:
            return self._run_canvas_for(keys[k1], anim_frame, mirror_flag, cx_use), keys[k1]
        c_a = self._run_canvas_for(keys[k0], anim_frame, mirror_flag, cx_use)
        c_b = self._run_canvas_for(keys[k1], anim_frame, mirror_flag, cx_use)
        return self._alpha_crossfade(c_a, c_b, w), (keys[k1] if w >= 0.5 else keys[k0])

    # ---------- 绘制 ----------
    def draw(self, layer, cx):
        """Render into the dedicated, cleared pet layer before desktop overlays."""
        self._ensure_stand_state()
        now = time.time()
        dt = max(0.001, min(0.2, now - getattr(self, '_last_draw_t', now)))
        self._last_draw_t = now

        # 奔跑朝向平滑限速追赶（180°/s 上限）+ 镜像方向连续权重（避免瞬间左右翻面）
        h_diff = self._heading_target - self._heading_az
        step_max = 180.0 * dt
        self._heading_az += max(-step_max, min(step_max, h_diff))
        mir_target = 1.0 if self._run_mirror_target else 0.0
        prev_mir_w = getattr(self, '_mir_w', mir_target)
        self._mir_w = prev_mir_w + (mir_target - prev_mir_w) * (1.0 - math.exp(-dt / 0.075))

        anim_frame = self._frame_index(now)

        if self._anim == 'run' and self.run_sets:
            target_layer, best_az = self._run_layer_at_heading_mixed(self._heading_az, self._mir_w, anim_frame, cx)
            _sk, vb = self.run_sets[best_az]
            yb = int(round(self.anchor_y_layer - vb['anchor_d'][1]))
            anc = (cx, self.anchor_y_layer)
            top_y, bot_y = int(yb + vb['top']), int(yb + vb['bottom'])
            rect_out = (int(cx - 50), top_y, int(cx + 50), bot_y)
            power_out = None
            quad_out, qvis_out = None, False
            is_run = True
            head_az_out = round(self._heading_az, 1)
        else:
            self._stand_az = self._current_stand_az(now)
            if self._turning is not None:
                tr = self._turning
                u = (now - tr['t0']) / max(tr['dur'], 1e-3)
                if u >= 1.0:
                    self._turning = None
                    self._stand_az = tr['to']

            v_front = self.sets['front']
            anim_name = self._anim if self._anim in (v_front['meta'].get('anims') or {}) else 'idle'
            n_main = v_front['meta']['anims'][anim_name]['frames']
            idx_main = min(anim_frame, max(0, n_main - 1))
            # The turntable contains only idle poses. Never cover an action with it.
            mirror = self._facing == 'right' and (anim_name != 'idle' or not self.turn)

            turn_w = 0.0
            canvas_turn = None
            if anim_name == 'idle' and self.turn is not None and self.turn.get('az') and len(self.turn['az']) >= 2:
                dev = abs(self._stand_az - 10.0)
                turn_w = max(0.0, min(1.0, dev / 3.5))
                if turn_w > 0.001:
                    wb = round(32 * (1 - math.cos(2 * math.pi * now * .26))) / 64
                    canvas_turn, turn_fp = self._turntable_layer_at_az(self._stand_az, wb, cx)

            if turn_w >= 1.0:
                # The side view fully covers idle. Skip loading and compositing unused frames.
                target_layer = canvas_turn
                anc = (cx, self.anchor_y_layer)
            else:
                im_main = self._image('front', v_front, anim_name, idx_main, mirror)
                target_layer, anc = self._place_on_full_layer(im_main, v_front, cx)
                if canvas_turn is not None:
                    target_layer = self._alpha_crossfade(target_layer, canvas_turn, turn_w)
            y_main = int(round(self.anchor_y_layer - v_front['anchor_d'][1]))
            x_main = int(round(cx - v_front['anchor_d'][0]))
            top_y = int(y_main + v_front['top']); bot_y = int(y_main + v_front['bottom'])
            rect_out = (x_main + v_front['left'], top_y, x_main + v_front['right'], bot_y)
            points = (v_front['meta'].get('frame_points') or {}).get(anim_name) or []
            fp = None
            if turn_w < 1 and idx_main < len(points):
                fp = self._projection_on_layer(v_front, anc, points[idx_main], mirror)
            if canvas_turn is not None:
                fp = self._mix_projection(fp, turn_fp, turn_w)
            power_out = fp.get('powerSpotPx') if fp else None
            quad_out = fp.get('foreheadQuad') if fp else None
            qvis_out = bool(quad_out)
            is_run = False
            head_az_out = round(self._stand_az, 1)

        # C0 连续指数时间滤波：输出 = 上一帧真实显示画面 与 本帧目标画面 的指数插值。
        # 任何状态/速度/角度/动作目标变化都被限制在平滑包络内；稳态后 0.2s 内 100% 收敛到目标，绝不卡鬼影！
        prev_out = getattr(self, '_prev_drawn_layer', None)
        if prev_out is None or prev_out.size != target_layer.size:
            out_final = target_layer
        else:
            tau = 0.040 if is_run else 0.050
            t_blend = 1.0 - math.exp(-dt / tau)
            out_final = self._alpha_crossfade(prev_out, target_layer, t_blend)
        self._prev_drawn_layer = out_final

        layer.paste(out_final, (0, 0))  # caller supplies a dedicated transparent pet layer
        return dict(
            anim=self._anim, frame=anim_frame, facing='front' if is_run else self._facing,
            turning=(not is_run and self._turning is not None), azimuth=head_az_out,
            anchor=anc, top=top_y, bottom=bot_y,
            plate=power_out if power_out is not None else (-99999, -99999),
            powerSpotLayer=power_out, foreheadQuadLayer=quad_out, foreheadVis=qvis_out,
            rect=rect_out, frame_rect=(0, 0, self.layer_w, self.layer_h),
        )

    def _run_layer_at_heading_mixed(self, head_az, mir_w, anim_frame, cx_use):
        """在相邻奔跑机位之间按角度权重混合，并在镜像过渡权重 mir_w 下平滑融合正/反镜像，绝不瞬间翻面。"""
        keys = sorted(self.run_sets.keys())
        z = max(keys[0], min(keys[-1], float(head_az)))
        if len(keys) < 2:
            return self._run_canvas_mixed_mirror(keys[0], anim_frame, mir_w, cx_use), keys[0]
        k0, k1 = 0, 1
        for j in range(len(keys) - 1):
            if keys[j] <= z <= keys[j + 1]:
                k0, k1 = j, j + 1
                break
        else:
            k0, k1 = (0, 1) if z < keys[0] else (len(keys) - 2, len(keys) - 1)
        denom = max(1e-6, keys[k1] - keys[k0])
        w = max(0.0, min(1.0, (z - keys[k0]) / denom))
        if w > 0.996:
            return self._run_canvas_mixed_mirror(keys[k1], anim_frame, mir_w, cx_use), keys[k1]
        c_a = self._run_canvas_mixed_mirror(keys[k0], anim_frame, mir_w, cx_use)
        if w < 0.004:
            return c_a, keys[k0]
        c_b = self._run_canvas_mixed_mirror(keys[k1], anim_frame, mir_w, cx_use)
        return self._alpha_crossfade(c_a, c_b, w), (keys[k1] if w >= 0.5 else keys[k0])

    def _run_canvas_mixed_mirror(self, az_key, anim_frame, mir_w, cx_use):
        if mir_w > 0.996:
            return self._run_canvas_for(az_key, anim_frame, True, cx_use)
        c = self._run_canvas_for(az_key, anim_frame, False, cx_use)
        if mir_w < 0.004:
            return c
        cm = self._run_canvas_for(az_key, anim_frame, True, cx_use)
        return self._alpha_crossfade(c, cm, mir_w)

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

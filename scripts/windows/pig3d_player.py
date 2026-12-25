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
    def _premul_arr(im):
        import numpy as _np
        arr = _np.asarray(im.convert('RGBA'), dtype=_np.float32)
        a = arr[:, :, 3:4] / 255.0
        arr[:, :, :3] *= a
        return arr

    @classmethod
    def _alpha_crossfade(cls, im_a, im_b, t):
        """同尺寸 RGBA 预乘空间线性混合，消除直 alpha 混合的黑边与鬼影。"""
        import numpy as _np
        from PIL import Image as _Img
        if t <= 0.0005:
            return im_a
        if t >= 0.9995:
            return im_b
        t = float(t)
        A = cls._premul_arr(im_a)
        B = cls._premul_arr(im_b)
        M = A * (1.0 - t) + B * t
        a = _np.clip(M[:, :, 3:4], 0.0, 255.0)
        out = _np.zeros_like(M)
        out[:, :, :3] = _np.where(a > 0.5, M[:, :, :3] * (255.0 / _np.maximum(a, 1.0)), 0.0)
        out[:, :, 3:4] = a
        return _Img.fromarray(_np.clip(_np.rint(out), 0, 255).astype(_np.uint8), 'RGBA')

    def _place_on_full_layer(self, im, v, cx):
        adx, ady = v['anchor_d']
        x = int(round(cx - adx))
        y = int(round(self.anchor_y_layer - ady))
        x = max(-20, min(self.layer_w - im.width + 20, x))
        y = max(0, min(self.layer_h - im.height, y))
        canvas = Image.new('RGBA', (self.layer_w, self.layer_h), (0, 0, 0, 0))
        canvas.alpha_composite(im, (x, y))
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
            im_hi = self._turn_angle_blended_image(k + 1, wb)
            im_c = self._alpha_crossfade(im_lo, im_hi, w) if w > 0.001 else im_lo
        return self._place_on_full_layer(im_c, v, cx)

    def _run_canvas_for(self, az_key, anim_frame, mirror_flag, cx_use):
        _skey, v = self.run_sets[az_key]
        nfr = v['meta']['anims']['run']['frames']
        idx = min(anim_frame % max(1, nfr), nfr - 1)
        im = self._image(_skey, v, 'run', idx, bool(mirror_flag))
        adx, ady = v['anchor_d']
        x = max(-20, min(self.layer_w - im.width + 20, int(round(cx_use - adx))))
        y = max(0, min(self.layer_h - im.height, int(round(self.anchor_y_layer - ady))))
        c = Image.new('RGBA', (self.layer_w, self.layer_h), (0, 0, 0, 0))
        c.alpha_composite(im, (x, y))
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
        self._ensure_stand_state()
        now = time.time()
        dt = max(0.0, min(0.2, now - getattr(self, '_last_draw_t', now)))
        self._last_draw_t = now

        # 奔跑朝向平滑限速追赶（240°/s 上限，不再 650°/s 瞬甩）
        h_diff = self._heading_target - self._heading_az
        step_max = 240.0 * dt
        self._heading_az += max(-step_max, min(step_max, h_diff))

        anim_frame = self._frame_index(now)
        if self._anim == 'run' and self.run_sets:
            run_canvas, best_az = self._run_layer_at_heading(self._heading_az, self._run_mirror_target, anim_frame, cx)
            layer.alpha_composite(run_canvas, (0, 0))
            self._last_stand_out = None
            self._fading_from = None
            _sk, vb = self.run_sets[best_az]
            yb = int(round(self.anchor_y_layer - vb['anchor_d'][1]))
            return dict(
                anim='run', frame=anim_frame, facing='front', turning=False, azimuth=round(self._heading_az, 1),
                anchor=(cx, self.anchor_y_layer), top=yb + vb['top'], bottom=yb + vb['bottom'],
                plate=(-99999, -99999), powerSpotLayer=None, foreheadQuadLayer=None, foreheadVis=False,
                rect=(int(cx - 44), int(yb + vb['top']), int(cx + 44), int(yb + vb['bottom'])),
                frame_rect=(0, 0, self.layer_w, self.layer_h),
            )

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
        im_main = self._image('front', v_front, anim_name, idx_main, False)
        canvas_main, anc_main = self._place_on_full_layer(im_main, v_front, cx)

        turn_w = 0.0
        canvas_turn = None
        if self.turn is not None and self.turn.get('az') and len(self.turn['az']) >= 2:
            dev = abs(self._stand_az - 10.0)
            turn_w = max(0.0, min(1.0, dev / 3.5))
            if turn_w > 0.001:
                # 转身旋转过程中只用单一基准姿态在相邻 3° 角度间插值（最多叠 2 张图，不发虚）；
                # 停稳在目标侧向时再加入双相位呼吸，保持灵动。
                wb = (0.5 - 0.5 * math.cos(2.0 * math.pi * (now * 0.26))) if self._turning is None else 0.0
                canvas_turn, _ = self._turntable_layer_at_az(self._stand_az, wb, cx)

        out_canvas = self._alpha_crossfade(canvas_main, canvas_turn, turn_w) if (canvas_turn is not None and turn_w > 0.001) else canvas_main

        anim_key = (anim_name, self._gen)
        prev_key = self._last_stand_anim_key
        prev_out = self._last_stand_out
        if turn_w < 0.05 and prev_key is not None and prev_key != anim_key and prev_out is not None:
            self._fading_from = prev_out
            self._fading_t0 = now
        if turn_w >= 0.05:
            self._fading_from = None
        ff = self._fading_from
        if ff is not None:
            fa = (now - self._fading_t0) / 0.18
            if fa >= 1.0:
                self._fading_from = None
            else:
                out_canvas = self._alpha_crossfade(ff, out_canvas, max(0.0, min(1.0, fa)))
        self._last_stand_anim_key = anim_key
        self._last_stand_out = out_canvas

        layer.alpha_composite(out_canvas, (0, 0))
        adx, ady = v_front['anchor_d']
        x_main = int(round(cx - adx))
        y_main = int(round(self.anchor_y_layer - ady))

        power_layer = None
        quad_layer = None
        quad_vis = False
        if turn_w <= 0.02:
            fp_list = (v_front['meta'].get('frame_points') or {}).get(anim_name) or []
            fp_cur = fp_list[idx_main] if 0 <= idx_main < len(fp_list) else None
            if fp_cur:
                power_layer = self._frame_pt_to_layer(v_front, x_main, y_main, False, fp_cur.get('powerSpotPx'))
                q_raw = fp_cur.get('foreheadQuad')
                if q_raw and fp_cur.get('foreheadVis'):
                    quad_layer = [self._frame_pt_to_layer(v_front, x_main, y_main, False, q) for q in q_raw]
                    quad_vis = True

        return dict(
            anim=self._anim, frame=idx_main, facing=self._facing, turning=turn_w > 0.02, azimuth=round(self._stand_az, 1),
            anchor=anc_main,
            top=y_main + v_front['top'], bottom=y_main + v_front['bottom'],
            plate=power_layer if power_layer is not None else (-99999, -99999),
            powerSpotLayer=power_layer,
            foreheadQuadLayer=quad_layer, foreheadVis=quad_vis,
            rect=(x_main + v_front['left'], y_main + v_front['top'], x_main + v_front['right'], y_main + v_front['bottom']),
            frame_rect=(x_main, y_main, x_main + v_front['fw'], y_main + v_front['fh']),
        )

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

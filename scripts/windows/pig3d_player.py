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
        if not hasattr(self, '_last_turn_az_idx'):
            self._last_turn_az_idx = None
        if not hasattr(self, '_last_run_az'):
            self._last_run_az = None
        if not hasattr(self, '_run_mirror_hold'):
            self._run_mirror_hold = bool(self._run_mirror_target)
            self._mir_change_since = None
        # Clear any legacy recursive IIR cache so crossfades can never happen
        if hasattr(self, '_prev_drawn_layer'):
            self._prev_drawn_layer = None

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
    STEP_PHASES_PER_SEC = 8.0   # 8 step phases/sec -> 2 brisk walk cycles/sec while turning

    def set_facing(self, facing):
        """幂等转身目标：重复设置同一目标不重置计时。朝向平滑逼近由 _current_stand_az 计算，
        画面侧只播放真实单帧转身迈步序列（不做像素混合，绝无重影）。"""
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
            self._turning = None
            return
        cur = self._current_stand_az(now)
        if abs(target - cur) < 0.3:
            self._stand_az = target
            self._az = target
            self._turning = None
            return
        # Gentle smoothstep turn over ~0.55~0.85s while legs step in place
        self._turning = dict(frm=cur, to=target, t0=now,
                             dur=max(0.55, abs(target - cur) / self.TURN_SPEED))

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
        """工具保留（draw 主链路不再调用任何跨帧像素混合，杜绝重影）。"""
        if t <= 0.0005:
            return im_a
        if t >= 0.9995:
            return im_b
        return Image.blend(im_a, im_b, float(t))

    def _place_single_frame(self, im, v, cx):
        """把唯一一张真实渲染帧放到透明图层上（单一来源、零混合）。"""
        adx, ady = v['anchor_d']
        x = int(round(cx - adx))
        y = int(round(self.anchor_y_layer - ady))
        x = max(-20, min(self.layer_w - im.width + 20, x))
        y = max(0, min(self.layer_h - im.height, y))
        layer = Image.new('RGBA', (self.layer_w, self.layer_h), (0, 0, 0, 0))
        layer.alpha_composite(im, (x, y))
        return layer, (x + adx, y + ady)

    def _projection_on_layer(self, v, anchor, fp, mirror=False):
        if not fp:
            return None
        x, y = (round(a - b) for a, b in zip(anchor, v['anchor_d']))

        def place(p):
            return self._frame_pt_to_layer(v, x, y, mirror, p)

        quad = [place(q) for q in (fp.get('foreheadQuad') or [])] if fp.get('foreheadVis') else []
        if mirror and quad:
            quad = [quad[i] for i in (1, 0, 3, 2)]
        return dict(powerSpotPx=place(fp.get('powerSpotPx')), foreheadQuad=quad, foreheadVis=bool(quad))

    def _turn_pose_names(self):
        anims = (self.turn['meta'].get('anims') or {}) if self.turn else {}
        names = [n for n in ('pose0', 'pose1', 'pose2', 'pose3') if n in anims]
        return names or ['pose0']

    def _nearest_turn_index(self, stand_az):
        v = self.turn
        az_list = v['az']
        n = len(az_list)
        if n == 1:
            return 0
        # Hysteresis 0.7° so boundary never flip-flops between two adjacent angle frames
        cur = self._last_turn_az_idx if (self._last_turn_az_idx is not None and 0 <= self._last_turn_az_idx < n) else None
        best = min(range(n), key=lambda j: abs(az_list[j] - stand_az))
        if cur is not None and abs(az_list[cur] - stand_az) <= abs(az_list[best] - stand_az) + 0.7:
            return cur
        self._last_turn_az_idx = best
        return best

    def _single_run_frame(self, best_az, anim_frame, mirror_bool, cx_use):
        skey, v = self.run_sets[best_az]
        nfr = v['meta']['anims']['run']['frames']
        idx = min(anim_frame % max(1, nfr), nfr - 1)
        im = self._image(skey, v, 'run', idx, bool(mirror_bool))
        layer, anc = self._place_single_frame(im, v, cx_use)
        return layer, anc

    # ---------- 绘制 ----------
    def draw(self, layer, cx):
        """零重影单帧绘制：屏幕上每一帧严格来自唯一一张 Cycles 渲染原图，绝不混合多张姿态/角度图。"""
        self._ensure_stand_state()
        now = time.time()
        dt = max(0.001, min(0.2, now - getattr(self, '_last_draw_t', now)))
        self._last_draw_t = now
        self._prev_drawn_layer = None

        # 奔跑朝向平滑限速追赶（120°/s，不再瞬间甩头）
        h_diff = self._heading_target - self._heading_az
        step_max = 120.0 * dt
        self._heading_az += max(-step_max, min(step_max, h_diff))

        # 镜像方向去抖 + 延迟切换（0.14s 内保持不翻转，直接整帧换用对应方向渲染帧，不叠图）
        target_mir = bool(self._run_mirror_target)
        if target_mir != self._run_mirror_hold:
            if self._mir_change_since is None:
                self._mir_change_since = now
            elif now - self._mir_change_since >= 0.14:
                self._run_mirror_hold = target_mir
                self._mir_change_since = None
        else:
            self._mir_change_since = None

        anim_frame = self._frame_index(now)

        if self._anim == 'run' and self.run_sets:
            keys = sorted(self.run_sets.keys())
            # 机位选择带 4° 迟滞：跨过边界才切换机位（切到同一 gait 相位的另一机位原图，不叠图）
            nearest_k = min(keys, key=lambda k: abs(k - self._heading_az))
            cur_k = self._last_run_az if self._last_run_az in keys else nearest_k
            if abs(nearest_k - self._heading_az) + 4.0 < abs(cur_k - self._heading_az):
                cur_k = nearest_k
                self._last_run_az = cur_k
            best_az = cur_k
            target_layer, anc = self._single_run_frame(best_az, anim_frame, self._run_mirror_hold, cx)
            layer.alpha_composite(target_layer, (0, 0))
            _sk, vb = self.run_sets[best_az]
            yb = int(round(self.anchor_y_layer - vb['anchor_d'][1]))
            top_y, bot_y = int(yb + vb['top']), int(yb + vb['bottom'])
            return dict(
                anim='run', frame=anim_frame, facing='front', turning=False, azimuth=round(self._heading_az, 1),
                anchor=anc, top=top_y, bottom=bot_y,
                plate=(-99999, -99999), powerSpotLayer=None, foreheadQuadLayer=None, foreheadVis=False,
                rect=(int(cx - 50), top_y, int(cx + 50), bot_y),
                frame_rect=(0, 0, self.layer_w, self.layer_h),
            )

        # 站立/非奔跑：只在安静待机 idle 时执行位置朝向转身；工作/睡觉/开心等动作期间专注播真实动作，不乱转头
        self._stand_az = self._current_stand_az(now)
        turning_now = False
        if self._turning is not None:
            tr = self._turning
            u = (now - tr['t0']) / max(tr['dur'], 1e-3)
            if u >= 1.0:
                self._turning = None
                self._stand_az = tr['to']
            else:
                turning_now = True

        v_front = self.sets['front']
        anim_name = self._anim if self._anim in (v_front['meta'].get('anims') or {}) else 'idle'
        n_main = v_front['meta']['anims'][anim_name]['frames']
        idx_main = min(anim_frame, max(0, n_main - 1))
        dev = abs(self._stand_az - 10.0)

        use_turntable = (
            self.turn is not None and len(self.turn.get('az') or []) >= 1 and
            anim_name == 'idle' and (turning_now or dev > 0.8)
        )

        if use_turntable:
            vt = self.turn
            idx_az = self._nearest_turn_index(self._stand_az)
            poses = self._turn_pose_names()
            if turning_now:
                # 转身过程中按步态节奏依次播放迈步相位（直接整帧切换，不混图）-> 腿在迈步、身体在转
                step_idx = int(now * self.STEP_PHASES_PER_SEC) % len(poses)
            else:
                # 停稳在侧面时展示站立接触相（四蹄落地的自然站姿），干净清晰
                step_idx = 0
            pose_name = poses[step_idx]
            n_turn_frames = vt['meta']['anims'][pose_name]['frames']
            idx_file = min(idx_az, max(0, n_turn_frames - 1))
            im = self._image('turn', vt, pose_name, idx_file, False)
            target_layer, anc = self._place_single_frame(im, vt, cx)
            fp_raw = (vt['meta'].get('frame_points') or {}).get(pose_name, [])
            fp_in = fp_raw[idx_file] if idx_file < len(fp_raw) else None
            fp = self._projection_on_layer(vt, anc, fp_in, False) if fp_in else None
            power_out = fp.get('powerSpotPx') if fp else None
            quad_out = fp.get('foreheadQuad') if fp else None
            qvis_out = bool(quad_out)
        else:
            im_main = self._image('front', v_front, anim_name, idx_main, False)
            target_layer, anc = self._place_single_frame(im_main, v_front, cx)
            points = (v_front['meta'].get('frame_points') or {}).get(anim_name) or []
            fp = self._projection_on_layer(v_front, anc, points[idx_main], False) if idx_main < len(points) else None
            power_out = fp.get('powerSpotPx') if fp else None
            quad_out = fp.get('foreheadQuad') if fp else None
            qvis_out = bool(quad_out)

        layer.alpha_composite(target_layer, (0, 0))
        y_main = int(round(self.anchor_y_layer - v_front['anchor_d'][1]))
        x_main = int(round(cx - v_front['anchor_d'][0]))
        top_y = int(y_main + v_front['top'])
        bot_y = int(y_main + v_front['bottom'])
        return dict(
            anim=self._anim, frame=anim_frame, facing=self._facing,
            turning=(turning_now and anim_name == 'idle'), azimuth=round(self._stand_az, 1),
            anchor=anc, top=top_y, bottom=bot_y,
            plate=power_out if power_out is not None else (-99999, -99999),
            powerSpotLayer=power_out, foreheadQuadLayer=quad_out, foreheadVis=qvis_out,
            rect=(x_main + v_front['left'], top_y, x_main + v_front['right'], bot_y),
            frame_rect=(0, 0, self.layer_w, self.layer_h),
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

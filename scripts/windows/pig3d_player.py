"""3D 装甲猪序列帧播放器（桌面 Pet 用）

- 帧来源（design/assets/pig3d/frames/）：
  - `<skin>_<ear>/`            正面机位 az=10
  - `<skin>_<ear>_az35/`       四分之三侧身机位 az=35（pig 面向画面左侧）
  - `<skin>_<ear>_turn/`       转向过渡帧：方位角 0..35 每 3° 一帧（idle / walk 两个姿态），负角度用镜像
- 朝向：front(az=10) / left(az=35) / right(az=-35，left 的镜像)
- 换朝向时播放转向过渡帧（真实绕圈旋转），不是硬切也不是简单叠化
- 所有朝向共用同一个缩放比例与同一个身体中心锚点高度，换朝向时小猪大小和位置不跳
- 内存里只存「已缩放的 PNG 字节」，绘制时解码；按帧懒加载，后台线程预热
- 动作切换 / 转向开始与结束都做 0.25s 图层空间淡入淡出
"""
import io
import json
import threading
import time
from collections import OrderedDict
from pathlib import Path

from PIL import Image, ImageOps


class Pig3DPlayer:
    SIDE_SUFFIX = '_az35'
    TURN_SUFFIX = '_turn'
    AZ = {'front': 10.0, 'left': 35.0, 'right': -35.0}
    TURN_SPEED = 150.0   # 转向角速度（度/秒）

    def __init__(self, frames_dir: Path, layer_w: int, layer_h: int, pad: int = 6):
        self.dir = Path(frames_dir)
        self.pad = pad
        self.layer_w, self.layer_h = layer_w, layer_h
        self.sets = {}
        for key, sub in (('front', ''), ('left', self.SIDE_SUFFIX)):
            d = Path(str(self.dir) + sub)
            meta_p = d / 'frames_meta.json'
            if not meta_p.exists():
                if key == 'front':
                    raise FileNotFoundError(str(meta_p))
                continue
            meta = json.loads(meta_p.read_text(encoding='utf-8'))
            x0, y0, x1, y1 = meta['union_bbox']
            self.sets[key] = dict(dir=d, meta=meta, crop=(x0, y0, x1, y1), bw=x1 - x0, bh=y1 - y0)

        # 转向过渡帧（可选；没有就退化成淡入淡出）
        self.turn = None
        tdir = Path(str(self.dir) + self.TURN_SUFFIX)
        if (tdir / 'frames_meta.json').exists() and (tdir / 'meta.json').exists():
            tmeta = json.loads((tdir / 'frames_meta.json').read_text(encoding='utf-8'))
            traw = json.loads((tdir / 'meta.json').read_text(encoding='utf-8'))
            x0, y0, x1, y1 = tmeta['union_bbox']
            self.turn = dict(dir=tdir, meta=tmeta, crop=(x0, y0, x1, y1), bw=x1 - x0, bh=y1 - y0,
                             az=[float(a) for a in (traw.get('az') or [])])

        all_sets = dict(self.sets)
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
            # 帧不完整就直接报错，让桌面端回退到 2D Rig（避免运行中缺帧崩溃）
            for anim, info in v['meta']['anims'].items():
                for i in range(info['frames']):
                    if not (v['dir'] / anim / f'{i:03d}.png').exists():
                        raise FileNotFoundError(f'{v["dir"].name}/{anim}/{i:03d}.png')

        self.anims = self.sets['front']['meta']['anims']
        self.anchor_y_layer = pad + self.sets['front']['anchor_d'][1]

        self._store = {}               # (setkey, anim) -> [png bytes | None]
        self._decoded = OrderedDict()  # (setkey, anim, i, mirror) -> PIL.Image
        self._lock = threading.Lock()
        self._facing = 'front'
        self._az = self.AZ['front']    # 当前方位角（度，负数 = 镜像）
        self._turning = None           # dict(frm, to, t0, dur)
        self._anim = 'idle'
        self._loop = True
        self._plays = 0                # 0 = 无限循环；>0 = 播完指定次数后落到 fallback
        self._fallback = 'idle'
        self._speed = 1.0
        self._t0 = time.time()
        self._finished = False
        self.fade = 0.25               # 淡入淡出时长（秒）
        self._gen = 0
        self._drawn_key = None
        self._last_img = None
        self._last_pos = (0, 0)
        self._prev_img = None
        self._prev_pos = (0, 0)
        self._fade_t0 = 0.0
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
        order = [a for a in ('idle', 'listen', 'think', 'sleep', 'lie', 'happy', 'roll', 'wake', 'error', 'walk') if a in self.anims]
        order += [a for a in self.anims if a not in order]
        jobs = [(k, v, a) for k, v in self.sets.items() for a in order]
        if self.turn:
            jobs += [('turn', self.turn, a) for a in self.turn['meta']['anims']]
        for skey, v, anim in jobs:
            for i in range(v['meta']['anims'][anim]['frames']):
                with self._lock:
                    fr = self._store.get((skey, anim))
                    if fr is not None and fr[i] is not None:
                        continue
                try:
                    self._png(skey, v, anim, i)
                except Exception:
                    continue
                time.sleep(0.003)   # 让出 GIL，避免预热期间窗口消息循环被饿住

    def _png(self, skey, v, anim, i):
        """取某帧缩放后的 PNG 字节；缺失时只编码这一帧（不要整段动作同步编码，否则切换动作会卡几秒）。"""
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
            while len(self._decoded) > 24:
                self._decoded.popitem(last=False)
        return im

    # ---------- 播放控制 ----------
    def set_anim(self, anim, loop=True, plays=0, fallback='idle', restart=False, speed=1.0):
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
            self._gen += 1          # 代数变化 = 需要淡入淡出的不连续点（同一动作被重启也会平滑过渡）

    def _current_az(self, now=None):
        """当前方位角（把正在进行的转向算进去）—— 不画帧时 _az 不会更新，判断朝向时必须用这个。"""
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
        if facing == 'right':
            # right = left 套帧的镜像；sets 里只有 front / left 两个键，不能用 `in self.sets` 判断
            if 'left' not in self.sets:
                facing = 'front'
        elif facing not in self.sets:
            facing = 'front'
        self._facing = facing
        target = self.AZ[facing]
        if self.turn is None:
            self._az = target          # 没有转向帧时直接切（靠淡入淡出过渡）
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
        info = self.anims[self._anim]
        n = info['frames']
        i = int(max(0.0, now - self._t0) * info['fps'] * self._speed)
        if self._loop:
            return i % n
        if self._plays > 0 and i >= n * self._plays:
            self._finished = True
            self._anim = self._fallback
            self._loop = True
            self._plays = 0
            self._speed = 1.0
            self._t0 = now
            return self._frame_index(now)
        return min(i, n - 1)

    def _resolve(self):
        f = self._facing
        skey = 'left' if f == 'right' else f
        return f, skey, self.sets[skey], (f == 'right')

    # ---------- 绘制 ----------
    def draw(self, layer, cx):
        """把当前帧贴进 layer（身体中心水平对齐 cx、垂直对齐固定锚点高度）。返回几何信息。"""
        now = time.time()
        turning = self._turning is not None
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
        if turning:
            v = self.turn
            az_list = v['az']
            step = (az_list[1] - az_list[0]) if len(az_list) > 1 else 1.0
            idx = int(round((abs(self._az) - az_list[0]) / step)) if az_list else 0
            idx = max(0, min(len(az_list) - 1, idx))
            pose = 'walk' if self._anim == 'walk' else 'idle'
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
        x = max(0, min(self.layer_w - v['fw'], x))      # 缩放比例已保证整帧放得进图层，这里只防越界
        y = max(0, min(self.layer_h - v['fh'], y))

        key = (skey, draw_anim, self._gen, turning)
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
                return self._info(v, draw_anim, draw_idx, mirror, x, y, adx, ady, turning, cx)
        layer.alpha_composite(im, (x, y))
        return self._info(v, draw_anim, draw_idx, mirror, x, y, adx, ady, turning, cx)

    def _info(self, v, anim, i, mirror, x, y, adx, ady, turning, cx):
        anchor = (x + adx, y + ady)
        # 电源钮落点始终按「目标朝向」那套帧自己的摆法换算，转向过程中不跟着跳
        tv = self.sets['left' if self._facing == 'right' else self._facing]
        tm = (self._facing == 'right')
        tadx, tady = tv['anchor_d']
        if tm:
            tadx = tv['fw'] - tadx
        tx = max(0, min(self.layer_w - tv['fw'], int(round(cx - tadx))))
        ty = max(0, min(self.layer_h - tv['fh'], int(round(self.anchor_y_layer - tady))))
        pdx, pdy = tv['plate_d'] if tv['plate_d'] else (tadx, tady)
        if tm:
            pdx = tv['fw'] - pdx
        left, right = (v['right'], v['left']) if mirror else (v['left'], v['right'])
        return dict(
            anim=self._anim, frame=i, facing=self._facing, turning=turning, azimuth=round(self._az, 1),
            anchor=anchor,
            top=y + v['top'], bottom=y + v['bottom'],
            plate=(tx + pdx, ty + pdy),
            rect=(x + left, y + v['top'], x + right, y + v['bottom']),
            frame_rect=(x, y, x + v['fw'], y + v['fh']),
        )

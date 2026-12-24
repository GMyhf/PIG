#!/usr/bin/env python3
"""
PIG 任务机器人分层 Rig 渲染器（AI 全新底件 + 代码矢量表情/腮红/核心/光环 + AI 5 手变体 + 弹性耳尾）。
被本地样张预览脚本与桌面运行时 desktop-pet-minimal.py 共同复用。
"""
import json
import math
import random
import time
from pathlib import Path
from PIL import Image, ImageDraw
import sys

sys.path.insert(0, str(Path(__file__).parent / 'windows'))
from pigbot_face import draw_face_on_head, draw_chest_core, draw_halo

PARTS_DIR = Path(r'D:\Work\PIG\design\assets\pigbot-v2\cut')


def smooth_lerp(cur, target, rate):
    return cur + (target - cur) * min(1.0, max(0.0, rate))


class PigBotRig:
    """圆润 Q 版任务机器人分层骨骼： torso+chest_core, head(face_screen+eyes+blush+snout+ears+halo), arms+hands, feet, tail(弹簧)"""

    # Logical design dimensions (in normalized logical units before user scale `us`)
    # Proportions matching user's reference pigbot: big round helmet head, compact egg body, short round arms & small pink-soled feet, big pig ears & curly tail
    HEAD_W = 128.0          # head shell width
    TORSO_W = 92.0          # body egg width
    EAR_W = 56.0            # big pig ear width (reference big triangle ears)

    @staticmethod
    def _upright_ear(ear_im: Image.Image) -> Image.Image:
        import numpy as np
        a = np.array(ear_im.getchannel('A'))
        ys, xs = np.where(a > 60)
        pts = np.stack([xs.astype(np.float64), ys.astype(np.float64)], axis=1)
        mean = pts.mean(axis=0)
        cov = np.cov((pts - mean).T)
        vals, vecs = np.linalg.eigh(cov)
        v = vecs[:, int(np.argmax(vals))]
        # Make axis point UP (negative y): ear tip is far end from base -> principal axis points along length; choose direction toward smaller mean? 
        # Check which end is narrower (tip vs flat base): compare width of top vs bottom slices
        angle = math.degrees(math.atan2(v[1], v[0]))
        # Rotate so v aligns with -y (angle = -90 deg): PIL rotate(angle_pil) rotates CCW visually
        # Vector (cos a, sin a) rotated by PIL CCW angle `r` goes to angle (a - r); target angle -90 => r = a - (-90) = a + 90
        r1 = angle + 90.0
        cand1 = ear_im.rotate(r1, resample=Image.Resampling.BICUBIC, expand=True)
        cand2 = ear_im.rotate(r1 + 180.0, resample=Image.Resampling.BICUBIC, expand=True)
        # Choose candidate whose top quarter has fewer alpha pixels (pointy tip at top, wider flat base at bottom)
        def top_ratio(im):
            aa = np.array(im.getchannel('A'))
            H, W = aa.shape
            top_mass = aa[:int(H*0.28)].sum()
            bot_mass = aa[int(H*0.72):].sum() + 1e-6
            return top_mass / bot_mass
        best = cand1 if top_ratio(cand1) < top_ratio(cand2) else cand2
        # Make triangle slightly angled outward-friendly: keep upright; mirror so tip leans slightly right like reference left ear
        return best.crop(best.getchannel('A').getbbox())
    ARM_H = 42.0            # short arm height
    FOOT_W = 30.0           # small boot foot width
    TAIL_W = 30.0           # curly tail width

    def __init__(self, parts_dir: Path = PARTS_DIR, us: float = 1.0):
        self.us = us  # physical px per logical unit
        self.meta = json.loads((parts_dir.parent / 'meta.json').read_text(encoding='utf-8'))
        self.ear_base = Image.open(parts_dir / 'ear.png').convert('RGBA')
        self.torso_base = Image.open(parts_dir / 'torso.png').convert('RGBA')
        self.head_shell_base = Image.open(parts_dir / 'head_shell.png').convert('RGBA')
        self.tail_base = Image.open(parts_dir / 'tail.png').convert('RGBA')
        self.arm_base = Image.open(parts_dir / 'arm.png').convert('RGBA')
        self.foot_base = Image.open(parts_dir / 'foot.png').convert('RGBA')
        self.hands_base = {
            k: Image.open(parts_dir / f'hand_{k}.png').convert('RGBA')
            for k in ('relax', 'open', 'grip', 'point', 'heart')
        }
        # Pre-scale bases to logical pixels * us
        # Normalize ear orientation via alpha PCA so the long ear axis points straight UP (-y) and base sits at bottom!
        ear_upright = self._upright_ear(self.ear_base)
        ear_upright_scaled = self._scaled_w(ear_upright, self.EAR_W)
        self.imgs = {
            'torso': self._scaled_w(self.torso_base, self.TORSO_W),
            'ear_l': ear_upright_scaled,
            'ear_r': ear_upright_scaled.transpose(Image.Transpose.FLIP_LEFT_RIGHT),
            'tail': self._scaled_w(self.tail_base, self.TAIL_W),
            'arm': self._scaled_h(self.arm_base, self.ARM_H),
            'foot_l': self._scaled_w(self.foot_base, self.FOOT_W),
            'foot_r': self._scaled_w(self.foot_base.transpose(Image.Transpose.FLIP_LEFT_RIGHT), self.FOOT_W),
        }
        # Hand variants scaled to uniform small hand height
        self.hand_imgs = {k: self._scaled_h(im, 20.0) for k, im in self.hands_base.items()}
        # Left vs right hand orientation: flip left-side hand variants horizontally? Pointing hand 'point' has finger pointing up-left originally:
        # Mirror right-side variants only when needed; keep relax/open/grip/heart mostly symmetric (heart/open slightly asymmetric mirrored for natural inward thumb!)
        self.hand_imgs['left_open'] = self.hand_imgs['open']
        self.hand_imgs['right_open'] = self.hand_imgs['open'].transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        self.hand_imgs['left_point'] = self.hand_imgs['point'].transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        self.hand_imgs['right_point'] = self.hand_imgs['point']
        self.hand_imgs['left_grip'] = self.hand_imgs['grip']
        self.hand_imgs['right_grip'] = self.hand_imgs['grip'].transpose(Image.Transpose.FLIP_LEFT_RIGHT)

        # Head shell scaled to HEAD_W
        self.head_shell_scaled = self._scaled_w(self.head_shell_base, self.HEAD_W)
        hw, hh = self.head_shell_scaled.size
        ratio = hw / self.meta['headSize'][0]
        self.head_face_meta = {
            'headSize': [hw, hh],
            'eyeL': (self.meta['eyeL'][0] * ratio, self.meta['eyeL'][1] * ratio),
            'eyeR': (self.meta['eyeR'][0] * ratio, self.meta['eyeR'][1] * ratio),
            'blushL': (self.meta['blushL'][0] * ratio, self.meta['blushL'][1] * ratio),
            'blushR': (self.meta['blushR'][0] * ratio, self.meta['blushR'][1] * ratio),
            'eyeSize': self.meta['eyeSize'] * ratio,
        }

        # Physics & animation states
        self.tail_ang = 0.0
        self.tail_vel = 0.0
        self.ear_ang_l = 0.0
        self.ear_ang_r = 0.0
        self.ear_vel_l = 0.0
        self.ear_vel_r = 0.0
        self.head_ang = 0.0
        self.head_vel = 0.0

        # Auto blink timer (3~6s random interval, 0.18s blink with half-closed mid-frame)
        self.next_blink_t = time.time() + random.uniform(2.0, 4.5)
        self.blink_start = 0.0
        self.ear_twitch_t = 0.0

        self.state = 'idle'
        self.env = {'walk': 0.0, 'exec': 0.0, 'happy': 0.0, 'sleep': 0.0}
        self.last_frame_t = time.time()

    def _scaled_w(self, im, w_logical):
        w = max(4, int(round(w_logical * self.us)))
        h = max(2, int(round(im.height * w / im.width)))
        return im.resize((w, h), Image.Resampling.LANCZOS)

    def _scaled_h(self, im, h_logical):
        h = max(4, int(round(h_logical * self.us)))
        w = max(2, int(round(im.width * h / im.height)))
        return im.resize((w, h), Image.Resampling.LANCZOS)

    def trigger_ear_twitch(self, strength=1.0):
        self.ear_vel_l += 160.0 * strength
        self.ear_vel_r -= 120.0 * strength

    def update(self, state: str, dt: float):
        self.state = state
        tmap = {
            'walk': 1.0 if state in ('thinking_walk',) else 0.0,
            'exec': 1.0 if state in ('exec', 'thinking', 'scan') else 0.0,
            'happy': 1.0 if state == 'happy' else 0.0,
            'sleep': 1.0 if state in ('sleep', 'lounge') else 0.0,
        }
        rate = min(1.0, dt * 5.5)
        for k in self.env:
            self.env[k] += (tmap[k] - self.env[k]) * rate

        # Auto blink (idle & non-sleeping states)
        now = time.time()
        if now >= self.next_blink_t and self.blink_start == 0 and self.env['sleep'] < 0.3:
            self.blink_start = now
            self.next_blink_t = now + random.uniform(3.0, 6.0)

        # Spring physics for tail (2~3Hz damped spring with follow lag!)
        # Drive depends on state:
        e = self.env
        tail_drive = (
            (16.0 * math.sin(now * 2.8)) * max(0.0, 1 - e['happy'] - e['sleep'] - e['exec']) +
            (42.0 * math.sin(now * 14.0)) * e['happy'] +
            (-8.0 + 10.0 * math.sin(now * 2.0)) * e['sleep']
        )
        # Tail spring integrator (stiffness k, damping c)
        k_t, c_t = 95.0, 7.5
        acc_t = -k_t * (self.tail_ang - tail_drive) - c_t * self.tail_vel
        self.tail_vel += acc_t * dt
        self.tail_ang += self.tail_vel * dt
        self.tail_ang = max(-55.0, min(55.0, self.tail_ang))

        # Ear spring elasticity (target ear droop/perk from state + elastic spring overshoot!)
        ear_target = (
            (2.0 * math.sin(now * 1.8)) * max(0.0, 1 - e['happy'] - e['sleep'] - e['exec']) +
            (-14.0 + 4.0 * math.sin(now * 9.0)) * e['happy'] +   # 开心耳微后仰
            (-8.0 * e['exec']) +                                 # 执行微立专注
            (26.0) * e['sleep']                                  # 低电/休息耳下垂
        )
        k_e, c_e = 120.0, 9.0
        # Left/right slightly asymmetric natural motion (occasional single ear twitch)
        twitch_l = 14.0 * math.sin(now * 18.0) * math.exp(-max(0, (now - self.ear_twitch_t) * 5)) if self.ear_twitch_t > 0 else 0.0
        target_l = ear_target + twitch_l
        target_r = ear_target - twitch_l * 0.5
        self.ear_vel_l += (-k_e * (self.ear_ang_l - target_l) - c_e * self.ear_vel_l) * dt
        self.ear_vel_r += (-k_e * (self.ear_ang_r - target_r) - c_e * self.ear_vel_r) * dt
        self.ear_ang_l += self.ear_vel_l * dt
        self.ear_ang_r += self.ear_vel_r * dt
        if now - self.ear_twitch_t > 4.5:
            self.ear_twitch_t = 0.0

        # Head spring tilt (-25° ~ 25° pivot at bottom of visor)
        head_target = (
            (2.2 * math.sin(now * 1.2)) * max(0.0, 1 - e['happy'] - e['sleep']) +
            (8.0) * e['exec'] +          # 执行头微低 8° (CCW positive: head tilt down slightly -> positive 8° tilts left? PIL rotate positive CCW tilts head left; small 6° reads as engaged tilt)
            (-5.0 * math.sin(now * 5.0)) * e['happy'] +
            (13.0 + 2.0 * math.sin(now * 1.2)) * e['sleep']  # 睡眠头低垂
        )
        self.head_vel += (-85.0 * (self.head_ang - head_target) - 8.5 * self.head_vel) * dt
        self.head_ang += self.head_vel * dt
        self.head_ang = max(-24.0, min(24.0, self.head_ang))

    def _current_eye_style(self):
        st = self.state
        now = time.time()
        # Blink overrides non-special eye styles
        if self.blink_start > 0:
            bt = now - self.blink_start
            if bt < 0.16:
                # 弯月 -> 半闭/闭 -> 弯月 3段补帧
                if bt < 0.05:
                    return 'blink'
                elif bt < 0.10:
                    return 'blink'
                else:
                    return 'half'
            else:
                self.blink_start = 0.0

        if st in ('exec', 'thinking'):
            # 专注 / 加载 交替呈现“正常干活”的节奏
            phase = int((now * 0.7) % 2)
            return 'focus' if phase == 0 else 'loading'
        if st in ('scan',):
            return 'scan'
        if st == 'happy':
            return 'star' if int(now * 2) % 2 == 0 else 'happy'
        if st in ('error', 'fail'):
            return 'error'
        if st in ('sleep', 'lounge'):
            return 'sad'
        if st == 'love':
            return 'heart'
        return 'happy'

    def draw(self, canvas: Image.Image, cx: float, cy: float):
        """
        在画布上以 (cx, cy) = torso 身体中心绘制完整分层机器人。
        坐标为像素（内部按 self.us 缩放逻辑尺寸）。
        """
        us = self.us
        e = self.env
        t = time.time()
        lw, lex, lh, ls = e['walk'], e['exec'], e['happy'], e['sleep']
        idle_amp = max(0.0, 1 - lw - lex - lh - ls)

        # Body squash & stretch + bob + jump
        sy = (1.0 + 0.025 * math.sin(t * 2.2) * idle_amp
              + 0.02 * math.sin(t * 10.0) * lw
              - 0.05 * ls
              + 0.06 * abs(math.sin(t * 7.5)) * lh)
        sx = 1.0 + (1.0 - sy) * 0.55  # volume preserve
        bob_y = (-2.5 * math.sin(t * 2.2) * idle_amp
                 - 3.0 * abs(math.sin(t * 10.0)) * lw
                 - 14.0 * abs(math.sin(t * 7.5)) * lh
                 + 3.0 * ls) * us
        lean = 2.0 * math.sin(t * 1.4) * idle_amp - 4.0 * lex

        t_im = self.imgs['torso']
        tw = max(4, int(t_im.width * sx))
        th = max(4, int(t_im.height * sy))
        torso_scaled = t_im.resize((tw, th), Image.Resampling.BICUBIC)

        # ---------------- Draw layers onto separate groups for rotation where needed ----------------
        # Group 1: legs/feet (short pink-soled feet directly under body edge — short Q feet, NOT long shins!)
        foot_l_im, foot_r_im = self.imgs['foot_l'], self.imgs['foot_r']
        # Feet alternate small lift in walk/exec
        lift_l = max(0.0, math.sin(t * 10.0)) * 5.0 * us * lw
        lift_r = max(0.0, -math.sin(t * 10.0)) * 5.0 * us * lw
        fx_l = cx - t_im.width * 0.27 * sx
        fx_r = cx + t_im.width * 0.27 * sx
        fy_base = cy + bob_y + th * 0.44
        # feet slightly rotated outward
        fl = foot_l_im.rotate(5.0, resample=Image.Resampling.BICUBIC, expand=True)
        fr = foot_r_im.rotate(-5.0, resample=Image.Resampling.BICUBIC, expand=True)
        canvas.alpha_composite(fl, (int(fx_l - fl.width * 0.55), int(fy_base - fl.height * 0.72 - lift_l)))
        canvas.alpha_composite(fr, (int(fx_r - fr.width * 0.45), int(fy_base - fr.height * 0.72 - lift_r)))

        # Group 2: tail behind torso right side (spring angle!)
        tail_im = self.imgs['tail']
        # Tail root at tail image left-middle; pivot ~ (0.18w, 0.5h)
        tlpx, tlpy = tail_im.width * 0.18, tail_im.height * 0.52
        t_rot = tail_im.rotate(self.tail_ang, resample=Image.Resampling.BICUBIC, center=(tlpx, tlpy))
        tail_root_x = cx + tw * 0.42
        tail_root_y = cy + bob_y + th * 0.12
        canvas.alpha_composite(t_rot, (int(tail_root_x - tlpx), int(tail_root_y - tlpy)))

        # Group 3: arms (short round arms on sides) + replaceable hand variants at wrist
        # Arm angles from state (natural side hang, wave/exec reach)
        sh_l_deg = -12.0 + 3.0 * math.sin(t * 2.2) * idle_amp + (-18.0 * math.sin(t * 10.0)) * lw + (-32.0) * lh + (8.0) * lex + (-4.0) * ls
        sh_r_deg = 12.0 - 3.0 * math.sin(t * 2.2) * idle_amp + (18.0 * math.sin(t * 10.0)) * lw + (24.0 * math.sin(t * 9.0)) * lh + (8.0) * lex + (4.0) * ls
        # Note PIL angle sign: negative angle swings left hand outward-left, positive swings inward. For happy raise left outward use negative!

        # Hand variant selection by state:
        hand_kind_l, hand_kind_r = 'relax', 'relax'
        if self.state in ('exec', 'thinking'):
            hand_kind_l, hand_kind_r = 'grip', 'grip'
        elif self.state == 'happy':
            hand_kind_l, hand_kind_r = 'heart', 'open'
        elif self.state in ('listen', 'love'):
            hand_kind_l, hand_kind_r = 'open', 'heart' if self.state == 'love' else 'open'

        arm_img = self.imgs['arm']
        for side in ('l', 'r'):
            ang = sh_l_deg if side == 'l' else sh_r_deg
            piv_lx, piv_ly = arm_img.width * 0.5, arm_img.height * 0.16  # shoulder top ball pivot
            rot_a = arm_img.rotate(ang, resample=Image.Resampling.BICUBIC, center=(piv_lx, piv_ly))
            # Shoulder anchor on body outer sides
            sh_x = cx + (-1 if side == 'l' else 1) * (tw * 0.44)
            sh_y = cy + bob_y - th * 0.18
            ax, ay = int(sh_x - piv_lx), int(sh_y - piv_ly)
            canvas.alpha_composite(rot_a, (ax, ay))

            # Compute wrist position = pivot + rotated vector from shoulder pivot to arm bottom (wrist)
            wrist_local_dy = arm_img.height * 0.84
            wr = math.radians(ang)
            # rotate (0, wrist_local_dy) by PIL angle: (dy*sin, dy*cos)
            wx = sh_x + wrist_local_dy * math.sin(wr)
            wy = sh_y + wrist_local_dy * math.cos(wr)

            # Hand variant image
            hk = hand_kind_l if side == 'l' else hand_kind_r
            if hk == 'open':
                him = self.hand_imgs['left_open'] if side == 'l' else self.hand_imgs['right_open']
            elif hk == 'point':
                him = self.hand_imgs['left_point'] if side == 'l' else self.hand_imgs['right_point']
            elif hk == 'grip':
                him = self.hand_imgs['left_grip'] if side == 'l' else self.hand_imgs['right_grip']
            else:
                him = self.hand_imgs[hk]
            h_ang = ang * 0.55
            hr = him.rotate(h_ang, resample=Image.Resampling.BICUBIC, expand=True)
            # Place hand centered at wrist (slightly overlapping wrist joint by 25%)
            canvas.alpha_composite(hr, (int(wx - hr.width / 2), int(wy - hr.height * 0.32)))

        # Group 4: torso + chest_light on torso layer (squash stretch)
        torso_comp = torso_scaled.copy()
        # Core position: upper-center chest of egg torso
        core_cx = tw * 0.5
        core_cy = th * 0.36
        core_u = tw * 0.13
        chest_mode = 'full'
        if self.state in ('exec', 'thinking'):
            chest_mode = 'flow'
        elif self.state in ('happy',):
            chest_mode = 'ok'
        elif self.state in ('error', 'fail'):
            chest_mode = 'err'
        elif self.state in ('sleep', 'lounge'):
            chest_mode = 'low'
        elif self.state == 'wait':
            chest_mode = 'wait'
        draw_chest_core(torso_comp, core_cx, core_cy, core_u, chest_mode, t)
        # Rotate torso slightly by lean
        t_rot = torso_comp.rotate(lean, resample=Image.Resampling.BICUBIC, expand=True)
        canvas.alpha_composite(t_rot, (int(cx - t_rot.width / 2), int(cy + bob_y - t_rot.height / 2)))

        # Group 5: head_group on its own local canvas so ears + shell + face + halo rotate together cleanly!
        hs = self.head_shell_scaled
        hw, hh = hs.size
        # Ears placed on head-local coords behind shell top
        # Compose head local on padded layer so ears & halo never clip during rotation
        pad = int(70 * us)
        hl_w, hl_h = hw + pad * 2, hh + pad * 2
        hl = Image.new('RGBA', (hl_w, hl_h), (0, 0, 0, 0))
        # Head center inside hl:
        hcx, hcy = hl_w / 2, pad + hh / 2

        # Ears pivot at base: ear images ear_l & ear_r check orientation — anchor at head top sides
        ear_l_im, ear_r_im = self.imgs['ear_l'], self.imgs['ear_r']
        # Ear pivot at bottom-center of ear base (approx (0.48w, 0.88h))
        eplx, eply = ear_l_im.width * 0.50, ear_l_im.height * 0.92
        eprx, epry = ear_r_im.width * 0.50, ear_r_im.height * 0.92
        # Total ear angles: base outward splay + spring angle (note left ear outward splay = negative CCW? Upright triangle pointing up, rotating CCW tilts tip LEFT = outward for left ear! In screen coords PIL rotate(+deg) is CCW -> top point (0,-h) moves LEFT (-h*sin)! So positive angle tilts upright top to the LEFT!)
        # Therefore for left ear tilted outward-left use POSITIVE angle +24; for right ear outward-right use NEGATIVE -24!
        # Note self.ear_ang_l positive tilts left outward (+CCW), right ear outward is negative angle so mirror ear_ang_r sign for symmetric droop/perk!
        ear_base_l = 26.0 + self.ear_ang_l
        ear_base_r = -26.0 - self.ear_ang_r
        el_rot = ear_l_im.rotate(ear_base_l, resample=Image.Resampling.BICUBIC, center=(eplx, eply))
        er_rot = ear_r_im.rotate(ear_base_r, resample=Image.Resampling.BICUBIC, center=(eprx, epry))
        ear_root_y_l = hcy - hh * 0.26
        ear_root_x_l = hcx - hw * 0.29
        ear_root_x_r = hcx + hw * 0.29
        hl.alpha_composite(el_rot, (int(ear_root_x_l - eplx), int(ear_root_y_l - eply)))
        hl.alpha_composite(er_rot, (int(ear_root_x_r - eprx), int(ear_root_y_l - epry)))

        # Head shell + face expression + blush
        eye_style = self._current_eye_style()
        # Blush level 0 / 0.5 / 1 / 1.4
        blush_level = 0.5
        if self.state in ('happy', 'love', 'listen'):
            blush_level = 1.0 if self.state != 'love' else 1.4
        elif self.state in ('sleep', 'lounge', 'error', 'fail'):
            blush_level = 0.0
        face_img = draw_face_on_head(hs, self.head_face_meta, eye_style, blush_level, t)
        hl.alpha_composite(face_img, (int(hcx - hw / 2), int(hcy - hh / 2)))

        # Halo antenna on top of head center (above ear line so never covered)
        halo_mode = 'on'
        if self.state in ('exec', 'thinking', 'scan'):
            halo_mode = 'scan'
        elif self.state in ('error', 'fail'):
            halo_mode = 'alert'
        elif self.state in ('sleep', 'lounge'):
            halo_mode = 'off'
        draw_halo(hl, hcx, hcy - hh * 0.62 - int(14 * us), int(16 * us), halo_mode, t)

        # Neck pivot in hl coords = bottom of visor center (visor lower edge ~ hcy + hh*0.28)
        neck_local = (hcx, hcy + hh * 0.30)
        hl_rot = hl.rotate(self.head_ang, resample=Image.Resampling.BICUBIC, center=neck_local)

        # Place rotated head so neck pivot sits above torso top (small clean neck overlap ~4px logical so head not buried in chest, just resting on body!)
        # Torso top screen pos:
        torso_top_y = cy + bob_y - th * 0.49
        neck_target_x = cx
        neck_target_y = torso_top_y + int(5 * us)  # slight 5*us overlap with rounded top of torso for natural connected neck!
        # Rotated neck_local position inside hl_rot remains at neck_local (rotate around center keeps point fixed)
        paste_x = int(neck_target_x - neck_local[0])
        paste_y = int(neck_target_y - neck_local[1])
        canvas.alpha_composite(hl_rot, (paste_x, paste_y))

        # Return mouth/bubble anchor position (top of halo/ears) for bubble tails
        ear_top_screen_y = neck_target_y - hh * 0.95
        return {'top_y': ear_top_screen_y, 'head_center_y': neck_target_y - hh * 0.55}


if __name__ == '__main__':
    # Render showcase of 8 robot states on clean soft lavender background!
    us = 1.6
    rig = PigBotRig(us=us)
    W, H = int(340 * us), int(400 * us)
    states = [
        ('idle 待机弯月', 'idle'),
        ('exec 专注执行(grip+流水+扫描)', 'exec'),
        ('scan 扫描(halo旋转+扫描眼)', 'scan'),
        ('happy 完成(star+蓝勾+爱心手)', 'happy'),
        ('error 报错(红X眼+红叉+halo警报)', 'error'),
        ('love 爱心喜欢(爱心眼+深腮红)', 'love'),
        ('sleep 低电睡眠(垂眼+红慢闪+垂耳)', 'lounge'),
        ('open 张开手倾听', 'listen'),
    ]
    sheet = Image.new('RGBA', (W * 4, H * 2 + 80), (226, 220, 248, 255))
    sd = ImageDraw.Draw(sheet)
    for i, (label, st) in enumerate(states):
        # Fast settle physics for preview (simulate 0.8s so springs settle naturally into pose!)
        for _ in range(30):
            rig.update(st, 1/30.0)
            time.sleep(0.004)
        c = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        info = rig.draw(c, W / 2, H * 0.52)
        gx, gy = (i % 4) * W, (i // 4) * (H + 40)
        sheet.alpha_composite(c, (gx, gy))
        sd.text((gx + 16, gy + H + 12), label, fill=(30, 20, 60, 255))
    out = Path(r'D:\Work\PIG\design\assets\pigbot-v2\pigbot-8states-preview.png')
    sheet.convert('RGB').save(out)
    print('Saved 8-state pigbot showcase:', out)

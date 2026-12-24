#!/usr/bin/env python3
"""
PIG 极简透明桌面猪（3D 骨骼装甲猪序列帧 + 最简交互）。
- 形象：基于「圆滚滚 3D 小猪」改造的装甲猪 —— 只有四条腿、身体削平切面 + 头顶/背/肩/臀/腿环/胸灯装甲板，
  Blender 骨架（body / 四腿 / 双耳 / 尾巴）绑定后渲染成透明底序列帧，桌面端按状态播放。
- 动作：待机呼吸眨眼、倾听、专注思考、开心蹦跳、打滚（单击）、趴睡（45s 无任务）、伸懒腰醒来、报错、走路（拖动时）。
- 体型小巧，纯逐像素分层窗口，零阴影矩形、零白底，透明处点击穿透。
- 交互：
  * 双击猪 -> 输入胶囊（打开后 600ms 防误触期，之后只能 Enter/Esc/点 × 圆钮或点到离猪很远的地方才关）；
  * 回复/反馈 -> 带三角尖的对话气泡（无“猪伙伴”字样）浮出，展示一段时间后淡出消失；
  * 右键猪 -> 圆环任务圈：换肤 + 后端 Unit/插件动态注册的动作（默认含“语音通话”占位圆，随插件注册自动增加）；
  * 小猪身上电源圆钮 -> 点出“确认退出？ ✓/✕”确认泡，点 ✓ 才关闭；
  * 无任务自动休息（约 45s 无活动进入趴睡飘 z），睡眠时单击敲击猪会播放伸懒腰唤醒动画并冒“醒啦！”气泡；
  * 智能边界避让：默认气泡/输入框在猪上方居中；只有靠近屏幕上边界时转到下方，靠近左边界向右偏、靠近右边界向左偏（三角尖始终指向猪）。
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import math
from math import sin, cos
import random
import subprocess
import threading
import time
import urllib.request
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
from pigbot_rig import PigBotRig
from pig3d_player import Pig3DPlayer
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import PIL.ImageGrab as ImageGrab
import numpy as np
import base64
import io as _io

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
kernel32 = ctypes.windll.kernel32
imm32 = ctypes.windll.imm32

LRESULT = ctypes.c_ssize_t
WPARAM = ctypes.c_size_t
LPARAM = ctypes.c_ssize_t

WS_POPUP = 0x80000000
WS_EX_LAYERED = 0x00080000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
CS_DBLCLKS = 0x0008
GWL_EXSTYLE = -20
SWP_NOSIZE = 0x0001
SWP_NOACTIVATE = 0x0010
SWP_NOMOVE = 0x0002
ULW_ALPHA = 0x02
AC_SRC_OVER = 0x00
AC_SRC_ALPHA = 0x01
DIB_RGB_COLORS = 0
CF_UNICODETEXT = 13
VK_LBUTTON = 0x01

WM_NCHITTEST = 0x0084
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
WM_MOUSEMOVE = 0x0200
WM_CLOSE = 0x0010
WM_DESTROY = 0x0002
WM_COMMAND = 0x0111
WM_TIMER = 0x0113
WM_CHAR = 0x0102
WM_KEYDOWN = 0x0100
WM_IME_STARTCOMPOSITION = 0x010D
WM_IME_ENDCOMPOSITION = 0x010E
WM_IME_COMPOSITION = 0x010F
WM_IME_SETCONTEXT = 0x0281
WM_IME_NOTIFY = 0x0282
WM_NULL = 0x0000
WM_APP_REFRESH = 0x8001
HTCLIENT = 1
HTTRANSPARENT = -1
HWND_TOPMOST = wt.HWND(-1)
HWND_NOTOPMOST = wt.HWND(-2)
GCS_COMPSTR = 0x0008
GCS_RESULTSTR = 0x0800
CFS_RECT = 0x0001
CFS_POINT = 0x0002
CFS_CANDIDATEPOS = 0x0040
ISC_SHOWUI = 0x0001
IMN_OPENCANDIDATE = 0x0104
IMN_CHANGECANDIDATE = 0x0103
VK_RETURN = 0x0D
VK_BACK = 0x08
VK_ESCAPE = 0x1B
VK_CONTROL = 0x11
VK_SHIFT = 0x10
VK_HOME = 0x24
VK_END = 0x23
VK_LEFT = 0x25
VK_UP = 0x26
VK_RIGHT = 0x27
VK_DOWN = 0x28
VK_DELETE = 0x2E
WM_KILLFOCUS = 0x0008
WM_SETFOCUS = 0x0007
SW_HIDE = 0
SW_SHOWNOACTIVATE = 4
WS_EX_TRANSPARENT = 0x00000020
GMEM_MOVEABLE = 0x0002

for name, argtypes, restype in [
    ('CreateWindowExW', [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, wt.HMENU, wt.HINSTANCE, ctypes.c_void_p], wt.HWND),
    ('DefWindowProcW', [wt.HWND, wt.UINT, WPARAM, LPARAM], LRESULT),
    ('GetMessageW', [ctypes.c_void_p, wt.HWND, wt.UINT, wt.UINT], ctypes.c_int),
    ('TranslateMessage', [ctypes.c_void_p], wt.BOOL),
    ('DispatchMessageW', [ctypes.c_void_p], LRESULT),
    ('PostQuitMessage', [ctypes.c_int], None),
    ('PostMessageW', [wt.HWND, wt.UINT, WPARAM, LPARAM], wt.BOOL),
    ('SetWindowPos', [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.UINT], wt.BOOL),
    ('GetWindowRect', [wt.HWND, ctypes.c_void_p], wt.BOOL),
    ('SetTimer', [wt.HWND, ctypes.c_size_t, wt.UINT, ctypes.c_void_p], ctypes.c_size_t),
    ('SetCapture', [wt.HWND], wt.HWND),
    ('ReleaseCapture', [], wt.BOOL),
    ('GetCursorPos', [ctypes.c_void_p], wt.BOOL),
    ('GetKeyState', [ctypes.c_int], ctypes.c_short),
    ('GetAsyncKeyState', [ctypes.c_int], ctypes.c_short),
    ('SetFocus', [wt.HWND], wt.HWND),
    ('SetForegroundWindow', [wt.HWND], wt.BOOL),
    ('DestroyWindow', [wt.HWND], wt.BOOL),
    ('ShowWindow', [wt.HWND, ctypes.c_int], wt.BOOL),
    ('GetDC', [wt.HWND], wt.HDC),
    ('ReleaseDC', [wt.HWND, wt.HDC], ctypes.c_int),
    ('GetSystemMetrics', [ctypes.c_int], ctypes.c_int),
    ('RegisterClassExW', [ctypes.c_void_p], wt.ATOM),
    ('LoadCursorW', [wt.HINSTANCE, ctypes.c_void_p], wt.HANDLE),
    ('OpenClipboard', [wt.HWND], wt.BOOL),
    ('GetClipboardData', [wt.UINT], wt.HANDLE),
    ('CloseClipboard', [], wt.BOOL),
    ('SetProcessDpiAwarenessContext', [ctypes.c_void_p], wt.BOOL),
    ('GetDpiForSystem', [], wt.UINT),
    ('CreateCaret', [wt.HWND, wt.HANDLE, ctypes.c_int, ctypes.c_int], wt.BOOL),
    ('ShowCaret', [wt.HWND], wt.BOOL),
    ('HideCaret', [wt.HWND], wt.BOOL),
    ('SetCaretPos', [ctypes.c_int, ctypes.c_int], wt.BOOL),
    ('DestroyCaret', [], wt.BOOL),
    ('EmptyClipboard', [], wt.BOOL),
    ('SetClipboardData', [wt.UINT, wt.HANDLE], wt.HANDLE),
]:
    f = getattr(user32, name); f.argtypes = argtypes; f.restype = restype
imm32.ImmSetCandidateWindow.argtypes = [wt.HANDLE, ctypes.c_void_p]; imm32.ImmSetCandidateWindow.restype = wt.BOOL
kernel32.GlobalAlloc.argtypes = [wt.UINT, ctypes.c_size_t]; kernel32.GlobalAlloc.restype = ctypes.c_void_p

gdi32.CreateCompatibleDC.argtypes = [wt.HDC]; gdi32.CreateCompatibleDC.restype = wt.HDC
gdi32.CreateDIBSection.argtypes = [wt.HDC, ctypes.c_void_p, wt.UINT, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, wt.DWORD]; gdi32.CreateDIBSection.restype = ctypes.c_void_p
gdi32.SelectObject.argtypes = [wt.HDC, ctypes.c_void_p]; gdi32.SelectObject.restype = ctypes.c_void_p
gdi32.DeleteObject.argtypes = [ctypes.c_void_p]; gdi32.DeleteDC.argtypes = [wt.HDC]

imm32.ImmGetContext.argtypes = [wt.HWND]; imm32.ImmGetContext.restype = wt.HANDLE
imm32.ImmReleaseContext.argtypes = [wt.HWND, wt.HANDLE]; imm32.ImmReleaseContext.restype = wt.BOOL
imm32.ImmGetCompositionStringW.argtypes = [wt.HANDLE, wt.DWORD, ctypes.c_void_p, wt.DWORD]; imm32.ImmGetCompositionStringW.restype = ctypes.c_long
imm32.ImmSetCompositionWindow.argtypes = [wt.HANDLE, ctypes.c_void_p]; imm32.ImmSetCompositionWindow.restype = wt.BOOL

class POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]
class SIZE(ctypes.Structure):
    _fields_ = [("cx", ctypes.c_long), ("cy", ctypes.c_long)]
class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long), ("right", ctypes.c_long), ("bottom", ctypes.c_long)]
class MSG(ctypes.Structure):
    _fields_ = [("hwnd", wt.HWND), ("message", wt.UINT), ("wParam", WPARAM), ("lParam", LPARAM), ("time", wt.DWORD), ("pt", POINT)]
class COMPOSITIONFORM(ctypes.Structure):
    _fields_ = [("dwStyle", wt.DWORD), ("ptCurrentPos", POINT), ("rcArea", RECT)]
class CANDIDATEFORM(ctypes.Structure):
    _fields_ = [("dwIndex", wt.DWORD), ("dwStyle", wt.DWORD), ("ptCurrentPos", POINT), ("rcArea", RECT)]
class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", wt.DWORD), ("biWidth", wt.LONG), ("biHeight", wt.LONG), ("biPlanes", wt.WORD), ("biBitCount", wt.WORD), ("biCompression", wt.DWORD), ("biSizeImage", wt.DWORD), ("biXPelsPerMeter", wt.LONG), ("biYPelsPerMeter", wt.LONG), ("biClrUsed", wt.DWORD), ("biClrImportant", wt.DWORD)]
class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wt.DWORD * 3)]
class BLENDFUNCTION(ctypes.Structure):
    _fields_ = [("BlendOp", ctypes.c_byte), ("BlendFlags", ctypes.c_byte), ("SourceConstantAlpha", ctypes.c_byte), ("AlphaFormat", ctypes.c_byte)]

user32.UpdateLayeredWindow.argtypes = [wt.HWND, wt.HDC, ctypes.POINTER(POINT), ctypes.POINTER(SIZE), wt.HDC, ctypes.POINTER(POINT), wt.DWORD, ctypes.c_void_p, wt.DWORD]
user32.UpdateLayeredWindow.restype = wt.BOOL
kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]; kernel32.GetModuleHandleW.restype = wt.HMODULE
kernel32.GlobalLock.argtypes = [wt.HANDLE]; kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [wt.HANDLE]

WNDPROC_TYPE = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, WPARAM, LPARAM)


def rot_v(ox, oy, deg_ccw):
    r = math.radians(deg_ccw)
    c, s = math.cos(r), math.sin(r)
    return (ox * c + oy * s, -ox * s + oy * c)


def wrap_lines(draw, text, font, max_w):
    lines, cur = [], ''
    for ch in str(text):
        if ch == '\n':
            lines.append(cur); cur = ''; continue
        if draw.textlength(cur + ch, font=font) > max_w and cur:
            lines.append(cur); cur = ch
        else:
            cur += ch
    if cur: lines.append(cur)
    return lines or ['']


def fk_render(canvas, spec, imgs, cx, cy, st, us):
    """父子二段骨骼 FK：子段枢轴 = 父段枢轴 + 父段局部关节偏移向量经父段总旋转后的位移，关节永不脱节。"""
    parts = spec['parts']
    neck = tuple(spec['neckLocal'])
    lean, sy, dx, dy = st['lean'], st['sy'], st['dx'], st['dy']

    def body_map(pt):
        qx, qy = rot_v(pt[0], pt[1] * sy, lean)
        return (cx + (qx + dx) * us, cy + (qy + dy) * us)

    placed = {}
    ordered = sorted(parts.items(), key=lambda kv: kv[1]['layer'])
    for name, sp in ordered:
        par = sp['parent']
        if par in ('body', 'body_root'):
            jp = body_map(sp['joint'])
            rel_ang = sp['base_angle'] + st.get(name, 0.0)
            total_ang = rel_ang + lean
        elif par == 'head_rot':
            ql = rot_v(sp['joint'][0] - neck[0], sp['joint'][1] - neck[1], st['head_rot'])
            jp = body_map((neck[0] + ql[0], neck[1] + ql[1]))
            rel_ang = sp['base_angle'] + st.get(name, 0.0)
            total_ang = st['head_rot'] + rel_ang + lean
        elif par == 'head_pivot':
            jp = body_map(neck)
            total_ang = st['head_rot'] + lean
        else:
            pwx, pwy, p_world_rot = placed[par]
            p_im, psp = imgs[par], parts[par]
            ox_px = (sp['joint_from_parent'][0] - psp['piv'][0]) * p_im.width
            oy_px = (sp['joint_from_parent'][1] - psp['piv'][1]) * p_im.height
            vx, vy = rot_v(ox_px, oy_px, p_world_rot)
            jp = (pwx + vx, pwy + vy)
            total_ang = p_world_rot + sp['base_angle'] + st.get(name, 0.0)

        im = imgs[name]
        lpx, lpy = sp['piv'][0] * im.width, sp['piv'][1] * im.height
        rot = im.rotate(total_ang, resample=Image.Resampling.BILINEAR, center=(lpx, lpy))
        canvas.alpha_composite(rot, (int(round(jp[0] - lpx)), int(round(jp[1] - lpy))))
        placed[name] = (jp[0], jp[1], total_ang)
    return placed


class TwoBoneRig:
    """二段关节多级骨骼动画器（连续正弦 + 平滑状态包络 + 唤醒动作剪辑）。"""
    def __init__(self, rig_dir: Path, us: float):
        self.us = us
        self.spec = json.loads((rig_dir / 'rig2_spec.json').read_text(encoding='utf-8'))
        self.imgs = {}
        for name, sp in self.spec['parts'].items():
            im = Image.open(rig_dir / sp['file']).convert('RGBA')
            self.imgs[name] = im.resize((max(2, int(round(im.width * us))), max(2, int(round(im.height * us)))), Image.Resampling.LANCZOS)
        self.env = {'walk': 0.0, 'happy': 0.0, 'listen': 0.0, 'sleep': 0.0}
        self.wake_start = 0.0

    def update_envelopes(self, state, dt):
        target = {
            'walk': 1.0 if state == 'thinking' else 0.0,
            'happy': 1.0 if state == 'happy' else 0.0,
            'listen': 1.0 if state == 'listen' else 0.0,
            'sleep': 1.0 if state in ('lounge', 'rest') else 0.0,
        }
        rate = min(1.0, dt * 5.5)
        for k in self.env:
            self.env[k] += (target[k] - self.env[k]) * rate

    def draw(self, layer, state, cx, cy):
        t = time.time()
        e = self.env
        lw, lh, hh, sl = e['walk'], e['happy'], e['listen'], e['sleep']
        idle_amp = max(0.0, 1.0 - lw - lh - sl)

        st = {
            'lean': (1.5*math.sin(t*1.1))*idle_amp - 7.0*lw + (2.5*math.sin(t*5.0))*lh,
            'dx': (1.0*math.sin(t*1.3))*idle_amp,
            'dy': (-2.5*math.sin(t*2.2))*idle_amp - (4.5*abs(math.sin(t*10.0)))*lw - (8.0*abs(math.sin(t*7.5)))*lh + (2.0*math.sin(t*1.2))*sl,
            'sy': 1.0 + (0.018*math.sin(t*2.2))*idle_amp - 0.015*sl*math.sin(t*1.2),
            'head_rot': (3.0*math.sin(t*1.3))*idle_amp - (3.0*math.sin(t*6.0))*lw + (7.0*math.sin(t*5.0))*lh + (8.0 + 4.0*math.sin(t*1.8))*hh + (12.0 + 3.0*math.sin(t*1.1))*sl,
            'ear_l': (4.0*sin(t*2.7))*idle_amp + (-6.0 + 5.0*sin(t*9.0))*lw + (-8.0 + 7.0*sin(t*12.0))*lh + (-5.0 + 5.0*sin(t*4.0))*hh + (-6.0)*sl,
            'ear_r': (-4.0*sin(t*2.5+1))*idle_amp + (6.0 - 5.0*sin(t*9.0))*lw + (8.0 - 7.0*sin(t*12.0))*lh + (6.0 + 4.0*sin(t*4.0))*hh + (-5.0)*sl,
            'tail': (16.0*sin(t*3.2))*idle_amp + (22.0*sin(t*10.0+1.0))*lw + (32.0*sin(t*13.0))*lh + (10.0*sin(t*2.0))*hh + (-8.0 + 4.0*sin(t*1.0))*sl,

            # 二段手臂：上臂角 + 前臂相对肘弯角
            'upper_arm_l': (3.5*sin(t*2.0))*idle_amp + (-6.0 - 12.0*sin(t*10.0))*lw + (-26.0 + 5.0*sin(t*9.0))*lh + (-10.0 + 4.0*sin(t*2.5))*hh + (2.0)*sl,
            'forearm_l': (-2.0)*idle_amp + (-14.0 - 8.0*sin(t*10.0+0.6))*lw + (-26.0 + 16.0*sin(t*9.0+1.0))*lh + (-10.0)*hh + (-8.0)*sl,
            'upper_arm_r': (-3.5*sin(t*2.0+0.5))*idle_amp + (6.0 + 12.0*sin(t*10.0))*lw + (6.0*sin(t*4.0))*lh + (12.0 + 4.0*sin(t*2.5))*hh + (2.0)*sl,
            'forearm_r': (-2.0)*idle_amp + (-10.0 - 6.0*sin(t*10.0))*lw + (-4.0)*lh + (10.0 - 8.0*sin(t*2.2))*hh + (-8.0)*sl,

            # 二段腿：大腿摆角 + 小腿相对膝屈角（膝盖屈伸，大腿根藏在躯干底缘只遮关节帽、整条腿露出）
            'thigh_l': (-18.0*sin(t*10.0))*lw + (-6.0*sin(t*7.5))*lh - 4.0*sl,
            'shin_l': (16.0*(0.5 + 0.5*math.sin(t*10.0)))*lw + (6.0)*lh + 6.0*sl,
            'thigh_r': (18.0*sin(t*10.0))*lw + (6.0*sin(t*7.5))*lh - 4.0*sl,
            'shin_r': (16.0*(0.5 - 0.5*math.sin(t*10.0)))*lw + (6.0)*lh + 6.0*sl,
        }

        # 敲击唤醒动画剪辑（1.6 秒：伸懒腰 -> 抖耳朵 -> 活力起跳落地）
        if state == 'wake' and self.wake_start > 0:
            wu = min(1.0, (t - self.wake_start) / 1.6)
            if wu < 0.38:
                k = sin(wu / 0.38 * math.pi * 0.5)  # 渐强伸懒腰
                st['sy'] = 1.0 + 0.16 * k
                st['dy'] = -10.0 * k
                st['head_rot'] = -10.0 * k
                st['upper_arm_l'], st['upper_arm_r'] = -48*k, 48*k
                st['forearm_l'], st['forearm_r'] = -20*k, 20*k
                st['ear_l'], st['ear_r'] = 14*k, -14*k
                st['thigh_l'], st['thigh_r'] = -4*k, 4*k
            elif wu < 0.75:
                k = sin((wu - 0.38) / 0.37 * math.pi)
                st['sy'] = 1.0 + 0.04 * k
                st['ear_l'] = -14 * math.sin(t * 26)
                st['ear_r'] = 14 * math.sin(t * 26)
                st['head_rot'] = 7 * math.sin(t * 22)
                st['upper_arm_l'], st['forearm_l'] = -25*k, -30*k
                st['upper_arm_r'], st['forearm_r'] = 25*k, 20*k
            else:
                k = (wu - 0.75) / 0.25
                hop = sin(k * math.pi)
                st['dy'] = -16.0 * hop
                st['lean'] = 3.0 * sin(k * math.pi * 2)
                st['upper_arm_l'], st['forearm_l'] = -36 * hop, -24 * hop
                st['upper_arm_r'], st['forearm_r'] = 36 * hop, 24 * hop
                st['tail'] = 28 * sin(t * 20)

        # 不绘制时透明素色，无任何矩形投影
        fk_render(layer, self.spec, self.imgs, cx, cy, st, self.us)

        # 睡眠 z 粒子（仅在 sleep 包络下，唤醒后自然淡出）
        if sl > 0.06 and state != 'wake':
            try: zf = ImageFont.truetype('msyhbd.ttc', max(12, int(13 * self.us * 1.4)))
            except Exception: zf = ImageFont.load_default()
            for k in range(3):
                age = (t * 0.42 + k / 3.0) % 1.0
                zx = cx + int((24 + 14 * age + 3 * math.sin(t * 3 + k)) * self.us * 0.7)
                zy = cy - int((80 + 24 * age) * self.us * 0.8)
                alpha = int(255 * math.sin(math.pi * age) * sl)
                z_img = Image.new('RGBA', (int(22*self.us), int(22*self.us)), (0, 0, 0, 0))
                ImageDraw.Draw(z_img).text((int(4*self.us), int(1*self.us)), 'z', font=zf, fill=(176, 152, 255, alpha))
                layer.alpha_composite(z_img, (int(zx), int(zy)))


class MinimalDesktopPet:
    def __init__(self, backend_url: str, sprite_dir: Path, rig_dir: Path, pos_x=None, pos_y=None, debug_state_path=None, sleep_after=45.0):
        self.debug_state_path = debug_state_path
        self.sleep_after = float(sleep_after)
        try: user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        except Exception: pass
        self.ds = max(1.0, user32.GetDpiForSystem() / 96.0)
        self.us = self.ds * 0.56  # 小巧圆润任务机器人比例
        self.backend = backend_url.rstrip('/')
        self.skin = 'mecha'
        self.topmost = True

        self.pet_state = 'idle'
        self.state_until = 0.0
        self.wake_anim_active = False
        self.last_activity_t = time.time()

        self.attachment = None  # None | 'input' | 'radial' | 'approval' | 'confirm_exit'
        self.input_text = ''
        self.cursor_pos = 0
        self.sel_start = 0
        self.composing = ''
        self._text_scroll = 0.0
        self._undo_stack = []
        self._input_drag_select = False
        self._caret_created = False
        self._input_geom = None
        self._input_box_canvas = None
        self._radial_expanded = False
        self._trace_path = []
        self._trace_hwnd = None
        self._lasso_fx_until = 0.0
        self._lasso_fx_poly = []
        self.last_lasso_result = ''
        self.last_lasso_debug = None
        self.input_focus = False
        self.input_opened_at = 0.0

        self.bubbles = []
        self.current_approval = None
        self.dismissed_ids = set()
        self.last_reply = ''
        self.confirm_exit = False

        # 3D 装甲猪序列帧播放器（Blender 骨骼渲染）；帧缺失时回退旧 2D 分层 Rig
        self.frames_root = Path('D:/Work/PIG/design/assets/pig3d/frames')
        self.skin_dirs = {'mecha': 'a_perk', 'mochi': 'b_perk'}   # 后端皮肤值 → 3D 皮肤目录
        self.player = None
        self.rig = None
        self._anim_req = None
        self._last_sync_state = None
        self._anim_epoch = 0
        self._last_anim = ('idle', 0)
        self.sprite_dir = sprite_dir
        self._init_player()
        self._load_skin_thumbs()
        self.radial_actions = [{'id': 'skin', 'label': '换肤', 'kind': 'skin', 'icon': 'skin'}]

        # cur_x, cur_y = 小猪身体中心的屏幕物理坐标（固定锚点）
        sw, sh = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
        self.cur_x = pos_x if pos_x is not None else int(sw * 0.76)
        self.cur_y = pos_y if pos_y is not None else int(sh * 0.72)
        self._win_origin_x, self._win_origin_y = 0, 0
        self._off_x, self._off_y = 0, 0
        self._win_w, self._win_h = 200, 200
        self._alpha_map = np.zeros((10, 10), dtype=np.uint8)
        self.hot = []

        self._last_frame_t = time.time()
        self._drag_active = False
        self._drag_dir = 0
        self._drag_prev_dx = 0
        self._last_facing = 'front'
        self._is_dragging = False
        self._dragged = False
        self._last_pig_up = 0.0

        self._register_and_create()
        self._load_initial()
        self._running = True
        threading.Thread(target=self._poll_loop, daemon=True).start()
        self.render()

    def S(self, v):
        return int(round(v * self.ds))

    def font(self, size, bold=False):
        for n in (["msyhbd.ttc", "msyh.ttc"] if bold else ["msyh.ttc"]):
            try: return ImageFont.truetype(n, self.S(size))
            except Exception: continue
        return ImageFont.load_default()

    def _skin_dir(self):
        return self.frames_root / self.skin_dirs.get(self.skin, 'a_perk')

    def _skin_ready(self, key):
        """皮肤是否已渲染完成并生成元数据（正面 + 侧身两套都要有 ready.txt）。"""
        d = self.frames_root / self.skin_dirs.get(key, 'a_perk')
        return (d / 'ready.txt').exists() and (Path(str(d) + '_az35') / 'ready.txt').exists()

    def _init_player(self):
        lw, lh = int(360 * self.us), int(330 * self.us)   # 要容得下侧身机位更宽的包围盒
        try:
            self.player = Pig3DPlayer(self._skin_dir(), lw, lh, pad=max(4, int(4 * self.us)))
            self.rig = None
        except Exception:
            self.player = None
            self.rig = PigBotRig(Path('D:/Work/PIG/design/assets/pigbot-v2/cut'), us=self.us)
            try: self._load_other_sprites(self.sprite_dir)
            except Exception: pass
        self._anim_req = None

    def _load_other_sprites(self, d):
        """2D 回退路径用的旧皮肤贴图（3D 帧缺失时才加载）。"""
        im = Image.open(d / 'mochi1.png').convert('RGBA')
        arr = np.array(im).astype(np.float32)
        arr[:, :, 3] = np.clip((arr[:, :, 3] - 40) * (255.0 / 215.0), 0, 255)
        im = Image.fromarray(arr.astype(np.uint8), 'RGBA')
        target_px = int(72 * self.us)
        im = im.resize((target_px, max(1, int(im.height * target_px / im.width))), Image.Resampling.LANCZOS)
        self.mochi_body = im

    def _load_skin_thumbs(self):
        """换肤圆里的缩略图：直接取两套 3D 皮肤的待机首帧。"""
        self.thumbs = {}
        for key, d in self.skin_dirs.items():
            try:
                p = self.frames_root / d
                m = json.loads((p / 'frames_meta.json').read_text(encoding='utf-8'))
                im = Image.open(p / 'idle' / '000.png').convert('RGBA')
                ib = m.get('idle_bbox') or m['union_bbox']
                im = im.crop(tuple(ib))
                im.thumbnail((int(64 * self.us), int(64 * self.us)), Image.Resampling.LANCZOS)
                self.thumbs[key] = im
            except Exception:
                self.thumbs[key] = None

    def _facing(self):
        """朝向：拖动时面向拖动方向；静止时按「相对屏幕中心的偏移」决定 —— 在屏幕中心右侧则面向左、
        在中心左侧则面向右（始终朝向屏幕中心/用户）。注意屏幕坐标原点在左上角，中心是 sw/2 而不是 0，
        所以必须用 cur_x - sw/2 的符号判断左右，不能直接看坐标正负。"""
        if self.pet_state in ('listen', 'thinking', 'happy', 'error', 'love', 'wake'):
            return 'front'      # 和用户对话/思考/汇报时正面看着用户，不侧身
        if self._is_dragging:
            if self._drag_dir < 0: return 'left'
            if self._drag_dir > 0: return 'right'
        sw = max(1, user32.GetSystemMetrics(0))
        off = self.cur_x - sw / 2.0          # 相对屏幕中心的偏移：>0 在右半屏，<0 在左半屏
        if off > sw * 0.10: return 'left'    # 在右侧 -> 面向左（朝屏幕中心）
        if off < -sw * 0.10: return 'right'  # 在左侧 -> 面向右
        return 'front'

    def _sync_anim(self):
        """把宠物状态映射到 3D 动作；同一状态实例只请求一次，播完落到待机后不会反复重播。"""
        st = self.pet_state
        if st != self._last_sync_state:
            self._last_sync_state = st
            self._anim_epoch += 1
        if self._is_dragging:
            req = ('walk', True, 0, 'idle', -1)
        elif st == 'thinking':
            req = ('think', True, 0, 'idle')
        elif st in ('lounge', 'rest'):
            req = ('lie', False, 1, 'sleep')     # 先播「趴下」过渡一次，再落到趴睡循环
        elif st == 'happy':
            req = ('happy', False, 2, 'idle')
        elif st == 'error':
            req = ('error', False, 1, 'idle')
        elif st in ('wake', 'love'):
            req = ('wake', False, 1, 'idle')
        elif st == 'roll':
            req = ('roll', False, 1, 'idle')
        elif st == 'listen':
            req = ('listen', True, 0, 'idle')
        else:
            req = ('idle', True, 0, 'idle')
        key = req + (self._anim_epoch,)
        if key != self._anim_req:
            self._anim_req = key
            # 走路动画 1.6 倍速，拖动时迈步更明显
            self.player.set_anim(req[0], loop=req[1], plays=req[2], fallback=req[3], restart=True,
                                 speed=1.6 if req[0] == 'walk' else 1.0)

    def _draw_zzz(self, layer, ax, ay):
        try: zf = ImageFont.truetype('msyhbd.ttc', max(12, int(13 * self.us * 1.4)))
        except Exception: zf = ImageFont.load_default()
        t = time.time()
        for k in range(3):
            age = (t * 0.42 + k / 3.0) % 1.0
            zx = ax + int((34 + 16 * age + 3 * math.sin(t * 3 + k)) * self.us)
            zy = ay - int((64 + 26 * age) * self.us)
            alpha = int(255 * math.sin(math.pi * age))
            z_img = Image.new('RGBA', (int(22 * self.us), int(22 * self.us)), (0, 0, 0, 0))
            ImageDraw.Draw(z_img).text((int(4 * self.us), int(1 * self.us)), 'z', font=zf, fill=(140, 116, 230, alpha))
            layer.alpha_composite(z_img, (int(zx), int(zy)))

    def _draw_power_button(self, layer, pr_x, pr_y, pr_r):
        d = ImageDraw.Draw(layer)
        d.ellipse([pr_x-pr_r, pr_y-pr_r, pr_x+pr_r, pr_y+pr_r], fill=(52, 38, 98, 225), outline=(210, 190, 255, 235), width=max(1, int(1.4*self.us)))
        ar = pr_r * 0.55
        d.arc([pr_x - ar, pr_y - ar*0.7, pr_x + ar, pr_y + ar*1.3], start=-55, end=235, fill=(245, 238, 255, 255), width=max(1, int(1.6*self.us)))
        d.line([(pr_x, pr_y - ar*1.35), (pr_x, pr_y - ar*0.15)], fill=(245, 238, 255, 255), width=max(1, int(1.6*self.us)))

    def _http(self, method, route, body=None, timeout=6):
        data = json.dumps(body).encode('utf-8') if body is not None else None
        req = urllib.request.Request(self.backend + route, data=data, method=method, headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode('utf-8'))

    def _load_initial(self):
        try:
            sk = self._http('GET', '/v1/pet/state', timeout=3).get('skin', 'mecha')
            if sk != self.skin and self._skin_ready(sk):   # 后端记住的皮肤与启动默认不同 -> 换一套 3D 帧
                self.skin = sk
                self._init_player()
        except Exception: pass
        self._refresh_radial_actions()

    def _refresh_radial_actions(self):
        try:
            r = self._http('GET', '/v1/pet/radial-actions', timeout=2)
            items = [{'id': 'skin', 'label': '换肤', 'kind': 'skin', 'icon': 'skin'}] + [it for it in (r.get('items') or []) if it.get('id') != 'skin']
            self.radial_actions = items[:8]
        except Exception:
            # Fallback includes voice_call placeholder even if backend not restarted yet
            if len(self.radial_actions) < 2:
                self.radial_actions = [
                    {'id': 'skin', 'label': '换肤', 'kind': 'skin', 'icon': 'skin'},
                    {'id': 'voice_call', 'label': '语音通话', 'kind': 'voice', 'icon': 'voice', 'placeholder': True, 'hint': '语音通话单元正在接入中，等语音 Unit 注册后即可使用～'},
                ]

    def _register_and_create(self):
        class WNDCLASSEX(ctypes.Structure):
            _fields_ = [("cbSize", wt.UINT), ("style", wt.UINT), ("lpfnWndProc", ctypes.c_void_p), ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int), ("hInstance", wt.HINSTANCE), ("hIcon", wt.HANDLE), ("hCursor", wt.HANDLE), ("hbrBackground", wt.HANDLE), ("lpszMenuName", wt.LPCWSTR), ("lpszClassName", wt.LPCWSTR), ("hIconSm", wt.HANDLE)]
        hinst = kernel32.GetModuleHandleW(None)
        self.wndproc_ref = WNDPROC_TYPE(self._wnd_proc)
        self.class_name = f"PigTwoBoneRig_{os.getpid()}"
        wc = WNDCLASSEX()
        wc.cbSize = ctypes.sizeof(WNDCLASSEX)
        wc.style = CS_DBLCLKS
        wc.lpfnWndProc = ctypes.cast(self.wndproc_ref, ctypes.c_void_p).value
        wc.hInstance = hinst
        wc.hCursor = user32.LoadCursorW(None, 32512)
        wc.hbrBackground = None
        wc.lpszClassName = self.class_name
        if not user32.RegisterClassExW(ctypes.byref(wc)) and kernel32.GetLastError() != 1410:
            raise RuntimeError("RegisterClassExW failed")

        self.hwnd = user32.CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            self.class_name, "PIG 极简透明猪", WS_POPUP,
            int(self.cur_x) - 120, int(self.cur_y) - 120, 240, 240,
            None, None, hinst, None,
        )
        user32.SetTimer(self.hwnd, 1, 33, None)
        self._close_old_overlays()
        user32.ShowWindow(self.hwnd, 5)

    def _close_old_overlays(self):
        titles = ('PIG 透明桌面猪球', 'PIG 猪伙伴 · 浮窗', 'PIG 猪球 · 悬浮伙伴', 'PIG 极简透明猪')
        @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, ctypes.c_void_p)
        def cb(h, lp):
            if h != self.hwnd:
                buf = ctypes.create_unicode_buffer(256)
                user32.GetWindowTextW(h, buf, 256)
                if buf.value in titles:
                    user32.PostMessageW(h, WM_CLOSE, 0, 0)
            return True
        user32.EnumWindows(cb, None)

    # ---------------- 智能边界方向计算 ----------------
    def _edge_direction(self):
        """
        返回 (dir_y, dir_x)：
        dir_y = -1 表示元件在猪上方展开（默认）；只有靠近屏幕上边界时 dir_y = +1（转到下方）。
        dir_x = 0 居中（默认）；只有靠近左边界 dir_x = +1（向右偏）；靠近右边界 dir_x = -1（向左偏）。
        """
        sw = user32.GetSystemMetrics(0)
        sh = user32.GetSystemMetrics(1)
        # 顶部阈值：约屏高 26% 且至少 260 物理像素以内才翻转（“注意是靠近边界，不是什么时候都”）
        top_thresh = max(int(sh * 0.24), self.S(150))
        side_thresh = max(int(sw * 0.16), self.S(170))
        dir_y = 1 if self.cur_y < top_thresh else -1
        dir_x = 1 if self.cur_x < side_thresh else (-1 if (sw - self.cur_x) < side_thresh else 0)
        return dir_y, dir_x

    # ---------------- 带三角尖的对话气泡（支持尖朝上或朝下，无标题文字） ----------------
    def _bubble_img(self, text, tip_dx_logical=0.0, tail_side='bottom', border_rgb=(182, 156, 255), fill_rgba=(34, 25, 68, 244), fade=1.0):
        # Clean unsupported emoji to lovely msyh glyphs so no tofu squares (□) appear
        txt = ''
        for ch in str(text):
            if ch in ('❤', '💖', '💕', '💗', '💓', '🥰', '😘', '😍'):
                txt += '♥'
            elif ch in ('✨', '🌟', '⭐', '💫'):
                txt += '✦'
            elif ord(ch) > 0xFFFF:
                continue  # drop supplementary-plane emoji unsupported by msyh.ttc
            else:
                txt += ch
        font = self.font(11, False)
        dummy = ImageDraw.Draw(Image.new('RGBA', (4, 4)))
        maxw = self.S(210)
        lines = wrap_lines(dummy, txt, font, maxw)[:6]
        lh = self.S(18)
        tw = max((dummy.textlength(l, font=font) for l in lines), default=self.S(40))
        pad_x, pad_y = self.S(13), self.S(9)
        bw = int(min(maxw, tw) + pad_x * 2)
        bh = int(len(lines) * lh + pad_y * 2)

        tip_half = self.S(8)
        tip_len = self.S(14)
        pad_c = self.S(6)
        cw = bw + pad_c * 2
        ch = bh + tip_len + pad_c * 2
        img = Image.new('RGBA', (cw, ch), (0, 0, 0, 0))

        mask = Image.new('L', (cw, ch), 0)
        md = ImageDraw.Draw(mask)
        if tail_side == 'bottom':
            bt = pad_c
        else:
            bt = pad_c + tip_len
        bl = pad_c
        md.rounded_rectangle([bl, bt, bl + bw, bt + bh], radius=self.S(12), fill=255)

        tip_x = bl + bw // 2 + int(tip_dx_logical * self.us * 1.5)
        tip_x = int(max(bl + self.S(16), min(bl + bw - self.S(16), tip_x)))
        if tail_side == 'bottom':
            tip_y = bt + bh + tip_len
            md.polygon([(tip_x - tip_half, bt + bh - self.S(3)), (tip_x + tip_half, bt + bh - self.S(3)), (tip_x, tip_y)], fill=255)
            tip_local = (tip_x, tip_y)
        else:
            tip_y = bt - tip_len
            md.polygon([(tip_x - tip_half, bt + self.S(3)), (tip_x + tip_half, bt + self.S(3)), (tip_x, tip_y)], fill=255)
            tip_local = (tip_x, tip_y)

        dil = mask.filter(ImageFilter.MaxFilter(2 * max(1, self.S(1.5)) + 1))
        b_arr = np.zeros((ch, cw, 4), dtype=np.uint8)
        b_arr[:, :, 0], b_arr[:, :, 1], b_arr[:, :, 2], b_arr[:, :, 3] = border_rgb[0], border_rgb[1], border_rgb[2], np.array(dil)
        img.alpha_composite(Image.fromarray(b_arr, 'RGBA'))
        f_img = Image.new('RGBA', (cw, ch), fill_rgba)
        f_img.putalpha(mask)
        img.alpha_composite(f_img)

        d = ImageDraw.Draw(img)
        for i, l in enumerate(lines):
            lw = d.textlength(l, font=font)
            d.text((bl + (bw - lw) / 2, bt + pad_y - self.S(1) + i * lh), l, font=font, fill=(248, 244, 255, 255))
        if fade < 0.999:
            a = np.array(img).astype(np.float32); a[:, :, 3] *= fade
            img = Image.fromarray(a.astype(np.uint8), 'RGBA')
        return img, tip_local

    def _draw_pig_layer(self):
        """固定尺寸猪图层。3D 路径：播放 Blender 渲染的骨骼动作帧；2D 回退路径：旧分层 Rig。"""
        if self.player is not None:
            lw = int(360 * self.us)
            lh = int(330 * self.us)
            layer = Image.new('RGBA', (lw, lh), (0, 0, 0, 0))
            cx = lw // 2
            self._sync_anim()
            self.player.set_facing(self._facing())
            info = self.player.draw(layer, cx)
            self._last_anim = (info['anim'], info['frame'])
            self._last_facing = info['facing']
            ax, ay = int(info['anchor'][0]), int(info['anchor'][1])
            pr_r = max(9, int(8.0 * self.us))
            if info['anim'] in ('roll', 'happy', 'wake'):
                pr_x, pr_y = -99999, -99999          # 翻滚/蹦跳/伸懒腰时电源钮暂时收起
            else:
                drop = int(24 * self.us) if info['anim'] == 'sleep' else 0
                pr_x = int(info['plate'][0])           # 电源钮落在胸甲右侧（白色装甲板）上
                pr_y = int(info['plate'][1]) + drop
                self._draw_power_button(layer, pr_x, pr_y, pr_r)
            if info['anim'] == 'sleep':
                self._draw_zzz(layer, ax, ay)
            ear_top_in_layer = (ax, int(info['top']))
            foot_bot_in_layer = (ax, int(info['bottom']))
            rect = tuple(int(v) for v in info['rect'])
            return layer, (ax, ay), (ear_top_in_layer, foot_bot_in_layer), (pr_x, pr_y, pr_r), rect

        lw = int(230 * self.us)
        lh = int(260 * self.us)
        layer = Image.new('RGBA', (lw, lh), (0, 0, 0, 0))
        cx, cy = lw // 2, int(182 * self.us)  # torso 身体中心在图层中的位置

        if self.skin == 'mecha' or not hasattr(self, 'mochi_body'):
            ms = 'exec' if self.pet_state == 'thinking' else ('lounge' if self.pet_state in ('lounge', 'rest') else self.pet_state)
            self.rig.state = ms
            self.rig.draw(layer, cx, cy)
        else:
            # 白团子皮肤：同样叠加呼吸平滑变换
            im = self.mochi_body
            ang = 5.0 * math.sin(time.time() * 2.0) if self.pet_state != 'thinking' else 14 * math.sin(time.time() * 11)
            sc = 1.0 + 0.05 * math.sin(time.time() * 2.2)
            im2 = im.resize((max(4, int(im.width*sc)), max(4, int(im.height*sc)))).rotate(ang, resample=Image.Resampling.BICUBIC, expand=True)
            layer.alpha_composite(im2, (cx - im2.width//2, cy - im2.height//2 + int(20*self.us)))

        # 小猪身上电源开关小圆钮（画在最上层左下腹部，清晰可点）
        pr_x = cx - int(26 * self.us)
        pr_y = cy + int(10 * self.us)
        pr_r = max(9, int(8.0 * self.us))
        self._draw_power_button(layer, pr_x, pr_y, pr_r)

        ear_top_in_layer = (cx, cy - int(162 * self.us))
        foot_bot_in_layer = (cx, cy + int(66 * self.us))
        anchor_in_layer = (cx, cy)
        rect2d = (int(cx - 56 * self.us), int(cy - 136 * self.us), int(cx + 56 * self.us), int(cy + 88 * self.us))
        return layer, anchor_in_layer, (ear_top_in_layer, foot_bot_in_layer), (pr_x, pr_y, pr_r), rect2d

    def _compose(self):
        self.hot = []
        dir_y, dir_x = self._edge_direction()
        pig_layer, anchor_l, (ear_l_pos, foot_l_pos), (pr_x, pr_y, pr_r), pig_rect_l = self._draw_pig_layer()
        pw, ph = pig_layer.size
        pig_left_rel = -anchor_l[0]
        pig_top_rel = -anchor_l[1]

        # Ear tip / foot bottom relative to body-center root in px:
        ear_tip_y_rel = ear_l_pos[1] - anchor_l[1]  # negative (~ -114px)
        foot_bot_y_rel = foot_l_pos[1] - anchor_l[1]  # positive (~ +110px)

        items = []  # (img, x_root_rel, y_root_rel)
        hot_rel = []  # (kind, x0, y0, x1, y1, payload) relative to root

        # 浮动元件的水平中心偏移（靠近左边界向右偏，靠近右边界向左偏，平时居中）
        horiz_shift = (int(85 * self.us) * dir_x) if dir_x != 0 else 0

        # 垂直方向下，元件从猪顶部/底部往外的起始基准线
        stack_edge_y = (ear_tip_y_rel - self.S(6)) if dir_y == -1 else (foot_bot_y_rel + self.S(6))
        tail_side = 'bottom' if dir_y == -1 else 'top'

        # 1) 大号输入胶囊（支持光标移动、鼠标/键盘框选、IME 拼音串内嵌显示；600ms 防误触）
        self._input_box_rel = None
        self._input_geom_rel = None
        if self.attachment == 'input':
            iw, ih = int(330 * self.us), int(50 * self.us)
            ix = -iw // 2 + horiz_shift
            iy = (stack_edge_y - ih - self.S(14)) if dir_y == -1 else (stack_edge_y + self.S(14))
            box = Image.new('RGBA', (iw + 72, ih + 24), (0, 0, 0, 0))
            bd = ImageDraw.Draw(box)
            bl, bt = 12, 10
            bd.rounded_rectangle([bl, bt, bl + iw, bt + ih], radius=ih // 2, fill=(28, 20, 62, 246),
                                 outline=(172, 146, 255, 240), width=max(2, int(self.us * 1.4)))
            f_in = self.font(14, False)
            tx_in = int(20 * self.us)
            text_w = int(iw - tx_in - 66 * self.us)
            text_h = int(34 * self.us)
            ty_in = (ih - text_h) // 2
            timg = Image.new('RGBA', (max(4, text_w), max(4, text_h)), (0, 0, 0, 0))
            td = ImageDraw.Draw(timg)
            text = self.input_text
            comp = self.composing
            cp = max(0, min(len(text), self.cursor_pos))
            sel_a, sel_b = sorted((cp, self.sel_start))
            caret_str = text[:cp] + comp
            cx_probe = td.textlength(caret_str, font=f_in)
            pad_scroll = int(18 * self.us)
            scroll = float(self._text_scroll)
            if cx_probe - scroll > text_w - pad_scroll:
                scroll = cx_probe - (text_w - pad_scroll)
            if cx_probe - scroll < 0:
                scroll = cx_probe
            scroll = max(0.0, scroll)
            self._text_scroll = scroll

            if sel_a != sel_b:
                x0s = td.textlength(text[:sel_a], font=f_in) - scroll
                x1s = td.textlength(text[:sel_b], font=f_in) - scroll
                td.rectangle([x0s, int(text_h * 0.10), x1s, int(text_h * 0.92)], fill=(116, 92, 235, 165))

            ty_draw = int(text_h * 0.12)
            if not text and not comp:
                td.text((int(-scroll), ty_draw), '说点什么…', font=f_in, fill=(172, 162, 210, 255))
            else:
                before_s, after_s = text[:cp], text[cp:]
                td.text((int(-scroll), ty_draw), before_s, font=f_in, fill=(248, 244, 255, 255))
                bx_end = td.textlength(before_s, font=f_in) - scroll
                if comp:
                    td.text((int(bx_end), ty_draw), comp, font=f_in, fill=(150, 224, 255, 255))
                    cw_comp = td.textlength(comp, font=f_in)
                    uy = min(text_h - 2, ty_draw + int(text_h * 0.80))
                    td.line([(bx_end, uy), (bx_end + cw_comp, uy)], fill=(110, 210, 255, 255), width=3)
                    bx_end += cw_comp
                td.text((int(bx_end), ty_draw), after_s, font=f_in, fill=(248, 244, 255, 255))
            if self.input_focus and int(time.time() * 2.2) % 4 != 3:
                cx_draw = int(td.textlength(caret_str, font=f_in) - scroll)
                if -2 <= cx_draw <= text_w + 2:
                    td.line([(cx_draw, int(text_h * 0.14)), (cx_draw, int(text_h * 0.88))],
                            fill=(214, 198, 255, 255), width=max(2, int(1.2 * self.us)))
            box.alpha_composite(timg, (bl + tx_in, bt + ty_in))

            # Send round ➤ on right inside capsule
            sr = int(15 * self.us)
            scx, scy = bl + iw - int(28 * self.us), bt + ih // 2
            bd.ellipse([scx - sr, scy - sr, scx + sr, scy + sr], fill=(130, 96, 255, 255))
            a = int(6.5 * self.us)
            bd.polygon([(scx - a // 2, scy - a), (scx + a, scy), (scx - a // 2, scy + a)], fill=(255, 255, 255, 255))
            # Close small round × button outside right of capsule
            cxr = int(11 * self.us)
            xcx, xcy = bl + iw + self.S(10) + cxr, bt + ih // 2
            bd.ellipse([xcx - cxr, xcy - cxr, xcx + cxr, xcy + cxr], fill=(64, 50, 112, 235), outline=(185, 165, 245, 220), width=1)
            xs = int(5 * self.us)
            bd.line([(xcx - xs, xcy - xs), (xcx + xs, xcy + xs)], fill=(240, 235, 255, 255), width=max(1, int(1.5 * self.us)))
            bd.line([(xcx - xs, xcy + xs), (xcx + xs, xcy - xs)], fill=(240, 235, 255, 255), width=max(1, int(1.5 * self.us)))

            ix_root, iy_root = ix - 12, iy - 10
            items.append((box, ix_root, iy_root))
            self._input_box_rel = (ix, iy, ix + iw, iy + ih)
            hot_rel.append(('input_box', ix + int(12 * self.us), iy, ix + iw - int(58 * self.us), iy + ih, 'input_focus'))
            hot_rel.append(('send_circle', ix + iw - int(56 * self.us), iy, ix + iw, iy + ih, 'send'))
            x0_close = ix_root + xcx - cxr
            hot_rel.append(('input_close', x0_close - self.S(5), iy + ih // 2 - cxr - self.S(5),
                            x0_close + 2 * cxr + self.S(5), iy + ih // 2 + cxr + self.S(5), 'input_close'))
            self._input_geom_rel = (
                ix + int(12 * self.us) + tx_in, iy + int(10 * self.us) + ty_in,
                ix + int(12 * self.us) + tx_in + text_w, iy + int(10 * self.us) + ty_in + text_h,
                scroll,
            )

            if dir_y == -1:
                stack_edge_y = iy - self.S(6)
            else:
                stack_edge_y = iy + ih + self.S(8)
        # 2) 右键扇形菜单：在猪上方按等角度等半径悬浮 + 「展开菜单 / 收起菜单」控制钮
        if self.attachment == 'radial':
            items_before = len(items)
            hot_before = len(hot_rel)
            acts = self.radial_actions
            n = max(1, len(acts))
            R = int(26 * self.us)                       # 圆钮更大（直径 ~60px）
            orbit_r = int(180 * self.us)                # 离猪有足够距离
            hub_y = (ear_tip_y_rel - int(135 * self.us)) if dir_y == -1 else (foot_bot_y_rel + int(135 * self.us))
            hub_x = horiz_shift // 2
            handle_item = {'id': '__radial_toggle__', 'kind': 'radial_toggle',
                           'label': '收起菜单' if self._radial_expanded else '展开菜单'}
            h_img = self._draw_task_circle(handle_item, R, label_above=False)
            items.append((h_img, hub_x - h_img.width // 2, hub_y - (R + self.S(5))))
            hot_rel.append(('circle', hub_x - R, hub_y - R, hub_x + R, hub_y + R, handle_item))
            if self._radial_expanded:
                positions = []
                a_start, a_end = -158.0, -22.0          # 猪上方扇形圆弧，等角度间隔 => 弦距相等
                for i in range(n):
                    ang_deg = -90.0 if n == 1 else (a_start + (a_end - a_start) * (i / (n - 1)))
                    ang = math.radians(ang_deg if dir_y == -1 else -ang_deg)
                    positions.append((int(round(hub_x + math.cos(ang) * orbit_r)),
                                      int(round(hub_y + math.sin(ang) * orbit_r))))
                for (ox, oy), item in zip(positions, acts):
                    above_lbl = (oy <= hub_y - int(10 * self.us))
                    c_img = self._draw_task_circle(item, R, label_above=above_lbl)
                    extra_top = self.S(28) if above_lbl else 0
                    img_cx_off = c_img.width // 2
                    img_cy_off = R + self.S(6) + extra_top
                    items.append((c_img, ox - img_cx_off, oy - img_cy_off))
                    hot_rel.append(('circle', ox - R, oy - R, ox + R, oy + R, item))
        if self.attachment != 'radial':
            items_before, hot_before = len(items), len(hot_rel)
        self._radial_menu_items = items[items_before:] if self.attachment == 'radial' else []
        self._radial_menu_hot = hot_rel[hot_before:] if self.attachment == 'radial' else []
        if self.attachment == 'radial':
            del items[items_before:]
            del hot_rel[hot_before:]
        # 3) 退出确认泡（点小猪身上的电源钮后弹出）
        if self.attachment == 'confirm_exit':
            text = '确定退出小猪吗？'
            b_img, tip_loc = self._bubble_img(text, tip_dx_logical=0, tail_side=tail_side, border_rgb=(255, 150, 175))
            # Add two round buttons ✓ (confirm exit) / ✕ (stay) next to text? Put them inside bottom row or right side compact:
            # Draw custom confirm bubble with text left and 2 circles right
            cw_box, ch_box = int(188 * self.us), int(54 * self.us)
            cbox = Image.new('RGBA', (cw_box + self.S(20), ch_box + self.S(34)), (0, 0, 0, 0))
            mask = Image.new('L', cbox.size, 0)
            md = ImageDraw.Draw(mask)
            bl, bt = self.S(10), (self.S(16) if tail_side == 'top' else self.S(4))
            md.rounded_rectangle([bl, bt, bl + cw_box, bt + ch_box], radius=self.S(13), fill=255)
            tx = bl + cw_box // 2
            if tail_side == 'bottom':
                md.polygon([(tx - self.S(7), bt + ch_box - self.S(3)), (tx + self.S(7), bt + ch_box - self.S(3)), (tx, bt + ch_box + self.S(14))], fill=255)
            else:
                md.polygon([(tx - self.S(7), bt + self.S(3)), (tx + self.S(7), bt + self.S(3)), (tx, bt - self.S(14))], fill=255)
            dil = mask.filter(ImageFilter.MaxFilter(2 * max(1, self.S(1.5)) + 1))
            b_a = np.zeros((cbox.height, cbox.width, 4), dtype=np.uint8); b_a[:,:,:3] = (255, 150, 175); b_a[:,:,3] = np.array(dil)
            f_a = np.zeros((cbox.height, cbox.width, 4), dtype=np.uint8); f_a[:,:,:3] = (36, 24, 66); f_a[:,:,3] = np.array(mask)
            cbox.alpha_composite(Image.fromarray(b_a, 'RGBA')); cbox.alpha_composite(Image.fromarray(f_a, 'RGBA'))
            d = ImageDraw.Draw(cbox)
            d.text((bl + self.S(12), bt + self.S(14)), '确认退出？', font=self.font(11, True), fill=(255, 214, 222, 255))
            r = int(11 * self.us)
            yb = bt + ch_box // 2
            x_ok = bl + cw_box - int(54 * self.us)
            x_no = bl + cw_box - int(24 * self.us)
            # ✓ circle
            d.ellipse([x_ok-r, yb-r, x_ok+r, yb+r], fill=(22, 163, 116, 255))
            sk = int(4*self.us)
            d.line([(x_ok-sk, yb), (x_ok-sk//3, yb+sk//2), (x_ok+sk, yb-sk)], fill=(255,255,255,255), width=max(2, int(self.us)))
            # ✕ circle
            d.ellipse([x_no-r, yb-r, x_no+r, yb+r], fill=(210, 70, 105, 245))
            xs = int(3.5*self.us)
            d.line([(x_no-xs, yb-xs), (x_no+xs, yb+xs)], fill=(255,255,255,255), width=max(2, int(self.us)))
            d.line([(x_no-xs, yb+xs), (x_no+xs, yb-xs)], fill=(255,255,255,255), width=max(2, int(self.us)))

            bx_root = (tx - cbox.width // 2) + horiz_shift
            if dir_y == -1:
                tip_y_root = ear_tip_y_rel - self.S(4)
            else:
                tip_y_root = foot_bot_y_rel + self.S(4)
            # position so bubble's own tail tip lands at tip_y_root:
            tail_tip_y_in_cbox = (bt + ch_box + self.S(14)) if tail_side == 'bottom' else (bt - self.S(14))
            by_root = int(tip_y_root - tail_tip_y_in_cbox)
            items.append((cbox, bx_root, by_root))
            hot_rel.append(('exit_ok', bx_root + x_ok - r, by_root + yb - r, bx_root + x_ok + r, by_root + yb + r, 'exit_ok'))
            hot_rel.append(('exit_no', bx_root + x_no - r, by_root + yb - r, bx_root + x_no + r, by_root + yb + r, 'exit_no'))

        # 4) 审批自动弹出（平时无，来时浮在猪旁带 ✓ / ✕ 圆钮）
        if self.attachment == 'approval' and self.current_approval:
            a = self.current_approval
            goal_clean = (a.get('goal') or '执行一项需要确认的操作').replace('【审批演示】', '').strip()[:22]
            aw = int(200 * self.us)
            ah = int(78 * self.us)
            box = Image.new('RGBA', (aw + self.S(20), ah + self.S(36)), (0, 0, 0, 0))
            mask = Image.new('L', box.size, 0)
            md = ImageDraw.Draw(mask)
            bl, bt = self.S(10), (self.S(16) if tail_side == 'top' else self.S(4))
            md.rounded_rectangle([bl, bt, bl + aw, bt + ah], radius=self.S(13), fill=255)
            tx = bl + aw // 2
            if tail_side == 'bottom':
                md.polygon([(tx - self.S(8), bt + ah - self.S(3)), (tx + self.S(8), bt + ah - self.S(3)), (tx, bt + ah + self.S(15))], fill=255)
            else:
                md.polygon([(tx - self.S(8), bt + self.S(3)), (tx + self.S(8), bt + self.S(3)), (tx, bt - self.S(15))], fill=255)
            dil = mask.filter(ImageFilter.MaxFilter(2 * max(1, self.S(1.5)) + 1))
            b_a = np.zeros((box.height, box.width, 4), dtype=np.uint8); b_a[:,:,:3] = (245, 190, 110); b_a[:,:,3] = np.array(dil)
            f_a = np.zeros((box.height, box.width, 4), dtype=np.uint8); f_a[:,:,:3] = (36, 25, 70); f_a[:,:,3] = np.array(mask)
            box.alpha_composite(Image.fromarray(b_a, 'RGBA')); box.alpha_composite(Image.fromarray(f_a, 'RGBA'))
            d = ImageDraw.Draw(box)
            d.text((bl + self.S(12), bt + self.S(8)), '想请你批准一件事', font=self.font(10.5, True), fill=(255, 205, 120, 255))
            d.text((bl + self.S(12), bt + self.S(28)), goal_clean[:18], font=self.font(11), fill=(248, 244, 255, 255))
            r_big = int(12.5 * self.us)
            yb = bt + ah - int(18 * self.us)
            x1 = bl + int(28 * self.us); x2 = x1 + int(34 * self.us); x3 = x2 + int(30 * self.us)
            d.ellipse([x1-r_big, yb-r_big, x1+r_big, yb+r_big], fill=(22, 163, 116, 255))
            sk = int(5*self.us)
            d.line([(x1-sk, yb), (x1-sk//3, yb+sk//2), (x1+sk, yb-sk)], fill=(255,255,255,255), width=max(2, int(self.us)))
            d.ellipse([x2-r_big, yb-r_big, x2+r_big, yb+r_big], fill=(225, 60, 100, 245))
            xs = int(4*self.us)
            d.line([(x2-xs, yb-xs), (x2+xs, yb+xs)], fill=(255,255,255,255), width=max(2, int(self.us)))
            d.line([(x2-xs, yb+xs), (x2+xs, yb-xs)], fill=(255,255,255,255), width=max(2, int(self.us)))
            rs = int(10 * self.us)
            d.ellipse([x3-rs, yb-rs, x3+rs, yb+rs], fill=(100, 84, 158, 245))
            d.text((x3 - self.S(5), yb - self.S(9)), '…', font=self.font(10, True), fill=(240,235,255,255))
            d.text((x3 + rs + self.S(6), yb - self.S(7)), '批准/拒/稍后', font=self.font(9), fill=(205, 192, 238, 255))

            bx_root = -box.width // 2 + horiz_shift
            by_root = (stack_edge_y - (tail_side == 'bottom' and (bt + ah + self.S(15)) or (bt - self.S(15)))) if dir_y == -1 else (stack_edge_y + (self.S(15) if tail_side == 'top' else 0) - (bt if tail_side == 'top' else 0))
            # Simplify exact anchor:
            tail_tip_y_in_box = (bt + ah + self.S(15)) if tail_side == 'bottom' else (bt - self.S(15))
            tip_target_y = ear_tip_y_rel - self.S(4) if dir_y == -1 else foot_bot_y_rel + self.S(4)
            by_root = int(tip_target_y - tail_tip_y_in_box)
            items.append((box, bx_root, by_root))
            hot_rel.append(('appr_ok', bx_root + x1 - r_big, by_root + yb - r_big, bx_root + x1 + r_big, by_root + yb + r_big, 'appr_ok'))
            hot_rel.append(('appr_no', bx_root + x2 - r_big, by_root + yb - r_big, bx_root + x2 + r_big, by_root + yb + r_big, 'appr_no'))
            hot_rel.append(('appr_later', bx_root + x3 - rs, by_root + yb - rs, bx_root + x3 + rs, by_root + yb + rs, 'appr_later'))

        # 5) 小猪本身图层放在 items 之上？气泡尖已在耳尖外不重叠 -> 先画猪，再叠临时气泡与按钮，确保交互按钮永远不被猪盖住！
        # (如果气泡在下方则尖在脚底下方也不重叠)

        # 6) 临时说话气泡（带三角尖、无标签、到期淡出；支持向上或向下）
        now = time.time()
        active = []
        for b in self.bubbles:
            if b.get('_hover_until', 0) > now:
                b['born'] = now - max(0, b['ttl'] - 2.0)
            if now - b['born'] < b['ttl']:
                active.append(b)
        while len(active) > 2:
            active.pop(0)
        self.bubbles = active

        # 输出气泡的位置基线：如果上方无附件从耳尖起，若上方有输入/审批则接在其上方
        attach_items_only = len(items)
        bub_anchor_y = stack_edge_y if self.attachment in (None, 'radial', 'confirm_exit') else stack_edge_y
        if self.attachment in (None, 'radial', 'confirm_exit'):
            bub_anchor_y = (ear_tip_y_rel - self.S(4)) if dir_y == -1 else (foot_bot_y_rel + self.S(4))

        placed_bubbles = []
        cur_edge = bub_anchor_y
        for idx, b in enumerate(reversed(active)):
            age = now - b['born']
            remain = b['ttl'] - age
            fade = max(0.0, min(1.0, remain / 1.5, age / 0.25 if age < 0.25 else 1.0))
            # tip_dx shifts bubble body horizontally while tail still points back toward pig center (horiz_shift 方向时尾尖指向猪)
            b_img, tip_loc = self._bubble_img(b['text'], tip_dx_logical=-(dir_x * 38), tail_side=tail_side, fade=fade)
            tip_target_y = ear_tip_y_rel - self.S(4) if dir_y == -1 else foot_bot_y_rel + self.S(4)
            # For stacked bubble when idx>0, place above previous bubble without overlap
            if idx == 0 and self.attachment not in ('input', 'approval'):
                bx_root = int(-tip_loc[0] + horiz_shift * 0.6)
                by_root = int(tip_target_y - tip_loc[1])
                cur_edge = by_root if dir_y == -1 else (by_root + b_img.height)
            else:
                bx_root = int(-b_img.width // 2 + horiz_shift * 0.7)
                by_root = int(cur_edge - b_img.height + self.S(4)) if dir_y == -1 else int(cur_edge - self.S(4))
                cur_edge = by_root if dir_y == -1 else (by_root + b_img.height)
            placed_bubbles.append((b_img, bx_root, by_root))

        # 固定包围盒只取决于附件类型与气泡宽度桶（不随 30fps 骨骼动作逐帧变化 -> 零抖动）
        min_x = pig_left_rel - self.S(12)
        min_y = pig_top_rel - self.S(12)
        max_x = pig_left_rel + pw + self.S(12)
        max_y = pig_top_rel + ph + self.S(12)
        all_draw_items = list(items)
        if self.attachment not in ('input', 'approval', 'confirm_exit', 'radial') or dir_y == -1:
            # If bubbles overlap attachment vertically when below, keep it simple: stack order handled via cur_edge; include bubbles in bounds
            pass
        all_draw_items += placed_bubbles
        all_draw_items += self._radial_menu_items
        hot_rel += self._radial_menu_hot
        for im, x, y in all_draw_items:
            min_x = min(min_x, x); min_y = min(min_y, y)
            max_x = max(max_x, x + im.width); max_y = max(max_y, y + im.height)
        pad = self.S(8)
        off_x, off_y = -min_x + pad, -min_y + pad
        W, H = int(max_x - min_x + pad*2), int(max_y - min_y + pad*2)

        canvas = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        # Pig drawn first; bubbles & input & approval buttons drawn on top so never occluded by pig
        canvas.alpha_composite(pig_layer, (int(round(pig_left_rel + off_x)), int(round(pig_top_rel + off_y))))
        for im, x, y in all_draw_items:
            canvas.alpha_composite(im, (int(round(x + off_x)), int(round(y + off_y))))

        self.hot = [(k, x0 + off_x, y0 + off_y, x1 + off_x, y1 + off_y, cb) for (k, x0, y0, x1, y1, cb) in hot_rel]
        if self._input_geom_rel and self._input_box_rel:
            gx0, gy0, gx1, gy1, gscroll = self._input_geom_rel
            self._input_geom = (gx0 + off_x, gy0 + off_y, gx1 + off_x, gy1 + off_y, gscroll)
            bx0, by0, bx1, by1 = self._input_box_rel
            self._input_box_canvas = (bx0 + off_x, by0 + off_y, bx1 + off_x, by1 + off_y)
        else:
            self._input_geom = None
            self._input_box_canvas = None
        # Pig power switch hot region (canvas coords)
        ps_cx = (pr_x + pig_left_rel) + off_x
        ps_cy = (pr_y + pig_top_rel) + off_y
        ps_r = pr_r + self.S(4)
        self._power_hot_canvas = (ps_cx - ps_r, ps_cy - ps_r, ps_cx + ps_r, ps_cy + ps_r)
        self.hot.append(('power_switch', *self._power_hot_canvas, 'power_switch'))

        # Pig clickable body rect (canvas coords)
        self._pig_rect_canvas = (
            int(off_x + pig_left_rel + pig_rect_l[0]), int(off_y + pig_top_rel + pig_rect_l[1]),
            int(off_x + pig_left_rel + pig_rect_l[2]), int(off_y + pig_top_rel + pig_rect_l[3]),
        )
        self._off_x, self._off_y = int(off_x), int(off_y)
        self._dir_state = (dir_y, dir_x)
        return canvas

    def _draw_task_circle(self, item, R, label_above=False):
        self._label_above = label_above
        label = item.get('label', '动作')
        kind = item.get('kind', 'plugin')
        lf = self.font(13, True)
        tw0 = d0 = ImageDraw.Draw(Image.new('RGBA', (4, 4))).textlength(label, font=lf)
        lw0 = int(tw0 + self.S(14))
        dsize = max(int(2 * R + self.S(14)), lw0 + self.S(16))
        extra_top = self.S(28) if label_above else 0
        img = Image.new('RGBA', (dsize, dsize + self.S(28) + extra_top), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)
        cx, cy = dsize // 2, R + self.S(6) + extra_top
        bg = (102, 72, 210, 245) if kind == 'skin' else ((86, 58, 184, 248) if kind == 'radial_toggle' else (36, 27, 76, 242))
        ol = (255, 170, 220, 240) if kind == 'skin' else (182, 156, 255, 230)
        d.ellipse([cx - R, cy - R, cx + R, cy + R], fill=bg, outline=ol, width=max(2, int(self.us * 1.4)))

        if kind == 'skin':
            th = self.thumbs.get('mochi' if self.skin == 'mecha' else 'mecha')
            if th is not None:
                th = th.copy(); th.thumbnail((int(R * 1.35), int(R * 1.35)))
                img.alpha_composite(th, (cx - th.width // 2, cy - th.height // 2))
        elif kind == 'radial_toggle':
            # 扇形展开图标：三条放射线 + 三个端点圆点
            for deg in (-135, -90, -45):
                ar = math.radians(deg)
                ex, ey = cx + math.cos(ar) * R * 0.56, cy + math.sin(ar) * R * 0.56
                d.line([(cx, cy + R * 0.22), (ex, ey)], fill=(236, 226, 255, 255), width=max(2, int(1.8 * self.us)))
                rr = int(R * 0.16)
                d.ellipse([ex - rr, ey - rr, ex + rr, ey + rr], fill=(236, 226, 255, 255))
            rb = int(R * 0.18)
            d.ellipse([cx - rb, cy + R * 0.22 - rb, cx + rb, cy + R * 0.22 + rb], fill=(255, 170, 220, 255))
        elif kind == 'voice':
            mw, mh = int(R * 0.42), int(R * 0.66)
            d.rounded_rectangle([cx - mw, cy - mh - int(2 * self.us), cx + mw, cy + int(2 * self.us)], radius=mw, fill=(226, 212, 255, 255))
            uw = int(R * 0.68)
            d.arc([cx - uw, cy - uw, cx + uw, cy + int(uw * 0.9)], start=15, end=165, fill=(226, 212, 255, 255), width=max(2, int(self.us)))
            d.line([(cx, cy + int(uw * 0.7)), (cx, cy + int(uw * 1.05))], fill=(226, 212, 255, 255), width=max(2, int(self.us)))
        else:
            r1 = int(R * 0.62)
            pts = []
            for i in range(8):
                a = math.pi / 4 * i
                rr = r1 if i % 2 == 0 else int(R * 0.24)
                pts.append((cx + math.cos(a) * rr, cy + math.sin(a) * rr))
            d.polygon(pts, fill=(216, 192, 255, 255))

        tw = d.textlength(label, font=lf)
        lw = int(tw + self.S(14))
        lx = cx - lw // 2
        ly = (cy - R - self.S(30)) if label_above else (cy + R + self.S(5))
        d.rounded_rectangle([lx, ly, lx + lw, ly + self.S(25)], radius=self.S(8), fill=(30, 22, 62, 245))
        d.text((cx - tw / 2, ly + self.S(3)), label, font=lf, fill=(242, 236, 255, 255))
        return img
    # ---------------- Render ----------------
    def render(self):
        if not self.hwnd: return
        img = self._compose()
        w, h = img.size
        arr = np.array(img).astype(np.float32)
        a = arr[:, :, 3:4] / 255.0
        arr[:, :, :3] *= a
        bgra = np.zeros((h, w, 4), dtype=np.uint8)
        bgra[:, :, 0] = arr[:, :, 2].astype(np.uint8)
        bgra[:, :, 1] = arr[:, :, 1].astype(np.uint8)
        bgra[:, :, 2] = arr[:, :, 0].astype(np.uint8)
        bgra[:, :, 3] = arr[:, :, 3].astype(np.uint8)
        raw = bgra.tobytes()

        win_x, win_y = int(self.cur_x) - self._off_x, int(self.cur_y) - self._off_y
        sdc = user32.GetDC(None)
        mdc = gdi32.CreateCompatibleDC(sdc)
        bmi = BITMAPINFO()
        bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.bmiHeader.biWidth = w; bmi.bmiHeader.biHeight = -h
        bmi.bmiHeader.biPlanes = 1; bmi.bmiHeader.biBitCount = 32
        bits = ctypes.c_void_p()
        hbmp = gdi32.CreateDIBSection(mdc, ctypes.byref(bmi), DIB_RGB_COLORS, ctypes.byref(bits), None, 0)
        if hbmp and bits.value:
            ctypes.memmove(bits.value, raw, len(raw))
            old = gdi32.SelectObject(mdc, hbmp)
            dp, sp, sz = POINT(win_x, win_y), POINT(0, 0), SIZE(w, h)
            bf = BLENDFUNCTION(AC_SRC_OVER, 0, 255, AC_SRC_ALPHA)
            user32.UpdateLayeredWindow(self.hwnd, sdc, ctypes.byref(dp), ctypes.byref(sz), mdc, ctypes.byref(sp), 0, ctypes.byref(bf), ULW_ALPHA)
            self._win_origin_x, self._win_origin_y = win_x, win_y
            self._win_w, self._win_h = w, h
            gdi32.SelectObject(mdc, old); gdi32.DeleteObject(hbmp)
        gdi32.DeleteDC(mdc); user32.ReleaseDC(None, sdc)
        self._alpha_map = np.array(img.getchannel('A'))
        if self.attachment == 'input' and self._input_geom:
            self._position_ime()
        self._export_debug()

    def _export_debug(self):
        if not self.debug_state_path: return
        try:
            st = {
                'attachment': self.attachment, 'pet_state': self.pet_state, 'skin': self.skin,
                'anim': self._last_anim[0], 'frame': self._last_anim[1], 'use3d': self.player is not None,
                'facing': self._last_facing,
                'screenW': user32.GetSystemMetrics(0), 'screenH': user32.GetSystemMetrics(1),
                'curX': self.cur_x, 'curY': self.cur_y, 'winLeft': self._win_origin_x, 'winTop': self._win_origin_y,
                'imgW': self._win_w, 'imgH': self._win_h, 'inputText': self.input_text,
                'cursorPos': self.cursor_pos, 'selStart': self.sel_start, 'composing': self.composing, 'radialExpanded': self._radial_expanded, 'lastLasso': self.last_lasso_result, 'lassoDbg': self.last_lasso_debug, 'dragStart': getattr(self, '_drag_start_screen', None), 'offXY': [self._off_x, self._off_y], 'traceLen': len(self._trace_path), 'dragActive': self._drag_active, 'isDragging': self._is_dragging,
                'bubbles': [b['text'] for b in self.bubbles], 'lastReply': self.last_reply,
                'dir': list(self._dir_state), 'radialLabels': [i['label'] for i in self.radial_actions],
                'hot': [(k, x0, y0, x1, y1, p if isinstance(p, str) or isinstance(p, dict) else None) for (k, x0, y0, x1, y1, p) in self.hot],
                'pigRect': list(self._pig_rect_canvas), 'inputBox': list(self._input_box_canvas) if self._input_box_canvas else None, 'inputGeom': list(self._input_geom) if self._input_geom else None,
                'powerHot': list(self._power_hot_canvas),
            }
            Path(self.debug_state_path).write_text(json.dumps(st, ensure_ascii=False), encoding='utf-8')
        except Exception:
            pass

    # ---------------- Actions ----------------
    def _open_input(self):
        self._poke_anim_until = 0.0
        self.state_until = 0.0
        self.attachment = 'input'
        self.input_text = ''
        self.cursor_pos = 0
        self.sel_start = 0
        self.composing = ''
        self._text_scroll = 0.0
        self._undo_stack = []
        self._input_drag_select = False
        self.input_focus = True
        self.input_opened_at = time.time()
        self.pet_state = 'listen'
        self.last_activity_t = time.time()
        ex = user32.GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE)
        user32.SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, ex & ~WS_EX_NOACTIVATE)
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
        self.render()
        user32.SetForegroundWindow(self.hwnd)
        user32.SetFocus(self.hwnd)
        user32.SetFocus(self.hwnd)
        self._position_ime()

    def _close_input(self):
        self.attachment = None
        self.input_focus = False
        self.composing = ''
        self._input_drag_select = False
        try:
            user32.HideCaret(self.hwnd)
            user32.DestroyCaret()
            self._caret_created = False
        except Exception:
            pass
        ex = user32.GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE)
        user32.SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE)
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST if self.topmost else HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
        if self.pet_state == 'listen':
            self.pet_state = 'idle'
        self.render()

    def _send_input(self):
        txt = self.input_text.strip()
        self.input_text = ''
        self.cursor_pos = 0
        self.sel_start = 0
        self.composing = ''
        self._text_scroll = 0.0
        self._close_input()
        self.last_activity_t = time.time()
        if not txt:
            return
        self.pet_state = 'thinking'
        self._push_bubble('让我想一想…', ttl=3.0)
        self.render()

        def work():
            try:
                self._http('POST', '/v1/pet/history', {'item': {'role': 'user', 'text': txt}}, timeout=6)
                r = self._http('POST', '/v1/pet/chat', {'message': txt}, timeout=60)
                ans = r.get('answer') or '收到啦～'
                had_err = False
            except Exception:
                ans = '暂时连不上本地核心服务，等下再叫我吧'
                had_err = True
            self.last_reply = ans
            try:
                self._http('POST', '/v1/pet/history', {'item': {'role': 'pet', 'text': ans}}, timeout=5)
            except Exception:
                pass
            self.pet_state = 'error' if had_err else 'happy'
            self.state_until = time.time() + (2.6 if had_err else 4.5)
            self.last_activity_t = time.time()
            self.bubbles = [b for b in self.bubbles if '想一想' not in b['text']]
            self._push_bubble(ans, ttl=13.0)
            user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
        threading.Thread(target=work, daemon=True).start()
    def _push_bubble(self, text, ttl=8.0):
        self.bubbles.append({'text': str(text), 'born': time.time(), 'ttl': float(ttl)})

    def _toggle_radial(self):
        self.last_activity_t = time.time()
        if self.attachment == 'radial':
            if self._radial_expanded:
                self._radial_expanded = False      # 第一次再右键：收起菜单
            else:
                self.attachment = None              # 第二次右键：完全关掉
        else:
            if self.attachment == 'input':
                self._close_input()
            self._refresh_radial_actions()
            self.bubbles = []                      # 打开菜单时收起临时气泡，避免气泡挡住菜单或标签
            self._radial_expanded = True            # 右键直接展开扇形菜单，并提供「收起菜单」圆钮
            self.attachment = 'radial'
        self.render()

    def _invoke_radial_item(self, item):
        self.last_activity_t = time.time()
        kind = item.get('kind')
        if kind == 'radial_toggle':
            self.bubbles = []
            self._radial_expanded = not self._radial_expanded
            self.render()
            return
        self.attachment = None
        if kind == 'skin' or item.get('id') == 'skin':
            nxt = 'mochi' if self.skin == 'mecha' else 'mecha'
            if not self._skin_ready(nxt):
                self._push_bubble('这套装甲还在渲染中，稍后再试～', ttl=4.0)
                self.render()
                return
            self.skin = nxt
            self._init_player()
            self.pet_state = 'happy'; self.state_until = time.time() + 2.6
            self._push_bubble('暗夜装甲来啦～' if nxt == 'mochi' else '白青装甲归位！', ttl=4.5)
            def work():
                try: self._http('POST', '/v1/pet/skin', {'skin': nxt}, timeout=5)
                except Exception: pass
            threading.Thread(target=work, daemon=True).start()
        else:
            rid = item.get('id')
            label = item.get('label', '动作')
            self.pet_state = 'thinking'
            self.state_until = 0.0
            def work():
                try:
                    r = self._http('POST', '/v1/pet/radial-actions', {'action': 'invoke', 'id': rid}, timeout=30)
                    hint = r.get('hint') or r.get('summaryText') or f'「{label}」已触发'
                    ok = True
                except Exception:
                    hint = f'「{label}」暂时连不上后端'
                    ok = False
                self.pet_state = 'idle' if ok else 'error'
                self.state_until = time.time() + (2.0 if ok else 2.6)
                self._push_bubble(hint, ttl=8.0)
                user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
            threading.Thread(target=work, daemon=True).start()
        self.render()
    def _trigger_wake(self):
        # 敲击唤醒：播放伸懒腰→抖耳→小跳落地的骨骼动画，冒短气泡后恢复待机
        self.last_activity_t = time.time()
        self.pet_state = 'love'
        self.state_until = time.time() + 1.7
        if self.rig is not None: self.rig.trigger_ear_twitch(1.4)
        self._push_bubble('醒啦！精神满满～', ttl=4.5)
        self.render()

    def _approve_once(self):
        a = self.current_approval
        self.attachment = None; self.current_approval = None
        self.last_activity_t = time.time()
        if a:
            tid = a.get('taskId')
            self.dismissed_ids.add(str(tid))
            self.pet_state = 'thinking'
            def work():
                ok = False
                try:
                    r = self._http('POST', '/v1/approvals/resolve', {'taskId': tid, 'decision': 'approve_once'}, timeout=40)
                    ok = (r.get('status') == 'succeeded')
                except Exception: pass
                self.pet_state = 'happy' if ok else 'idle'
                self.state_until = time.time() + 4.0
                self._push_bubble('已办好啦！' if ok else '没能跑完这件事…', ttl=6.0)
                user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
            threading.Thread(target=work, daemon=True).start()
        self.render()

    def _deny_once(self):
        a = self.current_approval
        self.attachment = None; self.current_approval = None
        self.last_activity_t = time.time()
        if a:
            tid = a.get('taskId')
            self.dismissed_ids.add(str(tid))
            def work():
                try: self._http('POST', '/v1/approvals/resolve', {'taskId': tid, 'decision': 'deny'}, timeout=15)
                except Exception: pass
                user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
            threading.Thread(target=work, daemon=True).start()
        self._push_bubble('帮你拒绝啦～', ttl=5.0)
        self.render()

    def _later_approval(self):
        if self.current_approval: self.dismissed_ids.add(str(self.current_approval.get('taskId')))
        self.attachment = None; self.current_approval = None
        self.render()

    def _poll_loop(self):
        last_radial_refresh = time.time()
        while getattr(self, '_running', True):
            time.sleep(3.0)
            if time.time() - last_radial_refresh > 30:
                last_radial_refresh = time.time()
                self._refresh_radial_actions()
            try:
                items = self._http('GET', '/v1/approvals', timeout=4).get('items') or []
                candidates = [i for i in items if str(i.get('taskId')) not in self.dismissed_ids]
                if candidates:
                    chosen = candidates[0]
                    if self.attachment != 'approval' or not self.current_approval or self.current_approval.get('taskId') != chosen.get('taskId'):
                        if self.attachment in ('input', 'confirm_exit'):
                            continue
                        self.current_approval = chosen
                        self.attachment = 'approval'
                        self.pet_state = 'idle'
                        self.last_activity_t = time.time()
                        user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
                else:
                    if self.attachment == 'approval':
                        self.attachment = None; self.current_approval = None
                        user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
            except Exception:
                pass

    def _read_clipboard_text(self):
        if not user32.OpenClipboard(self.hwnd): return ''
        try:
            h = user32.GetClipboardData(CF_UNICODETEXT)
            if not h: return ''
            p = kernel32.GlobalLock(h)
            if not p: return ''
            try: return ctypes.wstring_at(p).replace('\r', '')
            finally: kernel32.GlobalUnlock(h)
        finally: user32.CloseClipboard()

    # ---------------- 输入编辑辅助 ----------------
    def _has_sel(self):
        return self.cursor_pos != self.sel_start

    def _sel_range(self):
        return (min(self.cursor_pos, self.sel_start), max(self.cursor_pos, self.sel_start))

    def _push_undo(self):
        self._undo_stack.append((self.input_text, self.cursor_pos))
        if len(self._undo_stack) > 60:
            self._undo_stack.pop(0)

    def _replace_sel(self, s, record_undo=True):
        if record_undo:
            self._push_undo()
        a, b = self._sel_range()
        self.input_text = self.input_text[:a] + s + self.input_text[b:]
        self.cursor_pos = a + len(s)
        self.sel_start = self.cursor_pos

    def _move_cursor(self, new_pos, extend_sel=False):
        new_pos = max(0, min(len(self.input_text), new_pos))
        if not extend_sel:
            self.sel_start = new_pos
        self.cursor_pos = new_pos

    def _x_to_pos(self, client_x):
        """把鼠标客户区 x 精确换算成字符插入位置（按字符中点判定，考虑横向滚动）。"""
        if not self._input_geom:
            return len(self.input_text)
        gx0, _, _, _, scroll = self._input_geom
        f_in = self.font(14, False)
        rel = client_x - gx0 + scroll
        text = self.input_text
        n = len(text)
        lo, hi = 0, n
        while lo < hi:
            mid = (lo + hi) // 2
            w_mid = f_in.getlength(text[:mid + 1])
            if rel < w_mid:
                hi = mid
            else:
                # 检查 mid 右边界是否已越过 rel（针对宽字符边界精度）
                lo = mid + 1
        # lo 是右边界 <= rel 的最近字符右端索引，比较它与前一个字符中点
        # 最稳且快（输入框内 <300 字）：直接线性找第一个中点大于 rel 的位置
        for i in range(n + 1):
            left = f_in.getlength(text[:i])
            right = f_in.getlength(text[:i + 1]) if i < n else left + 20.0
            if rel <= (left + right) / 2.0:
                return i
        return n

    def _select_word_at(self, pos):
        text = self.input_text
        n = len(text)
        if not text:
            return
        pos = max(0, min(n - 1, pos))
        def is_word(ch):
            return ch.isascii() and (ch.isalnum() or ch == '_')
        a = b = pos
        if text[pos].isascii() and is_word(text[pos]):
            while a > 0 and text[a - 1].isascii() and is_word(text[a - 1]):
                a -= 1
            while b < n and text[b].isascii() and is_word(text[b]):
                b += 1
        else:
            # 中文/符号：选中相邻 4 个字（方便直接替换一小段）
            a = max(0, pos - 1)
            b = min(n, pos + 3)
        self.sel_start = a
        self.cursor_pos = b

    def _write_clipboard(self, text):
        if not text or not user32.OpenClipboard(self.hwnd):
            return
        try:
            user32.EmptyClipboard()
            data = (text + '\0').encode('utf-16-le')
            h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
            if h:
                p = kernel32.GlobalLock(h)
                if p:
                    ctypes.memmove(p, data, len(data))
                    kernel32.GlobalUnlock(h)
                    user32.SetClipboardData(CF_UNICODETEXT, h)
        finally:
            user32.CloseClipboard()

    # ---------------- IME 定位（让拼音候选窗跟在输入框光标正下方） ----------------
    def _position_ime(self):
        if self.attachment != 'input' or not self._input_geom:
            return
        gx0, gy0, gx1, gy1, scroll = self._input_geom
        f_in = self.font(14, False)
        before_w = f_in.getlength(self.input_text[:max(0, min(len(self.input_text), self.cursor_pos))])
        comp_w = f_in.getlength(self.composing) if self.composing else 0.0
        caret_cx = gx0 - scroll + before_w + (comp_w if self.composing else 0)
        caret_cx = max(gx0, min(gx1 - 4, caret_cx))
        cx_i, cy_top, cy_bot = int(round(caret_cx)), int(gy0), int(gy1)
        ch = max(10, int(gy1 - gy0) - 6)
        # 1) 系统真实 Caret：TSF 微软拼音通过它定位候选窗（此前没建 caret，候选窗就跑屏幕别处了）
        try:
            if not getattr(self, '_caret_created', False):
                user32.CreateCaret(self.hwnd, None, max(2, int(1.5 * self.us)), ch)
                self._caret_created = True
            user32.SetCaretPos(cx_i + int(2 * self.us), cy_top + 3)
            if self.input_focus:
                user32.ShowCaret(self.hwnd)
            else:
                user32.HideCaret(self.hwnd)
        except Exception:
            pass
        # 2) IMM32 组合窗与候选窗位置（注意坐标用「客户区坐标」而不是屏幕坐标！）
        imc = imm32.ImmGetContext(self.hwnd)
        if imc:
            try:
                cf = COMPOSITIONFORM()
                cf.dwStyle = CFS_RECT
                cf.ptCurrentPos = POINT(cx_i, cy_bot + self.S(2))
                cf.rcArea = RECT(gx0, gy0 - self.S(2), gx1, gy1 + self.S(2))
                imm32.ImmSetCompositionWindow(imc, ctypes.byref(cf))
                cand = CANDIDATEFORM()
                cand.dwIndex = 0
                cand.dwStyle = 0x0060   # CFS_FORCE_POSITION | CFS_CANDIDATEPOS
                cand.ptCurrentPos = POINT(cx_i, cy_bot + int(6 * self.us))
                cand.rcArea = RECT(gx0, gy0, gx1, gy1)
                imm32.ImmSetCandidateWindow(imc, ctypes.byref(cand))
            finally:
                imm32.ImmReleaseContext(self.hwnd, imc)

    def _ime_set_pos_silent(self):
        try:
            self._position_ime()
        except Exception:
            pass

    # ---------------- 圈选（拖动轨迹构成闭合区域 -> 曲线裁剪截图 -> AI 看图） ----------------
    def _trace_overlay_ensure(self):
        if self._trace_hwnd:
            return self._trace_hwnd
        if getattr(self, '_trace_wndproc_ref', None) is None:
            self._trace_wndproc_ref = WNDPROC_TYPE(lambda hwnd, msg, wp, lp: user32.DefWindowProcW(hwnd, msg, wp, lp))
        cls_name = f"PigLassoTrace_{os.getpid()}"
        wcex = ctypes.create_string_buffer(120)
        try:
            hinst = kernel32.GetModuleHandleW(None)
            # 复用极简 WNDCLASSEX 注册
            class WNDCLASSEX(ctypes.Structure):
                _fields_ = [("cbSize", wt.UINT), ("style", wt.UINT), ("lpfnWndProc", ctypes.c_void_p),
                            ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
                            ("hInstance", wt.HINSTANCE), ("hIcon", wt.HANDLE), ("hCursor", wt.HANDLE),
                            ("hbrBackground", wt.HANDLE), ("lpszMenuName", wt.LPCWSTR),
                            ("lpszClassName", wt.LPCWSTR), ("hIconSm", wt.HANDLE)]
            wc = WNDCLASSEX()
            wc.cbSize = ctypes.sizeof(WNDCLASSEX)
            wc.style = 0
            wc.lpfnWndProc = ctypes.cast(self._trace_wndproc_ref, ctypes.c_void_p).value
            wc.hInstance = hinst
            wc.lpszClassName = cls_name
            atom = user32.RegisterClassExW(ctypes.byref(wc))
            assert atom, 'trace class register failed'
            self._trace_cls_name = cls_name
        except Exception:
            cls_name = getattr(self, '_trace_cls_name', cls_name)
        hwnd = user32.CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE,
            cls_name, '', WS_POPUP, 0, 0, 10, 10, None, None, kernel32.GetModuleHandleW(None), None)
        self._trace_hwnd = hwnd
        return hwnd

    def _draw_trace_overlay(self, poly, close_hint=False, persist=False):
        """用分层透明窗口在屏幕上画圈选曲线；窗口只覆盖轨迹包围盒，开销很小。persist=True 表示仅展示结果不重建 hwnd。"""
        pts = list(poly)
        if len(pts) < 2:
            return
        pad = int(30 * self.ds)
        x0 = min(p[0] for p in pts) - pad
        y0 = min(p[1] for p in pts) - pad
        x1 = max(p[0] for p in pts) + pad
        y1 = max(p[1] for p in pts) + pad
        w, h = int(x1 - x0), int(y1 - y0)
        img = Image.new('RGBA', (w, h), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)
        loc = [(int(px - x0), int(py - y0)) for px, py in pts]
        lw_glow, lw_core = max(6, int(5 * self.ds)), max(3, int(2.5 * self.ds))
        d.line(loc, fill=(124, 92, 255, 85), width=lw_glow, joint='curve')
        d.line(loc, fill=(140, 108, 255, 235), width=lw_core, joint='curve')
        if close_hint:
            # 首尾接近时把闭合段画成虚线，提示「松手即让 AI 看圈内」
            ax, ay = loc[-1]
            bx, by = loc[0]
            dist = math.hypot(bx - ax, by - ay)
            steps = max(1, int(dist // 18))
            for i in range(0, steps, 2):
                t0, t1 = i / steps, min(1.0, (i + 1) / steps)
                d.line([(ax + (bx - ax) * t0, ay + (by - ay) * t0), (ax + (bx - ax) * t1, ay + (by - ay) * t1)],
                       fill=(140, 108, 255, 210), width=lw_core)
        r0 = int(5 * self.ds)
        sx0, sy0 = loc[0]
        d.ellipse([sx0 - r0, sy0 - r0, sx0 + r0, sy0 + r0], fill=(255, 140, 210, 245), outline=(255, 255, 255, 240), width=2)

        hwnd = self._trace_overlay_ensure()
        user32.SetWindowPos(hwnd, HWND_TOPMOST, int(x0), int(y0), w, h, SWP_NOACTIVATE)
        arr = np.array(img).astype(np.float32)
        a = arr[:, :, 3:4] / 255.0
        arr[:, :, :3] *= a
        bgra = np.zeros((h, w, 4), dtype=np.uint8)
        bgra[:, :, 0] = arr[:, :, 2].astype(np.uint8)
        bgra[:, :, 1] = arr[:, :, 1].astype(np.uint8)
        bgra[:, :, 2] = arr[:, :, 0].astype(np.uint8)
        bgra[:, :, 3] = arr[:, :, 3].astype(np.uint8)
        sdc = user32.GetDC(None)
        mdc = gdi32.CreateCompatibleDC(sdc)
        bmi = BITMAPINFO()
        bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.bmiHeader.biWidth = w; bmi.bmiHeader.biHeight = -h
        bmi.bmiHeader.biPlanes = 1; bmi.bmiHeader.biBitCount = 32
        bits = ctypes.c_void_p()
        hbmp = gdi32.CreateDIBSection(mdc, ctypes.byref(bmi), DIB_RGB_COLORS, ctypes.byref(bits), None, 0)
        if hbmp and bits.value:
            ctypes.memmove(bits.value, bgra.tobytes(), w * h * 4)
            old = gdi32.SelectObject(mdc, hbmp)
            dp, sp, sz = POINT(int(x0), int(y0)), POINT(0, 0), SIZE(w, h)
            bf = BLENDFUNCTION(AC_SRC_OVER, 0, 255, AC_SRC_ALPHA)
            user32.UpdateLayeredWindow(hwnd, sdc, ctypes.byref(dp), ctypes.byref(sz), mdc, ctypes.byref(sp), 0, ctypes.byref(bf), ULW_ALPHA)
            gdi32.SelectObject(mdc, old); gdi32.DeleteObject(hbmp)
        gdi32.DeleteDC(mdc); user32.ReleaseDC(None, sdc)
        user32.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
        self._trace_rect = (int(x0), int(y0), int(x1), int(y1))

    def _hide_trace_overlay(self):
        if self._trace_hwnd:
            try:
                user32.DestroyWindow(self._trace_hwnd)
            except Exception:
                pass
            self._trace_hwnd = None

    @staticmethod
    def _lasso_geometry(pts):
        """返回 (perimeter, area, gap, closed_polygon)：判断轨迹是否近似闭合圈。"""
        if len(pts) < 8:
            return 0.0, 0.0, 1e9, pts
        perim = 0.0
        for i in range(len(pts) - 1):
            perim += math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
        poly = list(pts)
        # 把首尾用直线段补齐，参与多边形面积与裁剪
        gap = math.hypot(poly[0][0] - poly[-1][0], poly[0][1] - poly[-1][1])
        area = 0.0
        n = len(poly)
        for i in range(n):
            x1, y1 = poly[i]
            x2, y2 = poly[(i + 1) % n]
            area += x1 * y2 - x2 * y1
        return perim, abs(area) * 0.5, gap, poly

    @staticmethod
    def _find_closed_loop(pts):
        """从轨迹末尾向前回溯找最后一个近似闭合环（允许从抓起点到圈区有一段引线）。
        返回闭合多边形或 None。"""
        n = len(pts)
        if n < 12:
            return None
        end = pts[-1]
        # 从靠后的历史点开始往更早找，优先最贴近末尾的闭合环
        for k in range(n - 10, -1, -1):
            d = math.hypot(pts[k][0] - end[0], pts[k][1] - end[1])
            if d > 260:
                continue
            seg = pts[k:] + [end]
            perim, area, _, _ = MinimalDesktopPet._lasso_geometry(seg)
            if perim < 600 or area < 16000:
                continue
            if d < max(140.0, perim * 0.22):
                return seg
        return None

    def _handle_drag_release(self):
        path = list(self._trace_path)
        self._trace_path = []
        self._hide_trace_overlay()
        poly = self._find_closed_loop(path) if self.attachment is None and self.pet_state not in ('thinking', 'lounge', 'rest') else None
        self.last_lasso_debug = dict(len=len(path), first=path[0] if path else None, last=path[-1] if path else None, foundLoop=([round(v, 1) for v in self._lasso_geometry(poly)[0:2]] if poly else None), attach=self.attachment, pstate=self.pet_state)
        if self.attachment is not None or self.pet_state in ('thinking', 'lounge', 'rest'):
            self.render()
            return False
        if not poly:
            self.render()
            return False
        def capture_and_ask():
            try:
                # 短暂隐藏小猪窗口与轨迹，保证截图里只有干净的屏幕内容
                user32.ShowWindow(self.hwnd, SW_HIDE)
                time.sleep(0.22)
                xs = [p[0] for p in poly]
                ys = [p[1] for p in poly]
                bx0, by0 = max(0, int(min(xs)) - 4), max(0, int(min(ys)) - 4)
                bx1, by1 = int(max(xs)) + 4, int(max(ys)) + 4
                bw, bh = max(8, bx1 - bx0), max(8, by1 - by0)
                shot = ImageGrab.grab(bbox=(bx0, by0, bx1, by1), all_screens=True).convert('RGBA')
            finally:
                user32.ShowWindow(self.hwnd, SW_SHOWNOACTIVATE)
            try:
                # 曲线裁剪：多边形内部保留原图，外部透明
                mask = Image.new('L', (bw, bh), 0)
                md = ImageDraw.Draw(mask)
                md.polygon([(p[0] - bx0, p[1] - by0) for p in poly], fill=255)
                cut = shot.copy()
                cut.putalpha(mask)
                # 再补一圈淡淡描边便于预览辨认边界
                od = ImageDraw.Draw(cut)
                od.line([(p[0] - bx0, p[1] - by0) for p in poly] + [(poly[0][0] - bx0, poly[0][1] - by0)],
                        fill=(124, 92, 255, 230), width=3)
                # 发送给视觉模型用白底合成（对模型最稳）+ 缩放到最长边 1280
                white = Image.new('RGB', (bw, bh), (255, 255, 255))
                white.paste(shot, (0, 0), mask)
                if max(white.size) > 1280:
                    white.thumbnail((1280, 1280), Image.Resampling.LANCZOS)
                out_dir = Path('D:/Work/PIG/data/captures')
                out_dir.mkdir(parents=True, exist_ok=True)
                ts = int(time.time() * 1000)
                white.save(out_dir / f'lasso_{ts}.jpg', quality=88)
                cut.save(out_dir / f'lasso_{ts}_cutout.png')
                buf = _io.BytesIO()
                white.save(buf, format='JPEG', quality=88)
                data_uri = 'data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode('ascii')
            except Exception as e:
                self.pet_state = 'error'; self.state_until = time.time() + 2.5
                self._push_bubble('截图失败了：' + str(e)[:40], ttl=6.0)
                user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
                return

            try:
                r = self._http('POST', '/v1/pet/vision', {
                    'image': data_uri,
                    'prompt': '用户用鼠标在屏幕上圈出了这块区域。请告诉我圈里是什么内容；如果是文字，请提炼它的重点；如果是界面/图表/代码，请用一句话说明它在干什么。控制在 120 字内。',
                }, timeout=70)
                ans = r.get('answer') or r.get('message') or '我看过啦，但没读出具体内容～'
                ok = bool(r.get('ok', True)) and bool(r.get('answer'))
                self.last_lasso_result = ans
                self.pet_state = 'happy' if ok else 'error'
            except Exception:
                ans = '看图时连不上模型服务了，等下再圈一次试试'
                self.last_lasso_result = ans
                self.pet_state = 'error'
            self.state_until = time.time() + (4.5 if self.pet_state == 'happy' else 3.0)
            self.last_activity_t = time.time()
            self.bubbles = [b for b in self.bubbles if '我来看看这片区域' not in b['text']]
            self._push_bubble(ans, ttl=15.0)
            try:
                self._http('POST', '/v1/pet/history', {'item': {'role': 'user', 'text': '（圈选了一块屏幕区域给我看）'}}, timeout=4)
                self._http('POST', '/v1/pet/history', {'item': {'role': 'pet', 'text': ans}}, timeout=4)
            except Exception:
                pass
            user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)

        threading.Thread(target=capture_and_ask, daemon=True).start()
        return True
    def _wnd_proc(self, hwnd, msg, wparam, lparam):
        if msg == WM_NCHITTEST:
            if self._drag_active or self._is_dragging:
                return HTCLIENT
            sx = ctypes.c_short(lparam & 0xFFFF).value
            sy = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            rx, ry = sx - self._win_origin_x, sy - self._win_origin_y
            arr = self._alpha_map
            if arr is None or ry < 0 or rx < 0 or ry >= arr.shape[0] or rx >= arr.shape[1]:
                return HTTRANSPARENT
            return HTCLIENT if int(arr[ry, rx]) >= 32 else HTTRANSPARENT

        if msg == WM_LBUTTONDOWN:
            lx = ctypes.c_short(lparam & 0xFFFF).value
            ly = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            now = time.time()
            # A) 点在输入框内部：只移动光标/开始框选，绝不拖动小猪
            if self.attachment == 'input' and self._input_box_canvas:
                bx0, by0, bx1, by1 = self._input_box_canvas
                # 让开右侧 × 关闭钮（在输入框外侧）与发送圆钮
                in_send = any(k == 'send_circle' and x0 <= lx <= x1 and y0 <= ly <= y1 for k, x0, y0, x1, y1, _ in self.hot)
                in_close = any(k == 'input_close' and x0 - 8 <= lx <= x1 + 8 and y0 - 8 <= ly <= y1 + 8 for k, x0, y0, x1, y1, _ in self.hot)
                if bx0 - 4 <= lx <= bx1 + 4 and by0 - 6 <= ly <= by1 + 6 and not in_send and not in_close:
                    self._drag_active = False
                    self._input_drag_select = True
                    self.input_focus = True
                    user32.SetFocus(hwnd)
                    pos = self._x_to_pos(lx)
                    self._move_cursor(pos, extend_sel=False)
                    self.render()
                    self._position_ime()
                    user32.SetCapture(hwnd)
                    return 0

            self._drag_start_screen = (self._win_origin_x + lx, self._win_origin_y + ly)
            self._drag_root_screen = (self.cur_x, self.cur_y)
            self._drag_active = True
            self._is_dragging = False; self._dragged = False
            self._drag_dir = 0; self._drag_prev_dx = 0
            self._trace_path = [self._drag_start_screen]
            user32.SetCapture(hwnd)
            for k, x0, y0, x1, y1, cb in self.hot:
                if k == 'input_box' and x0 <= lx <= x1 and y0 <= ly <= y1:
                    self.input_focus = True
                    ex = user32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)
                    user32.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex & ~WS_EX_NOACTIVATE)
                    self.render(); user32.SetFocus(hwnd); self._position_ime()
                    break
            return 0

        if msg == WM_MOUSEMOVE:
            lx_m = ctypes.c_short(lparam & 0xFFFF).value
            ly_m = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            if self._input_drag_select and self.attachment == 'input':
                self.cursor_pos = max(0, min(len(self.input_text), self._x_to_pos(lx_m)))
                self.render()
                self._position_ime()
                return 0

            pr = self._pig_rect_canvas
            if ly_m < pr[1] and pr[0] - self.S(30) <= lx_m <= pr[2] + self.S(30):
                for b in self.bubbles:
                    b['_hover_until'] = time.time() + 1.2

            left_down = (wparam & 1) or ((user32.GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0)
            if self._drag_active and left_down:
                # 用窗口真实屏幕位置 + 消息客户区坐标求当前光标屏幕坐标（对队列延迟稳健）
                _wr = RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(_wr))
                sx_now = _wr.left + lx_m
                sy_now = _wr.top + ly_m
                dx = sx_now - self._drag_start_screen[0]
                dy = sy_now - self._drag_start_screen[1]
                if abs(dx) > 3 or abs(dy) > 3:
                    self._is_dragging = True; self._dragged = True
                    self.last_activity_t = time.time()
                    step = dx - self._drag_prev_dx
                    if abs(step) > 1:
                        self._drag_dir = 1 if step > 0 else -1
                    self._drag_prev_dx = dx
                    if self.attachment in ('radial', 'confirm_exit'):
                        self.attachment = None
                    self.cur_x = self._drag_root_screen[0] + dx
                    self.cur_y = self._drag_root_screen[1] + dy
                    new_wx, new_wy = int(self.cur_x) - self._off_x, int(self.cur_y) - self._off_y
                    user32.SetWindowPos(hwnd, HWND_TOPMOST if self.topmost else HWND_NOTOPMOST, new_wx, new_wy, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
                    self._win_origin_x, self._win_origin_y = new_wx, new_wy
                    if not self._trace_path or math.hypot(sx_now - self._trace_path[-1][0], sy_now - self._trace_path[-1][1]) >= 12:
                        self._trace_path.append((sx_now, sy_now))
                        self._trace_dirty = True
            return 0

        if msg == WM_LBUTTONUP:
            if self._input_drag_select:
                self._input_drag_select = False
                user32.ReleaseCapture()
                self._position_ime()
                return 0
            self._drag_active = False; self._is_dragging = False
            if self._dragged:
                self._dragged = False
                user32.ReleaseCapture()
                self._handle_drag_release()
                return 0
            user32.ReleaseCapture()
            lx = ctypes.c_short(lparam & 0xFFFF).value
            ly = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            now = time.time()

            # 1) Hot regions
            for k, x0, y0, x1, y1, cb in reversed(self.hot):
                if x0 <= lx <= x1 and y0 <= ly <= y1:
                    if k == 'circle':
                        ccx, ccy = (x0 + x1) / 2, (y0 + y1) / 2
                        if ((lx - ccx) ** 2 + (ly - ccy) ** 2) <= ((x1 - x0) / 2) ** 2:
                            self._invoke_radial_item(cb)
                            return 0
                        continue
                    elif k == 'power_switch':
                        self.last_activity_t = now
                        self.attachment = 'confirm_exit' if self.attachment != 'confirm_exit' else None
                        self.render()
                        return 0
                    elif cb == 'send':
                        self._send_input(); return 0
                    elif cb == 'input_close':
                        self.input_text = ''; self.cursor_pos = 0; self.sel_start = 0; self._close_input(); return 0
                    elif cb == 'appr_ok':
                        self._approve_once(); return 0
                    elif cb == 'appr_no':
                        self._deny_once(); return 0
                    elif cb == 'appr_later':
                        self._later_approval(); return 0
                    elif cb == 'exit_ok':
                        self._running = False
                        user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
                        return 0
                    elif cb == 'exit_no':
                        self.attachment = None; self.render(); return 0
                    elif cb == 'input_focus':
                        self.input_focus = True
                        user32.SetFocus(hwnd)
                        pos = self._x_to_pos(lx)
                        self._move_cursor(pos, extend_sel=bool(user32.GetKeyState(VK_SHIFT) & 0x8000))
                        self.render(); self._position_ime()
                        return 0

            pr = self._pig_rect_canvas
            on_pig = pr[0] - self.S(4) <= lx <= pr[2] + self.S(4) and pr[1] - self.S(4) <= ly <= pr[3] + self.S(4)

            if self.attachment == 'input':
                if now - self.input_opened_at < 0.6:
                    return 0
                in_input_near = False
                for k, x0, y0, x1, y1, _ in self.hot:
                    if k in ('input_box', 'send_circle', 'input_close') and (x0 - self.S(14) <= lx <= x1 + self.S(14)) and (y0 - self.S(10) <= ly <= y1 + self.S(10)):
                        in_input_near = True; break
                in_pig_near = (pr[0] - self.S(20) <= lx <= pr[2] + self.S(20)) and (pr[1] - self.S(20) <= ly <= pr[3] + self.S(20))
                if on_pig:
                    user32.SetFocus(hwnd); self.input_focus = True; self.render(); self._position_ime()
                    return 0
                if in_input_near or in_pig_near:
                    return 0
                self._close_input()
                return 0

            if self.attachment in ('radial', 'confirm_exit'):
                self.attachment = None; self.render()
                return 0

            if on_pig:
                if now - self._last_pig_up < 0.45:
                    self._last_pig_up = 0.0
                    self._open_input()
                    return 0
                self._last_pig_up = now
                self.last_activity_t = now
                if self.pet_state in ('lounge', 'rest'):
                    self._trigger_wake()
                else:
                    if self.rig is not None: self.rig.trigger_ear_twitch(1.2)
                    self.pet_state = 'roll'
                    self.state_until = now + 2.6
            return 0

        if msg == WM_LBUTTONDBLCLK:
            lx = ctypes.c_short(lparam & 0xFFFF).value
            ly = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            if self.attachment == 'input' and self._input_box_canvas:
                bx0, by0, bx1, by1 = self._input_box_canvas
                if bx0 - 4 <= lx <= bx1 + 4 and by0 - 6 <= ly <= by1 + 6:
                    self._select_word_at(self._x_to_pos(lx))
                    self.render(); self._position_ime()
                    return 0
            self._open_input()
            return 0
        if msg == WM_RBUTTONUP:
            self._toggle_radial()
            return 0

        if msg == WM_TIMER:
            if wparam == 77:
                user32.KillTimer(hwnd, 77)
                self._position_ime()
                return 0
            now = time.time()
            dt = min(0.1, now - self._last_frame_t)
            self._last_frame_t = now

            # 拖动中：节流画圈选轨迹线（合并多次移动为一帧，绝不阻塞消息处理），并按 ~15fps 更新走路动作
            if self._is_dragging:
                if getattr(self, '_trace_dirty', False) and now - getattr(self, '_last_trace_draw', 0) >= 0.05:
                    self._last_trace_draw = now
                    self._trace_dirty = False
                    if len(self._trace_path) >= 3:
                        perim, area, gap, _ = self._lasso_geometry(self._trace_path)
                        close_hint = len(self._trace_path) >= 12 and area > 18000 and gap < max(200.0, perim * 0.28)
                        try:
                            self._draw_trace_overlay(self._trace_path, close_hint=close_hint)
                        except Exception:
                            pass
                if now - getattr(self, '_last_drag_render', 0) >= 0.066:
                    self._last_drag_render = now
                    self.render()
                return 0

            idle_secs = now - self.last_activity_t
            if (idle_secs > self.sleep_after and self.attachment is None and not self.bubbles
                    and self.pet_state in ('idle',) and not self.state_until):
                self.pet_state = 'lounge'

            if self.state_until and now > self.state_until:
                self.state_until = 0.0
                if self.pet_state in ('happy', 'listen', 'wake', 'love', 'error', 'roll'):
                    self.pet_state = 'idle'

            if self.rig is not None:
                mapped_state = self.pet_state
                if self.pet_state == 'thinking':
                    mapped_state = 'exec'
                elif self.pet_state in ('lounge', 'rest'):
                    mapped_state = 'lounge'
                self.rig.update(mapped_state, dt)
            self.render()
            return 0

        if msg == WM_APP_REFRESH:
            self.render()
            return 0

        if msg == WM_KEYDOWN:
            if self.attachment == 'input':
                self.last_activity_t = time.time()
                shift = bool(user32.GetKeyState(VK_SHIFT) & 0x8000)
                ctrl = bool(user32.GetKeyState(VK_CONTROL) & 0x8000)
                self._position_ime()
                # 正在 IME 组合输入时，方向键/空格/回车先交给输入法选字（VK_PROCESSKEY=0xE5）
                if wparam == 0xE5 or (self.composing and wparam in (VK_RETURN, VK_ESCAPE, 0x20, VK_UP, VK_DOWN, VK_LEFT, VK_RIGHT)):
                    return user32.DefWindowProcW(hwnd, msg, wparam, lparam)
                if wparam == VK_RETURN:
                    self._send_input(); return 0
                elif wparam == VK_ESCAPE:
                    self.input_text = ''; self.cursor_pos = 0; self.sel_start = 0; self.composing = ''; self._close_input(); return 0
                elif wparam == VK_BACK:
                    if self._has_sel():
                        self._replace_sel('')
                    elif self.cursor_pos > 0:
                        del_to = max(0, self.cursor_pos - (20 if ctrl else 1))
                        self.sel_start = del_to
                        self._replace_sel('')
                    self.render(); self._position_ime(); return 0
                elif wparam == VK_DELETE:
                    if self._has_sel():
                        self._replace_sel('')
                    elif self.cursor_pos < len(self.input_text):
                        self.sel_start = self.cursor_pos + 1
                        self._replace_sel('')
                    self.render(); self._position_ime(); return 0
                elif wparam == VK_LEFT:
                    if ctrl:
                        p = self.cursor_pos
                        while p > 0 and not self.input_text[p - 1].isalnum(): p -= 1
                        while p > 0 and self.input_text[p - 1].isalnum(): p -= 1
                        self._move_cursor(p, extend_sel=shift)
                    elif not shift and self._has_sel():
                        self._move_cursor(self._sel_range()[0], extend_sel=False)
                    else:
                        self._move_cursor(self.cursor_pos - 1, extend_sel=shift)
                    self.render(); self._position_ime(); return 0
                elif wparam == VK_RIGHT:
                    if ctrl:
                        p = self.cursor_pos
                        n = len(self.input_text)
                        while p < n and self.input_text[p].isalnum(): p += 1
                        while p < n and not self.input_text[p].isalnum(): p += 1
                        self._move_cursor(p, extend_sel=shift)
                    elif not shift and self._has_sel():
                        self._move_cursor(self._sel_range()[1], extend_sel=False)
                    else:
                        self._move_cursor(self.cursor_pos + 1, extend_sel=shift)
                    self.render(); self._position_ime(); return 0
                elif wparam in (VK_HOME, VK_UP):
                    self._move_cursor(0, extend_sel=shift)
                    self.render(); self._position_ime(); return 0
                elif wparam in (VK_END, VK_DOWN):
                    self._move_cursor(len(self.input_text), extend_sel=shift)
                    self.render(); self._position_ime(); return 0
                elif ctrl and wparam == ord('A'):
                    self.sel_start = 0
                    self.cursor_pos = len(self.input_text)
                    self.render(); self._position_ime(); return 0
                elif ctrl and wparam == ord('C'):
                    a, b = self._sel_range()
                    self._write_clipboard(self.input_text[a:b] if a != b else self.input_text)
                    return 0
                elif ctrl and wparam == ord('X'):
                    a, b = self._sel_range()
                    self._write_clipboard(self.input_text[a:b])
                    if a != b:
                        self._replace_sel('')
                    self.render(); self._position_ime(); return 0
                elif ctrl and wparam == ord('V'):
                    clip = self._read_clipboard_text().replace('\n', ' ')
                    if clip:
                        self._replace_sel(clip[:300])
                    self.render(); self._position_ime(); return 0
                elif ctrl and wparam == ord('Z'):
                    if self._undo_stack:
                        self.input_text, self.cursor_pos = self._undo_stack.pop()
                        self.sel_start = self.cursor_pos
                    self.render(); self._position_ime(); return 0
            elif self.attachment in ('radial', 'confirm_exit') and wparam == VK_ESCAPE:
                self.attachment = None; self.render(); return 0
            return 0

        if msg == WM_CHAR:
            if self.attachment == 'input' and self.input_focus and not self.composing:
                ch = chr(wparam & 0xFFFF)
                if (ch >= ' ' and ord(ch) < 0xD800) or (ord(ch) >= 0xDC00):
                    self._replace_sel(ch)
                    self.render(); self._position_ime()
            return 0

        if msg == WM_IME_SETCONTEXT:
            if self.attachment == 'input' and wparam:
                # 只隐藏系统默认的悬浮拼音串窗（我们在输入框内画），保留候选窗
                lp2 = lparam & ~(0x80000000) & ~0x0008
                return user32.DefWindowProcW(hwnd, msg, wparam, lp2)
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        if msg == WM_IME_STARTCOMPOSITION:
            self.composing = ''
            self._position_ime()
            user32.DefWindowProcW(hwnd, msg, wparam, lparam)
            self._position_ime()
            return 0

        if msg == WM_IME_ENDCOMPOSITION:
            self.composing = ''
            self.render()
            return 0

        if msg == WM_IME_NOTIFY:
            if self.attachment == 'input' and wparam in (IMN_OPENCANDIDATE, IMN_CHANGECANDIDATE):
                self._position_ime()
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        if msg == WM_IME_COMPOSITION:
            if self.attachment == 'input' and self.input_focus:
                imc = imm32.ImmGetContext(hwnd)
                try:
                    if lparam & GCS_RESULTSTR:
                        sz = imm32.ImmGetCompositionStringW(imc, GCS_RESULTSTR, None, 0)
                        res_str = ''
                        if sz and sz > 0:
                            buf = ctypes.create_unicode_buffer(sz // 2 + 2)
                            imm32.ImmGetCompositionStringW(imc, GCS_RESULTSTR, buf, sz)
                            res_str = buf.value
                        self.composing = ''
                        if res_str:
                            self._replace_sel(res_str)
                        self.render()
                    elif lparam & GCS_COMPSTR:
                        sz = imm32.ImmGetCompositionStringW(imc, GCS_COMPSTR, None, 0)
                        comp = ''
                        if sz and sz > 0:
                            buf = ctypes.create_unicode_buffer(sz // 2 + 2)
                            imm32.ImmGetCompositionStringW(imc, GCS_COMPSTR, buf, sz)
                            comp = buf.value
                        self.composing = comp
                        self.render()
                    self._position_ime()
                    # 再延迟一瞬校准一次候选窗（部分输入法在 IME_COMPOSITION 处理完才创建候选窗）
                    user32.SetTimer(hwnd, 77, 45, None)
                finally:
                    imm32.ImmReleaseContext(hwnd, imc)
                return 0
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        if msg == WM_SETFOCUS:
            if self.attachment == 'input':
                self.input_focus = True
                self.render(); self._position_ime()
            return 0
        if msg == WM_KILLFOCUS:
            if self.attachment == 'input':
                self.input_focus = False
                self.render()
            return 0
        if msg == WM_CLOSE:
            self._running = False; user32.DestroyWindow(hwnd); return 0
        if msg == WM_DESTROY:
            user32.PostQuitMessage(0); return 0
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def run(self):
        msg = MSG()
        while self._running:
            r = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
            if r == 0 or r == -1: break
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--backend', default='http://127.0.0.1:17890')
    ap.add_argument('--sprite-dir', default='D:/Work/PIG/design/assets/pig-sprites')
    ap.add_argument('--rig-dir', default='D:/Work/PIG/design/assets/pig-parts-ai/rig2')
    ap.add_argument('--x', type=int, default=None)
    ap.add_argument('--y', type=int, default=None)
    ap.add_argument('--debug-state', default=None)
    ap.add_argument('--sleep-after', type=float, default=45.0)
    args = ap.parse_args()
    app = MinimalDesktopPet(args.backend, Path(args.sprite_dir), Path(args.rig_dir), args.x, args.y, args.debug_state, args.sleep_after)
    app.run()
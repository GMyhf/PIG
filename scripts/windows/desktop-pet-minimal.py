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
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageOps, ImageChops
import ctypes.wintypes as _wt2
import PIL.ImageGrab as ImageGrab
import numpy as np
import base64
import io as _io

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
kernel32 = ctypes.windll.kernel32
imm32 = ctypes.windll.imm32
winmm = ctypes.windll.winmm
comdlg32 = ctypes.windll.comdlg32
shell32 = ctypes.windll.shell32
shell32.DragQueryFileW.argtypes = [wt.HANDLE, wt.UINT, wt.LPWSTR, wt.UINT]
shell32.DragQueryFileW.restype = wt.UINT
shell32.DragFinish.argtypes = [wt.HANDLE]
shell32.DragAcceptFiles.argtypes = [wt.HWND, wt.BOOL]
winmm.mciSendStringW.argtypes = [ctypes.c_wchar_p, wt.LPWSTR, wt.UINT, wt.HWND]
winmm.mciSendStringW.restype = wt.DWORD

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
WM_DROPFILES = 0x0233
CF_HDROP = 15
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
    ('SetActiveWindow', [wt.HWND], wt.HWND),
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


def chamfer_points(x0, y0, x1, y1, ch):
    ch = max(0.0, min(float(ch), (x1 - x0) / 2.0 - 1, (y1 - y0) / 2.0 - 1))
    if ch <= 0.5:
        return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    return [(x0 + ch, y0), (x1 - ch, y0), (x1, y0 + ch), (x1, y1 - ch), (x1 - ch, y1), (x0 + ch, y1), (x0, y1 - ch), (x0, y0 + ch)]


def draw_chamfer(draw, box, ch, fill, outline=None, width=1):
    pts = chamfer_points(*box, ch)
    draw.polygon(pts, fill=fill)
    if outline is not None and width > 0:
        draw.line(pts + [pts[0]], fill=outline, width=width, joint='curve')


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


comdlg32.GetOpenFileNameW.argtypes = [ctypes.c_void_p]
comdlg32.GetOpenFileNameW.restype = wt.BOOL


class OPENFILENAMEW(ctypes.Structure):
    _fields_ = [
        ('lStructSize', wt.DWORD), ('hwndOwner', wt.HWND), ('hInstance', wt.HINSTANCE),
        ('lpstrFilter', wt.LPCWSTR), ('lpstrCustomFilter', wt.LPWSTR), ('nMaxCustFilter', wt.DWORD),
        ('nFilterIndex', wt.DWORD), ('lpstrFile', wt.LPWSTR), ('nMaxFile', wt.DWORD),
        ('lpstrFileTitle', wt.LPWSTR), ('nMaxFileTitle', wt.DWORD), ('lpstrInitialDir', wt.LPCWSTR),
        ('lpstrTitle', wt.LPCWSTR), ('Flags', wt.DWORD), ('nFileOffset', wt.WORD), ('nFileExtension', wt.WORD),
        ('lpstrDefExt', wt.LPCWSTR), ('lCustData', wt.LPARAM), ('lpfnHook', ctypes.c_void_p), ('lpTemplateName', wt.LPCWSTR),
        ('pvReserved', ctypes.c_void_p), ('dwReserved', wt.DWORD), ('FlagsEx', wt.DWORD),
    ]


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

        self.attachment = None  # None | 'input' | 'radial' | 'approval' | 'confirm_exit' | 'lasso_ask' | 'notify' | 'voice'
        self.input_attachments = []  # [{type:'image'|'file', name, dataUri?, text?, _thumb}]
        self._ctx_menu = None
        self.lasso_pending = None
        self.unread_count = 0
        self.unread_items = []
        self.pending_approval_count = 0
        self.approval_items = []
        self.active_core = None
        self.chat_thread_id = None
        self.voice_active = False
        self.voice_status = ''
        self.voice_transcript = ''
        self.voice_reply = ''
        self._voice_stop_flag = False
        self._tts_proc = None
        self._mci_recording = False
        self._notify_ball_info = None
        self._drag_move_vec = (0.0, 0.0)
        self._last_drag_mouse = None
        self._orch_last_seq = 0
        self._think_start_t = time.time()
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
        self.skin_dirs = {'mecha': 'a_fold', 'mochi': 'b_fold'}   # 垂耳 3D 皮肤目录（未渲完自动回退 perk）
        self._legacy_skin_dirs = {'mecha': 'a_perk', 'mochi': 'b_perk'}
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

    def _fold_ready(self, key):
        d = self.frames_root / self.skin_dirs.get(key, 'a_fold')
        return (d / 'ready.txt').exists() and (d / 'frames_meta.json').exists()

    def _skin_dir(self):
        k = self.skin if self.skin in self.skin_dirs else 'mecha'
        if self._fold_ready(k):
            return self.frames_root / self.skin_dirs[k]
        return self.frames_root / self._legacy_skin_dirs.get(k, 'a_perk')

    def _skin_ready(self, key):
        """皮肤是否可用：垂耳全套就绪直接用垂耳，未就绪时回退立耳老帧也可用，绝不让猪变成空窗。"""
        legacy = self.frames_root / self._legacy_skin_dirs.get(key, 'a_perk')
        return self._fold_ready(key) or (legacy / 'ready.txt').exists()

    def _init_player(self):
        lw, lh = int(390 * self.us), int(350 * self.us)   # 容得下多方向奔跑与环绕数据块包围盒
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
        for key in ('mecha', 'mochi'):
            try:
                p = self.frames_root / (self.skin_dirs[key] if self._fold_ready(key) else self._legacy_skin_dirs[key])
                m = json.loads((p / 'frames_meta.json').read_text(encoding='utf-8'))
                im = Image.open(p / 'idle' / '000.png').convert('RGBA')
                ib = m.get('idle_bbox') or m['union_bbox']
                im = im.crop(tuple(ib))
                im.thumbnail((int(64 * self.us), int(64 * self.us)), Image.Resampling.LANCZOS)
                self.thumbs[key] = im
            except Exception:
                self.thumbs[key] = None

    def _facing(self):
        """定下来时始终正面面对用户（跑步方向交给 player.set_heading 控制奔跑机位与镜像）。"""
        return 'front'

    def _sync_anim(self):
        """把宠物状态与正在使用的 Core 映射到 3D 动作：
        - 平时：正常站着 idle，久置后 lie→趴睡 sleep；
        - 思考时：原地打转 pace 与坐下敲电脑 work 交替；调用具体 Core 时切该 Core 专属动作；
        - 拖动时：空间奔跑 run（朝向随位移向量前后左右变化）。
        """
        st = self.pet_state
        if st != self._last_sync_state:
            self._last_sync_state = st
            self._anim_epoch += 1
            if st == 'thinking':
                self._think_start_t = time.time()
        core_anim = {'memory': 'mem', 'search': 'search', 'compute': 'work', 'connector': 'work',
                     'policy': 'policy', 'energy': 'charge'}.get(str(self.active_core or '').lower())

        if self._is_dragging:
            mv = getattr(self, '_drag_move_vec', (0.0, 0.0))
            now_s = time.time()
            if now_s - getattr(self, '_last_move_event_t', 0.0) > 0.45:
                mv = (0.0, 0.0)
            if abs(mv[0]) + abs(mv[1]) < 0.8:
                req = ('idle', True, 0, 'idle')
                if self.player is not None:
                    self.player.set_heading(None, None)
            else:
                req = ('run', True, 0, 'idle')
                if self.player is not None:
                    self.player.set_heading(mv[0], mv[1])
        else:
            if self.player is not None:
                self.player.set_heading(None, None)
            if self.attachment == 'approval' or (self.pending_approval_count > 0 and self.attachment in (None, 'notify')):
                req = ('policy', True, 0, 'idle')
            elif st == 'thinking' or self.attachment == 'voice' and self.voice_status in ('正在识别与思考…', '正在理解你的问题…'):
                if core_anim:
                    req = (core_anim, True, 0, 'idle')
                else:
                    # 每 7 秒在原地打转思考与坐下搬电脑办公之间交替
                    phase = int((time.time() - self._think_start_t) // 7.0) % 2
                    req = ('pace', True, 0, 'idle') if phase == 0 else ('work', True, 0, 'idle')
            elif st in ('lounge', 'rest'):
                req = ('lie', False, 1, 'sleep')
            elif st == 'happy':
                req = ('happy', False, 2, 'idle')
            elif st == 'error':
                req = ('error', False, 1, 'idle')
            elif st in ('wake', 'love'):
                req = ('wake', False, 1, 'idle')
            elif st == 'roll':
                req = ('roll', False, 1, 'idle')
            elif st == 'listen' or self.attachment == 'voice':
                req = ('listen', True, 0, 'idle')
            else:
                req = ('idle', True, 0, 'idle')
        key = req + (self._anim_epoch,)
        if key != self._anim_req:
            self._anim_req = key
            spd = 1.15 if req[0] == 'run' else 1.0
            if self.player is not None:
                self.player.set_anim(req[0], loop=req[1], plays=req[2], fallback=req[3], restart=True, speed=spd)

    def _unread_total(self):
        return int(self.unread_count) + int(self.pending_approval_count)

    @staticmethod
    def _wrap_cn(text, max_units):
        """按视觉宽度单位换行（中文 1 单位、英文 0.55 单位），返回行列表。"""
        lines, cur, w = [], '', 0.0
        for ch in str(text or ''):
            if ch == '\n':
                lines.append(cur); cur, w = '', 0.0
                continue
            u = 1.0 if ord(ch) > 255 else 0.55
            if w + u > max_units and cur:
                lines.append(cur); cur, w = ch, u
            else:
                cur += ch; w += u
        if cur:
            lines.append(cur)
        return lines

    def _draw_armor_runes(self, layer, ax, ay, info, pr_y=None):
        """额头固定渐变光影核心板 + 额头两侧对称细节刻线（不再画胸甲零散短线）。
        平时：固定位置的紫→青稳定渐变核心窗；
        有消息/审批或刚收到回复时：核心窗内渐变持续滚动流动。
        全部严格裁剪在猪的 alpha 轮廓内，绝不溢出到背景。
        """
        try:
            base_a = layer.getchannel('A')
            arr_a = np.array(base_a)
            top_y = float(info.get('top', ay - 80 * self.us))
            bot_y = float(info.get('bottom', ay + 40 * self.us))
            span_h = max(20.0, bot_y - top_y)
            # 额头的垂直位置：头顶向下约 22.2%（两眼上方宽阔的白色额头装甲正中）
            cy_f = int(round(top_y + span_h * 0.222))
            if cy_f < 0 or cy_f >= arr_a.shape[0]:
                return
            row_xs = np.nonzero(arr_a[cy_f, :] > 40)[0]
            if len(row_xs) < 10:
                return
            span_x_alpha = float(row_xs.max() - row_xs.min())
            cx_f = (float(row_xs.max()) + float(row_xs.min())) / 2.0
            # 核心光板尺寸：固定在额头中央，宽度不超过额头截面一半
            pw_f = min(span_h * 0.27, span_x_alpha * 0.50, 64 * self.us)
            ph_f = max(9.0, min(span_h * 0.105, 24 * self.us))
            pw_f = max(18.0, pw_f)
            ph_f = max(10.0, ph_f)

            has_msg = (int(self.unread_count) + int(self.pending_approval_count)) > 0
            last_flash = float(getattr(self, '_msg_flash_until', 0.0))
            active = has_msg or (time.time() < last_flash)

            # ---- 在 3x 超采样局部画布上画抗锯齿斜切镶边光板与渐变 ----
            SS = 3
            pad_f = int(math.ceil(10 * self.us)) + 6
            cw_p = int((pw_f + pad_f * 2) * SS)
            ch_p = int((ph_f + pad_f * 2) * SS)
            x0_loc = pad_f * SS
            y0_loc = pad_f * SS
            x1_loc = x0_loc + pw_f * SS
            y1_loc = y0_loc + ph_f * SS

            patch_rgba = Image.new('RGBA', (cw_p, ch_p), (0, 0, 0, 0))
            # 渐变层（numpy 生成平滑多色渐变，active 时相位滚动）
            gw, gh = int(pw_f * SS), int(ph_f * SS)
            grad_im = self._forehead_gradient_image(gw, gh, active, time.time())
            inner_mask = Image.new('L', (cw_p, ch_p), 0)
            imd = ImageDraw.Draw(inner_mask)
            inset = max(2.0, 2.4 * self.us)
            imd.polygon(chamfer_points(x0_loc + inset * SS, y0_loc + inset * SS, x1_loc - inset * SS, y1_loc - inset * SS, ph_f * 0.36 * SS), fill=255)

            if active:
                glow = Image.new('RGBA', (cw_p, ch_p), (0, 0, 0, 0))
                gd = ImageDraw.Draw(glow)
                gd.polygon(chamfer_points(x0_loc - 2, y0_loc - 2, x1_loc + 2, y1_loc + 2, ph_f * 0.38 * SS), fill=(110, 90, 255, 150))
                blur_g = glow.filter(ImageFilter.GaussianBlur(radius=max(2.0, 2.5 * self.us * SS)))
                patch_rgba.alpha_composite(blur_g)

            if active:
                glow = Image.new('RGBA', (cw_p, ch_p), (0, 0, 0, 0))
                gd = ImageDraw.Draw(glow)
                gd.polygon(chamfer_points(x0_loc - 2, y0_loc - 2, x1_loc + 2, y1_loc + 2, ph_f * 0.38 * SS), fill=(110, 90, 255, 150))
                patch_rgba.alpha_composite(glow.filter(ImageFilter.GaussianBlur(radius=max(2.0, 2.5 * self.us * SS))))

            out_patch = Image.new('RGBA', (cw_p, ch_p), (0, 0, 0, 0))
            out_patch.alpha_composite(patch_rgba)
            bd2 = ImageDraw.Draw(out_patch)
            draw_chamfer(bd2, (x0_loc, y0_loc, x1_loc, y1_loc), ph_f * 0.40 * SS,
                         fill=(52, 28, 118, 255), outline=(150, 110, 255, 255), width=max(2, int(SS * self.us * 0.8)))
            grad_only = Image.new('RGBA', (cw_p, ch_p), (0, 0, 0, 0))
            grad_only.paste(grad_im, (int(round(x0_loc + inset * SS)), int(round(y0_loc + inset * SS))))
            out_patch.paste(grad_only, (0, 0), inner_mask)
            hl = Image.new('RGBA', (cw_p, ch_p), (0, 0, 0, 0))
            hld = ImageDraw.Draw(hl)
            hld.polygon([(x0_loc + ph_f * 0.5 * SS, y0_loc + inset * SS + 1 * SS),
                         (x1_loc - ph_f * 0.7 * SS, y0_loc + inset * SS + 1 * SS),
                         (x1_loc - ph_f * 1.2 * SS, y0_loc + inset * SS + 3.2 * SS),
                         (x0_loc + ph_f * 0.4 * SS, y0_loc + inset * SS + 3.2 * SS)],
                        fill=(255, 255, 255, 78 if not active else 120))
            hl.putalpha(ImageChops.multiply(hl.getchannel('A'), inner_mask))
            out_patch.alpha_composite(hl)

            patch_small = out_patch.resize((int(cw_p / SS), int(ch_p / SS)), Image.Resampling.LANCZOS)

            layer_out = Image.new('RGBA', layer.size, (0, 0, 0, 0))
            place_x = int(round(cx_f - patch_small.width / 2))
            place_y = int(round(cy_f - patch_small.height / 2))
            layer_out.alpha_composite(patch_small, (place_x, place_y))

            # ---- 额头两侧对称甲缝细节刻线（左右各两条短斜切细光刻线，补足额头两侧空白细节） ----
            ld = ImageDraw.Draw(layer_out)
            lx_off = pw_f * 0.5 + max(9.0, span_x_alpha * 0.08)
            max_side = span_x_alpha * 0.44 - lx_off
            if max_side > 4 * self.us:
                for side in (-1, 1):
                    for k, (dy_off, ln) in enumerate([(-ph_f * 0.10, max_side * 0.75), (ph_f * 0.30, max_side * 0.52)]):
                        x_s0 = cx_f + side * (lx_off + (k * 3.0 * self.us))
                        x_s1 = x_s0 + side * ln
                        yy = cy_f + dy_off
                        # 钳制在额头 alpha 内缩 4px 处
                        yy_i = int(round(yy))
                        if 0 <= yy_i < arr_a.shape[0]:
                            xs_row = np.nonzero(arr_a[yy_i] > 60)[0]
                            if len(xs_row):
                                x_s0 = max(x_s0, xs_row.min() + 6 * self.us) if side < 0 else min(x_s0, xs_row.max() - 6 * self.us)
                                x_s1 = max(x_s1, xs_row.min() + 4 * self.us) if side < 0 else min(x_s1, xs_row.max() - 4 * self.us)
                        w_line = max(2, int(round(1.8 * self.us)))
                        ld.line([(x_s0, yy + w_line), (x_s1, yy - w_line)], fill=(0, 168, 195, 225), width=w_line)
                        ld.line([(x_s0, yy + w_line - 1), (x_s1, yy - w_line - 1)], fill=(220, 252, 255, 210), width=max(1, w_line // 2))

            # 严格按猪轮廓 alpha 裁剪，绝不溢出到白色/透明背景
            layer_out.putalpha(ImageChops.multiply(layer_out.getchannel('A'), base_a))
            layer.alpha_composite(layer_out)
        except Exception:
            pass

    @staticmethod
    def _forehead_gradient_image(w, h, active, now_s):
        """生成光板内部平滑渐变图：平时稳定紫->青渐变；有消息时紫/青/洋红多色带循环滚动。"""
        import numpy as _np
        stops_idle = [(1, 0, (120, 58, 255)), (2, 0, (76, 128, 255)), (3, 0, (0, 208, 224))]
        if not active:
            anchors = [(0.0, (118, 52, 255)), (0.52, (68, 126, 255)), (1.0, (0, 206, 222))]
            xs = _np.linspace(0.0, 1.0, max(1, w))
            rgb = _np.zeros((w, 3), dtype=_np.float32)
            for i in range(len(anchors) - 1):
                p0, c0 = anchors[i]; p1, c1 = anchors[i + 1]
                m = (xs >= p0) & (xs <= p1 + (1e-6 if i == len(anchors) - 2 else 0))
                t = _np.clip((xs[m] - p0) / max(p1 - p0, 1e-6), 0, 1)[:, None]
                c_arr = _np.array(c0)[None, :] * (1 - t) + _np.array(c1)[None, :] * t
                rgb[m] = c_arr
            arr = _np.zeros((max(1, h), max(1, w), 4), dtype=_np.uint8)
            arr[:, :, :3] = rgb[None, :, :].astype(_np.uint8)
            arr[:, :, 3] = 255
            return Image.fromarray(arr, 'RGBA')
        # active: 4 色循环色带 + 时间相位横向滚动
        cycle = [(118, 52, 255), (0, 212, 228), (255, 96, 214), (118, 52, 255)]
        phase = (now_s * 0.85) % 1.0
        u = ((_np.arange(max(1, w), dtype=_np.float32) / max(w - 1, 1)) + phase) % 1.0
        pos = u * 3.0  # 3 段循环回到同色
        idx = _np.clip(_np.floor(pos).astype(int), 0, 2)
        frac = (pos - idx)[:, None]
        c0 = _np.array(cycle, dtype=_np.float32)
        col = c0[idx] * (1 - frac) + c0[idx + 1] * frac
        arr = _np.zeros((max(1, h), max(1, w), 4), dtype=_np.uint8)
        arr[:, :, :3] = col[None, :, :].astype(_np.uint8)
        arr[:, :, 3] = 255
        return Image.fromarray(arr, 'RGBA')

    def _draw_notify_ball(self, layer, ax, ay, info):
        """猪右肩外悬浮通知小圆球；有未读/待审批时才在右上角亮数字红点。"""
        d = ImageDraw.Draw(layer)
        R = max(10, int(14 * self.us))
        bx = int(ax + 104 * self.us)
        by = int(ay - 74 * self.us)
        for i in range(R, 0, -1):
            u = i / R
            col = (int(48 + 52 * (1 - u)), int(38 + 40 * (1 - u)), int(98 + 80 * (1 - u)), 245)
            d.ellipse([bx - i, by - i, bx + i, by + i], fill=col)
        d.ellipse([bx - R, by - R, bx + R, by + R], outline=(186, 166, 255, 235), width=max(1, int(1.5 * self.us)))
        rr = max(4, int(R * 0.42))
        d.ellipse([bx - rr * 0.7, by - rr * 1.25, bx + rr * 0.7, by - rr * 0.45], fill=(210, 245, 255, 250))
        d.rounded_rectangle([bx - rr, by - rr * 0.5, bx + rr, by + rr * 0.65], radius=max(2, int(rr * 0.3)), fill=(210, 245, 255, 250))
        d.polygon([(bx - rr * 1.2, by + rr * 0.5), (bx + rr * 1.2, by + rr * 0.5), (bx, by + rr * 1.05)], fill=(210, 245, 255, 250))
        n = self._unread_total()
        Rr = max(9, int(11 * self.us))
        if n > 0:
            rx, ry = bx + int(R * 0.72), by - int(R * 0.72)
            d.ellipse([rx - Rr, ry - Rr, rx + Rr, ry + Rr], fill=(255, 46, 86, 255), outline=(255, 240, 245, 255), width=max(1, int(1.5 * self.us)))
            label = str(n) if n <= 99 else '99+'
            f_r = self.font(10 if n < 10 else 8.5, True)
            tw = d.textlength(label, font=f_r)
            bbox = f_r.getbbox(label)
            th_t = (bbox[3] - bbox[1]) if bbox else Rr
            d.text((rx - tw / 2.0, ry - th_t / 2.0 - (bbox[1] if bbox else 0)), label, font=f_r, fill=(255, 255, 255, 255))
        self._notify_ball_info = (bx, by, R, Rr)

    def _wrap_px(self, text, font, max_px):
        """按真实像素宽度折行，确保任何文字都不会越出卡片或压到右侧按钮。"""
        out, cur = [], ''
        for ch in str(text or ''):
            if ch == '\n':
                out.append(cur); cur = ''
                continue
            if cur and font.getlength(cur + ch) > max_px:
                out.append(cur); cur = ch
            else:
                cur += ch
        if cur or not out:
            out.append(cur)
        return out

    @staticmethod
    def _ellipsis_px(text, font, max_px):
        t = str(text or '')
        if font.getlength(t) <= max_px:
            return t
        while t and font.getlength(t + '…') > max_px:
            t = t[:-1]
        return t + '…'

    def _draw_menu_icon_circle(self, kind_id, R):
        """纯图标圆形按钮（2x 超采样绘制再 LANCZOS 缩小，边缘平滑无锯齿，无文字标签）。"""
        ss = 2
        pad = int(8 * self.us)
        side = int((2 * R + pad * 2)) * ss
        img = Image.new('RGBA', (side, side), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)
        cx = cy = side / 2.0
        rr = R * ss
        # 柔和外发光 + 深紫玻璃圆
        glow = Image.new('RGBA', (side, side), (0, 0, 0, 0))
        gd = ImageDraw.Draw(glow)
        gd.ellipse([cx - rr - 3, cy - rr - 3, cx + rr + 3, cy + rr + 3], fill=(132, 102, 255, 120))
        img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(radius=max(2, int(3 * self.us)))))
        d.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], fill=(38, 28, 76, 248), outline=(196, 178, 255, 248), width=max(2, int(2.2 * self.us)) * ss)
        # 顶部高光弧
        d.arc([cx - rr * 0.82, cy - rr * 0.86, cx + rr * 0.82, cy + rr * 0.72], start=200, end=340, fill=(255, 255, 255, 85), width=max(2, int(1.5 * self.us)) * ss)

        if kind_id == 'skin_icon':
            other = 'mochi' if self.skin == 'mecha' else 'mecha'
            th = self.thumbs.get(other) or self.thumbs.get(self.skin)
            inner_r = int(rr * 0.76)
            if th is not None:
                im2 = th.convert('RGBA').copy()
                im2.thumbnail((inner_r * 2, inner_r * 2), Image.Resampling.LANCZOS)
                # 圆形裁剪头像
                bg = Image.new('RGBA', (inner_r * 2, inner_r * 2), (110, 86, 190, 255))
                im2 = th.convert('RGBA').copy()
                # 填满内圆（按短边铺满裁切而非缩小留白，头像更饱满）
                scale = max((inner_r * 2) / max(1, im2.width), (inner_r * 2) / max(1, im2.height))
                nw, nh = max(2, int(im2.width * scale)), max(2, int(im2.height * scale))
                im2 = im2.resize((nw, nh), Image.Resampling.LANCZOS)
                bg.alpha_composite(im2, ((bg.width - nw) // 2, (bg.height - nh) // 2))
                m = Image.new('L', bg.size, 0)
                ImageDraw.Draw(m).ellipse([0, 0, bg.width - 1, bg.height - 1], fill=255)
                bg.putalpha(m)
                img.alpha_composite(bg, (int(cx - inner_r), int(cy - inner_r)))
            else:
                sr = int(rr * 0.42)
                d.ellipse([cx - sr, cy - sr * 0.75, cx + sr, cy + sr * 0.85], fill=(245, 166, 184, 255))
                nr = max(2, int(sr * 0.22))
                for sx in (-1, 1):
                    nx = cx + sx * sr * 0.4
                    d.ellipse([nx - nr, cy - nr, nx + nr, cy + nr], fill=(150, 56, 92, 255))
        elif kind_id == 'menu_panel':
            # 2x2 圆角宫格图标
            g = int(rr * 0.78)
            gap = int(rr * 0.20)
            cell = (g - gap) // 2
            rad_c = max(3, int(cell * 0.26))
            for r in range(2):
                for c in range(2):
                    x0 = int(cx - g / 2 + c * (cell + gap))
                    y0 = int(cy - g / 2 + r * (cell + gap))
                    col = (126, 238, 230, 255) if (r == 0 and c == 0) else (246, 242, 255, 255)
                    d.rounded_rectangle([x0, y0, x0 + cell, y0 + cell], radius=rad_c, fill=col)
        else:
            # voice_call：麦克风 + 声波弧线
            mw, mh = int(rr * 0.42), int(rr * 0.72)
            mx0, my0 = int(cx - mw / 2 - rr * 0.08), int(cy - mh / 2 - rr * 0.12)
            d.rounded_rectangle([mx0, my0, mx0 + mw, my0 + mh], radius=mw // 2, fill=(246, 242, 255, 255))
            # 托架弧
            d.arc([int(cx - rr * 0.46), int(cy - rr * 0.34), int(cx + rr * 0.30), int(cy + rr * 0.38)],
                  start=15, end=165, fill=(126, 238, 230, 255), width=max(2, int(2.6 * self.us)) * ss)
            lx, ly = cx - rr * 0.08, cy + rr * 0.38
            d.line([(lx, ly), (lx, ly + rr * 0.20)], fill=(246, 242, 255, 255), width=max(2, int(2.6 * self.us)) * ss)
            d.line([(lx - rr * 0.22, ly + rr * 0.20), (lx + rr * 0.22, ly + rr * 0.20)], fill=(246, 242, 255, 255), width=max(2, int(2.6 * self.us)) * ss)
            for off in (0, int(rr * 0.16)):
                d.arc([int(cx + rr * 0.24) - off, int(cy - rr * 0.32) - off // 2, int(cx + rr * 0.62) - off, int(cy + rr * 0.12) + off // 2],
                      start=-48, end=48, fill=(126, 238, 230, 255), width=max(2, int(2.2 * self.us)) * ss)
        return img.resize((side // ss, side // ss), Image.Resampling.LANCZOS)

    def _rounded_thumb(self, im, box_w, box_h, bg_rgb=(88, 68, 150)):
        """把图片 LANCZOS 缩放居中放进圆角卡片（超采样平滑）。"""
        im = im.convert('RGBA')
        bg = Image.new('RGBA', (box_w, box_h), bg_rgb + (255,))
        im2 = im.copy()
        im2.thumbnail((box_w - 4, box_h - 4), Image.Resampling.LANCZOS)
        bg.alpha_composite(im2, ((box_w - im2.width) // 2, (box_h - im2.height) // 2))
        m = Image.new('L', (box_w, box_h), 0)
        ImageDraw.Draw(m).rounded_rectangle([0, 0, box_w - 1, box_h - 1], radius=max(4, int(min(box_w, box_h) * 0.16)), fill=255)
        bg.putalpha(m)
        return bg

    def _draw_soft_card(self, cw, ch, border=(182, 156, 255, 235), fill=(30, 22, 64, 248), radius=None):
        box = Image.new('RGBA', (cw + self.S(20), ch + self.S(20)), (0, 0, 0, 0))
        bd = ImageDraw.Draw(box)
        bl, bt = self.S(10), self.S(10)
        r = radius or self.S(18)
        bd.rounded_rectangle([bl, bt, bl + cw, bt + ch], radius=r, fill=fill, outline=border, width=max(2, self.S(2)))
        return box, bl, bt

    def _draw_big_button(self, d, x0, y0, bw, bh, label, bg_rgb, fg_rgb=(255, 255, 255, 255), font_pt=12):
        r = int(bh * 0.30)
        d.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], radius=r, fill=bg_rgb + (250,), outline=(255, 255, 255, 60), width=1)
        f_b = self.font(font_pt, True)
        tw = d.textlength(label, font=f_b)
        # 居中（按字体 bbox 垂直居中更准）
        bbox = f_b.getbbox(label)
        th = (bbox[3] - bbox[1]) if bbox else int(font_pt * self.ds)
        ty = y0 + (bh - th) / 2.0 - (bbox[1] if bbox else 0)
        d.text((x0 + (bw - tw) / 2.0, ty), label, font=f_b, fill=fg_rgb)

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
        try: shell32.DragAcceptFiles(self.hwnd, True)
        except Exception: pass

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
            # 额头核心光影板：平时常驻稳定渐变，有消息/刚回复时滚动流光（跑步/翻滚背身动画时收起）
            if info['anim'] not in ('run', 'roll'):
                self._draw_armor_runes(layer, ax, ay, info, pr_y)
            self._draw_notify_ball(layer, ax, ay, info)
            return layer, (ax, ay), (ear_top_in_layer, foot_bot_in_layer), (pr_x, pr_y, pr_r), rect

        self._notify_ball_info = None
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
        self._radial_menu_items = []
        self._radial_menu_hot = []
        dir_y, dir_x = self._edge_direction()
        pig_layer, anchor_l, (ear_l_pos, foot_l_pos), (pr_x, pr_y, pr_r), pig_rect_l = self._draw_pig_layer()
        pw, ph = pig_layer.size
        pig_left_rel = -anchor_l[0]
        pig_top_rel = -anchor_l[1]

        ear_tip_y_rel = ear_l_pos[1] - anchor_l[1]
        foot_bot_y_rel = foot_l_pos[1] - anchor_l[1]

        items = []  # (img, x_root_rel, y_root_rel)
        hot_rel = []  # (kind, x0, y0, x1, y1, cb) relative to root
        horiz_shift = (int(85 * self.us) * dir_x) if dir_x != 0 else 0
        stack_edge_y = (ear_tip_y_rel - self.S(6)) if dir_y == -1 else (foot_bot_y_rel + self.S(6))

        # ---------------- 1) 大号输入胶囊 + 可删除的图片/文件附件条 ----------------
        self._input_box_rel = None
        self._input_geom_rel = None
        self._input_card_rel = None
        if self.attachment == 'input':
            iw, ih = int(470 * self.us), int(64 * self.us)
            ix = -iw // 2 + horiz_shift
            iy = (stack_edge_y - ih - self.S(14)) if dir_y == -1 else (stack_edge_y + self.S(14))
            # 2x 超采样绘制切角斜面输入面板（浅色奶白底 + 高饱和鲜亮紫/青 + 切角多边形，绝不使用圆角胶囊）
            S2 = 2
            pad_x, pad_y = self.S(8) * S2, self.S(8) * S2
            W2, H2 = (iw * S2) + pad_x * 2 + self.S(30) * S2, (ih * S2) + pad_y * 2
            box2 = Image.new('RGBA', (W2, H2), (0, 0, 0, 0))
            bd = ImageDraw.Draw(box2)
            bl, bt = pad_x, pad_y
            BW, BH = iw * S2, ih * S2
            # 浅色外发光细底托（淡紫青半透明斜切底框，衬托面板边缘）
            draw_chamfer(bd, (bl - 3 * S2, bt - 3 * S2, bl + BW + 3 * S2, bt + BH + 3 * S2), 12 * self.us * S2,
                         fill=(110, 48, 255, 42))
            # 主面板：奶白浅色底 + 鲜亮紫粗描边
            draw_chamfer(bd, (bl, bt, bl + BW, bt + BH), 10 * self.us * S2,
                         fill=(253, 252, 255, 253), outline=(110, 48, 255, 255), width=max(3, int(2.6 * self.us * S2)))
            # 顶部内侧一条鲜明青色细饰线（呼应切角科技风）
            ch_in = 10 * self.us * S2
            bd.line([(bl + ch_in + 2 * S2, bt + 3.5 * self.us * S2), (bl + BW - ch_in - 2 * S2, bt + 3.5 * self.us * S2)],
                    fill=(0, 198, 214, 225), width=max(2, int(1.4 * self.us * S2)))

            f_in = self.font(15, False)
            # f_in 在大图（2x）里绘制需要 2x 字号字体，文字层单独用正常字体 2x 尺寸绘制后缩放保持度量一致
            f_in2 = self.font(30, False)
            tx_in = int(52 * self.us)
            text_w = int(iw - tx_in - 76 * self.us)
            text_h = int(42 * self.us)
            ty_in = (int(BH // S2) - text_h) // 2
            timg = Image.new('RGBA', (max(4, text_w * S2), max(4, text_h * S2)), (0, 0, 0, 0))
            td = ImageDraw.Draw(timg)
            text = self.input_text
            comp = self.composing
            cp = max(0, min(len(text), self.cursor_pos))
            sel_a, sel_b = sorted((cp, self.sel_start))
            caret_str = text[:cp] + comp
            cx_probe = td.textlength(caret_str, font=f_in2) / S2
            pad_scroll = int(16 * self.us)
            scroll = float(self._text_scroll)
            if cx_probe - scroll > text_w - pad_scroll:
                scroll = cx_probe - (text_w - pad_scroll)
            if cx_probe - scroll < 0:
                scroll = cx_probe
            scroll = max(0.0, scroll)
            self._text_scroll = scroll

            if sel_a != sel_b:
                x0s = td.textlength(text[:sel_a], font=f_in2) - scroll * S2
                x1s = td.textlength(text[:sel_b], font=f_in2) - scroll * S2
                td.rectangle([x0s, int(text_h * S2 * 0.10), x1s, int(text_h * S2 * 0.92)], fill=(0, 200, 224, 110))

            ty_draw = int(text_h * S2 * 0.12)
            if not text and not comp:
                td.text((int(-scroll * S2), ty_draw), '说点什么…（支持贴图）', font=f_in2, fill=(124, 108, 178, 255))
            else:
                before_s, after_s = text[:cp], text[cp:]
                td.text((int(-scroll * S2), ty_draw), before_s, font=f_in2, fill=(26, 20, 58, 255))
                bx_end = td.textlength(before_s, font=f_in2) - scroll * S2
                if comp:
                    td.text((int(bx_end), ty_draw), comp, font=f_in2, fill=(110, 48, 255, 255))
                    cw_comp = td.textlength(comp, font=f_in2)
                    uy = min(text_h * S2 - 3, ty_draw + int(text_h * S2 * 0.80))
                    td.line([(bx_end, uy), (bx_end + cw_comp, uy)], fill=(0, 190, 214, 255), width=3 * S2)
                    bx_end += cw_comp
                td.text((int(bx_end), ty_draw), after_s, font=f_in2, fill=(26, 20, 58, 255))
            if self.input_focus and int(time.time() * 2.2) % 4 != 3:
                cx_draw = int(td.textlength(caret_str, font=f_in2) - scroll * S2)
                if -2 <= cx_draw <= text_w * S2 + 2:
                    td.line([(cx_draw, int(text_h * S2 * 0.16)), (cx_draw, int(text_h * S2 * 0.86))],
                            fill=(110, 48, 255, 255), width=max(2, int(1.3 * self.us * S2)))
            timg_small = timg.resize((text_w, text_h), Image.Resampling.LANCZOS)
            box2.alpha_composite(timg_small.resize((text_w * S2, text_h * S2), Image.Resampling.NEAREST) if False else timg, (int(bl + tx_in * S2), int(bt + ty_in * S2)))

            # 左侧 + 附件按钮：切角小方块，鲜亮青色底 + 白色加号（非圆角）
            ab = 34 * self.us * S2
            ax0 = bl + 9 * self.us * S2
            ay0 = bt + (BH - ab) // 2
            draw_chamfer(bd, (ax0, ay0, ax0 + ab, ay0 + ab), 6 * self.us * S2,
                         fill=(0, 188, 206, 255), outline=(0, 142, 170, 255), width=max(2, int(S2)))
            pcx, pcy = ax0 + ab / 2.0, ay0 + ab / 2.0
            pa = int(7.5 * self.us * S2)
            plw = max(3, int(3.0 * self.us * S2))
            bd.line([(pcx - pa, pcy), (pcx + pa, pcy)], fill=(255, 255, 255, 255), width=plw)
            bd.line([(pcx, pcy - pa), (pcx, pcy + pa)], fill=(255, 255, 255, 255), width=plw)

            # 右侧 Send 发送按钮：切角方块，高饱和鲜亮紫底 + 白色箭头（非圆角）
            sb = 40 * self.us * S2
            sx0 = bl + BW - 50 * self.us * S2
            sy0 = bt + (BH - sb) // 2
            draw_chamfer(bd, (sx0, sy0, sx0 + sb, sy0 + sb), 7 * self.us * S2,
                         fill=(118, 58, 255, 255), outline=(92, 32, 220, 255), width=max(2, int(S2)))
            scx, scy = sx0 + sb / 2.0, sy0 + sb / 2.0
            a_tri = 10 * self.us * S2
            bd.polygon([(scx - a_tri * 0.55, scy - a_tri), (scx + a_tri * 0.85, scy), (scx - a_tri * 0.55, scy + a_tri)],
                       fill=(255, 255, 255, 255))

            # 面板外右侧独立关闭 × 按钮：鲜亮珊瑚红切角方块（非圆形深紫）
            cb_size = 28 * self.us * S2
            xcx = bl + BW + pad_x * 0.6 + cb_size / 2.0
            xcy = bt + BH / 2.0
            draw_chamfer(bd, (xcx - cb_size / 2, xcy - cb_size / 2, xcx + cb_size / 2, xcy + cb_size / 2),
                         6 * self.us * S2, fill=(255, 76, 102, 255), outline=(214, 36, 70, 255), width=max(2, int(S2)))
            xs = 6.5 * self.us * S2
            bd.line([(xcx - xs, xcy - xs), (xcx + xs, xcy + xs)], fill=(255, 255, 255, 255), width=max(3, int(2.2 * self.us * S2)))
            bd.line([(xcx - xs, xcy + xs), (xcx + xs, xcy - xs)], fill=(255, 255, 255, 255), width=max(3, int(2.2 * self.us * S2)))

            box = box2.resize((W2 // S2, H2 // S2), Image.Resampling.LANCZOS)
            box_x_root, box_y_root = int(ix - bl // S2), int(iy - bt // S2)
            items.append((box, box_x_root, box_y_root))
            self._input_box_rel = (ix, iy, ix + iw, iy + ih)
            self._input_card_rel = (ix - self.S(4), iy - self.S(4), int(xcx + cb_size / S2) + self.S(4), iy + ih + self.S(4))
            hot_rel.append(('input_box', ix + int(44 * self.us), iy, ix + iw - int(70 * self.us), iy + ih, 'input_focus'))
            hot_rel.append(('add_image', int(ax0 // S2 + box_x_root), int(ay0 // S2 + box_y_root), int((ax0 + ab) // S2 + box_x_root), int((ay0 + ab) // S2 + box_y_root), 'add_image'))
            hot_rel.append(('send_circle', int(sx0 // S2 + box_x_root), int(sy0 // S2 + box_y_root), int((sx0 + sb) // S2 + box_x_root), int((sy0 + sb) // S2 + box_y_root), 'send'))
            close_cx_root = box_x_root + int(xcx / S2)
            close_cy_root = iy + ih // 2
            hot_rel.append(('input_close', close_cx_root - self.S(14), close_cy_root - self.S(14),
                            close_cx_root + self.S(14), close_cy_root + self.S(14), 'input_close'))
            self._input_geom_rel = (ix + tx_in, iy + ty_in, ix + tx_in + text_w, iy + ty_in + text_h, scroll)

            # 附件条（胶囊上方）：缩略图/文件卡 + 右上角 × 删除
            strip_top_y_rel = iy
            if self.input_attachments:
                strip_h = int(70 * self.us)
                sy = (iy - strip_h - self.S(8)) if dir_y == -1 else (iy + ih + self.S(10))
                strip_top_y_rel = sy
                cx_att = ix
                att_limit = 6
                for idx, att in enumerate(self.input_attachments[:att_limit]):
                    cw_a = int(64 * self.us) if att.get('type') == 'image' else int(134 * self.us)
                    cell_h = int(62 * self.us)
                    cimg = Image.new('RGBA', (cw_a + self.S(12), cell_h + self.S(12)), (0, 0, 0, 0))
                    cd = ImageDraw.Draw(cimg)
                    cbl, cbt = self.S(6), self.S(6)
                    draw_chamfer(cd, (cbl, cbt, cbl + cw_a, cbt + cell_h), self.S(7), fill=(246, 253, 255, 250),
                                     outline=(0, 184, 206, 255), width=max(2, int(1.6 * self.us)))
                    if att.get('type') == 'image' and att.get('_thumb') is not None:
                        th = att['_thumb']
                        cimg.alpha_composite(th, (int(cbl + (cw_a - th.width) / 2), int(cbt + (cell_h - th.height) / 2)))
                    else:
                        fname = str(att.get('name') or '文件')
                        f_a = self.font(10.5, True)
                        cd.text((cbl + int(10 * self.us), cbt + int(10 * self.us)), '文件', font=f_a, fill=(0, 142, 180, 255))
                        f_nm = self.font(9.5, False)
                        cd.text((cbl + int(10 * self.us), cbt + int(28 * self.us)), fname[:9], font=f_nm, fill=(32, 24, 72, 255))
                    # × 删除钮（右上角，清晰可点）
                    rx, ry = cbl + cw_a - self.S(3), cbt + self.S(3)
                    rr_d = max(9, int(11 * self.us))
                    draw_chamfer(cd, (rx - rr_d, ry - rr_d, rx + rr_d, ry + rr_d), max(2, int(rr_d * 0.35)), fill=(255, 70, 96, 255), outline=(255, 255, 255, 255), width=2)
                    dxs = max(3, int(4.5 * self.us))
                    cd.line([(rx - dxs, ry - dxs), (rx + dxs, ry + dxs)], fill=(255, 255, 255, 255), width=max(2, int(1.8 * self.us)))
                    cd.line([(rx + dxs, ry - dxs), (rx - dxs, ry + dxs)], fill=(255, 255, 255, 255), width=max(2, int(1.8 * self.us)))
                    # 让 × 也落在框内边界（不越出 strip）
                    place_x = cx_att - self.S(6)
                    place_y = sy - self.S(6)
                    items.append((cimg, place_x, place_y))
                    del_cx_root = place_x + cbl + cw_a - self.S(3) if False else (cx_att + cw_a - self.S(3))
                    del_cy_root = sy + self.S(3)
                    # 先放底板防穿透热区，后放 × 删除热区（倒序遍历确保 × 优先命中）
                    hot_rel.append(('att_strip_bg', int(cx_att), int(sy), int(cx_att + cw_a), int(sy + cell_h), 'att_bg'))
                    dcx = cx_att + cw_a - self.S(3)
                    dcy = sy + self.S(3)
                    hot_rel.append(('att_del', int(dcx - rr_d * 1.3), int(dcy - rr_d * 1.3),
                                    int(dcx + rr_d * 1.3), int(dcy + rr_d * 1.3), idx))
                    cx_att += cw_a + int(10 * self.us)
                if len(self.input_attachments) > att_limit:
                    hot_rel.append(('att_strip_bg', int(cx_att - ix), int(sy), int(ix + iw), int(sy + cell_h), 'att_bg'))
                self._input_card_rel = (min(ix, self._input_card_rel[0]), int(sy - self.S(4)),
                                        max(self._input_card_rel[2], int(cx_att)), self._input_card_rel[3])

            if dir_y == -1:
                stack_edge_y = strip_top_y_rel - self.S(6)
            else:
                stack_edge_y = max(iy + ih, strip_top_y_rel + (int(70 * self.us) if self.input_attachments else 0)) + self.S(8)

        # ---------------- 2) 3 圆图标悬浮菜单（皮肤大圆 / 菜单图标进真实面板 / 语音图标进语音通话） ----------------
        if self.attachment == 'radial':
            orbit_r = int(208 * self.us)
            hub_cx = horiz_shift // 2
            hub_cy = -int(6 * self.us)
            # (id, kind, 角度°，半径R)：皮肤圆半径约为旧圆钮（26us）的 2 倍
            menu_specs = [
                ('skin_icon', 'skin', -136.0, int(52 * self.us)),
                ('menu_panel', 'menu_panel', -90.0, int(30 * self.us)),
                ('voice_call', 'voice_call', -44.0, int(30 * self.us)),
            ]
            for mid, mkind, deg, rr in menu_specs:
                ang_deg = deg if dir_y == -1 else -deg    # 靠近屏幕上边界时镜像到下方展开
                ang = math.radians(ang_deg)
                cx_c = int(round(hub_cx + math.cos(ang) * orbit_r))
                cy_c = int(round(hub_cy + math.sin(ang) * orbit_r))
                c_img = self._draw_menu_icon_circle(mid, rr)
                items.append((c_img, int(round(cx_c - c_img.width / 2.0)), int(round(cy_c - c_img.height / 2.0))))
                it = {'id': mid, 'kind': mkind, 'icon': mkind}
                hot_rel.append(('circle', int(cx_c - rr), int(cy_c - rr), int(cx_c + rr), int(cy_c + rr), it))

        # 小工具：面板局部坐标 → 根坐标映射
        def _place_panel(img, bl, bt, cw, ch):
            cx_r = -cw // 2 + horiz_shift
            cy_r = (stack_edge_y - ch - self.S(14)) if dir_y == -1 else (stack_edge_y + self.S(14))
            ox, oy = int(cx_r - bl), int(cy_r - bt)
            items.append((img, ox, oy))
            return ox, oy

        # ---------------- 3) 退出确认（电源钮触发） ----------------
        if self.attachment == 'confirm_exit':
            cw_box, ch_box = self.S(132), self.S(56)
            cbox, bl, bt = self._draw_soft_card(cw_box, ch_box, border=(255, 150, 175, 240))
            d = ImageDraw.Draw(cbox)
            d.text((bl + self.S(10), bt + self.S(8)), '确认退出小猪吗？', font=self.font(13, True), fill=(255, 220, 228, 255))
            bh = self.S(23)
            yb = bt + ch_box - bh - self.S(7)
            self._draw_big_button(d, bl + self.S(12), yb, self.S(52), bh, '退出', (210, 60, 92), font_pt=11.5)
            self._draw_big_button(d, bl + self.S(72), yb, self.S(52), bh, '留下', (60, 160, 120), font_pt=11.5)
            ox, oy = _place_panel(cbox, bl, bt, cw_box, ch_box)
            hot_rel.append(('hot_cb', int(ox + bl + self.S(12)), int(oy + yb), int(ox + bl + self.S(64)), int(oy + yb + bh), 'exit_ok'))
            hot_rel.append(('hot_cb', int(ox + bl + self.S(72)), int(oy + yb), int(ox + bl + self.S(124)), int(oy + yb + bh), 'exit_no'))

        # ---------------- 4) 权限审批卡 ----------------
        if self.attachment == 'approval' and self.current_approval:
            a = self.current_approval
            goal_clean = (a.get('goal') or a.get('summary') or '执行一项需要确认的操作').replace('【审批演示】', '').strip()
            f_t = self.font(11)
            lines_g = self._wrap_px(goal_clean, f_t, self.S(210))[:2]
            cw = self.S(250)
            ch = self.S(28) + len(lines_g) * int(f_t.size * 1.32) + self.S(36)
            box, bl, bt = self._draw_soft_card(cw, ch, border=(245, 190, 110, 245))
            d = ImageDraw.Draw(box)
            d.text((bl + self.S(10), bt + self.S(7)), '有请求等你批准', font=self.font(13, True), fill=(255, 206, 122, 255))
            yy = bt + self.S(27)
            for ln in lines_g:
                d.text((bl + self.S(10), yy), ln, font=f_t, fill=(246, 240, 255, 255))
                yy += int(f_t.size * 1.32)
            bh = self.S(25)
            by = bt + ch - bh - self.S(8)
            bw_b = self.S(70)
            xs_b = [bl + self.S(10), bl + self.S(90), bl + self.S(170)]
            self._draw_big_button(d, xs_b[0], by, bw_b, bh, '批准', (22, 163, 116), font_pt=12)
            self._draw_big_button(d, xs_b[1], by, bw_b, bh, '拒绝', (210, 60, 92), font_pt=12)
            self._draw_big_button(d, xs_b[2], by, bw_b, bh, '稍后', (100, 84, 158), font_pt=12)
            ox, oy = _place_panel(box, bl, bt, cw, ch)
            for xsb, code in zip(xs_b, ('appr_ok', 'appr_no', 'appr_later')):
                hot_rel.append(('hot_cb', int(ox + xsb), int(oy + by), int(ox + xsb + bw_b), int(oy + by + bh), code))

        # ---------------- 5) 圈选闭环后的「是否加入输入框」大号询问卡 ----------------
        if self.attachment == 'lasso_ask' and self.lasso_pending:
            cw = self.S(260)
            f_title = self.font(14, True)
            f_sub = self.font(11)
            prev_sz = self.S(48)
            bh = self.S(26)
            gap = self.S(8)
            ch = self.S(10) + int(f_title.size * 1.30) + int(f_sub.size * 1.30) + prev_sz + bh + gap * 4 + self.S(6)
            card, bl, bt = self._draw_soft_card(cw, ch, border=(126, 232, 214, 248), fill=(26, 20, 58, 252))
            d = ImageDraw.Draw(card)
            ty = bt + self.S(9)
            d.text((bl + self.S(12), ty), '已圈选一块屏幕，要加入输入框吗？', font=f_title, fill=(170, 252, 236, 255))
            ty += int(f_title.size * 1.30) + gap // 2
            d.text((bl + self.S(12), ty), '放进输入框后可继续补充问题，也能随时删掉图片。', font=f_sub, fill=(218, 210, 248, 255))
            ty += int(f_sub.size * 1.30) + gap
            th = self.lasso_pending.get('thumb')
            if th is not None:
                # 缩略图统一放到 prev_sz 正方形框内
                th_fit = th.copy()
                th_fit.thumbnail((prev_sz, prev_sz), Image.Resampling.LANCZOS)
                card.alpha_composite(th_fit, (int(bl + self.S(12)), int(ty)))
            cap_x = bl + self.S(12) + prev_sz + self.S(10)
            f_cap = self.font(10.5)
            for li, ln in enumerate(self._wrap_px('截图已裁剪保存，可直接发给模型，或先放进输入框。', f_cap, cw - (cap_x - bl) - self.S(12))[:3]):
                d.text((cap_x, ty + li * int(f_cap.size * 1.3)), ln, font=f_cap, fill=(236, 230, 255, 255))
            ox, oy = _place_panel(card, bl, bt, cw, ch)
            by_root = int(oy + bt + ch - bh - self.S(9))
            # 三个大按钮按像素宽度均分卡片
            pad_x = self.S(10)
            total_bw = cw - 2 * pad_x - 2 * gap
            w1 = int(total_bw * 0.37)
            w2 = int(total_bw * 0.35)
            w3 = total_bw - w1 - w2
            x1 = bl + pad_x
            x2 = x1 + w1 + gap
            x3 = x2 + w2 + gap
            by_local = bt + ch - bh - self.S(9)
            self._draw_big_button(d, x1, by_local, w1, bh, '加入输入框', (26, 174, 128), font_pt=12)
            self._draw_big_button(d, x2, by_local, w2, bh, '直接问 AI', (116, 86, 224), font_pt=12)
            self._draw_big_button(d, x3, by_local, w3, bh, '忽略', (88, 78, 126), font_pt=12)
            for xx, ww, code in ((x1, w1, 'lasso_to_input'), (x2, w2, 'lasso_ask_ai'), (x3, w3, 'lasso_ignore')):
                hot_rel.append(('lasso_btn', int(ox + xx), int(oy + by_local), int(ox + xx + ww), int(oy + by_local + bh), code))

        # ---------------- 6) 未读消息 / 待处理请求卡片 ----------------
        if self.attachment == 'notify':
            rows = []
            for ap in (self.approval_items or [])[:2]:
                goal = (ap.get('goal') or ap.get('summary') or '待审批请求')
                rows.append(('approval', ap.get('taskId'), '[待审批] ' + str(goal)))
            for m in (self.unread_items or [])[:4]:
                txt = m.get('title') or m.get('body') or m.get('text') or '通知消息'
                rows.append(('msg', m.get('notificationId') or m.get('id'), str(txt)))
            cw = self.S(248)
            rh = self.S(32)
            ch = self.S(28) + max(1, len(rows)) * rh + self.S(38)
            card, bl, bt = self._draw_soft_card(cw, ch, border=(132, 220, 255, 240))
            d = ImageDraw.Draw(card)
            d.text((bl + self.S(11), bt + self.S(8)), f'消息与待处理（共 {self._unread_total()} 条）',
                   font=self.font(13, True), fill=(178, 236, 255, 255))
            panel_hot = []
            f_row = self.font(11)
            if not rows:
                d.text((bl + self.S(12), bt + self.S(38)), '现在没有未查看的消息或请求～', font=self.font(11.5), fill=(210, 202, 240, 255))
            else:
                for ri, (kind, rid, txt) in enumerate(rows):
                    ry = bt + self.S(30) + ri * rh
                    row_h = rh - self.S(5)
                    d.rounded_rectangle([bl + self.S(9), ry, bl + cw - self.S(9), ry + row_h],
                                        radius=self.S(8), fill=(44, 34, 86, 235))
                    tag_col = (255, 198, 96, 255) if kind == 'approval' else (170, 236, 255, 255)
                    btn_w = self.S(46)
                    text_max_px = (cw - self.S(28)) - (btn_w + self.S(10) if kind == 'approval' else 0)
                    shown = self._ellipsis_px(txt, f_row, text_max_px)
                    bb = f_row.getbbox('国Ag')
                    d.text((bl + self.S(14), ry + (row_h - (bb[3] - bb[1])) / 2 - bb[1]), shown, font=f_row, fill=tag_col)
                    if kind == 'approval':
                        bw_b = btn_w
                        bh_b = self.S(22)
                        bx_b = bl + cw - bw_b - self.S(14)
                        by_b = ry + (row_h - bh_b) // 2
                        self._draw_big_button(d, bx_b, by_b, bw_b, bh_b, '去处理', (220, 146, 46), font_pt=10.5)
                        panel_hot.append(('notify_appr', bx_b, by_b, bx_b + bw_b, by_b + bh_b, rid))
            fy = bt + ch - self.S(33)
            bh = self.S(24)
            self._draw_big_button(d, bl + self.S(11), fy, self.S(96), bh, '全部标为已读', (46, 160, 132), font_pt=11)
            self._draw_big_button(d, bl + self.S(118), fy, self.S(60), bh, '关闭', (92, 78, 136), font_pt=11)
            panel_hot.append(('notify_btn', bl + self.S(11), fy, bl + self.S(107), fy + bh, 'notify_mark_read'))
            panel_hot.append(('notify_btn', bl + self.S(118), fy, bl + self.S(178), fy + bh, 'notify_close'))
            ox, oy = _place_panel(card, bl, bt, cw, ch)
            for kind, x0, y0, x1, y1, cb in panel_hot:
                hot_rel.append((kind, int(ox + x0), int(oy + y0), int(ox + x1), int(oy + y1), cb))

        # ---------------- 7) 语音通话大卡片（按真实行高排版、像素宽度折行） ----------------
        if self.attachment == 'voice':
            cw = self.S(248)
            f_st = self.font(12, True)
            f_body = self.font(11.5)
            lh_st = int(f_st.size * 1.35)
            lh_t = int(f_body.size * 1.35)
            lh_r = int(f_body.size * 1.38)
            max_tw = cw - self.S(24)
            lines_t = self._wrap_px('你：' + self.voice_transcript, f_body, max_tw)[-2:] if self.voice_transcript else []
            lines_r = self._wrap_px('猪：' + self.voice_reply, f_body, max_tw)[-3:] if self.voice_reply else []
            bh = self.S(26)
            ch = (self.S(10) + self.S(22) + lh_st + self.S(6) + len(lines_t) * lh_t
                  + (self.S(4) if lines_r else 0) + len(lines_r) * lh_r + self.S(10) + bh + self.S(10))
            card, bl, bt = self._draw_soft_card(cw, ch, border=(124, 238, 210, 245), fill=(22, 30, 54, 250))
            d = ImageDraw.Draw(card)
            d.text((bl + self.S(12), bt + self.S(8)), '语音通话中', font=self.font(13.5, True), fill=(150, 255, 220, 255))
            t_now = time.time()
            active_mic = self.voice_status in ('正在听你说话…', '正在聆听麦克风…')
            for bi in range(7):
                bh_bar = int(self.S(5) + (self.S(10) * abs(math.sin(t_now * 6.0 + bi * 0.9)) if active_mic else self.S(2)))
                bx_b = bl + cw - self.S(14) - bi * self.S(8)
                yc_b = bt + self.S(18)
                d.rounded_rectangle([bx_b, yc_b - bh_bar // 2, bx_b + self.S(4), yc_b + bh_bar // 2], radius=3, fill=(110, 246, 214, 240))
            status_col = (255, 150, 170, 255) if ('不可用' in self.voice_status or '出错' in self.voice_status or '失败' in self.voice_status) else (198, 236, 255, 255)
            yy = bt + self.S(32)
            d.text((bl + self.S(12), yy), self._ellipsis_px(self.voice_status, f_st, cw - self.S(24)), font=f_st, fill=status_col)
            yy += lh_st + self.S(6)
            for ln in lines_t:
                d.text((bl + self.S(12), yy), ln, font=f_body, fill=(236, 230, 255, 255))
                yy += lh_t
            if lines_r:
                yy += self.S(4)
            for ln in lines_r:
                d.text((bl + self.S(12), yy), ln, font=self.font(11.5, True), fill=(164, 248, 228, 255))
                yy += lh_r
            by = bt + ch - bh - self.S(10)
            b1_w, b2_w = self.S(96), self.S(96)
            x1b = bl + self.S(12)
            x2b = x1b + b1_w + self.S(12)
            self._draw_big_button(d, x1b, by, b1_w, bh, '再听一次', (92, 78, 196), font_pt=12)
            self._draw_big_button(d, x2b, by, b2_w, bh, '挂断电话', (212, 64, 96), font_pt=12)
            ox, oy = _place_panel(card, bl, bt, cw, ch)
            hot_rel.append(('voice_btn', int(ox + x1b), int(oy + by), int(ox + x1b + b1_w), int(oy + by + bh), 'voice_repeat'))
            hot_rel.append(('voice_btn', int(ox + x2b), int(oy + by), int(ox + x2b + b2_w), int(oy + by + bh), 'voice_hangup'))

        # ---------------- 8) 临时说话气泡（输入/审批时叠在上方或下方不遮挡） ----------------
        now = time.time()
        active = []
        if self.attachment not in ('lasso_ask', 'notify', 'voice', 'radial'):
            for b in self.bubbles:
                if b.get('_hover_until', 0) > now:
                    b['born'] = now - max(0, b['ttl'] - 2.0)
                if now - b['born'] < b['ttl']:
                    active.append(b)
        while len(active) > 2:
            active.pop(0)
        self.bubbles = active

        placed_bubbles = []
        bub_anchor_y = stack_edge_y
        cur_edge = bub_anchor_y
        tail_side = 'bottom' if dir_y == -1 else 'top'
        for idx, b in enumerate(reversed(active)):
            age = now - b['born']
            remain = b['ttl'] - age
            fade = max(0.0, min(1.0, remain / 1.5, age / 0.25 if age < 0.25 else 1.0))
            b_img, tip_loc = self._bubble_img(b['text'], tip_dx_logical=-(dir_x * 38), tail_side=tail_side, fade=fade)
            tip_target_y = ear_tip_y_rel - self.S(4) if dir_y == -1 else foot_bot_y_rel + self.S(4)
            if idx == 0 and self.attachment not in ('input', 'approval'):
                bx_root = int(-tip_loc[0] + horiz_shift * 0.6)
                by_root = int(tip_target_y - tip_loc[1])
                cur_edge = by_root if dir_y == -1 else (by_root + b_img.height)
            else:
                bx_root = int(-b_img.width // 2 + horiz_shift * 0.7)
                by_root = int(cur_edge - b_img.height + self.S(4)) if dir_y == -1 else int(cur_edge - self.S(4))
                cur_edge = by_root if dir_y == -1 else (by_root + b_img.height)
            placed_bubbles.append((b_img, bx_root, by_root))

        # ---------------- 9) 输入框内右键菜单（复制/粘贴/添加图片/全选，最后画在最上层） ----------------
        if self._ctx_menu and self.attachment == 'input':
            m_items = [('复制 (Ctrl+C)', 'ctx_copy'), ('粘贴 / 贴图 (Ctrl+V)', 'ctx_paste'),
                       ('添加图片/文件…', 'ctx_add'), ('全选 (Ctrl+A)', 'ctx_all')]
            f_m_meas = self.font(11.5, True)
            mw = int(max(f_m_meas.getlength(lbl) for lbl, _ in m_items) + 34 * self.us)
            ih_m = int(28 * self.us)
            mh = len(m_items) * ih_m + int(10 * self.us)
            pad_m = int(6 * self.us)
            mimg = Image.new('RGBA', (mw + pad_m * 2, mh + pad_m * 2), (0, 0, 0, 0))
            mbl, mbt = pad_m, pad_m
            md = ImageDraw.Draw(mimg)
            draw_chamfer(md, (mbl, mbt, mbl + mw, mbt + mh), self.S(7),
                         fill=(253, 252, 255, 253), outline=(110, 48, 255, 255), width=max(2, int(2 * self.us)))
            f_m = self.font(11.5, True)
            for mi, (label, code) in enumerate(m_items):
                ry_m = mbt + self.S(5) + mi * ih_m
                # 浅色行底 + 鲜亮青色左饰条（切角）
                draw_chamfer(md, (mbl + self.S(5), ry_m, mbl + mw - self.S(5), ry_m + ih_m - self.S(3)),
                             self.S(4), fill=(236, 246, 255, 255))
                md.polygon([(mbl + self.S(5), ry_m), (mbl + self.S(9), ry_m), (mbl + self.S(9), ry_m + ih_m - self.S(3)), (mbl + self.S(5), ry_m + ih_m - self.S(3))],
                           fill=(0, 190, 210, 255))
                bb = f_m.getbbox(label)
                md.text((mbl + self.S(14), ry_m + (ih_m - self.S(3) - (bb[3] - bb[1])) / 2 - bb[1]),
                        label, font=f_m, fill=(32, 24, 72, 255))
            mx0_r, my0_r = int(self._ctx_menu['x']), int(self._ctx_menu['y'])
            items.append((mimg, mx0_r - pad_m, my0_r - pad_m))
            for mi, (label, code) in enumerate(m_items):
                ry_m_root = my0_r + self.S(5) + mi * ih_m
                hot_rel.append(('ctx_item', int(mx0_r + self.S(5)), int(ry_m_root), int(mx0_r + mw - self.S(5)), int(ry_m_root + ih_m - self.S(3)), code))

        # ---------------- 10) 固定包围盒 + 合成画布 ----------------
        min_x = pig_left_rel - self.S(12)
        min_y = pig_top_rel - self.S(12)
        max_x = pig_left_rel + pw + self.S(12)
        max_y = pig_top_rel + ph + self.S(12)
        all_draw_items = list(items) + placed_bubbles
        for im, x, y in all_draw_items:
            min_x = min(min_x, x); min_y = min(min_y, y)
            max_x = max(max_x, x + im.width); max_y = max(max_y, y + im.height)
        pad = self.S(8)
        off_x, off_y = -min_x + pad, -min_y + pad
        W, H = int(max_x - min_x + pad * 2), int(max_y - min_y + pad * 2)

        canvas = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        canvas.alpha_composite(pig_layer, (int(round(pig_left_rel + off_x)), int(round(pig_top_rel + off_y))))
        for im, x, y in all_draw_items:
            canvas.alpha_composite(im, (int(round(x + off_x)), int(round(y + off_y))))

        self.hot = [(k, int(x0 + off_x), int(y0 + off_y), int(x1 + off_x), int(y1 + off_y), cb) for (k, x0, y0, x1, y1, cb) in hot_rel]
        if self._input_geom_rel and self._input_box_rel:
            gx0, gy0, gx1, gy1, gscroll = self._input_geom_rel
            self._input_geom = (gx0 + off_x, gy0 + off_y, gx1 + off_x, gy1 + off_y, gscroll)
            bx0, by0, bx1, by1 = self._input_box_rel
            self._input_box_canvas = (bx0 + off_x, by0 + off_y, bx1 + off_x, by1 + off_y)
            cx0, cy0, cx1, cy1 = self._input_card_rel or self._input_box_rel
            self._input_card_canvas = (cx0 + off_x, cy0 + off_y, cx1 + off_x, cy1 + off_y)
        else:
            self._input_geom = None
            self._input_box_canvas = None
            self._input_card_canvas = None

        # 电源开关热区（胸甲右侧）
        ps_cx = (pr_x + pig_left_rel) + off_x
        ps_cy = (pr_y + pig_top_rel) + off_y
        ps_r = pr_r + self.S(4)
        self._power_hot_canvas = (ps_cx - ps_r, ps_cy - ps_r, ps_cx + ps_r, ps_cy + ps_r)
        self.hot.append(('power_switch', *self._power_hot_canvas, 'power_switch'))

        # 悬浮通知球热区（优先于猪身体点击）
        if self._notify_ball_info:
            bx, by, Rb, Rr = self._notify_ball_info
            nx0 = bx - Rb - int(Rr * 0.8) + pig_left_rel + off_x
            ny0 = by - Rb - int(Rr * 0.8) + pig_top_rel + off_y
            nx1 = bx + Rb + int(Rr * 1.2) + pig_left_rel + off_x
            ny1 = by + Rb + int(Rr * 1.2) + pig_top_rel + off_y
            self.hot.append(('notify_ball', int(nx0), int(ny0), int(nx1), int(ny1), 'notify_ball'))

        # 猪身体可点矩形（canvas 坐标）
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
        bgra[:, :, 0] = np.clip(np.rint(arr[:, :, 2]), 0, 255).astype(np.uint8)
        bgra[:, :, 1] = np.clip(np.rint(arr[:, :, 1]), 0, 255).astype(np.uint8)
        bgra[:, :, 2] = np.clip(np.rint(arr[:, :, 0]), 0, 255).astype(np.uint8)
        bgra[:, :, 3] = np.clip(np.rint(arr[:, :, 3]), 0, 255).astype(np.uint8)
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
        if self.attachment == 'input' and self._input_geom and self.input_focus and user32.GetFocus() == self.hwnd:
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
    def _activate_input_focus(self):
        """仅当用户明确点击输入框/双击猪要打字时调用：在保持 WS_EX_NOACTIVATE 的前提下安全获得键盘与 IME 焦点。"""
        self.input_focus = True
        ex = user32.GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE)
        if ex & WS_EX_NOACTIVATE:
            user32.SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, ex & ~WS_EX_NOACTIVATE)
        prev_fg = user32.GetForegroundWindow()
        if prev_fg and prev_fg != self.hwnd:
            self._prev_fg_hwnd = prev_fg
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED | SWP_NOACTIVATE)
        try:
            cur_tid = kernel32.GetCurrentThreadId()
            fg = user32.GetForegroundWindow()
            fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else cur_tid
            user32.AttachThreadInput(cur_tid, fg_tid, True)
            user32.SetForegroundWindow(self.hwnd)
            user32.SetFocus(self.hwnd)
            user32.AttachThreadInput(cur_tid, fg_tid, False)
        except Exception:
            user32.SetFocus(self.hwnd)
        self.render()
        self._position_ime()

    def _open_input(self, preserve_attachments=False, grab_focus=True, force_new=False):
        self._poke_anim_until = 0.0
        self.state_until = 0.0
        already_open = (self.attachment == 'input')
        self.attachment = 'input'
        self._ctx_menu = None
        self._radial_expanded = False
        # 已经打开的输入框重新唤起时绝不清空用户已输入内容或附件（除非用户明确 force_new）
        if not preserve_attachments and (not already_open or force_new):
            self.input_attachments = []
        if not already_open or force_new:
            self.input_text = ''
            self.cursor_pos = 0
            self.sel_start = 0
            self.composing = ''
            self._text_scroll = 0.0
            self._undo_stack = []
        self._input_drag_select = False
        self.input_opened_at = time.time()
        self.pet_state = 'listen'
        self.last_activity_t = time.time()
        if grab_focus:
            self._activate_input_focus()
        else:
            self.input_focus = False
            ex = user32.GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE)
            if not (ex & WS_EX_NOACTIVATE):
                user32.SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE)
                user32.SetWindowPos(self.hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED | SWP_NOACTIVATE)
            self.render()

    def _close_input(self, restore_focus=True):
        self.attachment = None
        self.input_focus = False
        self.composing = ''
        self._ctx_menu = None
        self._input_drag_select = False
        try:
            user32.KillTimer(self.hwnd, 78)
            user32.HideCaret(self.hwnd)
            user32.DestroyCaret()
            self._caret_created = False
        except Exception:
            pass
        ex = user32.GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE)
        if not (ex & WS_EX_NOACTIVATE):
            user32.SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE)
            user32.SetWindowPos(self.hwnd, HWND_TOPMOST if self.topmost else HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED | SWP_NOACTIVATE)
        if self.pet_state == 'listen':
            self.pet_state = 'idle'
        self.render()
        if restore_focus:
            prev = getattr(self, '_prev_fg_hwnd', None)
            self._prev_fg_hwnd = None
            if prev and prev != self.hwnd:
                try:
                    if user32.IsWindow(prev):
                        cur_tid = kernel32.GetCurrentThreadId()
                        p_tid = user32.GetWindowThreadProcessId(prev, None)
                        user32.AttachThreadInput(cur_tid, p_tid, True)
                        user32.SetForegroundWindow(prev)
                        user32.AttachThreadInput(cur_tid, p_tid, False)
                except Exception:
                    pass

    def _send_input(self):
        txt = self.input_text.strip()
        atts = list(self.input_attachments)
        images = [a['dataUri'] for a in atts if a.get('type') == 'image' and a.get('dataUri')]
        files = [{'name': a.get('name', '文件'), 'text': str(a.get('text', ''))[:4000]} for a in atts if a.get('type') == 'file']
        self.input_text = ''
        self.input_attachments = []
        self._ctx_menu = None
        self.cursor_pos = 0
        self.sel_start = 0
        self.composing = ''
        self._text_scroll = 0.0
        self._close_input(restore_focus=True)
        self.last_activity_t = time.time()
        if not txt and not images and not files:
            return
        msg_text = txt or '请看看我发给你的图片/文件，告诉我重点内容。'
        self.pet_state = 'thinking'
        self.active_core = 'search' if images else None
        self._local_core_until = time.time() + 60.0 if images else 0.0
        self._push_bubble('让我想一想…', ttl=3.0)
        self.render()
        user_preview = msg_text + (f'（附 {len(images)} 张图、{len(files)} 个文件）' if (images or files) else '')

        def work():
            try:
                self._http('POST', '/v1/pet/history', {'item': {'role': 'user', 'text': user_preview}}, timeout=6)
                body = {'message': msg_text, 'images': images, 'files': files, 'threadId': self.chat_thread_id}
                r = self._http('POST', '/v1/pet/chat', body, timeout=90)
                if r.get('threadId'):
                    self.chat_thread_id = r.get('threadId')
                ans = r.get('answer') or r.get('reply') or '收到啦～'
                had_err = (r.get('ok') is False)
            except Exception:
                ans = '暂时连不上本地核心服务，等下再叫我吧'
                had_err = True
            self.last_reply = ans
            self.active_core = None
            self._local_core_until = 0.0
            try:
                self._http('POST', '/v1/pet/history', {'item': {'role': 'pet', 'text': ans}}, timeout=5)
            except Exception:
                pass
            self.pet_state = 'error' if had_err else 'happy'
            self.state_until = time.time() + (2.6 if had_err else 4.5)
            self.last_activity_t = time.time()
            self.bubbles = [b for b in self.bubbles if '想一想' not in b['text']]
            self._push_bubble(ans, ttl=13.0)
            self._msg_flash_until = time.time() + 12.0
            user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
        threading.Thread(target=work, daemon=True).start()

    def _push_bubble(self, text, ttl=8.0):
        self.bubbles.append({'text': str(text), 'born': time.time(), 'ttl': float(ttl)})

    def _toggle_radial(self):
        self.last_activity_t = time.time()
        if self.attachment == 'radial':
            self.attachment = None
            self._radial_expanded = False
        else:
            if self.attachment == 'input':
                self._close_input()
            self.bubbles = []
            self._radial_expanded = True
            self.attachment = 'radial'
        self.render()

    def _invoke_radial_item(self, item):
        self.last_activity_t = time.time()
        kind = item.get('kind')
        mid = item.get('id')
        if kind in ('skin', 'skin_icon') or mid in ('skin', 'skin_icon'):
            # 换肤圆：点击直接换肤并保持菜单开着（无收起菜单、无文字标签）
            nxt = 'mochi' if self.skin == 'mecha' else 'mecha'
            if not self._skin_ready(nxt):
                self._push_bubble('这套装甲还在渲染中，稍后再试～', ttl=4.0)
                self.render()
                return
            self.skin = nxt
            self._init_player()
            self._load_skin_thumbs()
            self.pet_state = 'happy'; self.state_until = time.time() + 2.4
            # 换肤后菜单开着，保持干净不弹文字气泡遮图标
            def work():
                try: self._http('POST', '/v1/pet/skin', {'skin': nxt}, timeout=5)
                except Exception: pass
            threading.Thread(target=work, daemon=True).start()
            self.render()
            return
        if kind == 'menu_panel' or mid == 'menu_panel':
            # 菜单图标：进入真实 Web 控制台面板
            self.attachment = None
            self._radial_expanded = False
            url = self.backend.rstrip('/') + '/console'
            try:
                os.startfile(url)
            except Exception:
                try:
                    subprocess.Popen(['cmd.exe', '/c', 'start', '', url], creationflags=0x08000000)
                except Exception as e:
                    self._push_bubble('打开面板失败：' + str(e)[:40], ttl=5.0)
            self.pet_state = 'happy'; self.state_until = time.time() + 2.0
            self.render()
            return
        if kind == 'voice_call' or mid == 'voice_call':
            self._start_voice_mode()
            return
        # 其它动态动作（若外部扩展存在）走原接口
        self.attachment = None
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
        self.last_activity_t = time.time()
        self.pet_state = 'wake'
        self.state_until = time.time() + 2.2
        if self.rig is not None: self.rig.trigger_ear_twitch(1.4)
        self._push_bubble('醒啦！精神满满～', ttl=3.5)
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
                    ok = (r.get('status') == 'succeeded' or r.get('ok') is True)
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

    # ---------------- 附件（图片/文件）、剪贴板贴图、文件选择框 ----------------
    def _make_image_attachment(self, im, name, uri=None):
        im_rgba = im.convert('RGBA')
        if uri is None:
            work = im_rgba.copy()
            if max(work.size) > 1600:
                work.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
            buf = _io.BytesIO()
            work.save(buf, format='PNG')
            uri = 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode('ascii')
        tsz = max(24, int(50 * self.us))
        thumb = self._rounded_thumb(im_rgba, tsz, tsz)
        return {'type': 'image', 'name': name, 'dataUri': uri, '_thumb': thumb}

    def _add_file_paths(self, paths):
        img_exts = ('.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif')
        added = 0
        for pth in paths:
            if len(self.input_attachments) >= 8:
                break
            try:
                p = Path(str(pth))
                if not p.exists() or not p.is_file():
                    continue
                if p.suffix.lower() in img_exts:
                    im = Image.open(p).convert('RGBA')
                    att = self._make_image_attachment(im, p.name)
                    self.input_attachments.append(att)
                else:
                    txt_preview = ''
                    try:
                        raw = p.read_bytes()[:65536]
                        for enc in ('utf-8', 'gbk'):
                            try:
                                txt_preview = raw.decode(enc)
                                break
                            except Exception:
                                continue
                    except Exception:
                        pass
                    self.input_attachments.append({'type': 'file', 'name': p.name, 'path': str(p), 'text': txt_preview[:4000]})
                added += 1
            except Exception:
                continue
        if added:
            self.input_focus = True
            user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
        return added

    def _open_file_dialog(self):
        try:
            flt = '图片 (*.png;*.jpg;*.jpeg;*.webp;*.bmp)\x00*.png;*.jpg;*.jpeg;*.webp;*.bmp\x00所有文件 (*.*)\x00*.*\x00\x00'
            buf = ctypes.create_unicode_buffer(8192)
            init_dir = r'D:\Work\PIG\data\captures' if os.path.isdir(r'D:\Work\PIG\data\captures') else r'D:\Work\PIG'
            ofn = OPENFILENAMEW()
            ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)
            ofn.hwndOwner = self.hwnd
            ofn.lpstrFilter = flt
            ofn.nFilterIndex = 1
            ofn.lpstrFile = ctypes.cast(buf, wt.LPWSTR)   # LPWSTR 指针，避免 c_wchar_Array 赋给 c_wchar_p 报 incompatible types
            ofn.nMaxFile = 8192
            ofn.lpstrInitialDir = init_dir
            ofn.lpstrTitle = '选择要发给小猪的图片或文件'
            # OFN_ALLOWMULTISELECT | OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR
            ofn.Flags = 0x00000200 | 0x00080000 | 0x00001000 | 0x00000008
            self._in_file_dialog = True
            try:
                ok_dlg = comdlg32.GetOpenFileNameW(ctypes.byref(ofn))
            finally:
                self._in_file_dialog = False
            if ok_dlg:
                raw = ctypes.wstring_at(ctypes.addressof(buf), 8192)
                parts = raw.split('\x00')
                while parts and parts[-1] == '':
                    parts.pop()
                if not parts:
                    return []
                paths = [parts[0]] if len(parts) == 1 else [str(Path(parts[0]) / fn) for fn in parts[1:] if fn]
                if self.attachment != 'input':
                    self._open_input(preserve_attachments=True, grab_focus=False)
                return self._add_file_paths(paths)
        except Exception as e:
            self._in_file_dialog = False
            self._push_bubble('打开文件选择框失败：' + str(e)[:60], ttl=4.0)
        return []

    def _paste_from_clipboard(self):
        # 优先看剪贴板里有没有图片或复制的文件
        try:
            cb = ImageGrab.grabclipboard()
            if isinstance(cb, Image.Image):
                if len(self.input_attachments) < 8:
                    ts = int(time.time() * 1000)
                    self.input_attachments.append(self._make_image_attachment(cb, f'粘贴图片_{ts}.png'))
                    self.input_focus = True
                    self.render(); self._position_ime()
                    return 'image'
            elif isinstance(cb, list) and cb:
                n = self._add_file_paths(cb)
                if n:
                    self.render(); self._position_ime()
                    return 'files'
        except Exception:
            pass
        clip = self._read_clipboard_text().replace('\r', '').replace('\n', ' ')
        if clip:
            self._replace_sel(clip[:400])
            self.render(); self._position_ime()
            return 'text'
        return ''

    # ---------------- 语音通话（WinMM 录音 -> 后端 ASR+LLM -> Windows SAPI 朗读） ----------------
    def _mci(self, cmd_str):
        buf = ctypes.create_unicode_buffer(256)
        rc = winmm.mciSendStringW(cmd_str, buf, 256, None)
        return int(rc), buf.value

    def _mci_err_text(self, rc):
        try:
            b = ctypes.create_unicode_buffer(256)
            winmm.mciGetErrorStringW(wt.DWORD(rc), b, 256)
            return b.value or f'MCI error {rc}'
        except Exception:
            return f'MCI error {rc}'

    def _record_wav_mci(self, wav_path, seconds=4.0):
        self._mci('close pigrec')
        rc, _ = self._mci('open new type waveaudio alias pigrec')
        if rc != 0:
            return False, self._mci_err_text(rc)
        try:
            for cfg_cmd in ('set pigrec time format ms', 'set pigrec bitspersample 16', 'set pigrec channels 1',
                           'set pigrec samplespersec 16000', 'set pigrec alignment 2'):
                self._mci(cfg_cmd)
            rc, _ = self._mci('record pigrec')
            if rc != 0:
                return False, self._mci_err_text(rc)
            self._mci_recording = True
            t0 = time.time()
            while time.time() - t0 < seconds:
                if self._voice_stop_flag or not self.voice_active:
                    break
                time.sleep(0.1)
            self._mci('stop pigrec')
            self._mci_recording = False
            if self._voice_stop_flag or not self.voice_active:
                return False, 'stopped'
            Path(wav_path).parent.mkdir(parents=True, exist_ok=True)
            rc, _ = self._mci(f'save pigrec "{wav_path}"')
            if rc != 0:
                return False, self._mci_err_text(rc)
            if not Path(wav_path).exists() or Path(wav_path).stat().st_size < 1000:
                return False, '录音文件为空'
            return True, ''
        finally:
            self._mci('close pigrec')
            self._mci_recording = False

    def _speak_sapi(self, text):
        clean = re.sub(r'[*#`~>\[\]]', '', str(text or '')).strip()[:360]
        if not clean or self._voice_stop_flag or not self.voice_active:
            return
        esc = clean.replace("'", "''")
        ps = ("$v = New-Object -ComObject SAPI.SpVoice; $v.Rate = 0; $v.Volume = 100; "
              "$vs = $v.GetVoices(); foreach ($vo in $vs) { $d = $vo.GetDescription(); "
              "if ($d -match 'Chinese|Huihui|Yaoyao|Kangkang|zh-CN') { $v.Voice = $vo; break } }; "
              f"$null = $v.Speak('{esc}')")
        try:
            proc = subprocess.Popen(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', ps],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=0x08000000)
            self._tts_proc = proc
            while proc.poll() is None:
                if self._voice_stop_flag or not self.voice_active:
                    try: proc.terminate()
                    except Exception: pass
                    break
                time.sleep(0.2)
        except Exception:
            pass
        finally:
            self._tts_proc = None

    def _start_voice_mode(self):
        if self.attachment == 'input':
            self._close_input()
        self.attachment = 'voice'
        self.bubbles = []
        self.voice_active = True
        self._voice_stop_flag = False
        self.voice_status = '正在聆听麦克风…'
        self.pet_state = 'listen'
        self.state_until = 0.0
        self.last_activity_t = time.time()
        self.render()
        t = threading.Thread(target=self._voice_loop, daemon=True)
        t.start()

    def _start_voice_retry(self):
        self._voice_stop_flag = False
        if not self.voice_active or not getattr(self, '_voice_thread_running', False):
            self.voice_active = True
            self.attachment = 'voice'
            self.voice_status = '正在聆听麦克风…'
            self.pet_state = 'listen'
            self.render()
            threading.Thread(target=self._voice_loop, daemon=True).start()

    def _voice_loop(self):
        self._voice_thread_running = True
        try:
            while self.voice_active and not self._voice_stop_flag:
                self.voice_status = '正在听你说话…'
                self.pet_state = 'listen'
                user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
                wav_path = str(Path(r'D:\Work\PIG\dataoice') / f'mic_{int(time.time() * 1000)}.wav')
                ok, err = self._record_wav_mci(wav_path, seconds=4.5)
                if self._voice_stop_flag or not self.voice_active:
                    break
                if not ok:
                    self.voice_status = '麦克风不可用：' + str(err)[:22]
                    user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
                    break
                self.voice_status = '正在识别与思考…'
                user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
                try:
                    b64 = base64.b64encode(Path(wav_path).read_bytes()).decode('ascii')
                    r = self._http('POST', '/v1/pet/voice', {'audioBase64': b64, 'format': 'wav', 'threadId': self.chat_thread_id}, timeout=90)
                    if r.get('threadId'):
                        self.chat_thread_id = r.get('threadId')
                    transcript = str(r.get('transcript') or '').strip()
                    reply = str(r.get('reply') or '').strip()
                    if transcript:
                        self.voice_transcript = transcript
                    if reply:
                        self.voice_reply = reply
                    if not transcript or not reply:
                        self.voice_status = '没听清，接着说吧…'
                        user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
                        time.sleep(0.8)
                        continue
                    self.voice_status = '小猪正在回答…'
                    user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
                    played_tts = False
                    tts_b64 = r.get('audioBase64')
                    if tts_b64:
                        try:
                            tts_wav = str(Path(r'D:\Work\PIG\data\voice') / f'tts_reply_{int(time.time() * 1000)}.wav')
                            Path(tts_wav).write_bytes(base64.b64decode(tts_b64))
                            # 同步阻塞播放（放完再听下一句，防止麦克风录到小猪自己的声音）
                            SND_FILENAME_SYNC = 0x00020000
                            winmm.PlaySoundW(tts_wav, None, SND_FILENAME_SYNC)
                            played_tts = True
                            try: Path(tts_wav).unlink(missing_ok=True)
                            except Exception: pass
                        except Exception:
                            played_tts = False
                    if not played_tts:
                        self._speak_sapi(reply)
                except Exception as e:
                    self.voice_status = '语音服务未就绪：' + str(e)[:18]
                    user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
                    break
        finally:
            self._voice_thread_running = False

    def _hangup_voice(self):
        self.voice_active = False
        self._voice_stop_flag = True
        try:
            if self._tts_proc:
                self._tts_proc.terminate()
        except Exception:
            pass
        if self._mci_recording:
            self._mci('stop pigrec')
            self._mci('close pigrec')
            self._mci_recording = False
        self.attachment = None
        self.voice_status = ''
        self.pet_state = 'idle'
        self.render()

    # ---------------- 圈选闭环询问与大图视觉解读 ----------------
    def _handle_lasso_choice(self, choice):
        pend = self.lasso_pending
        if choice == 'lasso_to_input':
            if not pend:
                self.attachment = None; self.render(); return
            att = self._make_image_attachment(
                Image.open(_io.BytesIO(base64.b64decode(pend['image'].split(',', 1)[1]))),
                f'圈选截图_{pend["ts"]}.png', uri=pend['image'])
            self.lasso_pending = None
            self._open_input(preserve_attachments=True)
            if len(self.input_attachments) < 8:
                self.input_attachments.append(att)
            self.render(); self._position_ime()
            return
        self.lasso_pending = None
        self.attachment = None
        if choice == 'lasso_ask_ai' and pend:
            self._start_vision_request(pend['image'])
            return
        self.pet_state = 'idle'
        self.render()

    def _start_vision_request(self, data_uri, extra_prompt=''):
        self.pet_state = 'thinking'
        self.state_until = 0.0
        self.active_core = 'search'
        self._local_core_until = time.time() + 90.0
        self._push_bubble('我来看看这片区域…', ttl=4.0)
        self.render()
        def work():
            try:
                r = self._http('POST', '/v1/pet/vision', {
                    'image': data_uri,
                    'prompt': extra_prompt or '用户用鼠标在屏幕上圈出了这块区域。请告诉我圈里是什么内容；如果是文字，请提炼它的重点；如果是界面/图表/代码，请用一句话说明它在干什么。控制在 120 字内。',
                }, timeout=70)
                ans = r.get('answer') or r.get('message') or '我看过啦，但没读出具体内容～'
                ok = bool(r.get('ok', True)) and bool(r.get('answer'))
                self.last_lasso_result = ans
                self.pet_state = 'happy' if ok else 'error'
            except Exception:
                ans = '看图时连不上模型服务了，等下再圈一次试试'
                self.last_lasso_result = ans
                self.pet_state = 'error'
            self.active_core = None
            self._local_core_until = 0.0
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
        threading.Thread(target=work, daemon=True).start()

    def _mark_all_notifications_read(self):
        items = list(self.unread_items or [])
        def work():
            for m in items:
                nid = m.get('notificationId') or m.get('id')
                if nid:
                    try:
                        self._http('POST', '/v1/display/mark-read', {'notificationId': nid}, timeout=5)
                    except Exception:
                        pass
            self.unread_count = 0
            self.unread_items = []
            user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
        threading.Thread(target=work, daemon=True).start()

    def _poll_loop(self):
        last_tick = time.time()
        while getattr(self, '_running', True):
            time.sleep(3.0)
            # 1) 审批请求计数（不强制弹窗打断用户，由红点+盔甲纹路+举手动作提示，点球查看处理）
            try:
                items = self._http('GET', '/v1/approvals', timeout=4).get('items') or []
                candidates = [i for i in items if str(i.get('taskId')) not in self.dismissed_ids]
                self.approval_items = candidates
                self.pending_approval_count = len(candidates)
                if self.current_approval and str(self.current_approval.get('taskId')) not in [str(c.get('taskId')) for c in candidates]:
                    self.current_approval = None
                    if self.attachment == 'approval':
                        self.attachment = None
                user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
            except Exception:
                pass
            # 2) 未读收件箱（驱动盔甲彩纹与悬浮球数字红点）
            try:
                inbox = self._http('GET', '/v1/display/inbox?unread=1', timeout=4).get('inbox') or []
                self.unread_items = inbox[:20]
                self.unread_count = len(inbox)
            except Exception:
                pass
            # 3) 后端正在执行的 Core 能力（驱动专属动作；本地临时标记优先）
            try:
                act = self._http('GET', '/v1/pet/activity', timeout=3).get('activity') or {}
                if time.time() >= getattr(self, '_local_core_until', 0.0):
                    if act.get('busy') and act.get('active'):
                        self.active_core = act['active'][0].get('coreTag') or None
                        if self.attachment is None and not self._is_dragging and self.pet_state in ('idle', 'thinking'):
                            self.pet_state = 'thinking'
                            self.state_until = time.time() + 4.0
                    else:
                        self.active_core = None
            except Exception:
                pass
            # 4) 后端 PetOrchestrator 事件增量消费（气泡/动作不再只进内存死信）
            try:
                r = self._http('GET', f'/v1/pet/orchestrator-events?sinceSeq={int(self._orch_last_seq)}&limit=20', timeout=3)
                evs = r.get('events') or []
                for ev in evs:
                    seq = int(ev.get('seq') or 0)
                    self._orch_last_seq = max(self._orch_last_seq, seq)
                    t = ev.get('type') or ev.get('kind')
                    val = ev.get('value') if isinstance(ev.get('value'), str) else (ev.get('text') or ev.get('message'))
                    if t in ('pet.bubble', 'bubble', 'ui.floatingInput') and val:
                        self._msg_flash_until = time.time() + 10.0
                        self._push_bubble(str(val), ttl=8.0)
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
        f_in = self.font(15, False)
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
        f_in = self.font(15, False)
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

    def _paw_stamp_cached(self, alpha_bucket):
        cache = getattr(self, '_paw_cache', None)
        if cache is None:
            cache = {}
            self._paw_cache = cache
        if alpha_bucket in cache:
            return cache[alpha_bucket]
        S = max(18, int(20 * self.ds))
        im = Image.new('RGBA', (S * 2, S * 2), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        cx, cy = S, S
        u = S / 20.0
        col = (124, 106, 188, 255)
        # 主掌垫（圆润椭圆）+ 4 个小趾豆（脚趾朝画布上方 -y）
        d.ellipse([cx - 7.5 * u, cy - 1.0 * u, cx + 7.5 * u, cy + 10.0 * u], fill=col)
        toes = [(-9.5, -4.5, 2.7), (-3.6, -8.5, 2.8), (3.6, -8.5, 2.8), (9.5, -4.5, 2.7)]
        for tx, ty, tr in toes:
            d.ellipse([cx + (tx - tr) * u, cy + (ty - tr) * u, cx + (tx + tr) * u, cy + (ty + tr) * u], fill=col)
        # 淡淡半透明（alpha 最高仅 ~95/255，绝不刺眼荧光）
        max_a = 95.0 * alpha_bucket
        a = im.getchannel('A').point(lambda v, m=max_a: int(v * m / 255.0))
        im.putalpha(a)
        cache[alpha_bucket] = im
        return im

    def _draw_trace_overlay(self, poly, close_hint=False, persist=False):
        """地面只留下淡淡的爪印贴图（沿轨迹按步距左右交替、脚趾朝行进方向、尾部渐隐），不再画荧光折线与虚线。"""
        pts = [(float(x), float(y)) for x, y in poly]
        if len(pts) < 2:
            return
        pad = int(48 * self.ds)
        x0 = min(p[0] for p in pts) - pad
        y0 = min(p[1] for p in pts) - pad
        x1 = max(p[0] for p in pts) + pad
        y1 = max(p[1] for p in pts) + pad
        w, h = max(16, int(x1 - x0)), max(16, int(y1 - y0))
        img = Image.new('RGBA', (w, h), (0, 0, 0, 0))

        # 按弧长重采样步距位置
        stride = max(24.0, 28.0 * self.ds)
        stamps = []
        acc = 0.0
        next_at = 0.0
        side_idx = 0
        total_len = 0.0
        segs = []
        for i in range(len(pts) - 1):
            dx, dy = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
            L = math.hypot(dx, dy)
            segs.append((pts[i], dx, dy, L))
            total_len += L
        for (px, py), dx, dy, L in segs:
            if L < 1e-6:
                continue
            while next_at <= acc + L:
                u = (next_at - acc) / L
                cx_s = px + dx * u
                cy_s = py + dy * u
                nx, ny = -dy / L, dx / L     # 垂直单位向量
                off = (4.0 * self.ds) if (side_idx % 2 == 0) else (-4.0 * self.ds)
                sx_s = cx_s + nx * off - x0
                sy_s = cy_s + ny * off - y0
                rot_deg = math.degrees(math.atan2(dx, -dy))
                frac_done = next_at / max(total_len, 1.0)
                bucket = 0.45 + 0.55 * frac_done   # 越早的脚印越淡
                stamps.append((sx_s, sy_s, rot_deg, bucket))
                next_at += stride
                side_idx += 1
            acc += L

        for sx_s, sy_s, rot_deg, bucket in stamps:
            st = self._paw_stamp_cached(bucket)
            rst = st.rotate(rot_deg, resample=Image.Resampling.BICUBIC, expand=True)
            img.alpha_composite(rst, (int(sx_s - rst.width / 2), int(sy_s - rst.height / 2)))

        hwnd = self._trace_overlay_ensure()
        user32.SetWindowPos(hwnd, HWND_TOPMOST, int(x0), int(y0), w, h, SWP_NOACTIVATE)
        arr = np.array(img).astype(np.float32)
        a = arr[:, :, 3:4] / 255.0
        arr[:, :, :3] *= a
        bgra = np.zeros((h, w, 4), dtype=np.uint8)
        bgra[:, :, 0] = np.clip(np.rint(arr[:, :, 2]), 0, 255).astype(np.uint8)
        bgra[:, :, 1] = np.clip(np.rint(arr[:, :, 1]), 0, 255).astype(np.uint8)
        bgra[:, :, 2] = np.clip(np.rint(arr[:, :, 0]), 0, 255).astype(np.uint8)
        bgra[:, :, 3] = np.clip(np.rint(arr[:, :, 3]), 0, 255).astype(np.uint8)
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
        self._drag_move_vec = (0.0, 0.0)
        self._last_drag_mouse = None
        lasso_ok = bool(getattr(self, '_lasso_mode_active', False))
        self._lasso_mode_active = False
        poly = self._find_closed_loop(path) if (lasso_ok and self.attachment is None and self.pet_state != 'thinking') else None
        self.last_lasso_debug = dict(len=len(path), first=path[0] if path else None, last=path[-1] if path else None,
                                     foundLoop=([round(v, 1) for v in self._lasso_geometry(poly)[0:2]] if poly else None),
                                     attach=self.attachment, pstate=self.pet_state)
        if self.attachment is not None or self.pet_state == 'thinking':
            self.render()
            return False
        if not poly:
            if self.pet_state not in ('thinking',):
                self.pet_state = 'idle'
            self.state_until = 0.0
            self.render()
            return False

        def capture_and_ask():
            try:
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
                mask = Image.new('L', (bw, bh), 0)
                ImageDraw.Draw(mask).polygon([(p[0] - bx0, p[1] - by0) for p in poly], fill=255)
                cut = shot.copy()
                cut.putalpha(mask)
                white = Image.new('RGB', (bw, bh), (255, 255, 255))
                white.paste(shot, (0, 0), mask)
                if max(white.size) > 1280:
                    white.thumbnail((1280, 1280), Image.Resampling.LANCZOS)
                out_dir = Path('D:/Work/PIG/data/captures')
                out_dir.mkdir(parents=True, exist_ok=True)
                ts = int(time.time() * 1000)
                white.save(out_dir / f'lasso_{ts}.jpg', quality=90)
                cut.save(out_dir / f'lasso_{ts}_cutout.png')
                buf = _io.BytesIO()
                white.save(buf, format='JPEG', quality=88)
                data_uri = 'data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode('ascii')
                tsz = max(30, int(74 * self.us))
                thumb = self._rounded_thumb(white, tsz, tsz, bg_rgb=(42, 34, 86))
                # 先询问是否加入输入框（大询问卡），不擅自直接调模型
                self.lasso_pending = {'image': data_uri, 'thumb': thumb, 'ts': ts}
                self.attachment = 'lasso_ask'
                self.pet_state = 'listen'
                self.state_until = 0.0
                self.last_activity_t = time.time()
            except Exception as e:
                self.pet_state = 'error'; self.state_until = time.time() + 2.5
                self._push_bubble('截图失败了：' + str(e)[:40], ttl=6.0)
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
            pr_now = self._pig_rect_canvas
            on_pig_now = pr_now[0] - self.S(6) <= lx <= pr_now[2] + self.S(6) and pr_now[1] - self.S(6) <= ly <= pr_now[3] + self.S(6)

            if self.attachment == 'input':
                ctrl_kinds = ('send_circle', 'input_close', 'add_image', 'att_del', 'ctx_item')
                on_ctrl = any(k in ctrl_kinds and x0 <= lx <= x1 and y0 <= ly <= y1 for k, x0, y0, x1, y1, _ in self.hot)
                if on_ctrl:
                    user32.SetCapture(hwnd)
                    return 0
                if self._input_box_canvas:
                    bx0, by0, bx1, by1 = self._input_box_canvas
                    if bx0 - 4 <= lx <= bx1 + 4 and by0 - 6 <= ly <= by1 + 6:
                        self._ctx_menu = None
                        self._drag_active = False
                        self._input_drag_select = True
                        self._activate_input_focus()
                        pos = self._x_to_pos(lx)
                        self._move_cursor(pos, extend_sel=bool(user32.GetKeyState(VK_SHIFT) & 0x8000))
                        self.render(); self._position_ime()
                        user32.SetCapture(hwnd)
                        return 0
                card = getattr(self, '_input_card_canvas', None) or self._input_box_canvas
                in_card = bool(card and card[0] - 6 <= lx <= card[2] + 6 and card[1] - 6 <= ly <= card[3] + 6)
                if in_card and not on_pig_now:
                    self._ctx_menu = None
                    self.input_focus = True
                    self.render()
                    return 0
                # 关键修复：点击输入框外部（含小猪身体）→ 收起输入框（保留文字不丢），并继续走正常拖拽/点击逻辑，绝不锁死小猪！
                self._close_input(restore_focus=True)

            if self.attachment == 'radial':
                # 菜单打开时点小猪也可以直接拖走；点菜单圆由 LBUTTONUP 处理
                if not on_pig_now:
                    user32.SetCapture(hwnd)
                    return 0
                self.attachment = None
                self._radial_expanded = False

            if self.attachment is not None:
                user32.SetCapture(hwnd)
                return 0

            # 无附件（或刚收起输入框）：拖动小猪身体 = 纯移动位置；按住 Ctrl 拖动 = 圈选轨迹
            ctrl_lasso = bool(user32.GetAsyncKeyState(VK_CONTROL) & 0x8000)
            self._lasso_mode_active = bool(ctrl_lasso and not on_pig_now)
            # 在猪身上默认就是纯拖动位移，绝不把正常拖猪当圈选弹卡（按住 Ctrl 在猪上圈选则显式允许）
            self._lasso_mode_active = ctrl_lasso
            self._drag_start_screen = (self._win_origin_x + lx, self._win_origin_y + ly)
            self._drag_root_screen = (self.cur_x, self.cur_y)
            self._last_drag_mouse = (float(self._drag_start_screen[0]), float(self._drag_start_screen[1]))
            self._drag_move_vec = (0.0, 0.0)
            self._last_move_event_t = time.time()
            self._drag_active = True
            if self.pet_state in ('lounge', 'rest'):
                self.pet_state = 'idle'; self.state_until = 0.0
            self._is_dragging = False; self._dragged = False
            self._drag_dir = 0; self._drag_prev_dx = 0
            self._trace_path = [self._drag_start_screen] if self._lasso_mode_active else []
            user32.SetCapture(hwnd)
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
                _wr = RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(_wr))
                sx_now = _wr.left + lx_m
                sy_now = _wr.top + ly_m
                dx = sx_now - self._drag_start_screen[0]
                dy = sy_now - self._drag_start_screen[1]
                if abs(dx) > 7 or abs(dy) > 7:
                    self._is_dragging = True; self._dragged = True
                    self.last_activity_t = time.time()
                    if self._last_drag_mouse is not None:
                        vx_i = sx_now - self._last_drag_mouse[0]
                        vy_i = sy_now - self._last_drag_mouse[1]
                        ovx, ovy = self._drag_move_vec
                        # 平滑速度向量，跟随最近一段移动方向（向上拖背身跑、向下拖迎面跑）
                        self._drag_move_vec = (0.45 * ovx + 0.55 * vx_i, 0.45 * ovy + 0.55 * vy_i)
                    self._last_drag_mouse = (float(sx_now), float(sy_now))
                    self._last_move_event_t = time.time()
                    step = dx - self._drag_prev_dx
                    if abs(step) > 1:
                        self._drag_dir = 1 if step > 0 else -1
                    self._drag_prev_dx = dx
                    self.cur_x = self._drag_root_screen[0] + dx
                    self.cur_y = self._drag_root_screen[1] + dy
                    new_wx, new_wy = int(self.cur_x) - self._off_x, int(self.cur_y) - self._off_y
                    user32.SetWindowPos(hwnd, HWND_TOPMOST if self.topmost else HWND_NOTOPMOST, new_wx, new_wy, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
                    self._win_origin_x, self._win_origin_y = new_wx, new_wy
                    if self._lasso_mode_active and (not self._trace_path or math.hypot(sx_now - self._trace_path[-1][0], sy_now - self._trace_path[-1][1]) >= 10):
                        self._trace_path.append((sx_now, sy_now))
                        self._trace_dirty = True
            return 0

        if msg == WM_LBUTTONUP:
            if self._input_drag_select:
                self._input_drag_select = False
                user32.ReleaseCapture()
                self._position_ime()
                return 0
            user32.ReleaseCapture()
            self._drag_active = False; self._is_dragging = False
            self._drag_move_vec = (0.0, 0.0)
            self._last_drag_mouse = None
            if self._dragged:
                self._dragged = False
                self._handle_drag_release()
                return 0
            lx = ctypes.c_short(lparam & 0xFFFF).value
            ly = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            now = time.time()

            # 1) Hot 区域（倒序：后画的顶层按钮优先命中）
            for k, x0, y0, x1, y1, cb in reversed(self.hot):
                if not (x0 <= lx <= x1 and y0 <= ly <= y1):
                    continue
                if k == 'notify_ball':
                    if self.attachment == 'notify':
                        self.attachment = None
                    else:
                        if self.attachment == 'input':
                            self._close_input()
                        self.attachment = 'notify'
                    self.render()
                    return 0
                if k == 'circle':
                    ccx, ccy = (x0 + x1) / 2, (y0 + y1) / 2
                    if ((lx - ccx) ** 2 + (ly - ccy) ** 2) <= ((x1 - x0) / 2) ** 2:
                        self._invoke_radial_item(cb)
                    return 0
                if k == 'att_del':
                    idx = cb
                    if isinstance(idx, int) and 0 <= idx < len(self.input_attachments):
                        self.input_attachments.pop(idx)
                    self.render()
                    return 0
                if k == 'att_strip_bg':
                    self._ctx_menu = None
                    self.render()
                    return 0
                if k == 'add_image':
                    self._ctx_menu = None
                    self._open_file_dialog()
                    self.render()
                    return 0
                if k == 'ctx_item':
                    self._ctx_menu = None
                    if cb == 'ctx_copy':
                        a, b = self._sel_range()
                        self._write_clipboard(self.input_text[a:b] if a != b else self.input_text)
                    elif cb == 'ctx_paste':
                        self._paste_from_clipboard()
                    elif cb == 'ctx_add':
                        self._open_file_dialog()
                    elif cb == 'ctx_all':
                        self.sel_start = 0
                        self.cursor_pos = len(self.input_text)
                    self.render(); self._position_ime()
                    return 0
                if k == 'lasso_btn':
                    self._handle_lasso_choice(cb)
                    return 0
                if k == 'voice_btn':
                    if cb == 'voice_hangup':
                        self._hangup_voice()
                    else:
                        self._start_voice_retry()
                    return 0
                if k == 'notify_appr':
                    ap = next((it for it in (self.approval_items or []) if str(it.get('taskId')) == str(cb)), None)
                    if ap:
                        self.current_approval = ap
                        self.attachment = 'approval'
                        self.render()
                    return 0
                if k == 'notify_btn':
                    if cb == 'notify_mark_read':
                        self._mark_all_notifications_read()
                    elif cb == 'notify_close':
                        self.attachment = None
                        self.render()
                    return 0
                if k == 'hot_cb':
                    if cb == 'exit_ok':
                        self._running = False
                        user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
                    elif cb == 'exit_no':
                        self.attachment = None; self.render()
                    elif cb == 'appr_ok':
                        self._approve_once()
                    elif cb == 'appr_no':
                        self._deny_once()
                    elif cb == 'appr_later':
                        self._later_approval()
                    return 0
                if k == 'power_switch':
                    self.last_activity_t = now
                    self.attachment = 'confirm_exit' if self.attachment != 'confirm_exit' else None
                    self.render()
                    return 0
                if k == 'send_circle' or cb == 'send':
                    self._send_input()
                    return 0
                if k == 'input_close' or cb == 'input_close':
                    self.input_text = ''; self.input_attachments = []; self.cursor_pos = 0; self.sel_start = 0; self._close_input()
                    return 0
                if k == 'input_box' or cb == 'input_focus':
                    self._ctx_menu = None
                    self._activate_input_focus()
                    pos = self._x_to_pos(lx)
                    self._move_cursor(pos, extend_sel=bool(user32.GetKeyState(VK_SHIFT) & 0x8000))
                    self.render(); self._position_ime()
                    return 0

            pr = self._pig_rect_canvas
            on_pig = pr[0] - self.S(4) <= lx <= pr[2] + self.S(4) and pr[1] - self.S(4) <= ly <= pr[3] + self.S(4)

            if self.attachment == 'input':
                if now - self.input_opened_at < 0.45:
                    return 0
                card = getattr(self, '_input_card_canvas', None)
                in_card = bool(card and card[0] - self.S(14) <= lx <= card[2] + self.S(14) and card[1] - self.S(10) <= ly <= card[3] + self.S(10))
                if in_card:
                    self._ctx_menu = None
                    self.render()
                    return 0
                self._close_input(restore_focus=True)
                return 0

            if self.attachment == 'radial':
                self.attachment = None; self._radial_expanded = False; self.render()
                return 0

            if self.attachment in ('lasso_ask', 'notify', 'confirm_exit', 'voice'):
                # 大卡片保持到用户明确点按钮或 ESC，避免误触丢失预览
                if on_pig and self.attachment != 'voice':
                    # 只收起卡片聚焦小猪菜单，不擅自弹输入框抢键盘焦点
                    self.attachment = 'radial'
                    self._radial_expanded = True
                    self.render()
                return 0

            if on_pig:
                if now - self._last_pig_up < 0.40:
                    self._last_pig_up = 0.0
                    self._open_input()
                    return 0
                self._last_pig_up = now
                self.last_activity_t = now
                if self.pet_state in ('lounge', 'rest'):
                    self._trigger_wake()
                else:
                    self._toggle_radial()      # 单击猪：直接弹出/收起 3 圆图标菜单（不再随机打滚）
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
            lx = ctypes.c_short(lparam & 0xFFFF).value
            ly = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            if self.attachment == 'input':
                # 输入框右键：弹出复制/粘贴/添加图片/全选菜单（不弹扇形菜单）
                self._ctx_menu = {'x': lx - self._off_x + 4, 'y': ly - self._off_y + 4}
                self.render()
                return 0
            self._toggle_radial()
            return 0

        if msg == WM_TIMER:
            if wparam == 78:
                user32.KillTimer(hwnd, 78)
                if self.attachment == 'input' and not getattr(self, '_in_file_dialog', False) and user32.GetFocus() != hwnd:
                    self._close_input(restore_focus=False)
                return 0
            if wparam == 77:
                user32.KillTimer(hwnd, 77)
                if self.attachment == 'input' and self.input_focus:
                    self._position_ime()
                return 0
            now = time.time()
            dt = min(0.1, now - self._last_frame_t)
            self._last_frame_t = now

            # 拖动中：节流画圈选轨迹线（合并多次移动为一帧，绝不阻塞消息处理），并按 ~15fps 更新走路动作
            if self._is_dragging:
                if self._lasso_mode_active and getattr(self, '_trace_dirty', False) and now - getattr(self, '_last_trace_draw', 0) >= 0.05:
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
            if self.attachment != 'input':
                if wparam == VK_ESCAPE and self.attachment in ('lasso_ask', 'notify', 'voice', 'radial', 'confirm_exit'):
                    if self.attachment == 'voice':
                        self._hangup_voice()
                    else:
                        self.lasso_pending = None if self.attachment == 'lasso_ask' else self.lasso_pending
                        self.attachment = None
                        self.render()
                    return 0
                return 0
            if self.attachment == 'input':
                self.last_activity_t = time.time()
                shift = bool(user32.GetKeyState(VK_SHIFT) & 0x8000)
                ctrl = bool(user32.GetKeyState(VK_CONTROL) & 0x8000)
                self._position_ime()
                if wparam == 0xE5 or (self.composing and wparam in (VK_RETURN, VK_ESCAPE, 0x20, VK_UP, VK_DOWN, VK_LEFT, VK_RIGHT)):
                    return user32.DefWindowProcW(hwnd, msg, wparam, lparam)
                if wparam == VK_RETURN:
                    self._send_input(); return 0
                elif wparam == VK_ESCAPE:
                    if self._ctx_menu:
                        self._ctx_menu = None; self.render(); return 0
                    self.input_text = ''; self.input_attachments = []; self.cursor_pos = 0; self.sel_start = 0; self.composing = ''; self._close_input(); return 0
                elif wparam == VK_BACK:
                    if self._has_sel():
                        self._replace_sel('')
                    elif self.cursor_pos > 0:
                        del_to = max(0, self.cursor_pos - (20 if ctrl else 1))
                        self.sel_start = del_to
                        self._replace_sel('')
                    elif not self.input_text and self.input_attachments:
                        self.input_attachments.pop()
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
                    self._paste_from_clipboard()
                    self.render(); self._position_ime(); return 0
                elif ctrl and wparam == ord('O'):
                    self._open_file_dialog()
                    self.render(); self._position_ime(); return 0
                elif ctrl and wparam == ord('Z'):
                    if self._undo_stack:
                        self.input_text, self.cursor_pos = self._undo_stack.pop()
                        self.sel_start = self.cursor_pos
                    self.render(); self._position_ime(); return 0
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
                # 900ms 内未重新聚焦（且不在文件选择框中）自动收起输入框，绝不滞留霸占用户注意力
                user32.SetTimer(hwnd, 78, 900, None)
                self.render()
            return 0
        if msg == WM_DROPFILES:
            try:
                cnt = shell32.DragQueryFileW(wparam, 0xFFFFFFFF, None, 0)
                files = []
                for i in range(min(cnt, 8)):
                    buf = ctypes.create_unicode_buffer(1024)
                    shell32.DragQueryFileW(wparam, i, buf, 1024)
                    if buf.value:
                        files.append(buf.value)
                shell32.DragFinish(wparam)
                if files:
                    if self.attachment != 'input':
                        self._open_input(preserve_attachments=True)
                    self._add_file_paths(files)
                    self.render()
            except Exception:
                pass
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
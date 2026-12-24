#!/usr/bin/env python3
"""
PIG 原生透明桌面猪 + 原生透明聊天/审批悬浮窗（Windows Layered Window 逐像素透明）。
- 整个程序只有一个原生分层窗口：猪球常态时只有猪像素可见；展开时显示圆角半透明毛玻璃面板 + 顶部探头小猪，
  面板四角与圆角外区域 alpha=0，100% 透出背后桌面，绝不是浏览器或白底窗口。
- 纯 ctypes + Pillow 绘制；支持原生鼠标点击按钮/标签、鼠标滚轮翻历史、键盘打字与中文 IME 输入、Ctrl+V 粘贴。
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import math
import os
import random
import subprocess
import threading
import time
import urllib.request
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import numpy as np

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
GWL_EXSTYLE = -20
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010
ULW_ALPHA = 0x02
AC_SRC_OVER = 0x00
AC_SRC_ALPHA = 0x01
DIB_RGB_COLORS = 0
CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

WM_NCHITTEST = 0x0084
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
WM_MOUSEMOVE = 0x0200
WM_MOUSEWHEEL = 0x020A
WM_MOUSELEAVE = 0x02A3
WM_CLOSE = 0x0010
WM_DESTROY = 0x0002
WM_COMMAND = 0x0111
WM_TIMER = 0x0113
WM_CHAR = 0x0102
WM_KEYDOWN = 0x0100
WM_IME_COMPOSITION = 0x010D
WM_KILLFOCUS = 0x0008
WM_SETFOCUS = 0x0007
WM_NULL = 0x0000
WM_APP_REFRESH = 0x8001
HTCLIENT = 1
HTTRANSPARENT = -1
HWND_TOPMOST = wt.HWND(-1)
HWND_NOTOPMOST = wt.HWND(-2)
GCS_RESULTSTR = 0x0800
VK_RETURN = 0x0D
VK_BACK = 0x08
VK_CONTROL = 0x11
VK_ESCAPE = 0x1B

# Win32 prototypes (64-bit safe)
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
    ('SetForegroundWindow', [wt.HWND], wt.BOOL),
    ('SetFocus', [wt.HWND], wt.HWND),
    ('DestroyWindow', [wt.HWND], wt.BOOL),
    ('ShowWindow', [wt.HWND, ctypes.c_int], wt.BOOL),
    ('IsWindowVisible', [wt.HWND], wt.BOOL),
    ('GetWindowTextW', [wt.HWND, wt.LPCWSTR, ctypes.c_int], ctypes.c_int),
    ('GetClassNameW', [wt.HWND, wt.LPCWSTR, ctypes.c_int], ctypes.c_int),
    ('EnumWindows', [ctypes.c_void_p, ctypes.c_void_p], wt.BOOL),
    ('GetDC', [wt.HWND], wt.HDC),
    ('ReleaseDC', [wt.HWND, wt.HDC], ctypes.c_int),
    ('GetSystemMetrics', [ctypes.c_int], ctypes.c_int),
    ('RegisterClassExW', [ctypes.c_void_p], wt.ATOM),
    ('LoadCursorW', [wt.HINSTANCE, ctypes.c_void_p], wt.HANDLE),
    ('CreatePopupMenu', [], wt.HMENU),
    ('AppendMenuW', [wt.HMENU, wt.UINT, ctypes.c_size_t, wt.LPCWSTR], wt.BOOL),
    ('TrackPopupMenuEx', [wt.HMENU, wt.UINT, ctypes.c_int, ctypes.c_int, wt.HWND, ctypes.c_void_p], wt.BOOL),
    ('DestroyMenu', [wt.HMENU], wt.BOOL),
    ('GetWindowLongPtrW', [wt.HWND, ctypes.c_int], ctypes.c_longlong),
    ('SetWindowLongPtrW', [wt.HWND, ctypes.c_int, ctypes.c_longlong], ctypes.c_longlong),
    ('OpenClipboard', [wt.HWND], wt.BOOL),
    ('GetClipboardData', [wt.UINT], wt.HANDLE),
    ('CloseClipboard', [], wt.BOOL),
    ('SetProcessDpiAwarenessContext', [ctypes.c_void_p], wt.BOOL),
    ('GetDpiForSystem', [], wt.UINT),
]:
    f = getattr(user32, name)
    f.argtypes = argtypes
    f.restype = restype

gdi32.CreateCompatibleDC.argtypes = [wt.HDC]
gdi32.CreateCompatibleDC.restype = wt.HDC
gdi32.CreateDIBSection.argtypes = [wt.HDC, ctypes.c_void_p, wt.UINT, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, wt.DWORD]
gdi32.CreateDIBSection.restype = ctypes.c_void_p
gdi32.SelectObject.argtypes = [wt.HDC, ctypes.c_void_p]
gdi32.SelectObject.restype = ctypes.c_void_p
gdi32.DeleteObject.argtypes = [ctypes.c_void_p]
gdi32.DeleteDC.argtypes = [wt.HDC]

imm32.ImmGetContext.argtypes = [wt.HWND]
imm32.ImmGetContext.restype = wt.HANDLE
imm32.ImmReleaseContext.argtypes = [wt.HWND, wt.HANDLE]
imm32.ImmReleaseContext.restype = wt.BOOL
imm32.ImmGetCompositionStringW.argtypes = [wt.HANDLE, wt.DWORD, ctypes.c_void_p, wt.DWORD]
imm32.ImmGetCompositionStringW.restype = ctypes.c_long
imm32.ImmSetCompositionWindow.argtypes = [wt.HANDLE, ctypes.c_void_p]
imm32.ImmSetCompositionWindow.restype = wt.BOOL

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

class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", wt.DWORD), ("biWidth", wt.LONG), ("biHeight", wt.LONG), ("biPlanes", wt.WORD), ("biBitCount", wt.WORD), ("biCompression", wt.DWORD), ("biSizeImage", wt.DWORD), ("biXPelsPerMeter", wt.LONG), ("biYPelsPerMeter", wt.LONG), ("biClrUsed", wt.DWORD), ("biClrImportant", wt.DWORD)]
class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wt.DWORD * 3)]
class BLENDFUNCTION(ctypes.Structure):
    _fields_ = [("BlendOp", ctypes.c_byte), ("BlendFlags", ctypes.c_byte), ("SourceConstantAlpha", ctypes.c_byte), ("AlphaFormat", ctypes.c_byte)]

user32.UpdateLayeredWindow.argtypes = [wt.HWND, wt.HDC, ctypes.POINTER(POINT), ctypes.POINTER(SIZE), wt.HDC, ctypes.POINTER(POINT), wt.DWORD, ctypes.c_void_p, wt.DWORD]
user32.UpdateLayeredWindow.restype = wt.BOOL
kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
kernel32.GetModuleHandleW.restype = wt.HMODULE
kernel32.GlobalLock.argtypes = [wt.HANDLE]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [wt.HANDLE]
kernel32.GlobalSize.argtypes = [wt.HANDLE]
kernel32.GlobalSize.restype = ctypes.c_size_t

WNDPROC_TYPE = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, WPARAM, LPARAM)


def label_cn(v):
    m = {
        'approve_once': '批准一次', 'approve_task': '本次允许', 'approve_persistent': '长期允许', 'deny': '拒绝',
        'succeeded': '已完成', 'failed': '未成功', 'rejected': '已拒绝', 'paused_input_required': '待审批',
        'inbox_only': '静默记录', 'delivered_popup': '弹窗提醒', 'delivered': '已送达', 'deferred': '暂缓',
    }
    return m.get(str(v), str(v))


class NativeOverlayPet:
    def __init__(self, backend_url: str, sprite_dir: Path, start_mode='pet', pos_x=None, pos_y=None):
        try: user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        except Exception: pass
        self.ds = max(1.0, user32.GetDpiForSystem() / 96.0)
        self.backend = backend_url.rstrip('/')
        self.sprite_dir = sprite_dir
        self.skin = 'mecha'
        self.dark_theme = True  # 深靛毛玻璃浮层文字超清晰，可菜单切浅色
        self.mode = start_mode  # 'pet' | 'panel'
        self.view = 'chat'      # 'chat' | 'messages' | 'approvals'
        self.topmost = True

        self.bubble_text = ''
        self.bubble_expire = 0.0
        self.bounce_offset = 0.0
        self.bounce_start = 0.0

        self.history = []
        self.approval_hist = []
        self.inbox_items = []
        self.approvals = []
        self.input_text = ''
        self.input_focus = False
        self.scroll_chat = 0
        self.scroll_msg = 0
        self.scroll_appr = 0
        self.hover_pos = (-1, -1)
        self.busy_chat = False

        self.hot_regions = []  # list of (x0,y0,x1,y1, callback, cursor_hand)
        self._alpha_map = None

        self.sprites = self._load_sprites(sprite_dir)
        self.pos_x = pos_x
        self.pos_y = pos_y
        self.cur_x = 0
        self.cur_y = 0

        self._load_initial_sync()
        self._register_and_create()
        self._running = True
        threading.Thread(target=self._poll_loop, daemon=True).start()
        self.render()

    # ---------------- Sizing helpers ----------------
    def S(self, v):
        return int(round(v * self.ds))

    def font(self, size, bold=False):
        fsize = max(12, self.S(size))
        for n in (["msyhbd.ttc", "msyh.ttc"] if bold else ["msyh.ttc"]):
            try: return ImageFont.truetype(n, fsize)
            except Exception: continue
        return ImageFont.load_default()

    def _load_sprites(self, d):
        ds = self.ds
        def prep(name, mw, mh):
            im = Image.open(d / name).convert('RGBA')
            im.thumbnail((self.S(mw), self.S(mh)), Image.Resampling.LANCZOS)
            return im
        return {
            'mecha': prep('mecha_front.png', 154, 166),
            'mochi': prep('mochi1.png', 136, 136),
            'mecha_peek': prep('mecha_peek.png', 140, 86),
            'mochi_peek': prep('mochi1.png', 96, 96),
        }

    def _http(self, method, route, body=None, timeout=8):
        data = json.dumps(body).encode('utf-8') if body is not None else None
        req = urllib.request.Request(self.backend + route, data=data, method=method, headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode('utf-8'))

    def _load_initial_sync(self):
        try:
            st = self._http('GET', '/v1/pet/state', timeout=3)
            self.skin = st.get('skin', 'mecha')
            self.approvals = (self._http('GET', '/v1/approvals', timeout=4).get('items')) or []
            self.pending_count = len(self.approvals)
        except Exception:
            self.approvals = []
            self.pending_count = 0
        self._refresh_data_sync()

    def _refresh_data_sync(self):
        try:
            h = self._http('GET', '/v1/pet/history', timeout=5)
            self.history = h.get('items') or []
            self.approval_hist = h.get('approvalHistory') or []
        except Exception:
            pass
        try:
            ib = self._http('GET', '/v1/display/inbox', timeout=4)
            self.inbox_items = ib.get('inbox') or []
        except Exception:
            pass
        try:
            ap = self._http('GET', '/v1/approvals', timeout=5)
            self.approvals = ap.get('items') or []
            self.pending_count = len(self.approvals)
        except Exception:
            pass

    # ---------------- Window creation & layered render ----------------
    def _register_and_create(self):
        class WNDCLASSEX(ctypes.Structure):
            _fields_ = [("cbSize", wt.UINT), ("style", wt.UINT), ("lpfnWndProc", ctypes.c_void_p), ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int), ("hInstance", wt.HINSTANCE), ("hIcon", wt.HANDLE), ("hCursor", wt.HANDLE), ("hbrBackground", wt.HANDLE), ("lpszMenuName", wt.LPCWSTR), ("lpszClassName", wt.LPCWSTR), ("hIconSm", wt.HANDLE)]
        hinst = kernel32.GetModuleHandleW(None)
        self.wndproc_ref = WNDPROC_TYPE(self._wnd_proc)
        self.class_name = f"PigNativeOverlay_{os.getpid()}"
        wc = WNDCLASSEX()
        wc.cbSize = ctypes.sizeof(WNDCLASSEX)
        wc.lpfnWndProc = ctypes.cast(self.wndproc_ref, ctypes.c_void_p).value
        wc.hInstance = hinst
        wc.hCursor = user32.LoadCursorW(None, 32512)
        wc.hbrBackground = None
        wc.lpszClassName = self.class_name
        if not user32.RegisterClassExW(ctypes.byref(wc)) and kernel32.GetLastError() != 1410:
            raise RuntimeError(f"RegisterClassExW failed {kernel32.GetLastError()}")

        sw = user32.GetSystemMetrics(0)
        sh = user32.GetSystemMetrics(1)
        if self.mode == 'panel':
            w, h = self._panel_size()
            self.cur_x = self.pos_x if self.pos_x is not None else max(10, sw - w - self.S(50))
            self.cur_y = self.pos_y if self.pos_y is not None else self.S(30)
        else:
            self.cur_x = self.pos_x if self.pos_x is not None else int(sw - self.S(360))
            self.cur_y = self.pos_y if self.pos_y is not None else int(sh - self.S(420))

        self.hwnd = user32.CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            self.class_name, "PIG 透明桌面猪球", WS_POPUP,
            self.cur_x, self.cur_y, self.S(420), self.S(520),
            None, None, hinst, None,
        )
        if not self.hwnd:
            raise RuntimeError("CreateWindowExW failed")
        user32.SetTimer(self.hwnd, 1, 100, None)
        self._close_old_browser_pet_windows()
        user32.ShowWindow(self.hwnd, 5)

    def _panel_size(self):
        return self.S(410), self.S(520)

    def _ball_size(self):
        return self.S(230), self.S(230)

    def render(self):
        if not self.hwnd:
            return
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

        sdc = user32.GetDC(None)
        mdc = gdi32.CreateCompatibleDC(sdc)
        bmi = BITMAPINFO()
        bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.bmiHeader.biWidth = w
        bmi.bmiHeader.biHeight = -h
        bmi.bmiHeader.biPlanes = 1
        bmi.bmiHeader.biBitCount = 32
        bits = ctypes.c_void_p()
        hbmp = gdi32.CreateDIBSection(mdc, ctypes.byref(bmi), DIB_RGB_COLORS, ctypes.byref(bits), None, 0)
        if hbmp and bits.value:
            ctypes.memmove(bits.value, raw, len(raw))
            old = gdi32.SelectObject(mdc, hbmp)
            dp, sp, sz = POINT(self.cur_x, self.cur_y), POINT(0, 0), SIZE(w, h)
            bf = BLENDFUNCTION(AC_SRC_OVER, 0, 255, AC_SRC_ALPHA)
            user32.UpdateLayeredWindow(self.hwnd, sdc, ctypes.byref(dp), ctypes.byref(sz), mdc, ctypes.byref(sp), 0, ctypes.byref(bf), ULW_ALPHA)
            gdi32.SelectObject(mdc, old)
            gdi32.DeleteObject(hbmp)
        gdi32.DeleteDC(mdc)
        user32.ReleaseDC(None, sdc)
        self._alpha_map = np.array(img.getchannel('A'))

    def _palette(self):
        if self.dark_theme:
            return {
                'card': (28, 22, 58, 226), 'card_border': (174, 148, 255, 175), 'head': (52, 40, 96, 225),
                'text': (243, 238, 255, 255), 'text2': (214, 204, 245, 255), 'sub': (192, 180, 232, 255),
                'user': (124, 92, 255, 245), 'user_text': (255, 255, 255, 255),
                'pet_bubble': (48, 38, 94, 232), 'pet_border': (145, 120, 235, 150),
                'btn': (72, 58, 122, 235), 'btn_primary': (124, 92, 255, 255), 'btn_deny': (190, 40, 80, 210),
                'input_bg': (255, 255, 255, 26), 'appr_bg': (255, 196, 86, 26), 'appr_border': (245, 180, 80, 120),
            }
        return {
            'card': (250, 248, 255, 234), 'card_border': (160, 140, 235, 150), 'head': (236, 231, 255, 235),
            'text': (31, 23, 68, 255), 'text2': (62, 48, 112, 255), 'sub': (82, 68, 136, 255),
            'user': (124, 92, 255, 245), 'user_text': (255, 255, 255, 255),
            'pet_bubble': (255, 255, 255, 242), 'pet_border': (170, 150, 240, 140),
            'btn': (236, 231, 255, 240), 'btn_primary': (124, 92, 255, 255), 'btn_deny': (225, 50, 90, 225),
            'input_bg': (255, 255, 255, 235), 'appr_bg': (255, 244, 214, 210), 'appr_border': (230, 165, 50, 140),
        }

    def _compose(self):
        self.hot_regions = []
        if self.mode == 'pet':
            return self._compose_ball()
        return self._compose_panel()

    def _compose_ball(self):
        ds = self.ds
        show_b = bool(self.bubble_text) and time.time() < self.bubble_expire
        b_img = self._draw_bubble(self.bubble_text, max_w_logical=200) if show_b else None
        sp = self.sprites['mecha'] if self.skin == 'mecha' else self.sprites['mochi']
        cw = max(sp.width + self.S(24), (b_img.width + self.S(16)) if b_img is not None else self.S(170))
        ch = sp.height + (b_img.height + self.S(8) if b_img is not None else 0) + self.S(16)
        c = Image.new('RGBA', (cw, ch), (0, 0, 0, 0))
        dy = int(self.bounce_offset * ds)
        sy = (b_img.height + self.S(8) if b_img is not None else self.S(6)) + dy
        sx = (cw - sp.width) // 2
        if b_img is not None:
            c.alpha_composite(b_img, ((cw - b_img.width) // 2, 0))
        # Soft alpha shadow under pig only (feathered, no box!)
        shadow_alpha = sp.getchannel('A').point(lambda a: int(a * 0.22))
        sh = Image.new('RGBA', sp.size, (25, 15, 55, 0)); sh.putalpha(shadow_alpha)
        sh = sh.filter(ImageFilter.GaussianBlur(self.S(6)))
        c.alpha_composite(sh, (sx, sy + self.S(5)))
        c.alpha_composite(sp, (sx, sy))
        self._draw_approval_badge(c, sx + sp.width - self.S(28), sy + self.S(10))
        # Whole pig body toggles chat panel on click (handled via release in ball mode)
        self._ball_click_rect = (sx + self.S(10), sy + self.S(8), sx + sp.width - self.S(10), sy + sp.height - self.S(6))
        return c

    def _draw_approval_badge(self, c, x, y):
        if self.pending_count <= 0:
            return
        d = ImageDraw.Draw(c)
        r = self.S(13)
        d.ellipse([x, y, x + 2*r, y + 2*r], fill=(225, 29, 72, 255), outline=(255, 255, 255, 255), width=max(2, self.S(1)))
        f = self.font(12, True)
        s = str(self.pending_count)
        tw = d.textlength(s, font=f)
        d.text((x + r - tw/2, y + r*0.25), s, font=f, fill=(255, 255, 255, 255))

    def _draw_bubble(self, text, max_w_logical=240):
        font = self.font(12, False)
        maxw = self.S(max_w_logical) - self.S(24)
        lines, cur = [], ''
        for ch in text:
            if font.getlength(cur + ch) > maxw and cur:
                lines.append(cur); cur = ch
            else:
                cur += ch
        if cur: lines.append(cur)
        lines = lines[:5]
        tw = max((font.getlength(l) for l in lines), default=self.S(60))
        pad = self.S(12)
        lh = self.S(19)
        bw, bh = int(tw + pad*2), int(len(lines)*lh + self.S(14))
        img = Image.new('RGBA', (bw + self.S(10), bh + self.S(12)), (0, 0, 0, 0))
        dr = ImageDraw.Draw(img)
        dr.rounded_rectangle([self.S(5), self.S(2), bw + self.S(5), bh + self.S(2)], radius=self.S(13), fill=(32, 24, 66, 240), outline=(175, 148, 255, 220), width=max(2, self.S(1)))
        for i, l in enumerate(lines):
            dr.text((self.S(5) + pad, self.S(2) + self.S(8) + i*lh), l, font=font, fill=(248, 244, 255, 255))
        return img

    def _wrap_text(self, draw, text, font, max_w):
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

    def _draw_button(self, c, x, y, w, h, text, cb, kind='normal', font_size=11.5):
        pal = self._palette()
        dr = ImageDraw.Draw(c)
        bg = pal['btn_primary'] if kind == 'primary' else pal['btn_deny'] if kind == 'deny' else pal['btn']
        fg = (255, 255, 255, 255) if kind in ('primary', 'deny') else pal['text']
        # Hover brighten
        hx, hy = self.hover_pos
        hover = x <= hx <= x + w and y <= hy <= y + h
        col = list(bg)
        if hover: col[:3] = [min(255, int(v * 1.12)) for v in col[:3]]
        dr.rounded_rectangle([x, y, x + w, y + h], radius=self.S(9), fill=tuple(col))
        f = self.font(font_size, True)
        tw = dr.textlength(text, font=f)
        dr.text((x + (w - tw)/2, y + (h - self.S(font_size))/2 - self.S(2)), text, font=f, fill=fg)
        self.hot_regions.append((x, y, x + w, y + h, cb))

    def _compose_panel(self):
        pal = self._palette()
        ds = self.ds
        W, H = self._panel_size()
        perch_top = self.S(4)
        body_top = self.S(52)  # window body begins at 52 logical px; pig peeks over top edge above it
        c = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        body_h = H - body_top - self.S(8)

        # Main rounded translucent frosted glass panel (corners alpha=0 -> 100% desktop visible!)
        card_layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        cd = ImageDraw.Draw(card_layer)
        pad = self.S(6)
        cd.rounded_rectangle([pad, body_top + self.S(4), W - pad, body_top + self.S(4) + body_h], radius=self.S(22), fill=(10, 5, 30, 65))
        cd.rounded_rectangle([pad, body_top, W - pad, body_top + body_h], radius=self.S(22), fill=pal['card'], outline=pal['card_border'], width=max(2, self.S(1)))
        c.alpha_composite(card_layer)

        d = ImageDraw.Draw(c)
        # Top peeking pig cutout sprite (transparent outside pig shape!)
        peek = self.sprites['mecha_peek'] if self.skin == 'mecha' else self.sprites['mochi_peek']
        c.alpha_composite(peek, ((W - peek.width)//2 - self.S(16), body_top - peek.height + self.S(6)))

        # Header tabs
        tab_y = body_top + self.S(12)
        tab_h = self.S(30)
        tx = pad + self.S(10)
        for key, label in [('chat', '对话'), ('messages', '消息'), ('approvals', '审批')]:
            tw = self.S(56 if key != 'approvals' else 68)
            is_act = (self.view == key)
            bg = (124, 92, 255, 210) if is_act else pal['btn']
            d.rounded_rectangle([tx, tab_y, tx + tw, tab_y + tab_h], radius=self.S(9), fill=bg)
            tf = self.font(12, True)
            txtw = d.textlength(label, font=tf)
            d.text((tx + (tw - txtw)/2, tab_y + self.S(6)), label, font=tf, fill=(255,255,255,255) if is_act else pal['text'])
            self.hot_regions.append((tx, tab_y, tx + tw, tab_y + tab_h, lambda k=key: self._switch_view(k)))
            # Pending badge on approvals tab / unread dot on messages
            if key == 'approvals' and self.pending_count > 0:
                d.ellipse([tx + tw - self.S(4), tab_y - self.S(2), tx + tw + self.S(12), tab_y + self.S(14)], fill=(225, 29, 72, 255))
            if key == 'messages' and len(self.inbox_items) > 0 and self.view != 'messages':
                d.ellipse([tx + tw - self.S(2), tab_y + self.S(2), tx + tw + self.S(8), tab_y + self.S(12)], fill=(124, 92, 255, 255))
            tx += tw + self.S(6)

        # Right-side mini tools
        btn_w = self.S(42)
        tool_x = W - pad - self.S(8) - btn_w*3 - self.S(12)
        self._draw_button(c, tool_x, tab_y, btn_w, tab_h, '换肤', self._toggle_skin_remote, font_size=10.5)
        self._draw_button(c, tool_x + btn_w + self.S(5), tab_y, btn_w, tab_h, '收起', lambda: self._set_mode('pet'), font_size=10.5)
        self._draw_button(c, tool_x + 2*(btn_w + self.S(5)), tab_y, btn_w, tab_h, '控制台', lambda: self._open_url('/console'), font_size=10)

        content_top = tab_y + tab_h + self.S(8)
        input_h = self.S(52)
        content_bottom = H - self.S(10) - (input_h + self.S(8) if self.view == 'chat' else self.S(6))

        # Content viewport (clip drawing to rounded inner area)
        view_h = content_bottom - content_top
        clip_layer = Image.new('RGBA', (W, view_h), (0, 0, 0, 0))
        self._render_view(clip_layer, pad + self.S(8), 0, W - 2*pad - self.S(16), view_h, pal)
        c.alpha_composite(clip_layer, (0, content_top))

        # Quick actions for chat & input bar
        if self.view == 'chat':
            iy = content_bottom + self.S(6)
            box = Image.new('RGBA', (W - 2*pad - self.S(12), input_h), (0, 0, 0, 0))
            bd = ImageDraw.Draw(box)
            bw = box.width
            bd.rounded_rectangle([0, 0, bw - self.S(56), input_h], radius=self.S(24), fill=pal['input_bg'], outline=(124,92,255, 220 if self.input_focus else 110), width=max(2, self.S(1.5)))
            in_font = self.font(12.5, False)
            display_txt = self.input_text
            if not display_txt and not self.input_focus:
                display_txt = '输入消息或“记住：…”（支持中文输入/Ctrl+V）'
                col = pal['sub']
            else:
                col = pal['text']
            # Truncate from left if too long
            while d.textlength(display_txt, font=in_font) > (bw - self.S(90)) and len(display_txt) > 1:
                display_txt = display_txt[1:]
            bd.text((self.S(16), self.S(16)), display_txt, font=in_font, fill=col)
            if self.input_focus and int(time.time()*2) % 2 == 0:
                cx = self.S(16) + bd.textlength(display_txt, font=in_font) + self.S(2)
                bd.line([(cx, self.S(12)), (cx, input_h - self.S(12))], fill=pal['text'], width=max(1, self.S(1)))
            c.alpha_composite(box, (pad + self.S(6), iy))
            self.hot_regions.append((pad + self.S(6), iy, pad + self.S(6) + bw - self.S(56), iy + input_h, self._focus_input))
            self._input_screen_rect_local = (iy, input_h)

            self._draw_button(c, pad + self.S(6) + bw - self.S(50), iy, self.S(50), input_h, '发送', self._send_current_input, kind='primary', font_size=12)
        else:
            self._input_screen_rect_local = None

        return c

    def _render_view(self, layer, ox, oy, w, h, pal):
        d = ImageDraw.Draw(layer)
        if self.view == 'chat':
            self._render_chat_messages(d, layer, ox, w, h, pal)
        elif self.view == 'messages':
            items = []
            for n in self.inbox_items:
                items.append((n.get('title') or '网格通知', n.get('body') or n.get('text') or n.get('title') or '收到一条消息', label_cn(n.get('status') or n.get('channel') or '通知')))
            if not items:
                d.text((ox + self.S(12), self.S(20)), '暂时没有收到消息提醒。\n日程或系统通知会出现在这里。', font=self.font(12.5), fill=pal['text2'])
                return
            sc = self.scroll_msg
            cy = self.S(8) - sc
            f_t = self.font(12, True)
            f_b = self.font(12, False)
            for title, body, tag in items[:40]:
                lines = self._wrap_text(d, body, f_b, w - self.S(32))
                bh = self.S(38) + len(lines)*self.S(19)
                if cy + bh > 0 and cy < h:
                    d.rounded_rectangle([ox, cy, ox + w, cy + bh], radius=self.S(11), fill=pal['pet_bubble'], outline=pal['pet_border'])
                    d.text((ox + self.S(12), cy + self.S(8)), f"{tag} · {title[:14]}", font=f_t, fill=(124, 92, 255, 255) if self.dark_theme else (94, 62, 200, 255))
                    for i, l in enumerate(lines[:5]):
                        d.text((ox + self.S(12), cy + self.S(30) + i*self.S(19)), l, font=f_b, fill=pal['text'])
                cy += bh + self.S(8)
            self.scroll_msg = max(0, min(sc, max(0, cy + sc - h - self.S(20))))

        elif self.view == 'approvals':
            sc = self.scroll_appr
            cy = self.S(6) - sc
            if not self.approvals:
                d.text((ox + self.S(12), cy + self.S(4)), '当前没有等你审批的事项。', font=self.font(12, True), fill=pal['text2'])
                cy += self.S(34)
            for a in self.approvals[:6]:
                goal = a.get('goal') or '需要你批准的操作'
                params_str = json.dumps(a.get('params') or {}, ensure_ascii=False)
                f_t = self.font(12, True)
                f_b = self.font(11.5, False)
                glines = self._wrap_text(d, goal, f_t, w - self.S(30))[:2]
                plines = self._wrap_text(d, '内容: ' + params_str, f_b, w - self.S(30))[:3]
                bh = self.S(42) + len(glines)*self.S(20) + len(plines)*self.S(19) + self.S(46)
                if cy + bh > -10 and cy < h + 10:
                    d.rounded_rectangle([ox, cy, ox + w, cy + bh], radius=self.S(12), fill=pal['appr_bg'], outline=pal['appr_border'], width=max(1, self.S(1)))
                    d.text((ox + self.S(12), cy + self.S(8)), '需要你批准的操作', font=self.font(11, True), fill=(234, 165, 50, 255))
                    ty = cy + self.S(28)
                    for l in glines:
                        d.text((ox + self.S(12), ty), l, font=f_t, fill=pal['text']); ty += self.S(20)
                    ty += self.S(2)
                    for l in plines:
                        d.text((ox + self.S(12), ty), l, font=f_b, fill=pal['text2']); ty += self.S(19)
                    by = ty + self.S(8)
                    # 4 buttons on two rows to fit narrow floating window cleanly
                    half = int((w - self.S(32)) / 2)
                    tid = a.get('taskId')
                    self._add_layered_button(layer, ox + self.S(10), by, half, self.S(28), '批准一次', lambda tid=tid: self._resolve_approval(tid, 'approve_once'), 'primary', ox, w)
                    self._add_layered_button(layer, ox + self.S(12) + half, by, half, self.S(28), '本次允许', lambda tid=tid: self._resolve_approval(tid, 'approve_task'), 'normal', ox, w)
                    self._add_layered_button(layer, ox + self.S(10), by + self.S(32), half, self.S(28), '长期允许', lambda tid=tid: self._resolve_approval(tid, 'approve_persistent'), 'normal', ox, w)
                    self._add_layered_button(layer, ox + self.S(12) + half, by + self.S(32), half, self.S(28), '拒绝', lambda tid=tid: self._resolve_approval(tid, 'deny'), 'deny', ox, w)
                cy += bh + self.S(10)

            # Approval history
            cy += self.S(4)
            if cy < h + 30:
                d.text((ox + self.S(8), cy), '审批历史', font=self.font(12, True), fill=pal['text2'])
            cy += self.S(24)
            for ah in self.approval_hist[-12:][::-1]:
                if cy > h + 20: break
                decision = '已拒绝' if ah.get('decision') == 'deny' else '已批准'
                status = label_cn(ah.get('status'))
                txt = f"{decision} · {status}：{(ah.get('goal') or '')[:18]}"
                d.rounded_rectangle([ox, cy, ox + w, cy + self.S(32)], radius=self.S(9), fill=pal['pet_bubble'])
                d.text((ox + self.S(10), cy + self.S(7)), txt, font=self.font(11.5), fill=pal['text'])
                cy += self.S(38)
            self.scroll_appr = max(0, min(sc, max(0, cy + sc - h - self.S(20))))

    def _add_layered_button(self, layer, x, y, bw, bh, label, cb, kind, clip_ox, clip_w):
        pal = self._palette()
        dr = ImageDraw.Draw(layer)
        # Translate local layer coords back to panel full coords for click hit test
        # (layer is composited at (0, content_top) of panel)
        panel_y_offset = self._last_content_top
        bg = pal['btn_primary'] if kind == 'primary' else pal['btn_deny'] if kind == 'deny' else pal['btn']
        fg = (255,255,255,255) if kind in ('primary', 'deny') else pal['text']
        dr.rounded_rectangle([x, y, x+bw, y+bh], radius=self.S(8), fill=bg)
        f = self.font(11.5, True)
        tw = dr.textlength(label, font=f)
        dr.text((x + (bw-tw)/2, y + self.S(5)), label, font=f, fill=fg)
        # Only register clickable region when button is actually visible inside the scroll viewport
        if -y <= layer.height and y + bh > 0 and y < layer.height:
            clamp_y0 = max(0, y) + panel_y_offset
            clamp_y1 = min(layer.height, y + bh) + panel_y_offset
            self.hot_regions.append((x, clamp_y0, x + bw, clamp_y1, cb))

    def _render_chat_messages(self, d, layer, ox, w, h, pal):
        msgs = []
        for it in self.history[-60:]:
            r = it.get('role')
            if r == 'notice':
                continue
            who = '你' if r == 'user' else ('审批' if r == 'approval' else '猪伙伴')
            msgs.append((who, it.get('text') or '', it.get('role'), it.get('ts') or ''))
        if self.busy_chat:
            msgs.append(('猪伙伴', '正在思考回答…', 'pet', ''))
        if not msgs:
            d.text((ox + self.S(10), self.S(14)), '和猪伙伴直接聊天吧！\n说“记住：…”可以写进长期记忆。', font=self.font(12), fill=pal['text2'])
            return

        f_t = self.font(11, True)
        f_b = self.font(12.5, False)
        total_h = 0
        blocks = []
        for who, txt, role, ts in msgs:
            max_bw = int(w * 0.78)
            clean_txt = txt.replace('结果：succeeded', '结果：已完成').replace('结果：failed', '结果：未成功').replace('结果：rejected', '结果：已拒绝')
            lines = self._wrap_text(d, clean_txt, f_b, max_bw - self.S(24))
            max_line_w = max((d.textlength(l, font=f_b) for l in lines), default=self.S(40))
            bw = min(max_bw, int(max_line_w + self.S(26)))
            if role in ('system', 'approval'):
                bw = w - self.S(8)
            bh = self.S(28) + len(lines) * self.S(21)
            blocks.append((who, lines, bw, bh, role, ts))
            total_h += bh + self.S(9)

        # Auto-scroll to bottom unless user scrolled up
        max_scroll = max(0, total_h - h + self.S(10))
        self.scroll_chat = max(0, min(self.scroll_chat, max_scroll))
        effective_sc = (max_scroll - self.scroll_chat) if self.scroll_chat < max_scroll else 0
        # Note: scroll_chat stored as distance from bottom for natural latest-at-bottom feel; reset 0 = bottom
        self.scroll_chat = max_scroll - effective_sc
        # Simpler: distance from bottom self.scroll_from_bottom in [0, max_scroll]
        dfb = getattr(self, 'scroll_from_bottom', 0)
        dfb = max(0, min(dfb, max_scroll))
        self.scroll_from_bottom = dfb
        cy = h - total_h - self.S(8) + dfb

        for who, lines, bw, bh, role, ts in blocks:
            if cy + bh >= -20 and cy <= h + 20:
                if role == 'user':
                    bx = ox + w - bw
                    d.rounded_rectangle([bx, cy, bx + bw, cy + bh], radius=self.S(12), fill=pal['user'])
                    fg = pal['user_text']
                    hdr_col = (235, 225, 255, 255)
                elif role == 'approval':
                    bx = ox
                    d.rounded_rectangle([bx, cy, bx + bw, cy + bh], radius=self.S(11), fill=pal['appr_bg'], outline=pal['appr_border'])
                    fg = pal['text']
                    hdr_col = (234, 165, 50, 255)
                else:
                    bx = ox
                    d.rounded_rectangle([bx, cy, bx + bw, cy + bh], radius=self.S(12), fill=pal['pet_bubble'], outline=pal['pet_border'])
                    fg = pal['text']
                    hdr_col = (124, 92, 255, 255) if self.dark_theme else (94, 62, 200, 255)
                d.text((bx + self.S(11), cy + self.S(6)), f"{who}", font=f_t, fill=hdr_col)
                ty = cy + self.S(24)
                for l in lines:
                    d.text((bx + self.S(11), ty), l, font=f_b, fill=fg)
                    ty += self.S(21)
            cy += bh + self.S(9)

    @property
    def _last_content_top(self):
        ds = self.ds
        return self.S(52) + self.S(12) + self.S(30) + self.S(8)

    # ---------------- Mode & View switching ----------------
    def _set_mode(self, m):
        self.mode = m
        self._blur_input()
        w, h = self._panel_size() if m == 'panel' else self._ball_size()
        # Keep mouse/window visually anchored near previous pig position
        self.render()
        # Resize window physically by triggering UpdateLayeredWindow (size comes from bitmap)
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST if self.topmost else HWND_NOTOPMOST, self.cur_x, self.cur_y, w, h, SWP_NOACTIVATE)
        self.render()

    def _switch_view(self, v):
        self.view = v
        self._blur_input()
        self.render()

    def _focus_input(self):
        self.input_focus = True
        # Remove NOACTIVATE while typing so keyboard/IME works, then set focus
        ex = user32.GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE)
        user32.SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, ex & ~WS_EX_NOACTIVATE)
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
        user32.SetForegroundWindow(self.hwnd)
        user32.SetFocus(self.hwnd)
        self.render()

    def _blur_input(self):
        self.input_focus = False
        ex = user32.GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE)
        user32.SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE)
        user32.SetWindowPos(self.hwnd, HWND_TOPMOST if self.topmost else HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)

    # ---------------- Async actions ----------------
    def _send_current_input(self):
        txt = self.input_text.strip()
        if not txt or self.busy_chat:
            return
        self.input_text = ''
        self._blur_input()
        self.busy_chat = True
        self.history.append({'role': 'user', 'text': txt, 'ts': time.strftime('%Y-%m-%dT%H:%M:%S')})
        self.render()
        def work():
            try:
                self._http('POST', '/v1/pet/history', {'item': {'role': 'user', 'text': txt}}, timeout=6)
                r = self._http('POST', '/v1/pet/chat', {'message': txt}, timeout=50)
                ans = r.get('answer') or ''
                tag = '离线说明' if r.get('offline') else '猪伙伴'
                self._http('POST', '/v1/pet/history', {'item': {'role': 'pet', 'text': ans, 'tag': tag}}, timeout=6)
            except Exception as e:
                ans = f'调用出错：{str(e)[:80]}'
            self.busy_chat = False
            self._refresh_data_sync()
            self.scroll_from_bottom = 0
            user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
        threading.Thread(target=work, daemon=True).start()

    def _resolve_approval(self, task_id, decision):
        def work():
            try:
                self._http('POST', '/v1/approvals/resolve', {'taskId': task_id, 'decision': decision}, timeout=30)
            except Exception:
                pass
            self._refresh_data_sync()
            user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
        threading.Thread(target=work, daemon=True).start()

    def _toggle_skin_remote(self):
        nxt = 'mochi' if self.skin == 'mecha' else 'mecha'
        self.skin = nxt
        self.render()
        def work():
            try: self._http('POST', '/v1/pet/skin', {'skin': nxt}, timeout=5)
            except Exception: pass
        threading.Thread(target=work, daemon=True).start()

    def _poll_loop(self):
        last = time.time()
        while self._running:
            time.sleep(4.0)
            try:
                st = self._http('GET', '/v1/pet/state', timeout=3)
                sk = st.get('skin', self.skin)
                ap = self._http('GET', '/v1/approvals', timeout=4).get('items') or []
                changed = (sk != self.skin or len(ap) != self.pending_count)
                self.skin = sk
                self.pending_count = len(ap)
                self.approvals = ap
                if self.mode == 'panel':
                    # Refresh history periodically so remote updates appear
                    h = self._http('GET', '/v1/pet/history', timeout=4)
                    new_hist = h.get('items') or []
                    if len(new_hist) != len(self.history) and not self.busy_chat:
                        self.history = new_hist
                        self.approval_hist = h.get('approvalHistory') or []
                        changed = True
                if changed and self.hwnd:
                    user32.PostMessageW(self.hwnd, WM_APP_REFRESH, 0, 0)
            except Exception:
                pass

    # ---------------- Input helpers (keyboard, Chinese IME, paste) ----------------
    def _read_clipboard_text(self):
        if not user32.OpenClipboard(self.hwnd):
            return ''
        try:
            h = user32.GetClipboardData(CF_UNICODETEXT)
            if not h: return ''
            p = kernel32.GlobalLock(h)
            if not p: return ''
            try:
                s = ctypes.wstring_at(p)
                return s.replace('\r', '')
            finally:
                kernel32.GlobalUnlock(h)
        finally:
            user32.CloseClipboard()

    def _position_ime_window(self):
        if not self._input_screen_rect_local:
            return
        iy, ih = self._input_screen_rect_local
        pad = self.S(6)
        left, top = self.cur_x + pad + self.S(16), self.cur_y + iy + ih - self.S(4)
        form = COMPOSITIONFORM()
        form.dwStyle = 0x0002  # CFS_FORCE_POSITION
        form.ptCurrentPos = POINT(left, top)
        imc = imm32.ImmGetContext(self.hwnd)
        if imc:
            imm32.ImmSetCompositionWindow(imc, ctypes.byref(form))
            imm32.ImmReleaseContext(self.hwnd, imc)

    # ---------------- WndProc ----------------
    def _wnd_proc(self, hwnd, msg, wparam, lparam):
        if msg == WM_NCHITTEST:
            sx = ctypes.c_short(lparam & 0xFFFF).value
            sy = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            r = RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(r))
            rx, ry = sx - r.left, sy - r.top
            arr = self._alpha_map
            if arr is None or ry < 0 or rx < 0 or ry >= arr.shape[0] or rx >= arr.shape[1]:
                return HTTRANSPARENT
            return HTCLIENT if int(arr[ry, rx]) >= 25 else HTTRANSPARENT

        if msg == WM_LBUTTONDOWN:
            self._drag_start = (ctypes.c_short(lparam & 0xFFFF).value, ctypes.c_short((lparam >> 16) & 0xFFFF).value)
            self._drag_win = (self.cur_x, self.cur_y)
            self._dragged = False
            # Click outside input blurs input focus, unless clicking input box itself (handled on release too)
            if self.input_focus:
                self._blur_input()
                self.render()
            user32.SetCapture(hwnd)
            return 0

        if msg == WM_MOUSEMOVE:
            self.hover_pos = (ctypes.c_short(lparam & 0xFFFF).value, ctypes.c_short((lparam >> 16) & 0xFFFF).value)
            if wparam & 0x0001:
                mx = ctypes.c_short(lparam & 0xFFFF).value
                my = ctypes.c_short((lparam >> 16) & 0xFFFF).value
                dx, dy = mx - self._drag_start[0], my - self._drag_start[1]
                # In panel mode only drag from header/top strip or non-button card areas; simpler: allow drag if moved > 6px and started on header strip or outside buttons
                in_header = (self.mode == 'panel' and (self.S(40) <= self._drag_start[1] <= self.S(90)))
                allow_drag = (self.mode == 'pet') or in_header
                if (abs(dx) > 4 or abs(dy) > 4) and allow_drag:
                    self._dragged = True
                    self.cur_x = self._drag_win[0] + dx
                    self.cur_y = self._drag_win[1] + dy
                    user32.SetWindowPos(hwnd, HWND_TOPMOST if self.topmost else HWND_NOTOPMOST, self.cur_x, self.cur_y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
            return 0

        if msg == WM_LBUTTONUP:
            user32.ReleaseCapture()
            if self._dragged:
                return 0
            lx = ctypes.c_short(lparam & 0xFFFF).value
            ly = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            # Check hot regions first
            for (x0, y0, x1, y1, cb) in reversed(self.hot_regions):
                if x0 <= lx <= x1 and y0 <= ly <= y1:
                    cb()
                    return 0
            if self.mode == 'pet':
                r = getattr(self, '_ball_click_rect', None)
                if r and r[0] <= lx <= r[2] and r[1] <= ly <= r[3]:
                    # Single click on ball: show bubble + bounce (double-click opens panel via timer threshold)
                    now = time.time()
                    if now - getattr(self, '_last_ball_click', 0) < 0.38:
                        self._last_ball_click = 0
                        self._set_mode('panel')
                    else:
                        self._last_ball_click = now
                        self.bounce_start = now
                        if self.pending_count > 0:
                            self.bubble_text = f"有 {self.pending_count} 件事想请你批准～双击或右键打开审批"
                        else:
                            self.bubble_text = random.choice(['我是真透明猪球，周围没有框啦！', '双击展开透明聊天浮窗～', '右键我可以换肤哦～', '按住我拖一拖试试看！'])
                        self.bubble_expire = now + 4.5
                        self.render()
            return 0

        if msg == WM_LBUTTONDBLCLK:
            if self.mode == 'pet':
                self._set_mode('panel')
            return 0

        if msg == WM_MOUSEWHEEL:
            delta = ctypes.c_short((lparam >> 16) & 0xFFFF).value
            step = int(delta / 120) * self.S(42)
            if self.view == 'chat':
                self.scroll_from_bottom = max(0, getattr(self, 'scroll_from_bottom', 0) + step)
                self.render()
            elif self.view == 'messages':
                self.scroll_msg = max(0, self.scroll_msg - step)
                self.render()
            elif self.view == 'approvals':
                self.scroll_appr = max(0, self.scroll_appr - step)
                self.render()
            return 0

        if msg == WM_MOUSEMOVE:
            return 0

        if msg == WM_TIMER:
            dirty = False
            if self.bounce_start > 0:
                t = (time.time() - self.bounce_start) / 0.5
                if t >= 1.0:
                    self.bounce_start = 0; self.bounce_offset = 0
                else:
                    self.bounce_offset = -14 * math.sin(math.pi * t)
                dirty = True
            if self.bubble_expire and time.time() > self.bubble_expire:
                self.bubble_text = ''; self.bubble_expire = 0; dirty = True
            if dirty: self.render()
            return 0

        if msg == WM_APP_REFRESH:
            self.render()
            return 0

        if msg == WM_KEYDOWN:
            if self.input_focus:
                if wparam == VK_RETURN:
                    self._send_current_input(); return 0
                elif wparam == VK_BACK:
                    # Delete one codepoint (UTF-16 aware for surrogate pairs)
                    if self.input_text:
                        self.input_text = self.input_text[:-2] if len(self.input_text) >= 2 and ord(self.input_text[-1]) in range(0xDC00, 0xE000) else self.input_text[:-1]
                    self.render(); return 0
                elif wparam == VK_ESCAPE:
                    self._blur_input(); self.render(); return 0
                elif (wparam == ord('V')) and (user32.GetKeyState(VK_CONTROL) & 0x8000):
                    clip = self._read_clipboard_text()
                    if clip:
                        self.input_text += clip[:300]
                        self.render()
                    return 0
            return 0

        if msg == WM_CHAR:
            if self.input_focus:
                ch = chr(wparam & 0xFFFF)
                if ch >= ' ' and ch != '\x7f' and ord(ch) < 0xD800 or (ord(ch) >= 0xDC00 and self.input_text and ord(self.input_text[-1]) in range(0xD800, 0xDC00)):
                    self.input_text += ch
                    self.render()
            return 0

        if msg == WM_IME_COMPOSITION:
            if self.input_focus and (lparam & GCS_RESULTSTR):
                imc = imm32.ImmGetContext(hwnd)
                if imc:
                    sz = imm32.ImmGetCompositionStringW(imc, GCS_RESULTSTR, None, 0)
                    if sz > 0:
                        buf = ctypes.create_unicode_buffer(sz // 2 + 2)
                        imm32.ImmGetCompositionStringW(imc, GCS_RESULTSTR, buf, sz)
                        self.input_text += buf.value
                    imm32.ImmReleaseContext(hwnd, imc)
                    self._position_ime_window()
                    self.render()
                    return 0
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        if msg == WM_KILLFOCUS:
            if self.input_focus:
                self.input_focus = False
            return 0

        if msg == WM_RBUTTONUP:
            self._show_context_menu(hwnd)
            return 0

        if msg == WM_COMMAND:
            cmd = wparam & 0xFFFF
            if cmd == 1001:
                self._set_mode('panel'); self._switch_view('chat')
            elif cmd == 1002:
                self._set_mode('panel'); self._switch_view('approvals')
            elif cmd == 1003:
                self._set_mode('pet')
            elif cmd == 1004:
                self.dark_theme = not self.dark_theme; self.render()
            elif cmd == 1005:
                self._toggle_skin_remote()
            elif cmd == 1006:
                self.topmost = not self.topmost
                user32.SetWindowPos(hwnd, HWND_TOPMOST if self.topmost else HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
            elif cmd == 1007:
                self._open_url('/console')
            elif cmd == 1008:
                self._running = False
                user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
            return 0

        if msg == WM_CLOSE:
            self._running = False
            user32.DestroyWindow(hwnd)
            return 0
        if msg == WM_DESTROY:
            user32.PostQuitMessage(0)
            return 0

        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def _show_context_menu(self, hwnd):
        menu = user32.CreatePopupMenu()
        user32.AppendMenuW(menu, 0, 1001, '透明聊天浮窗')
        user32.AppendMenuW(menu, 0, 1002, '透明审批浮窗')
        user32.AppendMenuW(menu, 0, 1003, '缩成猪球悬浮态')
        user32.AppendMenuW(menu, 0, 1004, '切换深色/浅色毛玻璃' + ('（当前深色）' if self.dark_theme else '（当前浅色）'))
        user32.AppendMenuW(menu, 0, 1005, '换肤（机械猪球 / 白团子）')
        user32.AppendMenuW(menu, 0, 1006, '取消置顶' if self.topmost else '恢复置顶')
        user32.AppendMenuW(menu, 0, 1007, '浏览器打开总控制台（详情后台）')
        user32.AppendMenuW(menu, 0x800, 0, None)
        user32.AppendMenuW(menu, 0, 1008, '退出桌面猪球')
        pt = POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        user32.SetForegroundWindow(hwnd)
        user32.TrackPopupMenuEx(menu, 0, pt.x, pt.y, hwnd, None)
        user32.PostMessageW(hwnd, WM_NULL, 0, 0)
        user32.DestroyMenu(menu)

    def _open_url(self, route):
        subprocess.Popen(['powershell.exe', '-NoProfile', '-Command', f"Start-Process '{self.backend}{route}'"], creationflags=0x08000000)

    def _close_old_browser_pet_windows(self):
        @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, ctypes.c_void_p)
        def cb(h, lp):
            if user32.IsWindowVisible(h):
                buf = ctypes.create_unicode_buffer(256)
                user32.GetWindowTextW(h, buf, 256)
                cls = ctypes.create_unicode_buffer(128)
                user32.GetClassNameW(h, cls, 128)
                if cls.value.startswith('Chrome_WidgetWin') and buf.value in ('PIG 猪伙伴 · 浮窗', 'PIG 猪球 · 悬浮伙伴', 'PIG 猪伙伴 · 浮窗 - PIG'):
                    user32.PostMessageW(h, WM_CLOSE, 0, 0)
            return True
        user32.EnumWindows(cb, None)

    def run(self):
        msg = MSG()
        while self._running:
            r = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
            if r == 0 or r == -1:
                break
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--backend', default='http://127.0.0.1:17890')
    ap.add_argument('--sprite-dir', default='D:/Work/PIG/design/assets/pig-sprites')
    ap.add_argument('--mode', default='panel', choices=['pet', 'panel'])
    ap.add_argument('--x', type=int, default=None)
    ap.add_argument('--y', type=int, default=None)
    args = ap.parse_args()
    pet = NativeOverlayPet(args.backend, Path(args.sprite_dir), start_mode=args.mode, pos_x=args.x, pos_y=args.y)
    pet.run()

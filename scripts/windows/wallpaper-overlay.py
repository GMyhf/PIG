#!/usr/bin/env python3
"""
PIG Connect 桌面壁纸叠加守护脚本（Windows，Pillow + Win32 SystemParametersInfoW）。
安全加固要点：
1. 原始壁纸图像永久保存在 %APPDATA%\\PIG\\wallpaper-backup\\original-wallpaper.bmp（永不删除）；
2. 叠加帧 BMP 放在永久目录 %APPDATA%\\PIG\\wallpaper-state\\frames\\，且用 fWinIni=3 (UPDATEINIFILE|SENDCHANGE) 确保 Explorer 真正刷新；
3. 恢复时将系统壁纸指回永久 original-wallpaper.bmp（并写回注册表），与临时 dataDir 清理彻底解耦；
4. --dry-run 只输出预览 PNG，绝不修改真实桌面壁纸；守护运行时心跳超时 >22 秒自动恢复并退出。
"""
import argparse
import ctypes
import json
import os
import time
import datetime
import math
from pathlib import Path

def get_desktop_size():
    try:
        user32 = ctypes.windll.user32
        return max(1280, user32.GetSystemMetrics(0)), max(720, user32.GetSystemMetrics(1))
    except Exception:
        return 1920, 1080

def perm_paths():
    base = Path(os.environ['APPDATA']) / 'PIG'
    backup_bmp = base / 'wallpaper-backup' / 'original-wallpaper.bmp'
    frames_dir = base / 'wallpaper-state' / 'frames'
    backup_bmp.parent.mkdir(parents=True, exist_ok=True)
    frames_dir.mkdir(parents=True, exist_ok=True)
    return base, backup_bmp, frames_dir

def get_current_original_image():
    import winreg
    reg_val = ""
    candidates = []
    try:
        k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Control Panel\Desktop", 0, winreg.KEY_READ)
        reg_val, _ = winreg.QueryValueEx(k, "Wallpaper")
        winreg.CloseKey(k)
        if reg_val and os.path.isfile(reg_val):
            candidates.append(reg_val)
    except Exception:
        pass
    # Prefer known theme/history background sources
    try:
        k = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Explorer\Wallpapers", 0, winreg.KEY_READ)
        hist, _ = winreg.QueryValueEx(k, "BackgroundHistoryPath0")
        winreg.CloseKey(k)
        if hist and os.path.isfile(hist):
            candidates.append(hist)
    except Exception:
        pass
    try:
        cache = Path(os.environ["APPDATA"]) / "Microsoft" / "Windows" / "Themes" / "TranscodedImageCache"
        if cache.is_file():
            raw = cache.read_bytes()
            for off in range(0, min(len(raw), 400), 2):
                sub = raw[off:].decode("utf-16le", errors="ignore")
                for part in sub.split("\x00"):
                    part = part.strip()
                    if len(part) > 8 and part[1:3] == ":\\" and os.path.isfile(part):
                        candidates.append(part)
    except Exception:
        pass
    # Known 360 wallpaper cache directory if present and image decodable
    try:
        bk = Path(os.environ['APPDATA']) / '360browser' / 'bkinfo'
        if bk.is_dir():
            for f in sorted(bk.iterdir(), key=lambda x: x.stat().st_mtime, reverse=True):
                if f.is_file():
                    candidates.append(str(f))
    except Exception:
        pass

    from PIL import Image
    for p in candidates:
        try:
            im = Image.open(p)
            im.load()
            # Prefer colorful photographic image over tiny UI icon
            if im.width >= 800 and im.height >= 600:
                return im.convert("RGB"), p, reg_val
        except Exception:
            continue
    # Fallback gradient
    W, H = get_desktop_size()
    im = Image.new("RGB", (W, H), (28, 22, 54))
    return im, "", reg_val

def apply_wallpaper_bmp(bmp_path, persist=True):
    # SPI_SETDESKWALLPAPER = 20; use UPDATEINIFILE(1) + SENDWININICHANGE(2) = 3 so Explorer transcodes & renders BMP reliably
    flags = 3 if persist else 3
    return bool(ctypes.windll.user32.SystemParametersInfoW(20, 0, str(bmp_path), flags))

def load_font(size, italic=False):
    from PIL import ImageFont
    candidates = ["georgiai.ttf", "timesi.ttf"] if italic else []
    candidates += ["msyh.ttc", "msyhbd.ttc", "arial.ttf"]
    for name in candidates:
        try:
            return ImageFont.truetype(name, size)
        except Exception:
            continue
    return ImageFont.load_default()

def render_frame(base_img, frame_idx, meta, target_size):
    from PIL import Image, ImageDraw
    W, H = target_size
    src = base_img.convert("RGB")
    scale = max(W / src.width, H / src.height)
    nw, nh = int(src.width * scale), int(src.height * scale)
    src = src.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = src.crop(((nw - W) // 2, (nh - H) // 2, (nw - W) // 2 + W, (nh - H) // 2 + H)).convert("RGBA")

    # Compact panel near right edge above taskbar (avoids desktop center icons & main windows)
    panel_w = max(360, min(520, int(W * 0.16)))
    panel_h = max(200, min(260, int(H * 0.17)))
    px = W - panel_w - int(W * 0.012)
    py = H - panel_h - int(H * 0.072)

    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle([px + 6, py + 10, px + panel_w + 6, py + panel_h + 10], radius=24, fill=(12, 8, 32, 95))
    d.rounded_rectangle([px, py, px + panel_w, py + panel_h], radius=24, fill=(30, 23, 66, 226), outline=(178, 152, 255, 170), width=2)

    f_logo = load_font(int(panel_h * 0.23), italic=True)
    f_title = load_font(max(15, int(panel_h * 0.078)))
    f_small = load_font(max(13, int(panel_h * 0.068)))

    d.text((px + 24, py + 14), "PIG", font=f_logo, fill=(240, 234, 255, 255))
    logo_bbox = d.textbbox((px + 24, py + 14), "PIG", font=f_logo)
    d.text((logo_bbox[2] + 14, py + int(panel_h * 0.12)), "Mesh Connect", font=f_title, fill=(214, 198, 255, 255))

    pulse = 0.5 + 0.5 * math.sin(frame_idx * math.pi / 3)
    dot_r = int(5 + 3 * pulse)
    dcx, dcy = px + panel_w - 26, py + int(panel_h * 0.13)
    d.ellipse([dcx - dot_r, dcy - dot_r, dcx + dot_r, dcy + dot_r], fill=(74, 222, 154, 255))

    now_txt = datetime.datetime.now().strftime("%H:%M:%S")
    d.text((px + 24, py + int(panel_h * 0.33)), f"已接入个人智能网格  {now_txt}", font=f_small, fill=(232, 226, 252, 255))

    cy = py + int(panel_h * 0.63)
    x1, x2, x3 = px + int(panel_w * 0.2), px + int(panel_w * 0.5), px + int(panel_w * 0.8)
    for (ax, ay, bx, by) in [(x1, cy, x2, cy - 10), (x2, cy - 10, x3, cy)]:
        d.line([(ax, ay), (bx, by)], fill=(167, 139, 250, 195), width=2)
        t = ((frame_idx / 6.0) + (0.3 if bx == x3 else 0.0)) % 1.0
        mx, my = ax + (bx - ax) * t, ay + (by - ay) * t
        d.ellipse([mx - 4, my - 4, mx + 4, my + 4], fill=(255, 148, 196, 255))

    for nx, ny, label, col in [(x1, cy, "本机", (196, 181, 253)), (x2, cy - 10, "WebServer", (129, 230, 217)), (x3, cy, "模拟器", (251, 189, 222))]:
        d.ellipse([nx - 12, ny - 12, nx + 12, ny + 12], fill=col + (255,), outline=(255, 255, 255, 235), width=2)
        tw = d.textlength(label, font=f_small)
        d.text((nx - tw / 2, ny + 16), label, font=f_small, fill=(236, 230, 255, 255))

    d.text((px + 24, py + panel_h - int(panel_h * 0.14)), f"关闭自动恢复 · {str(meta.get('nodeId', ''))[:14]}", font=f_small, fill=(190, 178, 232, 235))
    return Image.alpha_composite(canvas, layer).convert("RGB")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--out", default="")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--state-dir", required=True)
    ap.add_argument("--node-id", default="pig-node")
    args = ap.parse_args()

    state = Path(args.state_dir)
    state.mkdir(parents=True, exist_ok=True)
    W, H = get_desktop_size()
    meta = {"nodeId": args.node_id}
    # A preview must never create or overwrite the user's permanent restore point.
    if args.dry_run or not args.apply:
        base, resolved_path, _ = get_current_original_image()
        out = args.out or str(state / "wallpaper-preview.png")
        render_frame(base, 2, meta, (W, H)).save(out, format="PNG")
        print(json.dumps({"ok": True, "dryRun": True, "previewPath": out, "baseSource": resolved_path}))
        return

    _, backup_bmp, frames_dir = perm_paths()

    # Determine base image: if permanent original backup already exists (from prior restore) and registry points to it or our overlay, use backup
    backup_meta_file = state / "wallpaper-backup.json"
    orig_backup_info = {}
    if backup_meta_file.exists():
        try: orig_backup_info = json.loads(backup_meta_file.read_text(encoding="utf-8"))
        except Exception: pass

    if backup_bmp.is_file() and orig_backup_info.get("backupBmpPath") == str(backup_bmp):
        base = __import__('PIL.Image', fromlist=['Image']).open(str(backup_bmp))
        base.load()
        resolved_path = str(backup_bmp)
        orig_reg = orig_backup_info.get("originalRegistryValue", "")
    else:
        base, resolved_path, orig_reg = get_current_original_image()
        base.convert("RGB").save(str(backup_bmp), format="BMP")
        backup_meta_file.write_text(json.dumps({
            "originalRegistryValue": orig_reg,
            "originalBaseSource": resolved_path,
            "backupBmpPath": str(backup_bmp),
        }, ensure_ascii=False, indent=2), encoding="utf-8")

    # Render 6 pulse frames into permanent frames_dir
    frame_paths = []
    for i in range(6):
        fp = frames_dir / f"pig_frame_{i}.bmp"
        render_frame(base, i, meta, (W, H)).save(str(fp), format="BMP")
        frame_paths.append(str(fp))

    hb_file = state / "heartbeat"
    restore_flag = state / "restore.flag"
    if restore_flag.exists():
        try: restore_flag.unlink()
        except Exception: pass
    hb_file.write_text(str(time.time()), encoding="utf-8")

    restored_flag_marker = state / "restored.done"
    if restored_flag_marker.exists():
        try: restored_flag_marker.unlink()
        except Exception: pass

    def restore_once():
        if restored_flag_marker.exists():
            return
        # Apply permanent original wallpaper BMP with persist=True -> registry points to permanent file that never gets deleted
        apply_wallpaper_bmp(str(backup_bmp), persist=True)
        restored_flag_marker.write_text(str(time.time()), encoding="utf-8")
        try:
            ctypes.windll.user32.SendMessageTimeoutW(0xFFFF, 0x001A, 0, "Environment", 2, 1000, None)
        except Exception:
            pass

    apply_wallpaper_bmp(frame_paths[0], persist=True)
    (state / "daemon.ready").write_text(str(time.time()), encoding="utf-8")

    frame_i = 1
    last_tick = time.time()
    try:
        while True:
            time.sleep(0.6)
            now = time.time()
            if restore_flag.exists():
                restore_once()
                break
            try:
                hb_ts = float(hb_file.read_text(encoding="utf-8").strip())
            except Exception:
                hb_ts = 0
            if now - hb_ts > 22.0:
                restore_once()
                break
            if now - last_tick >= 1.6:
                apply_wallpaper_bmp(frame_paths[frame_i % len(frame_paths)], persist=True)
                frame_i += 1
                last_tick = now
    except KeyboardInterrupt:
        pass
    finally:
        restore_once()

if __name__ == "__main__":
    main()

"""Build the mecha set in isolation. Publish only after validating all six cameras."""
import argparse
import ctypes
import json
import re
import os
from pathlib import Path
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Lock

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
FRAMES = ROOT / 'design/assets/pig3d/frames'
BLENDER = Path(r'D:\Work\Blender Foundation\Blender 5.2\blender.exe')
SCRIPT = ROOT / 'design/tools/pig3d/mecha_pig.py'
JOBS = [
    (10, 'idle,listen,think,happy', 'front_a'),
    (10, 'roll,lie,sleep,wake', 'front_b'),
    (10, 'error,walk,pace,work', 'front_c'),
    (10, 'mem,search,policy,charge,run', 'front_d'),
    *((az, 'run', f'run_az{az}') for az in (50, 90, 135, 175)),
    (10, '', 'turn'),
]


def folder(az, key):
    return 'a_fold' + ('_turn' if key == 'turn' else '' if az == 10 else f'_az{az}')


def publish(stage):
    # Keep the previous build available, including any hand-edited assets.
    backup = stage / 'previous'
    backup.mkdir()
    moves = []
    try:
        # Publish the primary set last, so the desktop can use its marker to reload.
        for name in sorted({folder(az, key) for az, _, key in JOBS}, reverse=True):
            for src, dst in [(FRAMES / name, backup / name), (stage / name, FRAMES / name)]:
                if src.exists():
                    src.rename(dst)
                    moves.append((src, dst))
    except Exception:
        for src, dst in reversed(moves):
            dst.rename(src)
        raise


def power_low():
    power = (ctypes.c_ubyte * 12)()
    return (sys.platform == 'win32' and ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(power))
            and power[0] == 0 and power[2] <= 18)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--publish', action='store_true')
    ap.add_argument('--samples', type=int, default=6)
    ap.add_argument('--resume', type=Path, help='Existing matching tmp/mecha-YYYYMMDD-HHMMSS build')
    args = ap.parse_args()
    stage = ROOT / 'tmp' / time.strftime('mecha-%Y%m%d-%H%M%S')
    if args.resume:
        stage = args.resume.resolve(strict=True)
        if (stage.parent != ROOT / 'tmp' or not re.fullmatch(r'mecha-\d{8}-\d{6}', stage.name)
                or not (stage / 'state.json').is_file() or (stage / 'previous').exists()):
            ap.error('Expected an unpublished mecha staging directory')
    else:
        stage.mkdir(parents=True)
    # Only resume matching settings and source files.
    config = stage / 'source.json'
    sources = [SCRIPT]
    spec = dict(samples=args.samples, files={p.name: p.stat().st_mtime_ns for p in sources})
    if args.resume and (not config.exists() or json.loads(config.read_text()) != spec):
        ap.error('Source or sample count changed. Start a fresh build.')
    if args.resume:
        for path in stage.glob('a_fold*/*/*.png'):
            try:
                with Image.open(path) as im:
                    if im.size != (512, 512) or im.mode != 'RGBA':
                        raise ValueError('Unexpected PNG format')
                    im.verify()
            except (OSError, SyntaxError, ValueError):
                path.rename(path.with_suffix(f'.incomplete-{time.time_ns()}'))
    config.write_text(json.dumps(spec, indent=2))
    print(stage, flush=True)
    lock = Lock()
    state = {}

    def progress(key, value):
        with lock:
            state[key] = value
            state['updated'] = time.time()
            tmp = stage / 'state.tmp'
            tmp.write_text(json.dumps(state, indent=2))
            tmp.replace(stage / 'state.json')

    def render(job):
        az, anims, key = job
        out = stage / folder(az, key)
        names = anims.split(',') if anims else ['pose0', 'pose1']
        meta = out / (f'meta_fragment_a_{key}.json' if anims else 'meta.json')
        if args.resume and meta.exists():
            data = json.loads(meta.read_text())
            if set(data['anims']) == set(names) and all(
                (out / n / f'{i:03d}.png').is_file() and data['frame_points'][n][i]
                for n in names for i in range(data['anims'][n]['frames'])
            ):
                progress(key, 'rendered')
                return
        while power_low():
            progress(key, 'waiting for AC power')
            time.sleep(20)
        cmd = [str(BLENDER), '-b', '--factory-startup', '--python-exit-code', '1', '-t', '7',
               '--python', str(SCRIPT), '--', '--mode', 'frames' if anims else 'turntable',
               '--ear', 'fold', '--skin', 'a', '--anims', anims, '--az', str(az), '--res', '512',
               '--samples', str(args.samples), '--meta-key', 'a_' + key, '--outdir', str(out)]
        if args.resume:
            cmd.append('--resume')
        with (stage / (key + '.log')).open('a') as log:
            proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT, cwd=ROOT,
                                    creationflags=subprocess.BELOW_NORMAL_PRIORITY_CLASS,
                                    env=dict(os.environ, TEMP=str(stage), TMP=str(stage)))
            while proc.poll() is None:
                count = sum(len(list((out / name).glob('*.png'))) for name in
                            names)
                waiting = (stage / f'a_{key}.waiting-for-power').exists()
                progress(key, f'waiting for power ({count})' if waiting else count)
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    pass
            if proc.returncode:
                progress(key, 'failed')
                raise subprocess.CalledProcessError(proc.returncode, cmd)
            progress(key, 'rendered')

    progress('status', 'rendering')
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(render, JOBS))
    if spec['files'] != {p.name: p.stat().st_mtime_ns for p in sources}:
        raise RuntimeError('Render source changed during build, skipping publication')
    for name in sorted({folder(a, k) for a, _, k in JOBS}):
        out = stage / name
        az = next(a for a, _, k in JOBS if folder(a, k) == name)
        subprocess.run([sys.executable, str(ROOT / 'scripts/build-pig3d-frames.py'), str(out),
                        '--az', str(az)], cwd=ROOT, check=True)
        meta = json.loads((out / 'frames_meta.json').read_text())
        expected = {n for a, anims, k in JOBS if name == folder(a, k)
                    for n in (anims or 'pose0,pose1').split(',')}
        if set(meta['anims']) != expected or set(meta['frame_points']) != expected:
            raise ValueError(name)
    sys.path.insert(0, str(ROOT / 'scripts/windows'))
    from pig3d_player import Pig3DPlayer
    player = Pig3DPlayer(stage / 'a_fold', 403, 369, pad=4, preload=False)
    if len(player.run_sets) != 5 or not player.turn or len(player.turn['az']) != 17:
        raise ValueError('Missing cameras or turntable poses')
    progress('status', 'verified')
    if args.publish:
        publish(stage)
        progress('status', 'published')


if __name__ == '__main__':
    main()

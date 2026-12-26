"""Render quadruped mecha/mochi skin sequences in isolated staging, validate all cameras, publish atomically.

Usage:
  python scripts/render-pig3d-mecha.py --skin a --samples 4 --res 448 --publish
  python scripts/render-pig3d-mecha.py --skin b --samples 4 --res 448 --publish

- --skin a renders 机械小猪 (white + teal) into a_fold, a_fold_az50..175, a_fold_turn.
- --skin b renders 白团子小猪 (warm cream + peach pink) into b_fold, b_fold_az50..175, b_fold_turn.
- Each run uses a fresh staging directory unless --resume is given for an identical source+settings stage.
"""
import argparse
import json
import re
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
import threading
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
FRAMES = ROOT / 'design/assets/pig3d/frames'
BLENDER = Path(r'D:\Work\Blender Foundation\Blender 5.2\blender.exe')
SCRIPT = ROOT / 'design/tools/pig3d/mecha_pig.py'
TURN_POSES = ('pose0', 'pose1', 'pose2', 'pose3')
TURN_ANGLE_COUNT = 13  # -14, -10, ..., 10, ..., 34 (step 4°)

# (az, anims_csv, key) — balanced frame counts across front batches
JOBS = [
    (10, 'idle,listen,think', 'front_a'),
    (10, 'happy,roll,lie', 'front_b'),
    (10, 'sleep,wake,error,walk', 'front_c'),
    (10, 'pace,work,mem', 'front_d'),
    (10, 'search,policy,charge,run', 'front_e'),
    *((az, 'run', f'run_az{az}') for az in (50, 90, 135, 175)),
    (10, '', 'turn'),
]


def folder(prefix, az, key):
    return f'{prefix}_fold' + ('_turn' if key == 'turn' else '' if az == 10 else f'_az{az}')


def publish(stage, names):
    backup = stage / 'previous'
    backup.mkdir()
    moves = []
    try:
        # Publish main folder last so ready.txt acts as commit marker for desktop hot reload
        ordered = sorted(names, key=lambda n: (1 if n.endswith('_fold') else 0, n), reverse=False)
        # Keep deterministic: non-main first, main last
        ordered = sorted(names, key=lambda n: (0 if n.endswith('_fold') else 1, n))
        ordered.sort(key=lambda n: 1 if n.endswith('_fold') and '_az' not in n and '_turn' not in n else 0)
        for name in ordered:
            for src, dst in ((FRAMES / name, backup / name), (stage / name, FRAMES / name)):
                if src.exists():
                    src.rename(dst)
                    moves.append((src, dst))
    except Exception:
        for src, dst in reversed(moves):
            dst.rename(src)
        raise


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--skin', default='a', choices=['a', 'b'])
    ap.add_argument('--publish', action='store_true')
    ap.add_argument('--samples', type=int, default=4)
    ap.add_argument('--res', type=int, default=448)
    ap.add_argument('--workers', type=int, default=2)
    ap.add_argument('--resume', type=Path)
    args = ap.parse_args()

    prefix = 'a' if args.skin == 'a' else 'b'
    stage = ROOT / 'tmp' / time.strftime(f'mecha-{args.skin}-%Y%m%d-%H%M%S')
    if args.resume:
        stage = args.resume.resolve(strict=True)
        if (stage.parent != ROOT / 'tmp' or not re.fullmatch(rf'mecha-{args.skin}-\d{{8}}-\d{{6}}', stage.name)
                or not (stage / 'state.json').is_file() or (stage / 'previous').exists()):
            ap.error('Invalid staging directory for resume')
    else:
        stage.mkdir(parents=True)

    sources = [SCRIPT, ROOT / 'scripts/build-pig3d-frames.py']
    spec = dict(skin=args.skin, samples=args.samples, res=args.res, files={p.name: p.stat().st_mtime_ns for p in sources})
    config = stage / 'source.json'
    if args.resume and (not config.exists() or json.loads(config.read_text(encoding='utf-8')) != spec):
        ap.error('Source or settings changed. Start a fresh build.')
    config.write_text(json.dumps(spec, indent=2), encoding='utf-8')
    print('STAGE', str(stage), flush=True)

    state = {'skin': args.skin, 'status': 'rendering'}
    state_p = stage / 'state.json'

    state_lock = threading.Lock()
    tmp_counter = [0]

    def save_state():
        with state_lock:
            tmp_counter[0] += 1
            tmp_p = stage / f'state.{os.getpid()}.{tmp_counter[0]}.tmp'
            tmp_p.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')
            tmp_p.replace(state_p)

    save_state()

    def render(job):
        az, anims, key = job
        out = stage / folder(prefix, az, key)
        out.mkdir(parents=True, exist_ok=True)
        names = anims.split(',') if anims else list(TURN_POSES)
        meta = out / (f'meta_fragment_{prefix}_{key}.json' if anims else 'meta.json')
        if meta.exists():
            try:
                data = json.loads(meta.read_text(encoding='utf-8'))
                if set(data.get('anims') or {}) == set(names) and all(
                    (out / n / f'{i:03d}.png').is_file() and data.get('frame_points', {}).get(n, [None])[i]
                    for n in names for i in range(data['anims'][n]['frames'])
                ):
                    state[key] = 'rendered (cached)'
                    save_state()
                    return
            except Exception:
                pass
        cmd = [
            str(BLENDER), '-b', '--factory-startup', '--python-exit-code', '1', '-t', '7',
            '--python', str(SCRIPT), '--', '--mode', 'frames' if anims else 'turntable',
            '--ear', 'fold', '--skin', args.skin, '--anims', anims, '--az', str(az),
            '--res', str(args.res), '--samples', str(args.samples),
            '--meta-key', f'{prefix}_{key}', '--outdir', str(out),
        ]
        if args.resume:
            cmd.append('--resume')
        log_file = stage / f'{key}.log'
        with log_file.open('a', encoding='utf-8') as lf:
            proc = subprocess.Popen(cmd, stdout=lf, stderr=subprocess.STDOUT, cwd=str(ROOT),
                                    creationflags=subprocess.BELOW_NORMAL_PRIORITY_CLASS,
                                    env=dict(os.environ, TEMP=str(stage), TMP=str(stage)))
            while proc.poll() is None:
                cnt = sum(len(list((out / n).glob('*.png'))) for n in names)
                state[key] = cnt
                save_state()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    pass
        if proc.returncode != 0:
            state[key] = 'failed'
            save_state()
            raise RuntimeError(f'Batch {key} failed rc={proc.returncode}, log={log_file}')
        state[key] = 'rendered'
        save_state()

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        list(pool.map(render, JOBS))

    if spec['files'] != {p.name: p.stat().st_mtime_ns for p in sources}:
        raise RuntimeError('Render source changed during build; skipping publication')

    # Group expected anims per output directory (5 front batches merge into {prefix}_fold; run/turn are separate dirs)
    expected_by_dir = {}
    for az, anims, key in JOBS:
        name = folder(prefix, az, key)
        d_names = (anims or 'pose0,pose1,pose2,pose3').split(',')
        expected_by_dir.setdefault(name, set()).update(d_names)

    expected_names = set()
    for name, expected in expected_by_dir.items():
        az_ref = 10
        if '_az' in name and not name.endswith('_turn'):
            az_ref = int(name.rsplit('_az', 1)[1])
        out = stage / name
        subprocess.run([sys.executable, str(ROOT / 'scripts/build-pig3d-frames.py'), str(out), '--az', str(az_ref)], cwd=ROOT, check=True)
        meta = json.loads((out / 'frames_meta.json').read_text(encoding='utf-8'))
        if set(meta['anims']) != expected or set(meta['frame_points']) != expected:
            raise ValueError(f'Missing anims/projections in {name}: {set(meta["anims"])} vs {expected}')
        if meta.get('model') != 'quadruped':
            raise ValueError(f'{name} is not quadruped model: {meta.get("model")}')
        for n in expected:
            cnt_f = meta['anims'][n]['frames']
            for i in range(cnt_f):
                fp = out / n / f'{i:03d}.png'
                if not fp.is_file() or fp.stat().st_size < 1000:
                    raise ValueError(f'Missing/truncated PNG {fp}')
        expected_names.add(name)

    sys.path.insert(0, str(ROOT / 'scripts/windows'))
    from pig3d_player import Pig3DPlayer
    # Run from stage main folder; side run folders for main exist adjacent in stage
    player = Pig3DPlayer(stage / f'{prefix}_fold', 403, 369, pad=4, preload=False)
    if len(player.run_sets) != 5 or not player.turn or len(player.turn['az']) != TURN_ANGLE_COUNT:
        raise ValueError(f'Camera/turn validation failed: run_sets={len(player.run_sets)} turn={player.turn and len(player.turn["az"])}')

    state['status'] = 'verified'
    save_state()
    if args.publish:
        publish(stage, expected_names)
        state['status'] = 'published'
        save_state()
        print(f'PUBLISHED skin {args.skin} to {len(expected_names)} directories', flush=True)


if __name__ == '__main__':
    main()

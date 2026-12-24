"""垂耳（fold）3D 装甲猪高采样序列帧顺序渲染器（单进程 -t 12 + 低优先级，不抢前台游戏）。

- Cycles SSS=0 + 24 samples + OIDN 降噪 + 512 超采样（比旧 448/28 更平滑且单帧快一倍）。
- 每次 Blender 进程连续渲一批动作，写独立 meta_fragment_*.json 分片（零并发写冲突）。
- 完成后统一调 build-pig3d-frames.py 合并 frames_meta.json 与 ready.txt。
"""
import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(r'D:\Work\PIG')
BLENDER = r'D:\Work\Blender Foundation\Blender 5.2\blender.exe'
SCRIPT = ROOT / 'design' / 'tools' / 'pig3d' / 'blender_pig3d.py'
FRAMES_ROOT = ROOT / 'design' / 'assets' / 'pig3d' / 'frames'
LOG_DIR = ROOT / 'logs' / 'fold-render'
LOG_DIR.mkdir(parents=True, exist_ok=True)
BELOW_NORMAL_PRIORITY_CLASS = 0x00004000

# (skin, az, anims, fragment_key, skip_if_dir_has_anim)
JOBS = []
for sk in ('a', 'b'):
    JOBS.append((sk, 10, 'idle,listen,think,happy,roll,lie,sleep,wake', f'{sk}_front_base', 'idle'))
    JOBS.append((sk, 10, f'error,walk,pace,work,mem,search,policy,charge{" ,run".replace(" ", "") if sk == "b" else ""}', f'{sk}_front_new', 'work'))
    for az in (50, 90, 135, 175):
        JOBS.append((sk, az, 'run', f'{sk}_run_az{az}', 'run'))

t0 = time.time()
print(f'[fold-render] sequential start ({len(JOBS)} batches) at {time.strftime("%H:%M:%S")}', flush=True)

for idx, (sk, az, anims, key, check_anim) in enumerate(JOBS, 1):
    suffix = '' if az == 10 else f'_az{az}'
    outdir = FRAMES_ROOT / f'{sk}_fold{suffix}'
    outdir.mkdir(parents=True, exist_ok=True)
    frag_p = outdir / f'meta_fragment_{key}.json'
    if frag_p.exists() and (outdir / check_anim / '000.png').exists():
        print(f'[fold-render] [{idx}/{len(JOBS)}] SKIP {key} (fragment exists)', flush=True)
        continue
    lf = open(LOG_DIR / f'{key}.log', 'w', encoding='utf-8')
    ts = time.time()
    cmd = [
        BLENDER, '-b', '--python-exit-code', '1', '-t', '12', '--python', str(SCRIPT), '--',
        '--mode', 'frames', '--ear', 'fold', '--skin', sk, '--anims', anims, '--az', str(az),
        '--res', '512', '--samples', '24', '--scale', '3.5', '--meta-key', key,
    ]
    p = subprocess.Popen(cmd, cwd=str(ROOT), stdout=lf, stderr=subprocess.STDOUT, creationflags=BELOW_NORMAL_PRIORITY_CLASS)
    rc = p.wait()
    lf.close()
    print(f'[fold-render] [{idx}/{len(JOBS)}] {key} rc={rc} in {time.time() - ts:.0f}s, total_elapsed={time.time() - t0:.0f}s', flush=True)
    if rc != 0:
        print(f'[fold-render] BATCH FAILED: {key}, see {LOG_DIR / (key + ".log")}', flush=True)
        sys.exit(1)

for sk in ('a', 'b'):
    for az in (10, 50, 90, 135, 175):
        suffix = '' if az == 10 else f'_az{az}'
        d = FRAMES_ROOT / f'{sk}_fold{suffix}'
        subprocess.run([sys.executable, '-X', 'utf8', str(ROOT / 'scripts' / 'build-pig3d-frames.py'), str(d), '--az', str(az)], cwd=str(ROOT), check=True)

import json as _json
for sk in ('a', 'b'):
    for az in (10, 50, 90, 135, 175):
        suffix = '' if az == 10 else f'_az{az}'
        d = FRAMES_ROOT / f'{sk}_fold{suffix}'
        m = _json.loads((d / 'frames_meta.json').read_text(encoding='utf-8'))
        for an, info in m['anims'].items():
            miss = [i for i in range(info['frames']) if not (d / an / f'{i:03d}.png').exists()]
            if miss:
                print(f'[fold-render] MISSING {d.name}/{an}: {len(miss)}', flush=True)
                sys.exit(2)

print(f'[fold-render] ALL FOLD FRAMES + META DONE in {time.time() - t0:.0f}s', flush=True)

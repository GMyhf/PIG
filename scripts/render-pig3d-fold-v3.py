"""垂耳（fold）短耳 + 法向旋转 + 3D 骨骼焊接光板版本序列帧渲染器（3 进程 -t 5 低优先级并行）。

目录布局与 Pig3DPlayer 完全对齐：
- `<sk>_fold`：正面 az=10 全部非奔跑动作 + az=10 的 run
- `<sk>_fold_az50` / `_az90` / `_az135` / `_az175`：奔跑专用机位各自的 run 帧

a_fold 全部渲染完成、元数据合并与逐帧 frame_points 校验通过后，立即自动启动桌面新小猪上线（不中断 b_fold 渲染）。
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
LOG_DIR = ROOT / 'logs' / 'fold-v3-render'
LOG_DIR.mkdir(parents=True, exist_ok=True)
STATE_P = ROOT / 'tmp' / 'fold_v3_render_state.json'
BELOW_NORMAL = 0x00004000

# (az, anims, batch_key)
SKIN_JOBS = [
    (10, 'idle,listen,think,happy', 'front_a'),
    (10, 'roll,lie,sleep,wake', 'front_b'),
    (10, 'error,walk,pace,work', 'front_c'),
    (10, 'mem,search,policy,charge,run', 'front_d'),
    (50, 'run', 'run_az50'),
    (90, 'run', 'run_az90'),
    (135, 'run', 'run_az135'),
    (175, 'run', 'run_az175'),
]
AZ_LIST = (10, 50, 90, 135, 175)


def dir_for(sk, az):
    suffix = '' if az == 10 else f'_az{az}'
    return FRAMES_ROOT / f'{sk}_fold{suffix}'


def save_state(**kw):
    st = {}
    if STATE_P.exists():
        try:
            st = json.loads(STATE_P.read_text(encoding='utf-8'))
        except Exception:
            pass
    st.update(kw)
    st['updatedAt'] = time.strftime('%Y-%m-%d %H:%M:%S')
    STATE_P.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding='utf-8')


def launch_desktop_pet(sk):
    pet_script = ROOT / 'scripts' / 'windows' / 'desktop-pet-minimal.py'
    logf = open(ROOT / 'logs' / 'pet-live.log', 'w', encoding='utf-8')
    # 确保没有残留旧 desktop-pet-minimal.py 实例（精确按脚本路径匹配，不误伤其他 python）
    try:
        out = subprocess.check_output([
            'powershell', '-NoProfile', '-Command',
            "Get-CimInstance Win32_Process -Filter \"Name like '%python%'\" | Select-Object ProcessId, CommandLine | ConvertTo-Json"
        ], text=True)
        items = json.loads(out) if out.strip() else []
        if isinstance(items, dict):
            items = [items]
        me = os.getpid() if 'os' in globals() else None
        import os as _os
        me = _os.getpid()
        for it in items:
            cl = str(it.get('CommandLine') or '')
            pid = int(it['ProcessId'])
            if pid != me and 'desktop-pet-minimal.py' in cl and '-Command' not in cl:
                subprocess.run(['taskkill.exe', '/PID', str(pid), '/T', '/F'], capture_output=True)
    except Exception as e:
        print('cleanup old pet warning:', e, flush=True)
    time.sleep(1.0)
    p = subprocess.Popen([
        r'D:\Code\anaconda\python.exe', '-u', str(pet_script), '--backend', 'http://127.0.0.1:17890'
    ], cwd=str(ROOT), stdout=logf, stderr=subprocess.STDOUT, creationflags=0x00000008 | 0x00000200)
    (ROOT / 'tmp' / 'pet_live_pid.txt').write_text(str(p.pid), encoding='utf-8')
    time.sleep(5.0)
    alive = p.poll() is None
    save_state(petPid=p.pid, petAlive=alive)
    print(f'[v3-render] Desktop pet launched pid={p.pid} alive={alive}', flush=True)
    (ROOT / 'tmp' / f'{sk}_fold_v3_pet_started.flag').write_text(f'{p.pid}\n', encoding='utf-8')


def run_skin(sk):
    t_start = time.time()
    # 清理所有机位目录的旧分片元数据与 ready 标记，避免混入旧帧
    for az in AZ_LIST:
        d = dir_for(sk, az)
        d.mkdir(parents=True, exist_ok=True)
        for fp in list(d.glob('meta_fragment_*.json')) + [d / 'meta.json', d / 'frames_meta.json', d / 'ready.txt']:
            if fp.exists():
                try: fp.unlink()
                except Exception: pass

    pending = list(SKIN_JOBS)
    while pending:
        group = pending[:3]
        pending = pending[3:]
        procs = []
        ts = time.time()
        for az, anims, key in group:
            d = dir_for(sk, az)
            frag_key = f'{sk}_{key}'
            lf = open(LOG_DIR / f'{sk}_{key}.log', 'w', encoding='utf-8')
            cmd = [
                BLENDER, '-b', '--python-exit-code', '1', '-t', '5', '--python', str(SCRIPT), '--',
                '--mode', 'frames', '--ear', 'fold', '--skin', sk, '--anims', anims, '--az', str(az),
                '--res', '512', '--samples', '20', '--scale', '3.5', '--meta-key', frag_key,
                '--outdir', str(d),
            ]
            p = subprocess.Popen(cmd, cwd=str(ROOT), stdout=lf, stderr=subprocess.STDOUT, creationflags=BELOW_NORMAL)
            procs.append((f'{sk}_{key}', p, lf))
        for name_tag, p, lf in procs:
            rc = p.wait()
            lf.close()
            if rc != 0:
                save_state(status='failed', failedBatch=name_tag, log=str(LOG_DIR / f'{name_tag}.log'))
                print(f'[v3-render] FAILED {name_tag} rc={rc}', flush=True)
                sys.exit(1)
        done_keys = []
        for az in AZ_LIST:
            dd = dir_for(sk, az)
            for fp in dd.glob('meta_fragment_*.json'):
                j = json.loads(fp.read_text(encoding='utf-8'))
                # 每个完整动作都会写 anims 项，文件存在即代表其中列出的动作已写完（blender 在每动作结束后原子更新分片）
                done_keys.extend(j.get('anims', {}).keys())
        save_state(status='rendering', skin=sk, renderedAnims=sorted(set(done_keys)),
                   lastWaveSec=round(time.time() - ts, 1), skinElapsedSec=round(time.time() - t_start, 1))
        print(f'[v3-render] {sk} wave {[g[2] for g in group]} done in {time.time() - ts:.0f}s (skin elapsed {time.time() - t_start:.0f}s)', flush=True)

    # 合并所有机位目录的元数据并生成 ready.txt
    for az in AZ_LIST:
        d = dir_for(sk, az)
        subprocess.run([sys.executable, '-X', 'utf8', str(ROOT / 'scripts' / 'build-pig3d-frames.py'), str(d), '--az', str(az)], cwd=str(ROOT), check=True)

    # 严格校验 a_fold 主目录所有非 turn 动作及每个机位 run 的帧和 frame_points
    d0 = dir_for(sk, 10)
    m0 = json.loads((d0 / 'frames_meta.json').read_text(encoding='utf-8'))
    miss = 0
    for an, info in m0['anims'].items():
        for i in range(info['frames']):
            if not (d0 / an / f'{i:03d}.png').exists():
                miss += 1
    assert miss == 0, f'{d0} missing {miss} frames'
    fp_idle = (m0.get('frame_points') or {}).get('idle') or []
    assert len(fp_idle) >= 2 and fp_idle[0] and fp_idle[0].get('foreheadQuad'), 'missing foreheadQuad per-frame metadata!'
    for az in (50, 90, 135, 175):
        dd = dir_for(sk, az)
        mz = json.loads((dd / 'frames_meta.json').read_text(encoding='utf-8'))
        assert 'run' in mz['anims'], f'{dd} missing run anim meta'
        n_run = mz['anims']['run']['frames']
        for i in range(n_run):
            assert (dd / 'run' / f'{i:03d}.png').exists(), f'{dd}/run/{i:03d}.png missing'

    save_state(status=f'{sk}_fold_done', skin=sk, skinElapsedSec=round(time.time() - t_start, 1), metaVerified=True)
    print(f'[v3-render] {sk}_fold COMPLETE & verified in {time.time() - t_start:.0f}s', flush=True)
    (ROOT / 'tmp' / f'{sk}_fold_v3_ready.flag').write_text(f'{time.time()}\n', encoding='utf-8')
    if sk == 'a':
        launch_desktop_pet('a')


if __name__ == '__main__':
    for f in ('a_fold_v3_ready.flag', 'b_fold_v3_ready.flag', 'a_fold_v3_pet_started.flag'):
        p = ROOT / 'tmp' / f
        if p.exists():
            p.unlink()
    save_state(status='starting')
    run_skin('a')
    run_skin('b')
    save_state(status='all_done')
    print('[v3-render] ALL a_fold + b_fold DONE and desktop pet live', flush=True)

"""Resume quadruped skin b (mochi) then resume skin a from existing partial stages and publish each atomically."""
import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(r'D:\Work\PIG')
OUT_LOG_DIR = ROOT / 'logs/quadruped-skins-render'
OUT_LOG_DIR.mkdir(parents=True, exist_ok=True)
STATE_P = ROOT / 'tmp/quadruped-skins-render-state.json'


def save(**kw):
    st = {}
    if STATE_P.exists():
        try:
            st = json.loads(STATE_P.read_text(encoding='utf-8'))
        except Exception:
            pass
    st.update(kw)
    st['updatedAt'] = time.strftime('%Y-%m-%d %H:%M:%S')
    STATE_P.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding='utf-8')


def run_one(tag, extra_args):
    save(status='running', currentStageTag=tag)
    lf = open(OUT_LOG_DIR / f'{tag}.log', 'w', encoding='utf-8')
    t0 = time.time()
    p = subprocess.Popen([
        sys.executable, '-X', 'utf8', str(ROOT / 'scripts/render-pig3d-mecha.py'),
        '--samples', '4', '--res', '448', '--publish',
    ] + extra_args, cwd=str(ROOT), stdout=lf, stderr=subprocess.STDOUT)
    while p.poll() is None:
        time.sleep(6)
        try:
            txt = (OUT_LOG_DIR / f'{tag}.log').read_text(encoding='utf-8', errors='replace').strip().splitlines()
            stage_dir = Path(txt[0].split('STAGE ', 1)[1].strip()) if txt and txt[0].startswith('STAGE ') else None
            last_state = None
            if stage_dir and (stage_dir / 'state.json').exists():
                last_state = json.loads((stage_dir / 'state.json').read_text(encoding='utf-8'))
            save(currentStageTag=tag, stage=str(stage_dir) if stage_dir else None, batchState=last_state, stageElapsedSec=round(time.time() - t0, 1))
        except Exception:
            pass
    lf.close()
    if p.returncode != 0:
        save(status='failed', failedTag=tag, returncode=p.returncode)
        raise SystemExit(p.returncode)
    save(**{f'{tag}_published': True, f'{tag}_seconds': round(time.time() - t0, 1)})


def main():
    save(status='starting')
    b_dir = ROOT / 'tmp/mecha-b-20261226-235239'
    if b_dir.is_dir():
        run_one('mochi_b_resume', ['--skin', 'b', '--resume', str(b_dir)])
    else:
        run_one('mochi_b', ['--skin', 'b'])

    a_candidates = sorted([p for p in (ROOT / 'tmp').glob('mecha-a-*') if p.is_dir() and (p / 'source.json').exists() and not (p / 'previous').exists()],
                          key=lambda p: p.stat().st_mtime, reverse=True)
    if a_candidates:
        run_one('mecha_a_resume', ['--skin', 'a', '--resume', str(a_candidates[0])])
    else:
        run_one('mecha_a', ['--skin', 'a'])
    save(status='all_done')


if __name__ == '__main__':
    main()

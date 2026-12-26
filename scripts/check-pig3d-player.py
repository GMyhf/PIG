"""Exercise the desktop renderer with a fixed clock, no Win32 window or backend."""
import argparse
import json
import statistics
import sys
import time
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/windows'))
import pig3d_player as module


class Clock:
    t = 1000.0

    def time(self):
        return self.t


def check(frames, output):
    clock = Clock()
    module.time = clock
    p = module.Pig3DPlayer(frames, 403, 369, pad=4, preload=False)
    assert sorted(p.run_sets) == list(p.RUN_AZ_CANDIDATES)
    assert p.turn and len(p.turn['az']) == 17
    total = 0
    for view in [*p.named_sets.values(), p.turn]:
        for name, data in view['meta']['anims'].items():
            track = view['meta']['frame_points'][name]
            assert len(track) == data['frames'], (view['dir'], name)
            assert all(len(fp['foreheadQuad']) == 4 and len(fp['powerSpotPx']) == 2 for fp in track)
            total += len(track)

    layer = Image.new('RGBA', (p.layer_w, p.layer_h))

    def draw():
        clock.t += 1 / 24
        layer.paste(0, (0, 0, *layer.size))
        t = time.perf_counter()
        info = p.draw(layer, layer.width // 2)
        return info, 1000 * (time.perf_counter() - t)

    def timing():
        for _ in range(65):
            draw()
        samples = [draw()[1] for _ in range(150)]
        return {'median': round(statistics.median(samples), 3), 'p95': round(sorted(samples)[142], 3)}

    timings = {}
    for direction in ('front', 'left', 'right'):
        p.set_facing(direction)
        timings[direction] = timing()
        info, _ = draw()
        assert info['azimuth'] == p.STAND_TURN_MAP[direction]
        assert info['foreheadVis'] and len(info['foreheadQuadLayer']) == 4
        x, y = info['powerSpotLayer']
        assert layer.getpixel((round(x), round(y)))[3] > 200, (direction, x, y)

    strip = Image.new('RGB', (8 * 201, 185), '#eaeff8')
    differences = []
    p.set_facing('left')
    for i in range(32):
        info, _ = draw()
        assert info['powerSpotLayer'] and info['foreheadVis']
        cur = Image.new('RGB', layer.size, '#eaeff8')
        cur.paste(layer, mask=layer.getchannel('A'))
        if i:
            delta = ImageStat.Stat(ImageChops.difference(prev, cur)).mean
            differences.append(round(statistics.mean(delta), 2))
        if i % 4 == 0:
            strip.paste(cur.resize((201, 185)), (i // 4 * 201, 0))
        prev = cur
    assert info['azimuth'] == 34 and not info['turning']
    output.parent.mkdir(parents=True, exist_ok=True)
    strip.save(output)

    # Side idle must not mask a non-idle action. Verify against the source
    # frame after allowing the single output filter to settle.
    idle = layer.copy()
    for action in ('sleep', 'listen', 'work'):
        p.set_anim(action)
        for _ in range(18):
            info, _ = draw()
        assert info['anim'] == action and info['powerSpotLayer']
        assert ImageChops.difference(layer, idle).getbbox(), action

    p.set_anim('run')
    p.set_heading(1, 0)
    timings['run'] = timing()
    for speed in (0.25, 0.8, 1.45, 0.3):
        before = p._frame_index(clock.t)
        p.set_anim('run', speed=speed)
        assert before == p._frame_index(clock.t), 'run phase changed when adjusting speed'
        assert draw()[0]['anim'] == 'run'

    print(json.dumps(dict(frames=total, draw_ms=timings, turn_mad=differences), indent=2))
    assert max(t['median'] for t in timings.values()) < 8, timings


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--frames', type=Path, default=ROOT / 'design/assets/pig3d/frames/a_fold')
    parser.add_argument('--output', type=Path, default=ROOT / 'tmp/mecha-turn.png')
    options = parser.parse_args()
    check(options.frames, options.output)

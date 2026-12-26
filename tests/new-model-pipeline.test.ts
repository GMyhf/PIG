/**
 * 新版四足机甲猪（quadruped）全链路集成测试：
 * Blender 建模 → GLB/clips 导出 → Three.js 查看器内嵌 bundle → Cycles 多机位+转身序列帧发布 → 桌面 Pig3DPlayer 加载与性能。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { UI_ASSETS } from '../packages/runtime/src/ui-bundle.js';
import { MOBILE_ASSETS } from '../packages/runtime/src/mobile-bundle.js';

const ROOT = path.resolve(__dirname, '..');
const FRAMES = path.join(ROOT, 'design/assets/pig3d/frames');

function parseGlbJson(glbPath: string): any {
  const buf = fs.readFileSync(glbPath);
  expect(buf.readUInt32LE(0)).toBe(0x46546c67); // 'glTF'
  expect(buf.readUInt32LE(4)).toBe(2); // glTF version 2
  const totalLen = buf.readUInt32LE(8);
  expect(totalLen).toBe(buf.length);
  const chunkLen = buf.readUInt32LE(12);
  const chunkType = buf.readUInt32LE(16);
  expect(chunkType).toBe(0x4e4f534a); // 'JSON'
  return JSON.parse(buf.subarray(20, 20 + chunkLen).toString('utf8'));
}

describe('新版四足机甲猪全链路（GLB / 查看器 / 序列帧 / 播放器）', () => {
  it('GLB 二进制结构与 17 个动画片段完整且与 clips.json 一致', () => {
    const quadDir = path.join(ROOT, 'design/assets/pig3d/quadruped');
    const glb = parseGlbJson(path.join(quadDir, 'PIG-Quadruped.glb'));
    expect(Array.isArray(glb.meshes)).toBe(true);
    expect(glb.meshes.length).toBeGreaterThan(10);
    expect(Array.isArray(glb.animations)).toBe(true);
    expect(glb.animations.length).toBe(17);
    const names = glb.animations.map((a: any) => a.name);
    for (const required of ['idle', 'listen', 'think', 'happy', 'walk', 'run', 'sleep', 'work', 'roll']) {
      expect(names).toContain(required);
    }
    const clips = JSON.parse(fs.readFileSync(path.join(quadDir, 'clips.json'), 'utf8'));
    expect(Object.keys(clips).sort()).toEqual(names.slice().sort());
    expect(fs.existsSync(path.join(quadDir, 'PIG-Quadruped.blend'))).toBe(true);
  });

  it('Web 与移动端打包资源内嵌了可用的 3D 查看器与新模型展示图（无未替换占位符）', () => {
    const viewerAsset = UI_ASSETS['assets/quadruped.html'];
    expect(viewerAsset).toBeTruthy();
    expect(viewerAsset.contentType).toContain('text/html');
    const html = Buffer.from(viewerAsset.body, viewerAsset.base64 ? 'base64' : 'utf8').toString('utf8');
    expect(html.toLowerCase()).toContain('<!doctype html>');
    expect(html).not.toContain('__PAYLOAD__');
    expect(html).not.toContain('__BUNDLE__');
    expect(html.length).toBeGreaterThan(1_000_000);

    const mechaWeb = UI_ASSETS['assets/mecha.png'];
    expect(mechaWeb).toBeTruthy();
    const pngBuf = Buffer.from(mechaWeb.body, 'base64');
    expect(pngBuf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const mechaMobile = MOBILE_ASSETS['mecha.png'];
    expect(mechaMobile).toBeTruthy();
    expect(Buffer.from(mechaMobile.body, 'base64').subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('桌面序列帧已发布为新 quadruped 模型，5 机位奔跑与 17 角度转身元数据齐全', () => {
    const mainDir = path.join(FRAMES, 'a_fold');
    expect(fs.existsSync(path.join(mainDir, 'ready.txt'))).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(mainDir, 'frames_meta.json'), 'utf8'));
    expect(meta.model).toBe('quadruped');
    expect(Object.keys(meta.anims).length).toBe(17);
    expect(meta.anims.idle.frames).toBe(32);
    expect(Array.isArray(meta.frame_points?.idle)).toBe(true);
    expect(meta.frame_points.idle.length).toBe(meta.anims.idle.frames);
    for (const pt of meta.frame_points.idle.slice(0, 5)) {
      expect(pt).toBeTruthy();
      expect(pt.powerSpotPx).toHaveLength(2);
    }

    for (const az of [50, 90, 135, 175]) {
      const d = path.join(FRAMES, `a_fold_az${az}`);
      expect(fs.existsSync(path.join(d, 'ready.txt'))).toBe(true);
      const m = JSON.parse(fs.readFileSync(path.join(d, 'frames_meta.json'), 'utf8'));
      expect(m.anims.run).toBeTruthy();
      expect(fs.existsSync(path.join(d, 'run', '000.png'))).toBe(true);
    }

    const turnDir = path.join(FRAMES, 'a_fold_turn');
    expect(fs.existsSync(path.join(turnDir, 'ready.txt'))).toBe(true);
    const tm = JSON.parse(fs.readFileSync(path.join(turnDir, 'frames_meta.json'), 'utf8'));
    const raw = JSON.parse(fs.readFileSync(path.join(turnDir, 'meta.json'), 'utf8'));
    expect(raw.az).toHaveLength(17);
    expect(tm.anims.pose0.frames).toBe(17);
    expect(tm.anims.pose1.frames).toBe(17);
    expect(tm.anims.pose0.frames).toBe(raw.az.length);
  });

  it('桌面 Pig3DPlayer 能加载新模型所有机位与转身，绘制帧耗时合理且接口字段完整', () => {
    const pyExe = process.env.PIG_PYTHON || (fs.existsSync('D:/Code/anaconda/python.exe') ? 'D:/Code/anaconda/python.exe' : 'python');
    const code = [
      'import sys, json, time, statistics',
      'from pathlib import Path',
      'sys.path.insert(0, str(Path("scripts/windows").resolve()))',
      'from pig3d_player import Pig3DPlayer',
      'from PIL import Image',
      'p = Pig3DPlayer(Path("design/assets/pig3d/frames/a_fold"), 403, 369, pad=4, preload=False)',
      'assert len(p.run_sets) == 5',
      'assert p.turn is not None and len(p.turn["az"]) == 17',
      'layer = Image.new("RGBA", (403, 369), (0,0,0,0))',
      '[p.draw(layer, 200) for _ in range(10)]',
      'ts = []',
      'for i in range(30):',
      '    p.set_facing("right" if i % 3 == 0 else ("left" if i % 3 == 1 else "front"))',
      '    t0 = time.perf_counter(); info = p.draw(layer, 200); ts.append((time.perf_counter()-t0)*1000)',
      'assert all(k in info for k in ("anim","frame","anchor","top","bottom","rect","powerSpotLayer","foreheadQuadLayer"))',
      'print(json.dumps({"medianMs": statistics.median(ts), "anims": len(p.anims), "runSets": len(p.run_sets)}))',
    ].join('\n');
    const out = execFileSync(pyExe, ['-X', 'utf8', '-c', code], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    const parsed = JSON.parse(out.trim().split('\n').pop()!);
    expect(parsed.anims).toBe(17);
    expect(parsed.runSets).toBe(5);
    // 正常热态约 1~4ms，在并行测试负载下留 30ms 上限以验证无性能退化
    expect(parsed.medianMs).toBeLessThan(30);
  });
});

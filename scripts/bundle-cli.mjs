#!/usr/bin/env node
/**
 * 使用 esbuild 把 CLI 打包成单文件绿色 ESM 包（外部化可选原生与 WASM 依赖，保持动态 import 正常）。
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

fs.mkdirSync('dist-bundle', { recursive: true });
await build({
  entryPoints: ['apps/cli/src/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outfile: 'dist-bundle/cli.mjs',
  banner: { js: "import { createRequire as __pigCreateRequire } from 'node:module'; const require = __pigCreateRequire(import.meta.url);" },
  external: [
    '@cedar-policy/cedar-wasm',
    '@cedar-policy/cedar-wasm/nodejs',
    'koffi',
    'sherpa-onnx-node',
    '@huggingface/transformers',
  ],
  logLevel: 'info',
});
console.log('Bundled CLI -> dist-bundle/cli.mjs');
for (const src of ['packages/runtime/src/unit-host-child.mjs', 'packages/runtime/src/plugin-host-child.mjs']) {
  const name = path.basename(src);
  for (const destDir of ['dist-bundle', 'packages/runtime/dist']) {
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(src, path.join(destDir, name));
  }
}
console.log('Copied unit-host-child.mjs and plugin-host-child.mjs beside bundle (dist-bundle/) & dist');

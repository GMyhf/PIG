import { defineConfig } from 'vitest/config';
import fs from 'node:fs';
import path from 'node:path';

const root = import.meta.dirname;
const alias: Record<string, string> = {};

for (const group of ['packages', 'adapters', 'units', 'apps']) {
  const gdir = path.join(root, group);
  if (!fs.existsSync(gdir)) continue;
  for (const sub of fs.readdirSync(gdir)) {
    const pj = path.join(gdir, sub, 'package.json');
    const entry = path.join(gdir, sub, 'src', 'index.ts');
    if (fs.existsSync(pj) && fs.existsSync(entry)) {
      const name = JSON.parse(fs.readFileSync(pj, 'utf8')).name;
      if (typeof name === 'string' && name.startsWith('@pig/')) alias[name] = entry;
    }
  }
}

export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'adapters/*/test/**/*.test.ts', 'units/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: 'forks',
    // Reuse a single fork worker across files (Vitest 5 top-level option) to stay RAM-friendly on shared hosts
    singleFork: true,
    fileParallelism: false,
  },
});

#!/usr/bin/env node
/**
 * ADR-0044 import boundary gate:
 * 1) No deep-path imports into @pig/* packages (@pig/x/src/... or @pig/x/dist/...).
 * 2) No cross-package relative imports (e.g. ../../other-core/src/...).
 * 3) Relative imports inside a package must carry an explicit extension (.js/.mjs/.cjs/.json).
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const groups = ['packages', 'adapters', 'units', 'apps'];

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|mts|cts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const files = [];
for (const g of groups) {
  const gdir = path.join(root, g);
  if (!fs.existsSync(gdir)) continue;
  for (const pkg of fs.readdirSync(gdir)) {
    const pkgDir = path.join(gdir, pkg);
    if (fs.statSync(pkgDir).isDirectory()) files.push(...walk(path.join(pkgDir, 'src')).map(f => ({ file: f, pkgDir })));
  }
}

const importRe = /(?:\bimport\s+(?:type\s+)?[^'"]*?from\s*|\bexport\s+(?:type\s+)?[^'"]*?from\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;
const violations = [];

for (const { file, pkgDir } of files) {
  const text = fs.readFileSync(file, 'utf8');
  let m;
  while ((m = importRe.exec(text)) !== null) {
    const spec = m[1];
    if (/^@pig\/[^/]+\/(?:src|dist)(?:\/|$)/.test(spec)) {
      violations.push({ file: path.relative(root, file), rule: 'deep-package-import', spec });
      continue;
    }
    if (spec.startsWith('.')) {
      const resolved = path.resolve(path.dirname(file), spec);
      const relToPkg = path.relative(pkgDir, resolved);
      if (relToPkg.startsWith('..') || path.isAbsolute(relToPkg)) {
        violations.push({ file: path.relative(root, file), rule: 'cross-package-relative-import', spec });
      } else if (!/\.(js|mjs|cjs|json|css|html|png|svg|wasm)$/.test(spec)) {
        violations.push({ file: path.relative(root, file), rule: 'missing-relative-extension', spec });
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`[lint-imports] ADR-0044 boundary violations: ${violations.length}`);
  for (const v of violations.slice(0, 40)) console.error(`  ${v.file}: ${v.rule} -> ${v.spec}`);
  process.exit(1);
}
console.log(`[lint-imports] OK (${files.length} source files checked, 0 ADR-0044 boundary violations)`);
process.exit(0);

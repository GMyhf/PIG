import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd();
const pkgDirs = [];
const allNames = new Set();
for (const grp of ['packages', 'adapters', 'units', 'apps']) {
  const d = path.join(root, grp);
  if (!fs.existsSync(d)) continue;
  for (const sub of fs.readdirSync(d)) {
    const pj = path.join(d, sub, 'package.json');
    if (fs.existsSync(pj)) {
      const data = JSON.parse(fs.readFileSync(pj, 'utf8'));
      pkgDirs.push([path.join(grp, sub), data]);
      allNames.add(data.name);
    }
  }
}
for (const [dir, data] of pkgDirs) {
  const imports = new Set();
  const scan = (p) => {
    if (!fs.existsSync(p)) return;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, e.name);
      if (e.isDirectory()) scan(full);
      else if (e.name.endsWith('.ts')) {
        const txt = fs.readFileSync(full, 'utf8');
        const re = /(?:from|import)\s*\(?\s*['"](@pig\/[a-z0-9-]+|zod|pino)['"]/g;
        let m; while ((m = re.exec(txt))) imports.add(m[1]);
      }
    }
  };
  scan(path.join(dir, 'src'));
  const deps = data.dependencies || (data.dependencies = {});
  for (const imp of imports) {
    if (allNames.has(imp) && imp !== data.name && !deps[imp]) deps[imp] = 'workspace:*';
    else if (imp === 'zod' && !deps[imp]) deps[imp] = '4.6.7';
    else if (imp === 'pino' && !deps[imp]) deps[imp] = '10.4.0';
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(data, null, 2) + '\n');
}
console.log('synced workspace dependencies for', pkgDirs.length, 'packages');

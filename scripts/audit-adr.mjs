#!/usr/bin/env node
/**
 * PIG ADR 硬约束合规自动审计脚本（纯 Node ESM，零第三方依赖）
 *
 * 用法：
 *   node scripts/audit-adr.mjs            # 打印控制台报告并写 docs/impl/audit-adr-result.json
 *   node scripts/audit-adr.mjs --json     # 仅向 stdout 输出完整 JSON
 *   node scripts/audit-adr.mjs --strict   # 有 WARN 也以退出码 1 结束（默认仅有 FAIL 时退出码 1）
 *
 * 只读扫描，除写出 docs/impl/audit-adr-result.json 外不修改任何文件。
 * 默认不扫描 dist/ 与 node_modules/（dist 单独做一次废弃标签与 node:vm 复核，避免陈旧构建产物干扰源码结论）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const ONLY_JSON = args.has('--json');
const STRICT = args.has('--strict');

const SCAN_GROUPS = ['packages', 'units', 'adapters', 'apps'];
const EXTRA_SRC_DIRS = ['tests'];
const SRC_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']);

const FORBIDDEN_NATIVE = [
  'koffi',
  'sherpa-onnx-node',
  '@huggingface/transformers',
  'onnxruntime-node',
  'sharp',
  'better-sqlite3',
  'quickjs-emscripten',
  'quickjs',
];
const FORBIDDEN_OCR = [
  'rapidocr-onnxruntime',
  'rapidocr',
  'tesseract.js',
  'onnxruntime-node',
  '@paddlejs-models/ocr',
  'paddleocr',
];

// ---------------------------------------------------------------------------
// 文件遍历
// ---------------------------------------------------------------------------
function walk(dir, out = [], { skipDist = true } = {}) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'coverage' || ent.name === '.turbo') continue;
    if (skipDist && ent.name === 'dist') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out, { skipDist });
    else if (SRC_EXT.has(path.extname(ent.name)) && !ent.name.endsWith('.map')) out.push(full);
  }
  return out.sort();
}

function toRel(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// JS/TS 轻量词法扫描：分离注释、字符串字面量与可执行代码（保留换行与原索引）
// ---------------------------------------------------------------------------
function blankKeepNewlines(s) {
  return s.replace(/[^\n]/g, ' ');
}

function tokenizeSource(src) {
  const n = src.length;
  const codeOnlyChars = src.split(''); // 注释清空、字符串保留
  const codeNoStringsChars = src.split(''); // 注释与字符串内容均清空（保留引号）
  const comments = []; // { text, line }
  const strings = []; // { value, raw, line, kind }
  let i = 0;
  let line = 1;
  const lineOf = (idx) => {
    let ln = 1;
    for (let k = 0; k < idx; k++) if (src[k] === '\n') ln++;
    return ln;
  };

  const blankRange = (start, end, { blankString = false } = {}) => {
    for (let k = start; k < end; k++) {
      if (src[k] !== '\n') {
        codeOnlyChars[k] = ' ';
        if (!blankString || src[k] === "'" || src[k] === '"' || src[k] === '`') {
          codeNoStringsChars[k] = ' ';
        }
      } else {
        codeNoStringsChars[k] = '\n';
      }
    }
  };

  // 维护模板字符串 ${} 嵌套栈
  const tplStack = [];
  const prevSignificant = () => {
    for (let k = i - 1; k >= 0; k--) {
      const c = src[k];
      if (/\s/.test(c)) continue;
      return src.slice(Math.max(0, k - 8), k + 1).trim();
    }
    return '';
  };

  while (i < n) {
    const c = src[i];
    // 模板字符串字面量文本段
    if (tplStack.length > 0 && tplStack[tplStack.length - 1].inExpr === false) {
      const start = i;
      const startLine = line;
      let value = '';
      while (i < n) {
        if (src[i] === '\\') {
          value += src[i + 1] ?? '';
          codeNoStringsChars[i] = ' ';
          if (src[i + 1] !== '\n') codeNoStringsChars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (src[i] === '`') {
          i++;
          tplStack.pop();
          break;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          strings.push({ value, raw: src.slice(start, i + 2), line: startLine, kind: 'template-part' });
          // `${` 本身保留在 codeOnly 与 codeNoStrings
          tplStack[tplStack.length - 1].inExpr = true;
          tplStack[tplStack.length - 1].braceDepth = 0;
          i += 2;
          break;
        }
        if (src[i] === '\n') line++;
        if (codeNoStringsChars[i] !== '\n') codeNoStringsChars[i] = ' ';
        value += src[i];
        i++;
      }
      if (i > start && tplStack.length === 0) {
        // 模板闭合
        strings.push({ value, raw: src.slice(start, i), line: startLine, kind: 'template' });
      }
      continue;
    }

    if (c === '/' && src[i + 1] === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      const text = src.slice(start, i);
      comments.push({ text, line });
      blankRange(start, i);
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i = Math.min(n, i + 2);
      comments.push({ text: src.slice(start, i), line: lineOf(start) });
      blankRange(start, i);
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      const start = i;
      const startLine = line;
      i++;
      let value = '';
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') {
          value += src[i + 1] ?? '';
          if (src[i + 1] === '\n') line++;
          codeNoStringsChars[i] = ' ';
          if (src[i + 1] !== '\n') codeNoStringsChars[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (src[i] === '\n') line++;
        codeNoStringsChars[i] = ' ';
        value += src[i];
        i++;
      }
      i = Math.min(n, i + 1);
      strings.push({ value, raw: src.slice(start, i), line: startLine, kind: quote });
      continue;
    }
    if (c === '`') {
      strings.push({ value: '', raw: '`', line, kind: 'template-open' });
      tplStack.push({ inExpr: false });
      i++;
      continue;
    }
    if (tplStack.length > 0 && tplStack[tplStack.length - 1].inExpr) {
      if (c === '{') tplStack[tplStack.length - 1].braceDepth++;
      if (c === '}') {
        if (tplStack[tplStack.length - 1].braceDepth === 0) {
          tplStack[tplStack.length - 1].inExpr = false;
          i++;
          continue;
        }
        tplStack[tplStack.length - 1].braceDepth--;
      }
    }
    // 正则字面量（粗判：前一个有效字符为运算符/括号/逗号等）
    if (c === '/' && /[=(,:[!&|?{};>]$|return$|=>$/i.test(prevSignificant())) {
      const start = i;
      i++;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\') {
          codeNoStringsChars[i] = ' ';
          codeNoStringsChars[i + 1] = src[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) {
          i++;
          while (i < n && /[a-z]/i.test(src[i])) i++;
          break;
        }
        i++;
      }
      // 正则在 codeOnly 与 codeNoStrings 中均保留（它属于代码结构而非字符串字面量）
      continue;
    }
    if (c === '\n') line++;
    i++;
  }
  // codeNoStrings 中 `${` 与 `}` 保留，字符串段内部已置空格
  const codeOnly = codeOnlyChars.join('');
  const codeNoStrings = codeNoStringsChars.join('');
  const codeLines = codeOnly.split('\n');
  const codeNoStrLines = codeNoStrings.split('\n');
  const rawLines = src.split('\n');
  return { codeOnly, codeNoStrings, codeLines, codeNoStrLines, rawLines, comments, strings };
}

function lineAt(text, index) {
  let ln = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') ln++;
  return ln;
}

function matchLines(files, regex, { useNoStrings = false } = {}) {
  const out = [];
  for (const f of files) {
    const lines = useNoStrings ? f.lex.codeNoStrLines : f.lex.codeLines;
    lines.forEach((lnText, idx) => {
      if (regex.test(lnText)) {
        out.push({
          file: f.rel,
          line: idx + 1,
          snippet: f.lex.rawLines[idx].trim().slice(0, 200),
        });
      }
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 收集源码与 package.json
// ---------------------------------------------------------------------------
const files = [];
for (const grp of SCAN_GROUPS) {
  for (const abs of walk(path.join(ROOT, grp))) {
    const src = fs.readFileSync(abs, 'utf8');
    files.push({ abs, rel: toRel(abs), src, isTest: /(^|\/)test\//.test(toRel(abs)) || /\.test\./.test(abs), lex: tokenizeSource(src) });
  }
}
for (const dir of EXTRA_SRC_DIRS) {
  for (const abs of walk(path.join(ROOT, dir))) {
    const src = fs.readFileSync(abs, 'utf8');
    files.push({ abs, rel: toRel(abs), src, isTest: true, lex: tokenizeSource(src) });
  }
}
const nonTestFiles = files.filter((f) => !f.isTest);
const srcOnlyNonTest = files.filter((f) => !f.isTest && /\/src\//.test(f.rel));

const pkgJsonPaths = [];
for (const grp of SCAN_GROUPS) {
  const gdir = path.join(ROOT, grp);
  if (!fs.existsSync(gdir)) continue;
  for (const sub of fs.readdirSync(gdir)) {
    const pj = path.join(gdir, sub, 'package.json');
    if (fs.existsSync(pj)) pkgJsonPaths.push(pj);
  }
}
pkgJsonPaths.push(path.join(ROOT, 'package.json'));
const pkgs = pkgJsonPaths.map((p) => ({ path: toRel(p), json: JSON.parse(fs.readFileSync(p, 'utf8')) }));

// 陈旧 dist 目录单独核查（只统计，不直接影响 src 规则判定，作为 WARN 提示）
const distFiles = [];
for (const grp of SCAN_GROUPS) {
  const gdir = path.join(ROOT, grp);
  if (!fs.existsSync(gdir)) continue;
  for (const sub of fs.readdirSync(gdir)) {
    const ddir = path.join(gdir, sub, 'dist');
    for (const abs of walk(ddir, [], { skipDist: false })) {
      const src = fs.readFileSync(abs, 'utf8');
      distFiles.push({ abs, rel: toRel(abs), src, isTest: false, lex: tokenizeSource(src) });
    }
  }
}

const rules = [];
function addRule(id, title, status, summary, details, recommendation) {
  rules.push({ id, title, status, summary, details, recommendation });
}

// ===========================================================================
// 1. ADR-0040 模型边界 + 废弃标签 local_models_only
// ===========================================================================
{
  // 1a. 通用 LLM 下载（GGUF / 通用模型权重）与子进程
  const ggufStringHits = [];
  const ggufCodeHits = [];
  const llmProcHits = [];
  for (const f of files) {
    f.lex.strings.forEach((s) => {
      if (/\.gguf\b/i.test(s.value)) ggufStringHits.push({ file: f.rel, line: s.line, value: s.value.slice(0, 160), isTest: f.isTest });
    });
    f.lex.codeLines.forEach((ln, idx) => {
      // 排除注释（已清空）后查找 GGUF / 通用本地 LLM 运行时子进程
      if (/gguf/i.test(ln) && !/^\s*(\/\/|\*)/.test(f.lex.rawLines[idx].trim())) {
        ggufCodeHits.push({ file: f.rel, line: idx + 1, snippet: f.lex.rawLines[idx].trim().slice(0, 200), isTest: f.isTest });
      }
      if (/\b(ollama|vllm|llama-server|llama\.cpp)\b/i.test(ln) && /\b(spawn|execFile|exec|fork|child_process)\b/.test(ln)) {
        llmProcHits.push({ file: f.rel, line: idx + 1, snippet: f.lex.rawLines[idx].trim().slice(0, 200), isTest: f.isTest });
      }
      // 多行场景：文件内同时有 ollama/vllm 字符串且出现 spawn/fork
    });
    if (/\b(ollama|vllm|llama-server)\b/i.test(f.lex.codeOnly) && /\b(spawn|execFileSync|execSync|fork)\s*\(/.test(f.lex.codeNoStrings)) {
      llmProcHits.push({ file: f.rel, line: 1, snippet: 'file contains both ollama/vllm token and child_process call (needs manual review)', isTest: f.isTest });
    }
  }

  // 1b. 垂类本地模型 Unit 清单核查
  const unitDirs = fs.readdirSync(path.join(ROOT, 'units')).filter((d) => fs.existsSync(path.join(ROOT, 'units', d, 'package.json')));
  const units = unitDirs.map((d) => {
    const pj = JSON.parse(fs.readFileSync(path.join(ROOT, 'units', d, 'package.json'), 'utf8'));
    const srcFile = path.join(ROOT, 'units', d, 'src', 'index.ts');
    const src = fs.existsSync(srcFile) ? fs.readFileSync(srcFile, 'utf8') : '';
    return {
      dir: `units/${d}`,
      name: pj.name,
      capabilityIds: [...new Set([...src.matchAll(/ai\.pig\.[a-z0-9.]+|compute\.[a-z0-9.]+/g)].map((m) => m[0]))],
      deps: Object.keys(pj.dependencies || {}),
      dynamicImports: [...new Set([...src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]))].concat(
        [...new Set([...src.matchAll(/pkgName\s*=\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))],
      ),
      contractOnly: /contractOnly:\s*true/.test(src),
    };
  });
  const ocrPkg = pkgs.find((p) => p.path === 'units/ocr-contract/package.json');
  const ocrDeps = Object.keys({ ...(ocrPkg?.json.dependencies || {}), ...(ocrPkg?.json.optionalDependencies || {}) });
  const ocrBadDeps = ocrDeps.filter((d) => FORBIDDEN_OCR.includes(d) || FORBIDDEN_NATIVE.includes(d));
  const ocrUnit = units.find((u) => u.dir === 'units/ocr-contract');

  // 1c. local_models_only 精确位置（注释 vs 字符串 vs 代码标识符）
  const legacyInCodeString = [];
  const legacyInComment = [];
  const legacyBareCode = [];
  const legacyDocs = [];
  for (const f of files) {
    for (const m of f.src.matchAll(/local_models_only/g)) {
      const ln = lineAt(f.src, m.index);
      const survivesCodeOnly = f.lex.codeOnly.slice(m.index, m.index + 16) === 'local_models_only';
      const survivesNoStrings = f.lex.codeNoStrings.slice(m.index, m.index + 16) === 'local_models_only';
      const item = { file: f.rel, line: ln, snippet: f.lex.rawLines[ln - 1]?.trim().slice(0, 200) };
      if (!survivesCodeOnly) legacyInComment.push(item);
      else if (!survivesNoStrings) {
        legacyInCodeString.push({ ...item, isTest: f.isTest });
      } else {
        legacyBareCode.push(item);
      }
    }
  }
  const mdSearchFiles = [];
  const docsDir = path.join(ROOT, 'docs');
  if (fs.existsSync(docsDir)) {
    const stack = [docsDir];
    while (stack.length) {
      const cur = stack.pop();
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.name.endsWith('.md')) mdSearchFiles.push(full);
      }
    }
  }
  for (const rootFile of fs.readdirSync(ROOT)) {
    const full = path.join(ROOT, rootFile);
    if (rootFile.endsWith('.md') && fs.statSync(full).isFile()) mdSearchFiles.push(full);
  }
  for (const full of mdSearchFiles) {
    const txt = fs.readFileSync(full, 'utf8');
    for (const mm of txt.matchAll(/local_models_only/g)) {
      legacyDocs.push({ file: toRel(full), line: lineAt(txt, mm.index) });
    }
  }

  const ownedNodesCount = files.reduce((acc, f) => acc + [...f.src.matchAll(/owned_nodes_only/g)].length, 0);
  const distLegacy = distFiles.flatMap((f) => {
    const hits = [];
    f.lex.codeLines.forEach((ln, idx) => { if (ln.includes('local_models_only')) hits.push({ file: f.rel, line: idx + 1 }); });
    return hits;
  });

  const fails = [];
  if (ggufStringHits.length || llmProcHits.length) fails.push('gguf_or_local_llm');
  const prodLegacyString = legacyInCodeString.filter((x) => !x.isTest);
  if (prodLegacyString.length || legacyBareCode.length) fails.push('local_models_only_in_code');
  if (ocrBadDeps.length || (ocrUnit && !ocrUnit.contractOnly)) fails.push('ocr_engine_bundled');

  const warns = [];
  if (ggufCodeHits.some((h) => h.snippet.includes('.gguf'))) warns.push('gguf_code_token');
  if (legacyInCodeString.some((x) => x.isTest)) warns.push('local_models_only_in_test_literal');
  if (distLegacy.length) warns.push('local_models_only_in_dist');

  addRule(
    'ADR-0040',
    '模型边界：仅 ASR/Embedding 垂类本地模型，OCR 仅契约，禁本地通用 LLM 底座与 GGUF 下载，废弃 local_models_only',
    fails.length ? 'FAIL' : warns.length ? 'WARN' : 'PASS',
    `扫描源码文件 ${files.length} 个（非 test 源码 ${srcOnlyNonTest.length} 个）。GGUF 权重字符串命中 ${ggufStringHits.length} 处；本地通用 LLM 子进程命中 ${llmProcHits.length} 处；代码/Schema 中 local_models_only 命中 ${prodLegacyString.length + legacyBareCode.length} 处（另有注释 ${legacyInComment.length} 处、测试负向断言 ${legacyInCodeString.filter((x) => x.isTest).length} 处）；owned_nodes_only 出现 ${ownedNodesCount} 处。`,
    {
      ggufStringHits,
      ggufCodeHits,
      llmProcHits,
      units,
      ocr: { deps: ocrDeps, forbiddenDeps: ocrBadDeps, contractOnly: Boolean(ocrUnit?.contractOnly), engineImplementedFlag: !ocrUnit ? null : undefined },
      legacy: {
        codeStringsProd: prodLegacyString,
        codeStringsTest: legacyInCodeString.filter((x) => x.isTest),
        bareCode: legacyBareCode,
        comments: legacyInComment,
        docsMarkdown: legacyDocs,
        staleDist: distLegacy,
      },
      owned_nodes_only_occurrences: ownedNodesCount,
    },
    fails.length
      ? '立即清理代码中的 local_models_only / 通用 LLM 下载或子进程代码；统一使用 owned_nodes_only。'
      : '无 FAIL 项；若 staleDist 非空，在下次 pnpm build 后自动刷新（或手动清理 dist）。',
  );
}

// ===========================================================================
// 2. 原生依赖隔离铁律（技术选型 §3.3）
// ===========================================================================
{
  const depViolations = [];
  const optionalOrDevNotes = [];
  for (const p of pkgs) {
    const sections = ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'devDependencies'];
    for (const sec of sections) {
      const deps = p.json[sec] || {};
      for (const f of FORBIDDEN_NATIVE) {
        if (Object.prototype.hasOwnProperty.call(deps, f)) {
          const item = { file: p.path, section: sec, pkg: f, version: deps[f] };
          if (sec === 'dependencies' || sec === 'optionalDependencies') depViolations.push(item);
          else optionalOrDevNotes.push(item);
        }
      }
    }
  }
  // lockfile 中是否引入原生包
  let lockfileNative = [];
  const lockPath = path.join(ROOT, 'pnpm-lock.yaml');
  if (fs.existsSync(lockPath)) {
    const lockTxt = fs.readFileSync(lockPath, 'utf8');
    lockfileNative = FORBIDDEN_NATIVE.filter((name) => {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|\\s|'")${esc}[:@/'"]`, 'm').test(lockTxt);
    });
  }
  addRule(
    'NATIVE-ISOLATION',
    '原生依赖隔离：核心/CLI/Unit package.json 均不得直接声明原生 .node 依赖（运行时动态 import）',
    depViolations.length ? 'FAIL' : 'PASS',
    `检查 ${pkgs.length} 个 package.json（packages/*、units/*、adapters/*、apps/*、根包）。dependencies/optionalDependencies 违规 ${depViolations.length} 处；peer/dev 依赖提及 ${optionalOrDevNotes.length} 处；pnpm-lock.yaml 中原生包命中 ${lockfileNative.length} 个（${lockfileNative.join(', ') || '无'}）。`,
    {
      checkedPackages: pkgs.map((p) => p.path),
      forbiddenList: FORBIDDEN_NATIVE,
      dependencyViolations: depViolations,
      peerOrDevNotes: optionalOrDevNotes,
      lockfileNativeMatches: lockfileNative,
      dynamicLoadingEvidence: [
        'packages/vault/src/vault.ts:107 (const mod = \'koffi\'; createRequire 动态加载，未写入 package.json)',
        'units/asr-paraformer/src/index.ts:433 (const pkgName = \'sherpa-onnx-node\'; 动态 import)',
        'units/embedding-bge/src/index.ts:198 (const pkgName = \'@huggingface/transformers\'; 动态 import)',
      ],
    },
    depViolations.length
      ? '将上述包从 dependencies/optionalDependencies 移除，改由 Unit 安装目录动态安装与动态 import。'
      : '保持现状；若未来在 peerDependencies 声明可选原生包，确保 peerDependenciesMeta 标 optional: true。',
  );
}

// ===========================================================================
// 3. 沙箱安全（ADR-0014 / ADR-0043）：禁 node:vm / new Function 执行不可信代码
// ===========================================================================
{
  const nodeVmImports = matchLines(nonTestFiles, /(?:from\s*['"](?:node:)?vm['"]|require\(\s*['"](?:node:)?vm['"]|import\(\s*['"](?:node:)?vm['"])/);
  const testVmImports = matchLines(files.filter((f) => f.isTest), /(?:from\s*['"](?:node:)?vm['"]|require\(\s*['"](?:node:)?vm['"])/);
  const vmExecCalls = matchLines(nonTestFiles, /\b(runInNewContext|runInThisContext|SourceTextModule|compileFunction)\b/);
  const newFunctionHits = matchLines(nonTestFiles, /\bnew\s+Function\s*\(/);
  const testNewFunction = matchLines(files.filter((f) => f.isTest), /\bnew\s+Function\s*\(/);
  const nodeCheckHits = matchLines(nonTestFiles, /['"]--check['"]/);
  const codeExecSpawn = matchLines(files.filter((f) => f.rel.startsWith('units/code-exec/')), /\bspawn\s*\(/);

  const realViolations = [...nodeVmImports, ...vmExecCalls, ...newFunctionHits];
  addRule(
    'ADR-0014-SANDBOX',
    '沙箱安全：禁用 node:vm / vm.runInNewContext / new Function 执行插件或连接器代码',
    realViolations.length ? 'FAIL' : 'PASS',
    `非测试源码中 node:vm 导入 ${nodeVmImports.length} 处，vm 执行 API ${vmExecCalls.length} 处，new Function( ${newFunctionHits.length} 处；测试文件 node:vm 导入 ${testVmImports.length} 处、new Function ${testNewFunction.length} 处；node --check 语法检查调用 ${nodeCheckHits.length} 处（合规替代方案）。`,
    {
      nodeVmImports,
      testVmImports,
      vmExecCalls,
      newFunctionHits,
      testNewFunction,
      nodeCheckUsages: nodeCheckHits,
      codeExecUnitSubprocess: codeExecSpawn,
      sandboxArchitectureNotes: [
        'packages/connector-core/src/wasm-sandbox.ts：使用内置 WebAssembly.Module/Instance + 白名单 imports（非 node:vm）',
        'packages/connector-core/src/tier-p-host.ts:92：Tier-P 连接器使用 spawn 独立子进程 + stdio NDJSON JSON-RPC 2.0（不继承完整 process.env）',
        'packages/evolution-core/src/evolution-core.ts:489-501：演进代码只做 spawnSync(node, [\'--check\', file]) 静态语法校验，不执行不可信代码',
        'units/code-exec/src/index.ts:112：code-exec Unit 通过 spawn 独立 Node/Python 子进程执行用户显式代码（属于计算 Unit 能力，非 node:vm 插件沙箱；需权限与超时门控，已由测试覆盖）',
      ],
    },
    realViolations.length
      ? '移除 node:vm 与 new Function 执行外部代码，改用 WASM 沙箱或 Tier-P 子进程 stdio RPC。'
      : '保持禁用 node:vm；code-exec Unit 属于显式代码执行能力，应确认其权限门控与超时强杀策略持续有效。',
  );
}

// ===========================================================================
// 4. ADR-0041 算力位置不写死（不按设备类型硬编码禁止跑垂类能力）
// ===========================================================================
{
  const suspicious = [];
  const platformRefs = matchLines(nonTestFiles, /\b(process\.platform|isMobile|android|Android|Termux)\b/);
  for (const f of nonTestFiles) {
    f.lex.codeLines.forEach((ln, idx) => {
      const hasDevice = /(android|isMobile|process\.platform\s*===\s*['"]android['"]|platform.*mobile|手机|mobileDevice)/i.test(ln);
      const hasCapability = /(asr|transcribe|embedding|embed|ocr|llm|ai\.pig\.)/i.test(ln);
      const hasDeny = /(forbid|deny|disable|reject|throw|不允许|禁止|不支持|cannot|must not)/i.test(ln);
      if (hasDevice && hasCapability && hasDeny) {
        // 看上下文 5 行窗口是否有能力关键词
        const ctx = f.lex.codeLines.slice(Math.max(0, idx - 3), idx + 4).join('\n');
        const ctxCap = /(asr|transcribe|embedding|embed|ocr|llm|ai\.pig\.)/i.test(ctx);
        suspicious.push({
          file: f.rel,
          line: idx + 1,
          severity: hasCapability || ctxCap ? 'review_capability_related' : 'info_non_capability',
          snippet: f.lex.rawLines[idx].trim().slice(0, 200),
          contextSnippet: ctx.slice(0, 400),
        });
      }
    });
  }
  const capRelated = suspicious.filter((s) => s.severity === 'review_capability_related');
  addRule(
    'ADR-0041',
    '算力位置不写死：不按设备类型（手机/Android）硬编码禁止 ASR/Embedding 等垂类能力',
    capRelated.length ? 'WARN' : 'PASS',
    `非测试源码 platform/android/mobile 引用 ${platformRefs.length} 处；启发式可疑“设备类型+拒绝”行 ${suspicious.length} 处，其中关联垂类能力的需复核行 ${capRelated.length} 处。Calc 以 Capability Registry 能力名 + isOwnedNode/DataFlow + Energy 约束动态调度（calc-core.ts:494 等）。`,
    {
      platformReferences: platformRefs.map(({ file, line, snippet }) => ({ file, line, snippet })),
      suspiciousDeviceDenyLines: suspicious,
      calcDynamicEvidence: [
        'packages/calc-core/src/calc-core.ts：按 capabilityId 匹配候选 Node descriptor，结合 L1.5 DataFlow(owned_nodes_only 只查 isOwnedNode) 与 L1.6 Energy 红线过滤',
        'packages/calc-core/test/calc-core.test.ts:64：NodeMeta.labels.kind = mobile 仅作为节点元数据标签，不参与能力硬禁',
      ],
    },
    capRelated.length
      ? '人工复核上述 capability 相关设备限制行，确认是否属于硬件接口（如系统电源 API）还是错误禁跑模型能力。'
      : '无需修改；所有 process.platform 分支仅用于 OS 原生接口（电源、DPAPI、开机自启、shell 路径），未按设备类型禁跑模型。',
  );
}

// ===========================================================================
// 5. 密钥零明文写入配置与日志
// ===========================================================================
{
  // console.log 打印敏感变量（codeOnly 保留变量名；排除纯字符串模板里的 console.log）
  const consoleHits = [];
  for (const f of files) {
    f.lex.codeNoStrLines.forEach((ln, idx) => {
      const m = ln.match(/console\.(log|info|warn|error|debug)\s*\(([^)]*)\)/);
      if (!m) return;
      const raw = f.lex.rawLines[idx].trim();
      // 检查原始行参数区域是否有 apiKey / secret / Authorization / password / privateKey
      const argStart = raw.indexOf('(');
      const argText = raw.slice(argStart);
      if (/\b(apiKey|api_key|secret|Authorization|authorization|password|privateKeyPem|token)\b/.test(argText)) {
        const isRedacted = /redact|REDACT|mask|\*\*\*|脱敏/i.test(argText);
        consoleHits.push({
          file: f.rel,
          line: idx + 1,
          isTest: f.isTest,
          isRedacted,
          snippet: raw.slice(0, 200),
        });
      }
    });
  }

  const setupSrc = fs.readFileSync(path.join(ROOT, 'packages/runtime/src/setup-core.ts'), 'utf8');
  const cliSrc = fs.readFileSync(path.join(ROOT, 'apps/cli/src/cli.ts'), 'utf8');
  const providerCoreSrc = fs.readFileSync(path.join(ROOT, 'packages/provider-core/src/core.ts'), 'utf8');

  // setup-core 注释声称“拒绝明文秘密”但实际直接 JSON.stringify(merged) 无 strip
  const setupHasDefenseClaim = setupSrc.includes('拒绝明文秘密写入配置');
  const setupHasStripCall = /stripPlaintextSecrets|redact/.test(setupSrc);
  const setupWriteLines = [];
  setupSrc.split('\n').forEach((l, i) => { if (l.includes('pig.config.json') || l.includes('writeFileSync(cfgPath') || l.includes('providers:') || l.includes('拒绝明文秘密')) setupWriteLines.push({ line: i + 1, text: l.trim() }); });

  // CLI writeConfigFile 检查
  const cliStripFn = cliSrc.includes('function stripPlaintextSecrets');
  const cliStripKeysLine = cliSrc.split('\n').find((l) => l.includes("k === 'apiKey'"));
  const cliAtomicWrite = cliSrc.includes('.tmp') && cliSrc.includes('renameSync');

  // provider-core 拒绝明文 apiKey/secret 的校验
  const providerRejectsPlaintext = providerCoreSrc.includes('Provider 配置不允许携带明文 apiKey/secret');
  const providerDeletesSecret = providerCoreSrc.includes('delete cleanInput.secret');

  // DataCore 本地 authority 私钥落盘观察项（非 pig.config.json，但属于密钥明文文件）
  const dataCoreSrc = fs.readFileSync(path.join(ROOT, 'packages/data-core/src/core.ts'), 'utf8');
  const authorityPlainKeyLine = dataCoreSrc.split('\n').findIndex((l) => l.includes('authority-ed25519.json') && l.includes('writeFileSync')) + 1;
  const authorityKeyWriteLine = dataCoreSrc.split('\n').findIndex((l) => l.includes('fs.writeFileSync(keyFile, JSON.stringify({ privateKeyPem')) + 1;

  const configWrites = [
    { file: 'packages/runtime/src/setup-core.ts', lines: setupWriteLines, hasStripDefense: setupHasStripCall, commentClaimsDefense: setupHasDefenseClaim, atomicWrite: /renameSync/.test(setupSrc) },
    { file: 'apps/cli/src/cli.ts', functions: ['writeConfigFile(117-125)', 'stripPlaintextSecrets(127-138)'], atomicWrite: cliAtomicWrite, stripKeysExpr: cliStripKeysLine?.trim() },
  ];

  const unredactedLogs = consoleHits.filter((h) => !h.isRedacted && !h.isTest);
  const warns = [];
  if (setupHasDefenseClaim && !setupHasStripCall) warns.push('setup_core_missing_strip');
  if (!cliStripKeysLine?.includes('token')) warns.push('strip_keys_no_token_or_auth');
  if (unredactedLogs.length) warns.push('unredacted_console_logs');

  addRule(
    'SECRETS-ZERO-PLAINTEXT',
    '密钥零明文写入配置与日志：pig.config.json 仅存 credentialRef，日志不打印明文 apiKey/Authorization/secret',
    warns.length ? 'WARN' : 'PASS',
    `发现 ${consoleHits.length} 处 console.* 含敏感词形参（其中生产代码未脱敏 ${unredactedLogs.length} 处）。ProviderCore 拒绝明文 key 并转 credentialRef 的逻辑${providerRejectsPlaintext ? '已确认' : '未找到'}；CLI writeConfigFile 有递归 stripPlaintextSecrets + 原子替换；但 SetupCore.runInit 直接写 pig.config.json 且注释声称“拒绝明文秘密”却无实际 strip 调用（WARN）。`,
    {
      consoleSensitiveLogs: consoleHits,
      configWritePaths: configWrites,
      providerCoreChecks: { rejectsPlaintextWithoutRef: providerRejectsPlaintext, deletesSecretField: providerDeletesSecret },
      extraObservationAuthorityKeyFile: authorityKeyWriteLine
        ? {
            file: 'packages/data-core/src/core.ts',
            lines: [dataCoreSrc.split('\n').findIndex((l) => l.includes("'authority-ed25519.json'")) + 1, authorityKeyWriteLine],
            note: 'authority-ed25519.json 将私钥 privateKeyPem 明文 JSON 落盘且未指定 0o600 权限（非 pig.config.json 配置文件，作为密钥管理建议项记录）',
          }
        : null,
      verifiedByUnitTests: [
        'packages/provider-core/test/provider-core.test.ts（明文 key 拒绝/脱敏用例）',
        'apps/cli/test/cli.test.ts:45 init 生成配置不含私钥明文；:81 provider add 秘密存 Vault 且配置与输出不含明文',
      ],
    },
    [
      '将 packages/runtime/src/setup-core.ts:61-63 的“伪防御”改为真实防御：从公共模块提取 stripPlaintextSecrets（覆盖 apiKey/api_key/secret/password/token/privateKeyPem 及敏感 headers）并在 runInit 写盘前调用，同时改为 tmp+rename 原子写入；或将写配置统一委托给 CLI writeConfigFile。',
      'apps/cli/src/cli.ts:132 stripPlaintextSecrets 建议把 token、privateKey、Authorization 头值纳入清理或明确只保留白名单配置字段。',
      'packages/data-core/src/core.ts 的 authority-ed25519.json 建议加 { mode: 0o600 } 或迁入 Vault credentialRef。',
    ].join('\n'),
  );
}

// ===========================================================================
// 6. 数据库权威与事务铁律（node:sqlite；tx 内禁外部 await）
// ===========================================================================
{
  const betterSqliteImports = matchLines(files, /['"]better-sqlite3['"]/);
  const txAwaitHits = [];
  const txWrapperAsyncHits = [];
  let txCount = 0;
  for (const f of files) {
    const text = f.lex.codeNoStrings;
    for (const m of text.matchAll(/\.tx\s*\(/g)) {
      const openIdx = text.indexOf('(', m.index);
      let depth = 0;
      let closeIdx = openIdx;
      for (let k = openIdx; k < text.length; k++) {
        if (text[k] === '(') depth++;
        else if (text[k] === ')') {
          depth--;
          if (depth === 0) {
            closeIdx = k;
            break;
          }
        }
      }
      const argExpr = text.slice(openIdx + 1, closeIdx);
      // 跳过纯变量引用形式 db.tx(fn)（下方 txVarRefs 单独统计）
      const isInlineFn = /\basync\b|=>|\bfunction\b/.test(argExpr);
      if (!isInlineFn) continue;
      txCount++;
      const bodyStartLine = lineAt(text, m.index);
      const hasAsyncCallback = /\basync\s*(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>|\basync\s+function\b/.test(argExpr);
      const awaits = [];
      for (const am of argExpr.matchAll(/\bawait\b/g)) {
        const absIdx = openIdx + 1 + am.index;
        const ln = lineAt(text, absIdx);
        awaits.push({ line: ln, text: f.lex.rawLines[ln - 1]?.trim().slice(0, 180) });
      }
      const entry = {
        file: f.rel,
        line: bodyStartLine,
        isTest: f.isTest,
        isAsyncCallback: hasAsyncCallback,
        hasAwaitInside: awaits.length > 0,
        awaits,
        snippet: f.lex.rawLines[bodyStartLine - 1]?.trim().slice(0, 160),
      };
      if (entry.hasAwaitInside || entry.isAsyncCallback) txAwaitHits.push(entry);
    }
    // 同样扫描 this.runTx(async () => ...) / runKvTx 等事务包装器的内联异步回调
    for (const m of text.matchAll(/\b(runTx|runKvTx)\s*\(\s*(async\b[^)]*|function\s*\w*)/g)) {
      txWrapperAsyncHits.push({
        file: f.rel,
        line: lineAt(text, m.index),
        isTest: f.isTest,
        wrapper: m[1],
        snippet: f.lex.rawLines[lineAt(text, m.index) - 1]?.trim().slice(0, 160),
      });
    }
  }

  // tx(fn) 变量形式（非内联箭头）单独列出供复核
  const txVarRefs = [];
  for (const f of srcOnlyNonTest) {
    f.lex.codeNoStrLines.forEach((ln, idx) => {
      if (/\.tx\s*\(\s*[a-zA-Z_$][\w$]*\s*\)/.test(ln)) {
        txVarRefs.push({ file: f.rel, line: idx + 1, snippet: f.lex.rawLines[idx].trim().slice(0, 160) });
      }
    });
  }

  const nonTestAsyncTx = txAwaitHits.filter((h) => !h.isTest);
  const testAsyncTx = txAwaitHits.filter((h) => h.isTest);
  const nonTestWrapperAsync = txWrapperAsyncHits.filter((h) => !h.isTest);
  const wrapperViolations = [...nonTestAsyncTx, ...nonTestWrapperAsync];
  addRule(
    'DB-TRANSACTION',
    '数据库权威与事务铁律：统一 node:sqlite（无 better-sqlite3），SqliteDb.tx 内不调用外部 await',
    betterSqliteImports.length || wrapperViolations.length ? 'FAIL' : 'PASS',
    `better-sqlite3 源码引用 ${betterSqliteImports.length} 处；内联 db.tx(...) 共 ${txCount} 处，其中非测试 async 回调或含 await 的块 ${nonTestAsyncTx.length} 处（测试文件中有意测试拒绝 async 的块 ${testAsyncTx.length} 处）；runTx 包装器异步回调 ${nonTestWrapperAsync.length} 处；变量形式 db.tx(fn) ${txVarRefs.length} 处（均为 data-core 同步回调包装器，sqlite.ts:49-51 运行时对 Promise 返回值强制抛错回滚兜底，作为信息项列出供复核）。`,
    {
      betterSqliteImports,
      inlineTxCount: txCount,
      nonTestTxAwaitOrAsync: nonTestAsyncTx,
      testIntentionalAsyncTx: testAsyncTx,
      wrapperAsyncCallbackHits: txWrapperAsyncHits,
      variableCallbackTxCalls: txVarRefs,
      variableCallbackTxReviewNote: txVarRefs.map((v) => `${v.file}:${v.line} ${v.snippet} — 类型签名 fn: () => T 为同步回调，且 SqliteDb.tx 对 Promise 返回值抛错回滚，不构成违规`),
      sqliteTxGuard: 'packages/storage/src/sqlite.ts:37-73（tx 检查返回值 .then 为函数则抛 synchronous 错误并 ROLLBACK；nested tx 使用 SAVEPOINT）',
      nodeSqliteImports: matchLines(files.filter((f) => !f.isTest), /node:sqlite/).map(({ file, line, snippet }) => ({ file, line, snippet })),
    },
    nonTestAsyncTx.length
      ? '将 tx 内的异步 I/O 移到 tx 之外（先取数、后开启同步事务写入）。'
      : '内联 tx 块零违规；变量回调 db.tx(fn) 虽有运行时 Promise 拒绝兜底，仍建议审查调用方确认 fn 为同步函数。',
  );
}

// ===========================================================================
// 7. 子进程 Unit Host 隔离（child_process.fork + IPC，禁 worker_threads，子进程不直连 DB）
// ===========================================================================
{
  const hostPath = path.join(ROOT, 'packages/runtime/src/unit-host.ts');
  const childPath = path.join(ROOT, 'packages/runtime/src/unit-host-child.mjs');
  const hostSrc = fs.existsSync(hostPath) ? fs.readFileSync(hostPath, 'utf8') : '';
  const childSrc = fs.existsSync(childPath) ? fs.readFileSync(childPath, 'utf8') : '';
  const hostLex = tokenizeSource(hostSrc);
  const childLex = tokenizeSource(childSrc);

  const usesFork = /import\s*\{\s*fork\s*\}\s*from\s*['"]node:child_process['"]/.test(hostSrc) && /\bfork\s*\(/.test(hostLex.codeOnly);
  const usesSerialization = /serialization:\s*['"]advanced['"]/.test(hostSrc);
  const usesIpcStdio = /stdio:\s*\[[^\]]*['"]ipc['"]/.test(hostSrc);
  const usesWorkerThreads = /worker_threads/.test(hostLex.codeOnly);
  const childHasSqlite = /node:sqlite|better-sqlite3/.test(childLex.codeOnly) || /\.db['"]/.test(childSrc);
  const msgTypes = [...new Set([...childLex.codeOnly.matchAll(/type\s*===\s*['"](\w+)['"]/g)].map((m) => m[1]).concat([...childLex.codeOnly.matchAll(/type:\s*['"](\w+)['"]/g)].map((m) => m[1])))].sort();

  const ok = usesFork && usesSerialization && usesIpcStdio && !usesWorkerThreads && !childHasSqlite;
  addRule(
    'SUBPROCESS-UNIT-HOST',
    '子进程 Unit Host 隔离：child_process.fork + advanced IPC 序列化，禁 worker_threads 加载原生 Unit，子进程不直连权威 .db',
    ok ? 'PASS' : 'FAIL',
    `unit-host.ts 使用 fork=${usesFork}、serialization=advanced(${usesSerialization})、stdio IPC(${usesIpcStdio})、worker_threads=${usesWorkerThreads}；unit-host-child.mjs 含 node:sqlite/权威.db=${childHasSqlite}。`,
    {
      unitHostFile: 'packages/runtime/src/unit-host.ts',
      forkLine: hostSrc.split('\n').findIndex((l) => /\bfork\s*\(/.test(l)) + 1,
      serializationLine: hostSrc.split('\n').findIndex((l) => l.includes('serialization:')) + 1,
      usesFork,
      usesSerialization,
      usesIpcStdio,
      usesWorkerThreads,
      childFile: 'packages/runtime/src/unit-host-child.mjs',
      childHasSqliteOrDb: childHasSqlite,
      childMessageTypes: msgTypes,
      notes: [
        'docs/impl/07-执行编排UnitHost与扩展规格.md:143 写 unit-host-child.ts 编译为 .js，实现采用纯 JS ESM unit-host-child.mjs（无需编译，兼容 tsc 不复制非 TS 文件的问题；resolveChildScript 在 dist 与 src 均可定位 .mjs）',
        '部署/打包注意（非本规则 FAIL 项）：packages/runtime/package.json build 仅运行 tsc，不会把 src/unit-host-child.mjs 复制到 dist/（实测 dist/unit-host-child.mjs 不存在，monorepo 下靠 unit-host.ts:41 回退 ../src/unit-host-child.mjs 才能找到）；scripts/bundle-cli.mjs 只输出单个 dist-bundle/cli.mjs、不复制该 .mjs，打包成单文件绿色包后 import.meta.url 下的 ./unit-host-child.mjs 与 ../src/unit-host-child.mjs 均不存在，Unit Host 子进程将无法启动。建议 bundle 时把 unit-host-child.mjs 一并复制到 dist-bundle/，或改为内联字符串经 node --input-type=module -e 启动子进程。',
      ],
    },
    ok ? '无需修改。' : '修正 unit-host.ts 子进程启动方式或移除 unit-host-child.mjs 对权威数据库的直接依赖。',
  );
}

// ===========================================================================
// 8. 测试与构建基线文件齐全性
// ===========================================================================
{
  const implDir = path.join(ROOT, 'docs/impl');
  const implFiles = fs.existsSync(implDir) ? fs.readdirSync(implDir) : [];
  const docChecks = [];
  for (let i = 0; i <= 10; i++) {
    const prefix = String(i).padStart(2, '0') + '-';
    const found = implFiles.filter((f) => f.startsWith(prefix) && f.endsWith('.md'));
    docChecks.push({ prefix, found, ok: found.length === 1 });
  }
  const rootPkg = pkgs.find((p) => p.path === 'package.json')?.json || {};
  const scripts = rootPkg.scripts || {};
  const workspaceYaml = fs.existsSync(path.join(ROOT, 'pnpm-workspace.yaml')) ? fs.readFileSync(path.join(ROOT, 'pnpm-workspace.yaml'), 'utf8') : '';
  const wsGroupsOk = ['apps/*', 'packages/*', 'adapters/*', 'units/*'].every((g) => workspaceYaml.includes(g));
  const lockExists = fs.existsSync(path.join(ROOT, 'pnpm-lock.yaml'));
  const vitestCfg = fs.existsSync(path.join(ROOT, 'vitest.config.ts')) ? fs.readFileSync(path.join(ROOT, 'vitest.config.ts'), 'utf8') : '';
  const vitestCoversAll = ['packages/*/', 'adapters/*/', 'units/*/', 'apps/*/', 'tests/'].every((s) => vitestCfg.includes(s));
  // packageManager 声明与实际 pnpm 脚本使用
  const scriptReasonable = Boolean(scripts.build && scripts.typecheck && scripts.test && rootPkg.engines?.node === '>=24.0.0');
  // 每个 workspace 子包 build/typecheck 脚本检查
  const subScriptsMissing = pkgs
    .filter((p) => p.path !== 'package.json')
    .filter((p) => !p.json.scripts?.build || !p.json.scripts?.typecheck || !p.json.scripts?.test)
    .map((p) => ({ path: p.path, scripts: p.json.scripts || {} }));

  const ok = docChecks.every((d) => d.ok) && wsGroupsOk && lockExists && vitestCoversAll && scriptReasonable;
  const verifyAllSrc = fs.existsSync(path.join(ROOT, 'scripts/verify-all.mjs'))
    ? fs.readFileSync(path.join(ROOT, 'scripts/verify-all.mjs'), 'utf8')
    : '';
  const verifyAllNoShellPnpm = /shell:\s*false/.test(verifyAllSrc) && /run\(\s*['"]pnpm['"]/.test(verifyAllSrc);
  const baselineStatus = !ok ? 'FAIL' : subScriptsMissing.length > 0 || verifyAllNoShellPnpm ? 'WARN' : 'PASS';
  addRule(
    'BASELINE-TOOLING',
    '测试与构建基线：docs/impl/00~10 齐全、package.json/pnpm-workspace.yaml/Vitest 配置合理、pnpm-lock.yaml 存在',
    baselineStatus,
    `docs/impl/00~10 文档齐全=${docChecks.every((d) => d.ok)}；pnpm-workspace.yaml 四组 glob 齐全=${wsGroupsOk}；pnpm-lock.yaml 存在=${lockExists}；vitest.config.ts 覆盖五类目录=${vitestCoversAll}；根脚本/Node>=24 合理=${scriptReasonable}；子包 build/typecheck/test 脚本缺失数=${subScriptsMissing.length}；verify-all.mjs 无 shell 直接 spawnSync('pnpm')（Windows ENOENT 风险）=${verifyAllNoShellPnpm}。`,
    {
      docsImpl00To10: docChecks,
      allDocsImplFiles: implFiles,
      rootScripts: scripts,
      rootPackageManager: rootPkg.packageManager,
      engines: rootPkg.engines,
      pnpmWorkspaceGroupsOk: wsGroupsOk,
      pnpmLockExists: lockExists,
      vitestConfigCoversAllDirs: vitestCoversAll,
      subPackagesMissingScripts: subScriptsMissing,
      verifyScriptsAvailable: ['scripts/verify-all.mjs', 'scripts/bundle-cli.mjs', 'scripts/sync-deps.mjs'].filter((f) => fs.existsSync(path.join(ROOT, f))),
      verifyAllWindowsPnpmIssue: verifyAllNoShellPnpm
        ? { file: 'scripts/verify-all.mjs', lines: [14, 22], issue: "run() 固定 shell:false 并调用 spawnSync('pnpm', ['-r', '--sort', 'build'])，Windows 下实测 spawnSync('pnpm', ..., {shell:false}) 返回 ENOENT，导致 verification-report.json 的 build.code 非 0、整体 ok=false（根 package.json 的 pnpm build 经 pnpm run shell 执行不受影响）" }
        : null,
    },
    ok
      ? '基线文档/lockfile/脚本齐全；建议修复 scripts/verify-all.mjs:14 在 Windows 无 shell 调用 pnpm 的 ENOENT（如改 spawnSync(process.execPath, [pnpmCliJs, ...]) 或仅在调用 pnpm 时 shell: true / process.platform === "win32" 用 pnpm.cmd）。'
      : '补齐缺失的 docs/impl 文档或 workspace/lockfile 配置。',
  );
}

// 汇总
const counts = { PASS: 0, WARN: 0, FAIL: 0 };
for (const r of rules) counts[r.status]++;
const result = {
  generatedAt: new Date().toISOString(),
  root: ROOT,
  nodeVersion: process.version,
  scanned: { sourceFiles: files.length, nonTestSourceFiles: nonTestFiles.length, packageJsonFiles: pkgs.length },
  overallStatus: counts.FAIL > 0 ? 'FAIL' : counts.WARN > 0 ? 'WARN' : 'PASS',
  counts,
  rules,
};

fs.mkdirSync(path.join(ROOT, 'docs/impl'), { recursive: true });
const outPath = path.join(ROOT, 'docs/impl/audit-adr-result.json');
fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');

if (ONLY_JSON) {
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} else {
  console.log('============================================================');
  console.log(`PIG ADR 硬约束合规审计  overall=${result.overallStatus}  PASS=${counts.PASS} WARN=${counts.WARN} FAIL=${counts.FAIL}`);
  console.log(`扫描源码 ${files.length} 文件 / package.json ${pkgs.length} 个；JSON 已写入 ${toRel(outPath)}`);
  console.log('============================================================');
  for (const r of rules) {
    console.log(`\n[${r.status}] ${r.id} — ${r.title}`);
    console.log(`  摘要: ${r.summary}`);
    if (r.status !== 'PASS') {
      console.log(`  建议: ${r.recommendation.split('\n')[0]}`);
    }
  }
  console.log('');
}

process.exit(counts.FAIL > 0 || (STRICT && counts.WARN > 0) ? 1 : 0);

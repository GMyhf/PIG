#!/usr/bin/env node
/**
 * PIG HarmonyOS HAP 构建辅助脚本（华为手机 + 华为平板 ArkTS 原生工程）
 *
 * 用法：
 *   node scripts/build-harmony-hap.mjs [--clean] [--release]
 *
 * 环境变量（均可选，绝不将密码写入仓库）：
 *   PIG_DEVECO_HOME              覆盖 DevEco Studio 安装根目录（默认 D:\Code\DevEco Studio）
 *   PIG_HARMONY_SIGNING_JSON     指向仓库外的本地签名配置 JSON 文件；注入后临时生效，构建结束恢复原 build-profile.json5
 *
 * 默认执行未签名 debug HAP 构建，产出 entry-default-unsigned.hap，并在验证 JSON 中记录 signed: false。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PROJECT_DIR = path.join(REPO_ROOT, 'platforms', 'harmonyos');
const LOG_DIR = path.join(PROJECT_DIR, 'build-logs');
const BUILD_PROFILE_PATH = path.join(PROJECT_DIR, 'build-profile.json5');
const REPORT_PATH = path.join(REPO_ROOT, 'docs', 'impl', 'harmony-build-verification.json');

const args = new Set(process.argv.slice(2));
const wantClean = args.has('--clean');
const buildMode = args.has('--release') ? 'release' : 'debug';
const devEcoHome = path.resolve(process.env.PIG_DEVECO_HOME || 'D:\\Code\\DevEco Studio');

const nodeExe = path.join(devEcoHome, 'tools', 'node', 'node.exe');
const nodeDir = path.join(devEcoHome, 'tools', 'node');
const hvigorWJs = path.join(devEcoHome, 'tools', 'hvigor', 'bin', 'hvigorw.js');
const javaHome = path.join(devEcoHome, 'jbr');
const javaBin = path.join(javaHome, 'bin');
const ohpmBin = path.join(devEcoHome, 'tools', 'ohpm', 'bin');
const sdkHome = path.join(devEcoHome, 'sdk');
const sdkDefault = path.join(sdkHome, 'default');
const toolchains = path.join(sdkDefault, 'openharmony', 'toolchains');
const hdcExe = path.join(toolchains, 'hdc.exe');

const secretValues = [];

function redact(text) {
  let out = String(text ?? '');
  // 通用字段脱敏：keyPassword / storePassword
  out = out.replace(/(["']?(?:keyPassword|storePassword)["']?\s*[:=]\s*["']?)([^"'\s,}\]]+)/gi, '$1<REDACTED>');
  for (const s of secretValues) {
    if (s && s.length >= 4) {
      out = out.split(s).join('<REDACTED>');
    }
  }
  return out;
}

function assertExists(p, label) {
  if (!fs.existsSync(p)) {
    throw new Error(`未找到 ${label}: ${p}。可通过 PIG_DEVECO_HOME 指定 DevEco Studio 安装目录。`);
  }
}

function readJsonSafe(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function parseJson5Loose(text) {
  try {
    return JSON.parse(text);
  } catch {
    const stripped = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
      .replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(stripped);
  }
}

function loadExternalSigning(externalJsonPath) {
  const raw = fs.readFileSync(externalJsonPath, 'utf8');
  const parsed = parseJson5Loose(raw);
  let configs = [];
  let nameOverride = '';
  if (Array.isArray(parsed)) {
    configs = parsed;
  } else if (Array.isArray(parsed.signingConfigs)) {
    configs = parsed.signingConfigs;
    nameOverride = String(parsed.signingConfigName || '');
  } else if (parsed.material) {
    configs = [parsed];
  } else if (parsed.app && Array.isArray(parsed.app.signingConfigs)) {
    configs = parsed.app.signingConfigs;
  } else {
    throw new Error('PIG_HARMONY_SIGNING_JSON 文件格式无法识别（应为 signingConfigs 数组或单个含 material 的对象）');
  }
  if (configs.length === 0) {
    throw new Error('外部签名配置数组为空');
  }
  // 收集敏感值，确保任何日志/终端都不会输出明文密码
  for (const cfg of configs) {
    const m = cfg && cfg.material ? cfg.material : {};
    for (const k of ['keyPassword', 'storePassword']) {
      if (typeof m[k] === 'string' && m[k].length > 0) {
        secretValues.push(m[k]);
      }
    }
  }
  const selectedName = nameOverride || String(configs[0].name || 'default');
  return { configs, selectedName };
}

function writeLocalProperties() {
  const fwdDefault = sdkDefault.replace(/\\/g, '/');
  const fwdOpenHarmony = path.join(sdkDefault, 'openharmony').replace(/\\/g, '/');
  const content = `sdk.dir=${fwdDefault}\nohos.sdk.root=${fwdOpenHarmony}\n`;
  fs.writeFileSync(path.join(PROJECT_DIR, 'local.properties'), content, 'utf8');
}

function findBuiltHap() {
  const candidates = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && full.endsWith('.hap')) {
        const st = fs.statSync(full);
        candidates.push({ full, mtimeMs: st.mtimeMs, sizeBytes: st.size });
      }
    }
  };
  walk(path.join(PROJECT_DIR, 'entry', 'build'));
  // 未签名验证时优先选 unsigned，避免历史残留 signed 干扰
  const unsigned = candidates.filter((c) => /-unsigned\.hap$/i.test(c.full));
  const pool = unsigned.length > 0 ? unsigned : candidates;
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return pool[0] || null;
}

function collectHdcTargets() {
  if (!fs.existsSync(hdcExe)) {
    return { hdcAvailable: false, hdcError: `hdc.exe 不存在: ${hdcExe}`, targets: [], emulatorConnected: false, deviceConnected: false };
  }
  const r = spawnSync(hdcExe, ['list', 'targets'], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  const stdout = String(r.stdout || '').trim();
  const stderr = String(r.stderr || '').trim();
  const targets = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '[Empty]' && !s.startsWith('List of'));
  const emulatorConnected = targets.some((t) => /emulator|127\.0\.0\.1|localhost|:5555/i.test(t));
  return {
    hdcAvailable: true,
    hdcCommand: `${hdcExe} list targets`,
    hdcExitCode: r.status === null ? -1 : r.status,
    hdcRawOutput: redact(stdout + (stderr ? '\n[stderr]\n' + stderr : '')).slice(0, 2000),
    targets: targets.map((t) => redact(t)),
    deviceConnected: targets.length > 0,
    emulatorConnected,
  };
}

async function main() {
  const startedAt = new Date().toISOString();
  fs.mkdirSync(LOG_DIR, { recursive: true });
  assertExists(nodeExe, 'DevEco 内置 Node');
  assertExists(hvigorWJs, 'hvigorw.js');
  assertExists(sdkDefault, 'HarmonyOS SDK default 目录');
  assertExists(BUILD_PROFILE_PATH, 'build-profile.json5');

  const sdkPkgPath = path.join(sdkDefault, 'sdk-pkg.json');
  const sdkPkg = fs.existsSync(sdkPkgPath) ? readJsonSafe(sdkPkgPath) : {};
  const sdkMeta = sdkPkg.data || {};
  const hvigorPkg = readJsonSafe(path.join(devEcoHome, 'tools', 'hvigor', 'hvigor', 'package.json'));
  const pluginPkg = readJsonSafe(path.join(devEcoHome, 'tools', 'hvigor', 'hvigor-ohos-plugin', 'package.json'));

  writeLocalProperties();

  const hvigorArgs = [];
  if (wantClean) hvigorArgs.push('clean');
  hvigorArgs.push('assembleHap', '--mode', 'module', '-p', 'product=default', '-p', `buildMode=${buildMode}`, '--no-daemon');

  const fullCommandDisplay = `${nodeExe} ${hvigorWJs} ${hvigorArgs.join(' ')}`;

  // 可选外部签名注入（构建后 finally 恢复原始 build-profile.json5 字节）
  const originalProfileBytes = fs.readFileSync(BUILD_PROFILE_PATH);
  let signingInjected = false;
  const signingJsonEnv = process.env.PIG_HARMONY_SIGNING_JSON ? String(process.env.PIG_HARMONY_SIGNING_JSON).trim() : '';

  try {
    if (signingJsonEnv) {
      const externalPath = path.resolve(signingJsonEnv);
      const { configs, selectedName } = loadExternalSigning(externalPath);
      const profile = parseJson5Loose(originalProfileBytes.toString('utf8'));
      profile.app = profile.app || {};
      profile.app.signingConfigs = configs;
      for (const p of profile.app.products || []) {
        if (p && p.name === 'default') {
          p.signingConfig = selectedName;
        }
      }
      fs.writeFileSync(BUILD_PROFILE_PATH, JSON.stringify(profile, null, 2), 'utf8');
      signingInjected = true;
    }

    const env = {
      ...process.env,
      NODE_HOME: nodeDir,
      JAVA_HOME: javaHome,
      DEVECO_SDK_HOME: sdkHome,
      HOS_SDK_HOME: sdkHome,
      PATH: [nodeDir, javaBin, ohpmBin, toolchains].join(path.delimiter) + path.delimiter + (process.env.PATH || ''),
    };
    delete env.NODE_OPTIONS;

    console.log(`[harmony-build] 工程目录: ${PROJECT_DIR}`);
    console.log(`[harmony-build] 执行命令: ${fullCommandDisplay}`);

    const t0 = Date.now();
    const run = spawnSync(nodeExe, [hvigorWJs, ...hvigorArgs], {
      cwd: PROJECT_DIR,
      env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 15 * 60 * 1000,
      windowsHide: true,
    });
    const durationMs = Date.now() - t0;

    const stdoutClean = redact(run.stdout || '');
    const stderrClean = redact(run.stderr || '');
    const combined = stdoutClean + (stderrClean ? '\n[stderr]\n' + stderrClean : '');

    const stamp = startedAt.replace(/[:.]/g, '-');
    const logFile = path.join(LOG_DIR, `hvigor-${stamp}.log`);
    fs.writeFileSync(logFile, `$ ${fullCommandDisplay}\nexitCode=${run.status}\n\n${combined}`, 'utf8');
    fs.writeFileSync(path.join(LOG_DIR, 'hvigor-build-latest.log'), `$ ${fullCommandDisplay}\nexitCode=${run.status}\n\n${combined}`, 'utf8');

    // 提取 ArkTS / hvigor 错误行便于定位
    const errorLines = combined
      .split(/\r?\n/)
      .filter((l) => /ERROR|Error|error:|arkts-|FAILED|Cannot find|does not exist/i.test(l) && !/Finished|0 error/i.test(l))
      .slice(0, 80);

    const exitCode = run.status === null ? 1 : run.status;
    const hap = findBuiltHap();
    const hdcInfo = collectHdcTargets();

    let hapInfo = null;
    if (hap && fs.existsSync(hap.full)) {
      const buf = fs.readFileSync(hap.full);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const signed = /-signed\.hap$/i.test(hap.full) && !/-unsigned\.hap$/i.test(hap.full);
      hapInfo = {
        path: hap.full,
        relativePath: path.relative(REPO_ROOT, hap.full).replace(/\\/g, '/'),
        fileName: path.basename(hap.full),
        sizeBytes: buf.length,
        sizeKB: Number((buf.length / 1024).toFixed(2)),
        sha256,
        signed,
      };
    }

    const ok = exitCode === 0 && hapInfo !== null && hapInfo.sizeBytes > 0;
    const report = {
      ok,
      verifiedAt: new Date().toISOString(),
      startedAt,
      durationMs,
      exitCode,
      signed: hapInfo ? hapInfo.signed : false,
      emulatorConnected: hdcInfo.emulatorConnected,
      hdcListTargets: hdcInfo.hdcRawOutput,
      tree: 'tree-fa3bdabe8eb6ca71',
      task: 'harmony-arkts-build',
      project: {
        dir: PROJECT_DIR,
        bundleName: 'com.pig.companion',
        versionName: '1.0.0',
        deviceTypes: ['phone', 'tablet'],
        sdkTarget: '6.1.1(24)',
        permissions: ['ohos.permission.INTERNET', 'ohos.permission.MICROPHONE'],
      },
      toolchain: {
        devEcoHome,
        nodeVersion: (() => {
          const v = spawnSync(nodeExe, ['--version'], { encoding: 'utf8', windowsHide: true });
          return String(v.stdout || '').trim();
        })(),
        hvigorVersion: hvigorPkg.version,
        hvigorOhosPluginVersion: pluginPkg.version,
        sdk: {
          displayName: sdkMeta.displayName || 'HarmonyOS',
          apiVersion: sdkMeta.apiVersion || '24',
          version: sdkMeta.version || '6.1.1.125',
          releaseType: sdkMeta.releaseType || 'Release',
          sdkDir: sdkDefault,
        },
      },
      build: {
        exitCode,
        command: fullCommandDisplay,
        args: hvigorArgs,
        cwd: PROJECT_DIR,
        buildMode,
        signingConfigInRepo: false,
        externalSigningInjected: signingInjected,
        signed: hapInfo ? hapInfo.signed : false,
        hap: hapInfo,
        logFile: path.relative(REPO_ROOT, logFile).replace(/\\/g, '/'),
        buildSuccessLineFound: /BUILD SUCCESSFUL/i.test(combined),
        errorLines,
        tailOutput: combined.trim().split(/\r?\n/).slice(-25).map((l) => redact(l)),
      },
      hdc: hdcInfo,
      notes: ok
        ? (hapInfo && hapInfo.signed
          ? '已通过外部签名材料生成签名 HAP。'
          : '未配置 signingConfigs 的未签名 debug HAP 编译验证通过（signed: false）。真机安装需在 DevEco Studio Signing Configs 中配置自动签名后构建/运行。')
        : '构建失败或未找到 HAP 产物，详见 errorLines 与 build-logs 完整日志。',
    };

    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');

    if (!ok) {
      console.error('[harmony-build] 构建失败，退出码:', exitCode);
      if (errorLines.length > 0) {
        console.error('[harmony-build] 错误摘要:\n' + errorLines.slice(0, 30).join('\n'));
      } else {
        console.error('[harmony-build] 日志末尾:\n' + report.build.tailOutput.join('\n'));
      }
      process.exitCode = 1;
      return;
    }

    console.log(`[harmony-build] BUILD SUCCESSFUL，耗时 ${(durationMs / 1000).toFixed(1)}s`);
    console.log(`[harmony-build] HAP: ${hapInfo.path} (${hapInfo.sizeKB} KB, signed=${hapInfo.signed})`);
    console.log(`[harmony-build] SHA-256: ${hapInfo.sha256}`);
    console.log(`[harmony-build] hdc targets: ${hdcInfo.hdcRawOutput || '(empty)'} | emulatorConnected=${hdcInfo.emulatorConnected}`);
    console.log(`[harmony-build] 验证报告已写入: ${REPORT_PATH}`);
  } finally {
    // 恢复原 build-profile.json5（确保外部签名密码永不落盘在仓库）
    fs.writeFileSync(BUILD_PROFILE_PATH, originalProfileBytes);
    // 防御性清理内存中的敏感字符串引用
    secretValues.length = 0;
  }
}

main().catch((err) => {
  console.error('[harmony-build] 脚本异常:', redact(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});

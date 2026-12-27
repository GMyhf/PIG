import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const KOTLIN_DIR = path.join(ROOT, 'platforms/android/app/src/main/java/ai/pig/mobile');

function readKt(name: string): string {
  return fs.readFileSync(path.join(KOTLIN_DIR, name), 'utf8');
}

describe('Wave 2 Android native shell contracts (P1-AND-1 / P1-AND-2 / V-4)', () => {
  it('P1-AND-1: TermuxCommandBridge passes arguments positionally without raw shell string concatenation', () => {
    const bridge = readKt('TermuxCommandBridge.kt');
    expect(bridge).toContain('com.termux.app.RUN_COMMAND');
    expect(bridge).toContain('com.termux.intent.extra.arguments');
    expect(bridge).toContain('shSingleQuote');

    // bash -lc <fixed script> <argv0> <positional args...>
    expect(bridge).toContain('"-lc", START_SCRIPT, "pig-launch", projectDir, dataDir, port.toString()');
    expect(bridge).toContain('"-lc", STOP_SCRIPT, "pig-stop", dataDir');
    // Fixed script only references positional variables, never Kotlin-interpolated paths inside script body
    expect(bridge).toContain('\\"\\$1\\"');
    expect(bridge).toContain('\\"\\$2\\"');
    expect(bridge).not.toContain('buildBashLaunchCommand');
    expect(bridge).not.toMatch(/cd\s+\$dirQ|nohup node apps\/cli/);
    expect(bridge).not.toContain('putExtra(EXTRA_ARGUMENTS, arrayOf("-lc", command))');
    // POSIX single-quote escaping: ' -> '\''
    expect(bridge).toContain('raw.replace("\'", "\'\\\\\'\'")');
  });

  it('P1-AND-1: project root vs data dir separated and aligned with setup-termux.sh across 3 places', () => {
    const bridge = readKt('TermuxCommandBridge.kt');
    const svc = readKt('PigKeepAliveService.kt');
    const boot = readKt('BootCompletedReceiver.kt');
    const setup = fs.readFileSync(path.join(ROOT, 'scripts/termux/setup-termux.sh'), 'utf8');

    expect(setup).toContain('PIG_DIR="${1:-$HOME/pig}"');
    expect(setup).toContain('$HOME/pig-data');

    expect(bridge).toContain('DEFAULT_TERMUX_HOME = "/data/data/com.termux/files/home"');
    expect(bridge).toContain('DEFAULT_PROJECT_DIR = "$DEFAULT_TERMUX_HOME/pig"');
    expect(bridge).toContain('DEFAULT_DATA_DIR = "$DEFAULT_TERMUX_HOME/pig-data"');
    expect(bridge).toContain('--dir \\"\\$data_dir\\"');
    // CLI entry must exist (apps/cli/dist/cli.js or cli.mjs) before nohup, else non-zero exit
    const cliCheckIdx = bridge.indexOf('cli=\\"\\"');
    const exit2Idx = bridge.indexOf('exit 2');
    const nohupIdx = bridge.indexOf('nohup node');
    expect(cliCheckIdx).toBeGreaterThan(0);
    expect(exit2Idx).toBeGreaterThan(cliCheckIdx);
    expect(nohupIdx).toBeGreaterThan(exit2Idx);
    expect(bridge).toContain('apps/cli/dist/cli.js');
    expect(bridge).toContain('cli.mjs');

    // Service defaults delegate to TermuxCommandBridge (never bare $HOME as project root)
    expect(svc).toContain('DEFAULT_PROJECT_DIR = TermuxCommandBridge.DEFAULT_PROJECT_DIR');
    expect(svc).toContain('DEFAULT_DATA_DIR = TermuxCommandBridge.DEFAULT_DATA_DIR');
    expect(svc).not.toContain('?: DEFAULT_TERMUX_HOME');
    expect(boot).toContain('TermuxCommandBridge.DEFAULT_DATA_DIR');
    expect(boot).toContain('TermuxCommandBridge.DEFAULT_PROJECT_DIR');
    expect(boot).not.toContain('/files/home/pig")');
  });

  it('P1-AND-1: launch requires loopback HTTP /health JSON ok:true confirmation, not fire-and-forget boolean', () => {
    const bridge = readKt('TermuxCommandBridge.kt');
    expect(bridge).toContain('launchAndVerify');
    expect(bridge).toContain('probeBackendHealth');
    expect(bridge).toContain('waitForHealthyBackend');
    expect(bridge).toContain('http://127.0.0.1:$port/health');
    expect(bridge).toContain('optBoolean("ok", false)');
    expect(bridge).toContain('optString("nodeId")');
    // No old sendBroadcast-immediately-return-true launch method
    expect(bridge).not.toMatch(/fun launch\(context:\s*Context,\s*intent:\s*Intent\):\s*Boolean/);
  });

  it('KeepAlive: periodic health monitoring, exponential backoff, WakeLock rolling renewal and 3 bridges wired', () => {
    const svc = readKt('PigKeepAliveService.kt');
    // Handler loop + START_STICKY restart recovery + cross-UID honesty
    expect(svc).toContain('HandlerThread');
    expect(svc).toContain('healthMonitorRunnable');
    expect(svc).toContain('HEALTH_CHECK_INTERVAL_MS = 15_000L');
    expect(svc).toContain('START_STICKY');
    expect(svc).toContain('ensureMonitoringLoop()');
    expect(svc).toContain('FAILURE_THRESHOLD');
    expect(svc).toContain('MAX_RESTART_BACKOFF_MS');
    expect(svc).toContain('nextRestartAllowedAtMs');
    expect(svc).not.toContain('termuxLaunched = true');
    expect(svc).toContain('termuxBackendHealthy = true');

    // WakeLock 1h segment with 30min isHeld check/renew and release
    expect(svc).toContain('WAKELOCK_SEGMENT_TIMEOUT_MS = 60 * 60_000L');
    expect(svc).toContain('WAKELOCK_RENEW_INTERVAL_MS = 30 * 60_000L');
    expect(svc).toContain('existing.isHeld');
    expect(svc).toContain('wakeLock?.release()');

    // Real instantiation & lifecycle cleanup of the three previously-orphan classes
    expect(svc).toContain('PowerTelemetryBridge(this)');
    expect(svc).toContain('SherpaAsrBridge.create(');
    expect(svc).toContain('LoopbackAsrHttpServer(bridge, token,');
    expect(svc).toContain('loopbackAsrHttpServer?.stop()');
    expect(svc).toContain('sherpaAsrBridge?.close()');

    // Boot receiver retry with bounded attempts
    const boot = readKt('BootCompletedReceiver.kt');
    expect(boot).toContain('goAsync()');
    expect(boot).toContain('MAX_BOOT_START_ATTEMPTS');
  });

  it('P1-AND-2: SherpaAsrBridge has no fabricated JNI external symbols and uses official API via reflection', () => {
    const sherpa = readKt('SherpaAsrBridge.kt');
    expect(sherpa).toContain('CAPABILITY_ID = "ai.pig.asr.transcribe"');
    expect(sherpa).toContain('System.loadLibrary("sherpa-onnx-jni")');
    expect(sherpa).not.toMatch(/\bexternal\s+fun\b/);
    expect(sherpa).not.toContain('nativeCreateRecognizer');
    expect(sherpa).not.toContain('nativeTranscribe');
    expect(sherpa).not.toContain('nativeRelease');
    expect(sherpa).not.toMatch(/llama|llm|vllm/i);

    for (const cls of [
      'OfflineRecognizer', 'OfflineRecognizerConfig', 'OfflineModelConfig',
      'OfflineParaformerModelConfig', 'FeatureConfig', 'OfflineStream', 'OfflineRecognizerResult'
    ]) {
      expect(sherpa).toContain(cls);
    }
    expect(sherpa).toContain('SHERPA_PKG = "com.k2fsa.sherpa.onnx."');
    expect(sherpa).toContain('Class.forName(SHERPA_PKG + name');
    expect(sherpa).toContain('getConstructor(AssetManager::class.java, recCfgCls).newInstance(null, recConfig)');
    expect(sherpa).toContain('setParaformer');
    expect(sherpa).toContain('setTokens');
    expect(sherpa).toContain('acceptWaveform');
    expect(sherpa).toContain('isBackendAvailable');
    expect(sherpa).toContain('lastInitError');
    // Model + tokens checked before recognizer creation
    expect(sherpa.indexOf('val modelFile = resolveModelFile(dir)')).toBeLessThan(sherpa.indexOf('recCls.getConstructor(AssetManager::class.java'));
    expect(sherpa).toContain('.int8.onnx');
    expect(sherpa).toContain('tokens.txt');
  });

  it('Security & config: loopback ASR bound + constant-time token check, honest modelReady, no hardcoded secrets', () => {
    const httpSrv = readKt('LoopbackAsrHttpServer.kt');
    expect(httpSrv).toContain('InetAddress.getByName("127.0.0.1")');
    expect(httpSrv).toContain('constantTimeEquals');
    expect(httpSrv).toContain('MessageDigest.isEqual');
    expect(httpSrv).toContain('"modelReady" to bridge.isReady');

    const power = readKt('PowerTelemetryBridge.kt');
    expect(power).toContain('if (endpointUrl.isBlank())');
    expect(power).toContain('if (bearerToken.isNotBlank())');

    // No hardcoded Bearer secrets across owned Kotlin files (dynamic "Bearer $var" interpolation is fine)
    for (const f of ['TermuxCommandBridge.kt', 'PigKeepAliveService.kt', 'BootCompletedReceiver.kt', 'SherpaAsrBridge.kt', 'LoopbackAsrHttpServer.kt', 'PowerTelemetryBridge.kt']) {
      const txt = readKt(f);
      expect(txt, f).not.toMatch(/Bearer\s+(?!\$)[A-Za-z0-9_\-\.]{12,}/);
    }

    const gradle = fs.readFileSync(path.join(ROOT, 'platforms/android/app/build.gradle.kts'), 'utf8');
    expect(gradle).toContain('signingConfigs');
    expect(gradle).toContain('keystore.properties');
    expect(gradle).toContain('if (hasCompleteReleaseSigning)');
    expect(gradle).not.toMatch(/storePassword\s*=\s*"/);
    expect(gradle).not.toMatch(/llama\.cpp|ollama|vllm|gguf/i);
  });

  it('V-4: Android README states build/device truth and release signing caveats without stale contradictions', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'platforms/android/README.md'), 'utf8');
    expect(readme).toContain('vivo V2458A');
    expect(readme).toContain('dfe56e1');
    expect(readme).toContain('impl21');
    expect(readme).toContain('app-release-unsigned.apk');
    expect(readme).not.toContain('当前 `adb devices` 无已连接设备，未做真机安装运行截图');
  });
});

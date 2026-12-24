import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { toPigException } from '@pig/contract';
import type { ComputeUnitSpec } from '@pig/contract';

export const PowerPcInputSchema = z
  .object({
    nodeId: z.string().optional(),
    timeoutMs: z.number().int().positive().max(15_000).optional(),
  })
  .passthrough();

export type PowerPcInput = z.infer<typeof PowerPcInputSchema>;

export interface PowerPcRunContext {
  signal?: AbortSignal;
  modelDir?: string;
  opId?: string;
  [key: string]: unknown;
}

interface MetricValue {
  value: number | null;
  meta: { quality: 'measured' | 'estimated' | 'unknown'; source: string };
}

function metric(value: number | null, quality: 'measured' | 'estimated' | 'unknown', source: string): MetricValue {
  return { value, meta: { quality, source } };
}

function buildFallbackAcSnapshot(nodeId: string, detailSource: string, reason?: string): Record<string, unknown> {
  const now = new Date();
  return {
    nodeId,
    collectedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    timestamp: now.toISOString(),
    source: 'fallback_ac',
    quality: 'unknown',
    socPercent: 100,
    isCharging: false,
    powerSource: 'ac',
    chargingState: 'full',
    netDischarging: false,
    batteryPercent: metric(null, 'unknown', 'fallback_ac'),
    availableEnergyWh: metric(null, 'unknown', 'fallback_ac'),
    usableFullCapacityWh: metric(null, 'unknown', 'fallback_ac'),
    dischargeWatts: metric(null, 'unknown', 'fallback_ac'),
    estimatedRuntimeSec: metric(null, 'unknown', 'fallback_ac'),
    adapterOrInputQuality: 'adequate',
    batterySaverOn: null,
    capacityLevel: 'full',
    thermal: { status: 'unknown', tempC: null, quality: 'unknown' },
    health: { cycleCount: null, fullChargeDesignRatio: null },
    systemLoad: {
      cpuUtil: null,
      gpuUtil: null,
      memAvailableBytes: os.freemem(),
      quality: 'measured',
    },
    metadata: { fallbackDetail: detailSource, ...(reason ? { reason } : {}) },
  };
}

function readTextSafe(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return null;
  }
}

function readNumberSafe(p: string): number | null {
  const t = readTextSafe(p);
  if (t === null || t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function sampleLinuxPower(nodeId: string): Record<string, unknown> {
  const baseDir = '/sys/class/power_supply';
  const now = new Date();
  try {
    const entries = fs.readdirSync(baseDir).sort();
    const batteries: string[] = [];
    let mainsOnline: boolean | null = null;
    for (const name of entries) {
      const dir = path.join(baseDir, name);
      const type = readTextSafe(path.join(dir, 'type'));
      if (type === 'Battery') batteries.push(dir);
      if (type === 'Mains' || type === 'USB') {
        const online = readNumberSafe(path.join(dir, 'online'));
        if (online !== null) mainsOnline = online === 1;
      }
    }

    if (batteries.length === 0) {
      return buildFallbackAcSnapshot(nodeId, 'linux_sysfs_no_battery');
    }

    const b = batteries[0]!;
    const cap = readNumberSafe(path.join(b, 'capacity'));
    const status = (readTextSafe(path.join(b, 'status')) ?? 'Unknown').toLowerCase();
    let energyNowWh = readNumberSafe(path.join(b, 'energy_now'));
    let energyFullWh = readNumberSafe(path.join(b, 'energy_full'));
    if (energyNowWh === null || energyFullWh === null) {
      const chargeNow = readNumberSafe(path.join(b, 'charge_now'));
      const chargeFull = readNumberSafe(path.join(b, 'charge_full'));
      const voltage = readNumberSafe(path.join(b, 'voltage_now'));
      // charge_now is in uAh and voltage_now in uV -> uAh * uV = 1e-12 Wh (not 1e-6).
      if (energyNowWh === null && chargeNow !== null && voltage !== null) energyNowWh = (chargeNow * voltage) / 1e6;
      if (energyFullWh === null && chargeFull !== null && voltage !== null) energyFullWh = (chargeFull * voltage) / 1e6;
    }
    const toWh = (uwh: number | null): number | null => (uwh !== null ? uwh / 1e6 : null);
    const availableWh = toWh(energyNowWh);
    const fullWh = toWh(energyFullWh);
    const energyFullDesignRaw = readNumberSafe(path.join(b, 'energy_full_design'));
    let fullDesignWh = toWh(energyFullDesignRaw);
    if (fullDesignWh === null) {
      const chargeFullDesign = readNumberSafe(path.join(b, 'charge_full_design'));
      const voltage = readNumberSafe(path.join(b, 'voltage_now'));
      if (chargeFullDesign !== null && voltage !== null) fullDesignWh = (chargeFullDesign * voltage) / 1e6 / 1e6;
    }
    const fullChargeDesignRatio =
      fullWh !== null && fullDesignWh !== null && fullDesignWh > 0 ? fullWh / fullDesignWh : null;
    const powerNowUw = readNumberSafe(path.join(b, 'power_now'));
    const dischargeWatts = powerNowUw !== null && powerNowUw >= 0 ? powerNowUw / 1e6 : null;

    const isCharging = status === 'charging';
    const onBattery = mainsOnline !== null ? !mainsOnline : status === 'discharging';
    const powerSource = onBattery ? 'battery' : 'ac';
    const netDischarging = powerSource === 'battery' && !isCharging && status !== 'full';
    const chargingState =
      status === 'charging'
        ? 'charging'
        : status === 'full'
          ? 'full'
          : onBattery
            ? 'discharging'
            : 'not_charging';
    const soc = cap !== null ? Math.min(100, Math.max(0, cap)) : 100;
    const estimatedRuntimeSec =
      availableWh !== null && dischargeWatts !== null && dischargeWatts > 0
        ? (availableWh / dischargeWatts) * 3600
        : null;

    let tempC: number | null = null;
    try {
      const zones = fs.readdirSync('/sys/class/thermal').filter((z) => z.startsWith('thermal_zone'));
      for (const z of zones) {
        const t = readNumberSafe(path.join('/sys/class/thermal', z, 'temp'));
        if (t !== null) {
          tempC = t > 1000 ? t / 1000 : t;
          break;
        }
      }
    } catch {
      // optional thermal read
    }

    return {
      nodeId,
      collectedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      timestamp: now.toISOString(),
      source: 'linux_sysfs',
      quality: 'measured',
      socPercent: soc,
      isCharging: isCharging || powerSource === 'ac',
      powerSource,
      chargingState,
      netDischarging,
      batteryPercent: metric(cap, cap !== null ? 'measured' : 'unknown', cap !== null ? 'sysfs_capacity' : 'unavailable'),
      availableEnergyWh: metric(availableWh, availableWh !== null ? 'measured' : 'unknown', 'sysfs_energy_now'),
      usableFullCapacityWh: metric(fullWh, fullWh !== null ? 'measured' : 'unknown', 'sysfs_energy_full'),
      dischargeWatts: metric(dischargeWatts, dischargeWatts !== null ? 'measured' : 'unknown', 'sysfs_power_now'),
      estimatedRuntimeSec: metric(estimatedRuntimeSec, estimatedRuntimeSec !== null ? 'estimated' : 'unknown', 'energy_over_power'),
      adapterOrInputQuality: powerSource === 'ac' ? 'adequate' : 'unknown',
      batterySaverOn: null,
      capacityLevel: soc <= 10 ? 'critical' : soc <= 20 ? 'low' : soc < 95 ? 'normal' : 'high',
      thermal:
        tempC !== null
          ? { status: tempC >= 95 ? 'critical' : tempC >= 85 ? 'serious' : 'nominal', tempC, quality: 'measured' }
          : { status: 'unknown', tempC: null, quality: 'unknown' },
      health: { cycleCount: null, fullChargeDesignRatio },
      systemLoad: { cpuUtil: null, gpuUtil: null, memAvailableBytes: os.freemem(), quality: 'measured' },
    };
  } catch (err) {
    return buildFallbackAcSnapshot(nodeId, 'linux_sysfs_error', err instanceof Error ? err.message : String(err));
  }
}

function runPowerShellJson(command: string, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; stdout: string; error?: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, stdout: '', error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ok: false, stdout: '', error: err.message });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(code === 0 ? { ok: true, stdout } : { ok: false, stdout, error: stderr || `exit_${code}` });
    });
  });
}

async function sampleWindowsPower(nodeId: string, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const cmd =
    'Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json -Compress';
  const res = await runPowerShellJson(cmd, timeoutMs, signal);
  if (!res.ok) {
    return buildFallbackAcSnapshot(nodeId, 'powershell_cim_failed', res.error);
  }
  const text = res.stdout.trim();
  if (!text) {
    // Desktop PC without a battery: CIM returned empty result -> AC snapshot.
    return buildFallbackAcSnapshot(nodeId, 'win32_cim_no_battery');
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
    if (list.length === 0 || !list[0] || typeof list[0] !== 'object') {
      return buildFallbackAcSnapshot(nodeId, 'win32_cim_no_battery');
    }
    const item = list[0] as { EstimatedChargeRemaining?: unknown; BatteryStatus?: unknown };
    const pctRaw = Number(item.EstimatedChargeRemaining);
    const battStatus = Number(item.BatteryStatus);
    const hasPct = Number.isFinite(pctRaw);
    const soc = hasPct ? Math.min(100, Math.max(0, pctRaw)) : 100;
    const discharging = battStatus === 1 || battStatus === 4 || battStatus === 5;
    const charging = battStatus >= 6 && battStatus <= 9;
    const chargingState = charging ? 'charging' : battStatus === 3 ? 'full' : discharging ? 'discharging' : 'not_charging';
    const powerSource = discharging ? 'battery' : 'ac';
    const now = new Date();
    return {
      nodeId,
      collectedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      timestamp: now.toISOString(),
      source: 'win32_cim',
      quality: hasPct ? 'measured' : 'estimated',
      socPercent: soc,
      isCharging: charging,
      powerSource,
      chargingState,
      netDischarging: discharging,
      batteryPercent: metric(hasPct ? soc : null, hasPct ? 'measured' : 'unknown', 'win32_cim'),
      availableEnergyWh: metric(null, 'unknown', 'unavailable'),
      usableFullCapacityWh: metric(null, 'unknown', 'unavailable'),
      dischargeWatts: metric(null, 'unknown', 'unavailable'),
      estimatedRuntimeSec: metric(null, 'unknown', 'unavailable'),
      adapterOrInputQuality: powerSource === 'ac' ? 'adequate' : 'unknown',
      batterySaverOn: null,
      capacityLevel: soc <= 10 ? 'critical' : soc <= 20 ? 'low' : soc < 95 ? 'normal' : 'high',
      thermal: { status: 'unknown', tempC: null, quality: 'unknown' },
      health: { cycleCount: null, fullChargeDesignRatio: null },
      systemLoad: { cpuUtil: null, gpuUtil: null, memAvailableBytes: os.freemem(), quality: 'measured' },
    };
  } catch (err) {
    return buildFallbackAcSnapshot(nodeId, 'win32_cim_parse_error', err instanceof Error ? err.message : String(err));
  }
}

export async function samplePower(opts?: PowerPcInput & { signal?: AbortSignal }): Promise<Record<string, unknown>> {
  const nodeId = opts?.nodeId ?? os.hostname() ?? 'local';
  const timeoutMs = opts?.timeoutMs ?? 3000;
  if (process.platform === 'linux') {
    return sampleLinuxPower(nodeId);
  }
  if (process.platform === 'win32') {
    return sampleWindowsPower(nodeId, timeoutMs, opts?.signal);
  }
  return buildFallbackAcSnapshot(nodeId, `unsupported_platform_${process.platform}`);
}

export class PowerPcUnit implements ComputeUnitSpec<PowerPcInput, Record<string, unknown>> {
  static readonly unitId = '@pig/unit-power-pc';
  readonly unitId = '@pig/unit-power-pc';
  static readonly capabilityId = 'system.power.sample';
  readonly capabilityId = 'system.power.sample';
  static readonly computeProfile = { cpuThreadsDefault: 1, estimatedRamMb: 32, loadWattsHint: 0.2 };
  readonly computeProfile = { cpuThreadsDefault: 1, estimatedRamMb: 32, loadWattsHint: 0.2 };

  static validateInput(input: unknown): PowerPcInput {
    return defaultUnit.validateInput(input);
  }
  static run(input?: unknown, ctx?: PowerPcRunContext): Promise<Record<string, unknown>> {
    return defaultUnit.run(input ?? {}, ctx);
  }
  static samplePower(opts?: PowerPcInput): Promise<Record<string, unknown>> {
    return samplePower(opts);
  }

  validateInput(input: unknown): PowerPcInput {
    try {
      return PowerPcInputSchema.parse(input ?? {});
    } catch (err) {
      throw toPigException(err);
    }
  }

  samplePower(opts?: PowerPcInput): Promise<Record<string, unknown>> {
    return samplePower(opts);
  }

  async run(input?: unknown, ctx?: PowerPcRunContext): Promise<Record<string, unknown>> {
    const parsed = this.validateInput(input ?? {});
    return samplePower({ ...parsed, signal: ctx?.signal });
  }
}

const defaultUnit = new PowerPcUnit();
export const powerPcUnit = defaultUnit;
export const unit = defaultUnit;

export function createUnit(_opts?: unknown): PowerPcUnit {
  return new PowerPcUnit();
}

export const operations = {
  sample: (input: unknown, ctx?: PowerPcRunContext) => defaultUnit.run(input ?? {}, ctx),
  samplePower: (input: unknown, ctx?: PowerPcRunContext) => defaultUnit.run(input ?? {}, ctx),
};

export default defaultUnit;

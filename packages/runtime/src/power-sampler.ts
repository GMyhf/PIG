/**
 * power-sampler.ts — 封装 units/power-pc 真实采集逻辑为 EnergyCore.setPowerSampler 可直接使用的回调。
 * deliveryClass: 'official_core'
 *
 * 设计要点：
 * - 懒加载 @pig/unit-power-pc（ESM 动态 import，避免启动时增加额外开销）。
 * - 20s 内存缓存 + 并发单飞（in-flight Promise 共享），避免频繁 spawn PowerShell。
 * - 功率诚实性：Windows Win32_Battery 不提供实测瓦数时，dischargeWatts.value = null、quality = 'unknown'、
 *   meta.source = 'power-pc:cim'，绝不把未知功率伪装成 measured。
 * - 无电池台式机：如实返回 powerSource = 'ac'、batteryPercent.value = null 与 noBattery 标记。
 */

export type PowerSnapshotInput = Record<string, unknown>;

export interface PowerPcSamplerOptions {
  nodeId?: string;
  /** 内存缓存有效期，默认 20000ms。 */
  cacheTtlMs?: number;
  /** 单次 power-pc 采集超时（ms），默认 4000ms。 */
  timeoutMs?: number;
}

type MetricLike = { value?: unknown; meta?: { quality?: string; source?: string; [k: string]: unknown } } | null | undefined;

function normalizeMetric(
  raw: MetricLike,
  source: string,
  fallbackValue: number | null = null,
): { value: number | null; meta: { quality: 'measured' | 'estimated' | 'unknown'; source: string } } {
  if (raw && typeof raw === 'object' && typeof raw.value === 'number' && Number.isFinite(raw.value)) {
    const q = raw.meta?.quality;
    const quality: 'measured' | 'estimated' | 'unknown' =
      q === 'measured' || q === 'estimated' || q === 'unknown' ? q : 'measured';
    return {
      value: raw.value,
      meta: { ...(raw.meta ?? {}), quality, source: typeof raw.meta?.source === 'string' && raw.meta.source ? `${source}:${raw.meta.source}` : source },
    };
  }
  const val = typeof raw?.value === 'number' && Number.isFinite(raw.value) ? raw.value : fallbackValue;
  return {
    value: val,
    meta: {
      quality: val !== null ? 'estimated' : 'unknown',
      source: val !== null ? source : `${source}:unavailable`,
    },
  };
}

export function mapPowerPcOutput(raw: Record<string, unknown>, nodeId?: string): PowerSnapshotInput {
  const isWin = process.platform === 'win32';
  const sourceTag = isWin ? 'power-pc:cim' : 'power-pc:sysfs';
  const metaRaw = (raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {}) as Record<string, unknown>;
  const powerSource = typeof raw.powerSource === 'string' ? raw.powerSource : 'unknown';
  const batteryMetric = normalizeMetric(raw.batteryPercent as MetricLike, sourceTag);
  const fallbackDetail = typeof metaRaw.fallbackDetail === 'string' ? metaRaw.fallbackDetail : '';
  const isFailureFallback =
    fallbackDetail === 'powershell_cim_failed' ||
    fallbackDetail === 'powershell_empty_output' ||
    fallbackDetail === 'powershell_no_power_status' ||
    fallbackDetail === 'win32_cim_parse_error' ||
    fallbackDetail === 'linux_sysfs_error' ||
    fallbackDetail.startsWith('unsupported_platform_');
  const noBattery =
    !isFailureFallback &&
    (raw.noBattery === true ||
      raw.batteryPresent === false ||
    metaRaw.fallbackDetail === 'win32_cim_no_battery' ||
      metaRaw.fallbackDetail === 'win32_no_battery_flag' ||
      metaRaw.fallbackDetail === 'linux_sysfs_no_battery');

  const nowIso = new Date().toISOString();
  // Windows CIM Win32_Battery 不暴露实时功率瓦数 -> 明确 null + unknown + power-pc:cim，绝不伪装实测。
  const dischargeRaw = normalizeMetric(raw.dischargeWatts as MetricLike, sourceTag);
  const dischargeWatts =
    dischargeRaw.value !== null && dischargeRaw.meta.quality === 'measured'
      ? { ...dischargeRaw, meta: { ...dischargeRaw.meta, source: `${sourceTag}:measured` } }
      : { value: null, meta: { quality: 'unknown' as const, source: sourceTag } };

  const effectivePowerSource = noBattery
    ? 'ac'
    : isFailureFallback
      ? 'unknown'
      : powerSource;
  const effectiveSoc =
    batteryMetric.value !== null && batteryMetric.meta.quality !== 'unknown'
      ? (typeof raw.socPercent === 'number' && Number.isFinite(raw.socPercent) ? raw.socPercent : batteryMetric.value)
      : null;
  const out: Record<string, unknown> = {
    ...raw,
    ...(nodeId ? { nodeId } : {}),
    source: isFailureFallback ? 'power-pc:unknown' : sourceTag,
    socPercent: effectiveSoc,
    powerSource: effectivePowerSource,
    batteryPercent: batteryMetric,
    availableEnergyWh: normalizeMetric(raw.availableEnergyWh as MetricLike, sourceTag),
    usableFullCapacityWh: normalizeMetric(raw.usableFullCapacityWh as MetricLike, sourceTag),
    dischargeWatts,
    estimatedRuntimeSec: normalizeMetric(raw.estimatedRuntimeSec as MetricLike, sourceTag),
    ...(noBattery ? { batteryPresent: false } : batteryMetric.value !== null ? { batteryPresent: true } : {}),
    metadata: {
      ...metaRaw,
      powerPcSource: typeof raw.source === 'string' ? raw.source : undefined,
      powerSourceTag: sourceTag,
      ...(noBattery ? { noBattery: true, qualityNote: 'no_battery_desktop_ac' } : {}),
      ...(dischargeWatts.value === null ? { wattsQualityNote: 'power_watts_unavailable_not_measured' } : {}),
    },
  };
  if (noBattery) {
    out.batteryPercent = { value: null, meta: { quality: 'unknown', source: 'power-pc:no_battery' } };
    out.powerSource = 'ac';
    out.netDischarging = false;
    out.chargingState = 'full';
    out.adapterOrInputQuality = 'adequate';
    out.capacityLevel = 'full';
  }
  if (isFailureFallback) {
    out.chargingState = 'unknown';
    out.isCharging = false;
    out.adapterOrInputQuality = 'unknown';
    out.capacityLevel = 'unknown';
  }
  if (typeof out.collectedAt !== 'string' || !out.collectedAt) out.collectedAt = nowIso;
  if (typeof out.expiresAt !== 'string' || !out.expiresAt) {
    out.expiresAt = new Date(Date.now() + 60_000).toISOString();
  }
  if (typeof out.timestamp !== 'string' || !out.timestamp) out.timestamp = out.collectedAt;
  return out;
}

/**
 * 创建可直接传给 EnergyCore.setPowerSampler 的采样回调：
 *   energy.setPowerSampler(createPowerPcSampler({ nodeId }));
 */
export function createPowerPcSampler(opts: PowerPcSamplerOptions = {}): () => Promise<PowerSnapshotInput> {
  const cacheTtlMs = typeof opts.cacheTtlMs === 'number' && opts.cacheTtlMs >= 0 ? opts.cacheTtlMs : 20_000;
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 4000;
  let cache: { at: number; value: PowerSnapshotInput } | null = null;
  let inFlight: Promise<PowerSnapshotInput> | null = null;

  return async function samplePowerPcSnapshot(): Promise<PowerSnapshotInput> {
    const now = Date.now();
    if (cache && now - cache.at < cacheTtlMs) {
      return { ...cache.value };
    }
    if (inFlight) return inFlight;

    const pending = (async (): Promise<PowerSnapshotInput> => {
      try {
        const mod = await import('@pig/unit-power-pc');
        const raw = await mod.samplePower({
          ...(opts.nodeId ? { nodeId: opts.nodeId } : {}),
          timeoutMs,
        });
        const mapped = mapPowerPcOutput(raw as Record<string, unknown>, opts.nodeId);
        cache = { at: Date.now(), value: mapped };
        return { ...mapped };
      } catch (err) {
        if (cache) {
          return { ...cache.value, stale: true, staleReason: err instanceof Error ? err.message : String(err) };
        }
        throw err;
      } finally {
        inFlight = null;
      }
    })();
    inFlight = pending;
    return pending;
  };
}

export default createPowerPcSampler;

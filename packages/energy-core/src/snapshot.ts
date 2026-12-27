import { z } from 'zod';
import { PigException } from '@pig/contract';

export const EnergyModeSchema = z.enum([
  'Balanced',
  'Performance',
  'Battery Saver',
  'Emergency Reserve',
  'Offline Completion',
]);
export type EnergyMode = z.infer<typeof EnergyModeSchema>;
export const ENERGY_MODES: readonly EnergyMode[] = EnergyModeSchema.options;

const QualitySchema = z.enum(['measured', 'estimated', 'unknown']);
export type MetricQuality = z.infer<typeof QualitySchema>;

export const MetricMetaSchema = z.object({
  quality: QualitySchema.default('measured'),
  source: z.string().default('unknown'),
}).passthrough();
export type MetricMeta = z.infer<typeof MetricMetaSchema>;

export const MetricValueSchema = z.object({
  value: z.number().nullable(),
  meta: MetricMetaSchema.default({ quality: 'unknown', source: 'default' }),
}).passthrough();
export type MetricValue = z.infer<typeof MetricValueSchema>;

const PowerSourceSchema = z.enum(['ac', 'battery', 'usb', 'wireless', 'dock', 'unknown']);
const ChargingStateSchema = z.enum(['charging', 'discharging', 'full', 'not_charging', 'unknown']);
const CapacityLevelSchema = z.enum(['critical', 'low', 'normal', 'high', 'full', 'unknown']);
const ThermalStatusSchema = z.enum(['nominal', 'fair', 'serious', 'critical', 'unknown']);

const BasePowerSnapshotSchema = z.object({
  nodeId: z.string(),
  collectedAt: z.string(),
  expiresAt: z.string(),
  timestamp: z.string(),
  source: z.string(),
  socPercent: z.number().min(0).max(100).nullable(),
  isCharging: z.boolean(),
  powerSource: PowerSourceSchema,
  chargingState: ChargingStateSchema,
  netDischarging: z.boolean(),
  batteryPercent: MetricValueSchema,
  availableEnergyWh: MetricValueSchema,
  usableFullCapacityWh: MetricValueSchema,
  dischargeWatts: MetricValueSchema,
  estimatedRuntimeSec: MetricValueSchema,
  adapterOrInputQuality: z.enum(['adequate', 'limited', 'unknown']),
  batterySaverOn: z.boolean().nullable(),
  capacityLevel: CapacityLevelSchema,
  thermal: z.object({
    status: ThermalStatusSchema,
    tempC: z.number().nullable(),
    quality: QualitySchema,
  }).passthrough(),
  health: z.object({
    cycleCount: z.number().nullable(),
    fullChargeDesignRatio: z.number().nullable(),
  }).passthrough(),
  systemLoad: z.object({
    cpuUtil: z.number().nullable(),
    gpuUtil: z.number().nullable(),
    memAvailableBytes: z.number().nullable(),
  }).passthrough(),
  stale: z.boolean().optional(),
}).passthrough();

export type PowerSnapshot = z.infer<typeof BasePowerSnapshotSchema>;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function wrapMetric(
  value: unknown,
  defaultSource: string,
  fallbackSource = 'unknown',
): { value: number | null; meta: MetricMeta } {
  if (isObj(value)) {
    const v = typeof value.value === 'number' && Number.isFinite(value.value) ? value.value : null;
    const rawMeta = isObj(value.meta) ? value.meta : {};
    const quality =
      rawMeta.quality === 'measured' || rawMeta.quality === 'estimated' || rawMeta.quality === 'unknown'
        ? rawMeta.quality
        : v !== null
          ? 'measured'
          : 'unknown';
    const source = typeof rawMeta.source === 'string' ? rawMeta.source : defaultSource;
    const rest = { ...value };
    delete rest.value;
    delete rest.meta;
    return { value: v, meta: { ...rest, quality, source } };
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { value, meta: { quality: 'measured', source: defaultSource } };
  }
  return { value: null, meta: { quality: 'unknown', source: fallbackSource } };
}

function inferCapacityLevel(bp: number | null, powerSource: string): PowerSnapshot['capacityLevel'] {
  if (bp === null) return powerSource === 'ac' || powerSource === 'usb' || powerSource === 'dock' ? 'full' : 'unknown';
  if (bp <= 10) return 'critical';
  if (bp <= 20) return 'low';
  if (bp <= 60) return 'normal';
  if (bp < 95) return 'high';
  return 'full';
}

function inferThermalStatusFromTemp(tempC: number | null): z.infer<typeof ThermalStatusSchema> {
  if (tempC === null) return 'nominal';
  if (tempC >= 95) return 'critical';
  if (tempC >= 85) return 'serious';
  if (tempC >= 75) return 'fair';
  return 'nominal';
}

export function preprocessPowerSnapshotInput(
  input: unknown,
  fallbackNodeId?: string,
  fallbackCapacityWh?: number,
): Record<string, unknown> {
  const raw: Record<string, unknown> = isObj(input) ? { ...input } : {};
  const nowMs = Date.now();
  const collectedAt =
    typeof raw.collectedAt === 'string' && raw.collectedAt
      ? raw.collectedAt
      : typeof raw.timestamp === 'string' && raw.timestamp
        ? raw.timestamp
        : new Date(nowMs).toISOString();
  const collectedMs = Date.parse(collectedAt);
  const expiresAt =
    typeof raw.expiresAt === 'string' && raw.expiresAt
      ? raw.expiresAt
      : new Date((Number.isFinite(collectedMs) ? collectedMs : nowMs) + 60_000).toISOString();

  // batteryPercent resolution: explicit batteryPercent (object/number) > socPercent > null
  let bpMetric: { value: number | null; meta: MetricMeta };
  if (raw.batteryPercent !== undefined && raw.batteryPercent !== null) {
    bpMetric = wrapMetric(raw.batteryPercent, 'batteryPercent');
  } else if (typeof raw.socPercent === 'number' && Number.isFinite(raw.socPercent)) {
    bpMetric = { value: raw.socPercent, meta: { quality: 'measured', source: 'socPercent' } };
  } else {
    bpMetric = { value: null, meta: { quality: 'unknown', source: 'unavailable' } };
  }
  // Respect unknown quality: never treat an unmeasured or explicitly unknown batteryPercent as known SOC.
  const bpVal = bpMetric.meta.quality === 'unknown' ? null : bpMetric.value;

  const hasChargingState = typeof raw.chargingState === 'string';
  const powerSource: PowerSnapshot['powerSource'] =
    typeof raw.powerSource === 'string'
      ? (raw.powerSource as PowerSnapshot['powerSource'])
      : raw.isCharging === true || raw.chargingState === 'charging'
        ? 'ac'
        : bpVal !== null
          ? 'battery'
          : 'unknown';

  const isCharging =
    typeof raw.isCharging === 'boolean'
      ? raw.isCharging
      : raw.chargingState === 'charging' ||
        raw.chargingState === 'full' ||
        powerSource === 'ac' ||
        powerSource === 'dock' ||
        powerSource === 'usb';

  const chargingState: PowerSnapshot['chargingState'] = hasChargingState
    ? (raw.chargingState as PowerSnapshot['chargingState'])
    : isCharging
      ? powerSource === 'ac' || powerSource === 'usb' || powerSource === 'dock'
        ? bpVal !== null && bpVal >= 100
          ? 'full'
          : bpVal === null
            ? 'full'
            : 'charging'
        : 'charging'
      : powerSource === 'battery' || bpVal !== null
        ? 'discharging'
        : 'not_charging';

  const netDischarging =
    typeof raw.netDischarging === 'boolean'
      ? raw.netDischarging
      : powerSource === 'battery'
        ? true
        : powerSource === 'ac' || powerSource === 'usb' || powerSource === 'dock'
          ? false
          : chargingState === 'discharging' && !isCharging;

  const fullCapMetric = wrapMetric(
    raw.usableFullCapacityWh,
    'usableFullCapacityWh',
    fallbackCapacityWh ? 'default_capacity' : 'unavailable',
  );
  if (fullCapMetric.value === null && typeof raw.fullCapacityWh === 'number') {
    fullCapMetric.value = raw.fullCapacityWh;
    fullCapMetric.meta = { quality: 'estimated', source: 'fullCapacityWh' };
  }
  if (fullCapMetric.value === null && fallbackCapacityWh !== undefined && bpVal !== null) {
    fullCapMetric.value = fallbackCapacityWh;
    fullCapMetric.meta = { quality: 'estimated', source: 'default_capacity' };
  }

  const availMetric = wrapMetric(raw.availableEnergyWh, 'availableEnergyWh');
  if (availMetric.value === null && bpVal !== null && fullCapMetric.value !== null && fullCapMetric.value > 0) {
    availMetric.value = (bpVal / 100) * fullCapMetric.value;
    availMetric.meta = { quality: 'estimated', source: 'soc_x_capacity' };
  }

  const dischargeMetric = wrapMetric(
    raw.dischargeWatts !== undefined ? raw.dischargeWatts : raw.wattDrawEstimate,
    'dischargeWatts',
  );

  const socPercent =
    typeof raw.socPercent === 'number' && Number.isFinite(raw.socPercent)
      ? Math.min(100, Math.max(0, raw.socPercent))
      : bpVal !== null
        ? Math.min(100, Math.max(0, bpVal))
        : null;
  // When batteryPercent explicitly declares unknown quality, prefer null socPercent over stale flat value.
  const effectiveSocPercent =
    isObj(raw.batteryPercent) && raw.batteryPercent.meta && isObj(raw.batteryPercent.meta) && raw.batteryPercent.meta.quality === 'unknown'
      ? bpVal !== null ? Math.min(100, Math.max(0, bpVal)) : null
      : socPercent;

  const thermalRaw = isObj(raw.thermal) ? raw.thermal : {};
  const tempC =
    typeof thermalRaw.tempC === 'number'
      ? thermalRaw.tempC
      : typeof raw.temperatureC === 'number'
        ? raw.temperatureC
        : null;
  const thermalQualityRaw = thermalRaw.quality ?? (isObj(thermalRaw.meta) ? thermalRaw.meta.quality : undefined);
  const thermalQuality =
    thermalQualityRaw === 'measured' || thermalQualityRaw === 'estimated' || thermalQualityRaw === 'unknown'
      ? thermalQualityRaw
      : tempC !== null
        ? 'measured'
        : 'unknown';
  const thermalStatus = ThermalStatusSchema.safeParse(thermalRaw.status).success
    ? (thermalRaw.status as PowerSnapshot['thermal']['status'])
    : typeof raw.thermalStatus === 'string' && ThermalStatusSchema.safeParse(raw.thermalStatus).success
      ? (raw.thermalStatus as PowerSnapshot['thermal']['status'])
      : inferThermalStatusFromTemp(tempC);

  const healthRaw = isObj(raw.health) ? raw.health : {};
  const loadRaw = isObj(raw.systemLoad) ? raw.systemLoad : {};

  const capacityLevel = CapacityLevelSchema.safeParse(raw.capacityLevel).success
    ? (raw.capacityLevel as PowerSnapshot['capacityLevel'])
    : inferCapacityLevel(bpVal, powerSource);

  const adapterOrInputQuality =
    raw.adapterOrInputQuality === 'adequate' || raw.adapterOrInputQuality === 'limited' || raw.adapterOrInputQuality === 'unknown'
      ? raw.adapterOrInputQuality
      : powerSource === 'ac'
        ? 'adequate'
        : 'unknown';
  const nodeId =
    typeof raw.nodeId === 'string' && raw.nodeId
      ? raw.nodeId
      : fallbackNodeId && fallbackNodeId
        ? fallbackNodeId
        : 'local';

  const out: Record<string, unknown> = { ...raw };
  delete out.batteryPercent;
  delete out.availableEnergyWh;
  delete out.usableFullCapacityWh;
  delete out.dischargeWatts;
  delete out.estimatedRuntimeSec;

  return {
    ...out,
    nodeId,
    collectedAt,
    expiresAt,
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : collectedAt,
    source: typeof raw.source === 'string' && raw.source ? raw.source : 'energy-core',
    socPercent: effectiveSocPercent,
    isCharging,
    powerSource,
    chargingState,
    netDischarging,
    batteryPercent: bpMetric,
    availableEnergyWh: availMetric,
    usableFullCapacityWh: fullCapMetric,
    dischargeWatts: dischargeMetric,
    estimatedRuntimeSec: wrapMetric(raw.estimatedRuntimeSec, 'estimatedRuntimeSec'),
    adapterOrInputQuality,
    batterySaverOn: typeof raw.batterySaverOn === 'boolean' ? raw.batterySaverOn : null,
    capacityLevel,
    thermal: { status: thermalStatus, tempC, quality: thermalQuality },
    health: {
      cycleCount: typeof healthRaw.cycleCount === 'number' ? healthRaw.cycleCount : null,
      fullChargeDesignRatio: typeof healthRaw.fullChargeDesignRatio === 'number' ? healthRaw.fullChargeDesignRatio : null,
    },
    systemLoad: {
      cpuUtil: typeof loadRaw.cpuUtil === 'number' ? loadRaw.cpuUtil : null,
      gpuUtil: typeof loadRaw.gpuUtil === 'number' ? loadRaw.gpuUtil : null,
      memAvailableBytes: typeof loadRaw.memAvailableBytes === 'number' ? loadRaw.memAvailableBytes : null,
    },
  };
}

/**
 * PowerSnapshot schema. Accepts both rich nested V={value, meta} structure and flat numeric inputs
 * (e.g. { socPercent: 80, isCharging: true }) and normalizes to the canonical rich structure.
 */
export const PowerSnapshotSchema = z.preprocess(
  (input) => preprocessPowerSnapshotInput(input),
  BasePowerSnapshotSchema,
);

export function normalizePowerSnapshot(
  input: unknown,
  defaultNodeId?: string,
  fallbackFullCapacityWh?: number,
): PowerSnapshot {
  try {
    const prepared = preprocessPowerSnapshotInput(input, defaultNodeId, fallbackFullCapacityWh);
    return BasePowerSnapshotSchema.parse(prepared);
  } catch (err) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Invalid PowerSnapshot input', {
      cause: err,
      retryable: false,
    });
  }
}

export function makeDefaultDesktopSnapshot(nodeId: string): PowerSnapshot {
  return normalizePowerSnapshot(
    {
      nodeId,
      powerSource: 'ac',
      chargingState: 'full',
      isCharging: false,
      netDischarging: false,
      socPercent: null,
      batteryPercent: { value: null, meta: { quality: 'measured', source: 'no_battery_desktop' } },
      capacityLevel: 'full',
      adapterOrInputQuality: 'adequate',
      batterySaverOn: false,
      thermal: { status: 'nominal', tempC: null, quality: 'measured' },
      source: 'default_desktop',
    },
    nodeId,
  );
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import {
  EnergyModeSchema,
  makeDefaultDesktopSnapshot,
  normalizePowerSnapshot,
  type EnergyMode,
  type PowerSnapshot,
} from './snapshot.js';

export type ComputeClass = 'light' | 'cpu_heavy' | 'gpu_req' | 'npu_opt';

export interface EstimateProfile {
  computeClass?: ComputeClass;
  unitId?: string;
  modelId?: string;
  sizeBucket?: string;
  expectedDurationSec?: number;
  defaultWattsHint?: number;
}

export interface TaskEnergyEstimate {
  runtimeSec: { expected: number; conservative: number };
  energyWh: { min: number; expected: number; conservative: number };
  confidence: 'low' | 'medium' | 'high';
  expectedWatts: number;
  samples: number;
  source: 'template' | 'history';
  key: string;
}

export interface EnergyReservation {
  reservationId: string;
  taskId: string;
  energyWh: number;
  validUntilTaskStart: number;
  state: 'active' | 'released' | 'expired';
  validUntil?: number;
}

export interface BudgetState {
  acPower: boolean;
  battery_unknown?: boolean;
  E_now: number | null;
  E_reserve: number;
  E_committed: number;
  E_allocatable: number;
  reservePercent: number;
  usableFullCapacityWh: number | null;
  estimatedRuntimeSec: number | null;
  currencyNote?: string;
}

export interface EnergyConstraintResult {
  allowed: boolean;
  reason?: string;
  hardConstraints: string[];
  thermalStatus: string;
}

interface HistoryRow {
  key: string;
  samples: number;
  ewma_watts: number;
  ewma_duration_sec: number;
  m2: number;
}

const TEMPLATE_WATTS: Record<ComputeClass, number> = {
  light: 8,
  cpu_heavy: 45,
  gpu_req: 120,
  npu_opt: 18,
};

const MIGRATIONS = [
  {
    version: 5000,
    name: 'energy_core_init',
    sql: `
      CREATE TABLE IF NOT EXISTS power_snapshots (
        node_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS energy_history (
        key TEXT PRIMARY KEY,
        samples INTEGER NOT NULL,
        ewma_watts REAL NOT NULL,
        ewma_duration_sec REAL NOT NULL,
        m2 REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS energy_reservations (
        reservation_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        energy_wh REAL NOT NULL,
        state TEXT NOT NULL,
        valid_until INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        released_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_energy_reservations_state ON energy_reservations(state, valid_until);
    `,
  },
  {
    version: 5001,
    name: 'energy_core_meta',
    sql: `
      CREATE TABLE IF NOT EXISTS energy_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
];

function isAcPowerSource(s: PowerSnapshot): boolean {
  if (s.powerSource === 'ac' || s.powerSource === 'usb' || s.powerSource === 'dock') return true;
  if ((s.chargingState === 'charging' || s.chargingState === 'full') && !s.netDischarging && s.powerSource !== 'battery') {
    return true;
  }
  return false;
}

export class EnergyCore {
  readonly nodeId: string;
  readonly db: SqliteDb;
  readonly reservePercent: number;
  readonly defaultFullCapacityWh: number;

  private readonly ownsDb: boolean;
  private sampler?: () => Promise<PowerSnapshot | Record<string, unknown>> | PowerSnapshot | Record<string, unknown>;
  private baselineWatts: number;
  private dischargeHighStreak = 0;
  private lastEstimatedWatts?: number;
  private readonly onRecalibrate?: (info: { recalibrate: true; adjustedEremainingEst: number }) => void;

  constructor(opts: {
    nodeId: string;
    db?: SqliteDb;
    reservePercent?: number;
    defaultFullCapacityWh?: number;
    onRecalibrate?: (info: { recalibrate: true; adjustedEremainingEst: number }) => void;
  }) {
    if (!opts || typeof opts.nodeId !== 'string' || !opts.nodeId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'EnergyCore requires nodeId');
    }
    this.nodeId = opts.nodeId;
    this.ownsDb = !opts.db;
    if (opts.db) {
      this.db = opts.db;
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-energy-${opts.nodeId}-`));
      this.db = new SqliteDb(path.join(dir, 'energy.db'));
    }
    this.reservePercent = typeof opts.reservePercent === 'number' ? opts.reservePercent : 0.2;
    this.defaultFullCapacityWh =
      typeof opts.defaultFullCapacityWh === 'number' && opts.defaultFullCapacityWh > 0
        ? opts.defaultFullCapacityWh
        : 60;
    this.baselineWatts = 20;
    this.onRecalibrate = opts.onRecalibrate;
    this.db.migrate(MIGRATIONS);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  setSnapshot(snapshot: unknown): PowerSnapshot {
    const rawNodeId =
      snapshot && typeof snapshot === 'object' && typeof (snapshot as { nodeId?: unknown }).nodeId === 'string'
        ? (snapshot as { nodeId: string }).nodeId
        : this.nodeId;
    const normalized = normalizePowerSnapshot(snapshot, rawNodeId, this.defaultFullCapacityWh);
    const staleCleared: Record<string, unknown> = { ...normalized };
    delete staleCleared.stale;
    const clean = normalizePowerSnapshot(staleCleared, rawNodeId, this.defaultFullCapacityWh);
    this.db.raw.prepare(
        'INSERT INTO power_snapshots (node_id, snapshot_json, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(node_id) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at',
      )
      .run(rawNodeId, JSON.stringify(clean), Date.now());
    return clean;
  }

  private readStoredSnapshot(): PowerSnapshot | null {
    const row = this.db.raw.prepare('SELECT snapshot_json FROM power_snapshots WHERE node_id = ?')
      .get(this.nodeId) as { snapshot_json: string } | undefined;
    if (row) return JSON.parse(row.snapshot_json) as PowerSnapshot;
    const anyRow = this.db.raw.prepare('SELECT snapshot_json FROM power_snapshots ORDER BY updated_at DESC LIMIT 1')
      .get() as { snapshot_json: string } | undefined;
    return anyRow ? (JSON.parse(anyRow.snapshot_json) as PowerSnapshot) : null;
  }

  private isExpired(s: PowerSnapshot): boolean {
    const exp = Date.parse(s.expiresAt);
    return Number.isFinite(exp) && exp <= Date.now();
  }

  getPowerSnapshot(): PowerSnapshot | Promise<PowerSnapshot> {
    const stored = this.readStoredSnapshot();
    if (!stored) {
      if (this.sampler) return this.refreshSnapshot();
      return makeDefaultDesktopSnapshot(this.nodeId);
    }
    if (this.isExpired(stored)) {
      if (this.sampler) return this.refreshSnapshot();
      return { ...stored, stale: true };
    }
    return { ...stored, stale: false };
  }

  setPowerSampler(
    fn: (() => Promise<PowerSnapshot | Record<string, unknown>> | PowerSnapshot | Record<string, unknown>) | undefined,
  ): void {
    this.sampler = fn;
  }

  async refreshSnapshot(): Promise<PowerSnapshot> {
    if (this.sampler) {
      const sampled = await this.sampler();
      const saved = this.setSnapshot(sampled);
      return { ...saved, stale: false };
    }
    return this.getPowerSnapshotSync();
  }

  private getPowerSnapshotSync(): PowerSnapshot {
    const stored = this.readStoredSnapshot();
    if (!stored) return makeDefaultDesktopSnapshot(this.nodeId);
    if (this.isExpired(stored)) return { ...stored, stale: true };
    return { ...stored, stale: false };
  }

  private historyKey(profile: {
    unitId?: string;
    modelId?: string;
    sizeBucket?: string;
    computeClass?: string;
  }): string {
    return `${profile.unitId ?? '-'}:${profile.modelId ?? '-'}:${profile.sizeBucket ?? 'default'}:${profile.computeClass ?? 'light'}`;
  }

  estimateTaskEnergy(profile: EstimateProfile = {}): TaskEnergyEstimate {
    const computeClass: ComputeClass = profile.computeClass ?? 'light';
    const priorWatts = TEMPLATE_WATTS[computeClass] ?? TEMPLATE_WATTS.light;
    const key = this.historyKey({ ...profile, computeClass });
    const row = this.db.raw.prepare('SELECT key, samples, ewma_watts, ewma_duration_sec, m2 FROM energy_history WHERE key = ?')
      .get(key) as HistoryRow | undefined;

    const samples = row ? Number(row.samples) : 0;
    const hasHistory = Boolean(row) && samples > 0;
    const expectedWatts = hasHistory
      ? Number(row!.ewma_watts)
      : typeof profile.defaultWattsHint === 'number' && profile.defaultWattsHint > 0
        ? profile.defaultWattsHint
        : priorWatts;
    const expectedRuntimeSec =
      typeof profile.expectedDurationSec === 'number' && profile.expectedDurationSec > 0
        ? profile.expectedDurationSec
        : hasHistory && Number(row!.ewma_duration_sec) > 0
          ? Number(row!.ewma_duration_sec)
          : 60;

    let varianceFactor = 1.4;
    if (hasHistory && samples >= 5) {
      const variance = Math.max(0, Number(row!.m2));
      const stddev = Math.sqrt(variance);
      if (expectedWatts > 0 && stddev / expectedWatts > 0.35) varianceFactor = 1.5;
    }

    const expectedWh = (expectedWatts * expectedRuntimeSec) / 3600;
    const confidence: TaskEnergyEstimate['confidence'] =
      samples >= 30 ? 'high' : samples >= 5 ? 'medium' : 'low';

    this.lastEstimatedWatts = expectedWatts;
    this.baselineWatts = expectedWatts;

    return {
      runtimeSec: {
        expected: expectedRuntimeSec,
        conservative: expectedRuntimeSec * varianceFactor,
      },
      energyWh: {
        min: expectedWh * 0.8,
        expected: expectedWh,
        conservative: expectedWh * varianceFactor,
      },
      confidence,
      expectedWatts,
      samples,
      source: hasHistory ? 'history' : 'template',
      key,
    };
  }

  recordExecutionEnergy(input: {
    unitId?: string;
    modelId?: string;
    sizeBucket?: string;
    computeClass?: ComputeClass;
    durationSec: number;
    avgWatts: number;
  }): void {
    if (
      !input ||
      typeof input.durationSec !== 'number' ||
      !(input.durationSec > 0) ||
      typeof input.avgWatts !== 'number' ||
      !(input.avgWatts >= 0) ||
      !Number.isFinite(input.durationSec) ||
      !Number.isFinite(input.avgWatts)
    ) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'recordExecutionEnergy requires positive durationSec and non-negative avgWatts');
    }
    const key = this.historyKey(input);
    const alpha = 0.3;
    this.db.tx(() => {
      const existing = this.db.raw.prepare('SELECT key, samples, ewma_watts, ewma_duration_sec, m2 FROM energy_history WHERE key = ?')
        .get(key) as HistoryRow | undefined;
      const nowIso = new Date().toISOString();
      if (!existing) {
        this.db.raw.prepare(
            'INSERT INTO energy_history (key, samples, ewma_watts, ewma_duration_sec, m2, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(key, 1, input.avgWatts, input.durationSec, 0, nowIso);
        return;
      }
      const samples = Number(existing.samples) + 1;
      const prevEwma = Number(existing.ewma_watts);
      const newEwma = alpha * input.avgWatts + (1 - alpha) * prevEwma;
      const newDur = alpha * input.durationSec + (1 - alpha) * Number(existing.ewma_duration_sec);
      // EWMA variance recursion: var_t = (1-alpha) * (var_{t-1} + alpha * (x - mean_{t-1})^2)
      const prevVar = Number(existing.m2);
      const newVar = (1 - alpha) * (prevVar + alpha * Math.pow(input.avgWatts - prevEwma, 2));
      this.db.raw.prepare(
          'UPDATE energy_history SET samples = ?, ewma_watts = ?, ewma_duration_sec = ?, m2 = ?, updated_at = ? WHERE key = ?',
        )
        .run(samples, newEwma, newDur, newVar, nowIso, key);
    });
  }

  private sumCommitted(nowMs = Date.now()): number {
    const row = this.db.raw.prepare(
        "SELECT COALESCE(SUM(energy_wh), 0) AS total FROM energy_reservations WHERE state = 'active' AND valid_until > ?",
      )
      .get(nowMs) as { total: number };
    return Number(row?.total ?? 0);
  }

  getBudgetState(snapshot?: unknown): BudgetState {
    const snap: PowerSnapshot = snapshot
      ? normalizePowerSnapshot(snapshot, this.nodeId, this.defaultFullCapacityWh)
      : this.getPowerSnapshotSync();
    const ac = isAcPowerSource(snap);
    const committed = this.sumCommitted();

    if (ac) {
      return {
        acPower: true,
        E_now: snap.availableEnergyWh.value,
        E_reserve: 0,
        E_committed: committed,
        E_allocatable: Number.POSITIVE_INFINITY,
        reservePercent: this.reservePercent,
        usableFullCapacityWh: snap.usableFullCapacityWh.value,
        estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
      };
    }

    const fullCap = snap.usableFullCapacityWh.value ?? this.defaultFullCapacityWh;
    const reserve = fullCap * this.reservePercent;
    let eNow = snap.availableEnergyWh.value;
    if (eNow === null && snap.batteryPercent.value !== null) {
      eNow = (snap.batteryPercent.value / 100) * fullCap;
    }

    if (eNow === null) {
      return {
        acPower: false,
        battery_unknown: true,
        currencyNote: 'battery_unknown',
        E_now: null,
        E_reserve: reserve,
        E_committed: committed,
        E_allocatable: 0,
        reservePercent: this.reservePercent,
        usableFullCapacityWh: fullCap,
        estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
      };
    }

    const allocatable = Math.max(0, eNow - reserve - committed);
    return {
      acPower: false,
      E_now: eNow,
      E_reserve: reserve,
      E_committed: committed,
      E_allocatable: allocatable,
      reservePercent: this.reservePercent,
      usableFullCapacityWh: fullCap,
      estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
    };
  }

  reserveEnergy(input: { taskId: string; energyWh: number; ttlMs?: number }): EnergyReservation {
    if (!input || typeof input.taskId !== 'string' || !input.taskId || !(input.energyWh >= 0) || !Number.isFinite(input.energyWh)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'reserveEnergy requires taskId and non-negative energyWh');
    }
    const ttlMs = typeof input.ttlMs === 'number' && input.ttlMs > 0 ? input.ttlMs : 10 * 60 * 1000;
    const nowMs = Date.now();
    const validUntil = nowMs + ttlMs;
    const reservationId = `res_${randomUUID()}`;
    this.db.raw.prepare(
        "INSERT INTO energy_reservations (reservation_id, task_id, energy_wh, state, valid_until, created_at, released_at) VALUES (?, ?, ?, 'active', ?, ?, NULL)",
      )
      .run(reservationId, input.taskId, input.energyWh, validUntil, new Date(nowMs).toISOString());
    return {
      reservationId,
      taskId: input.taskId,
      energyWh: input.energyWh,
      validUntilTaskStart: validUntil,
      state: 'active',
      validUntil,
    };
  }

  releaseReservation(reservationId: string, actualWh?: number): void {
    const nowIso = new Date().toISOString();
    if (typeof actualWh === 'number' && Number.isFinite(actualWh) && actualWh >= 0) {
      this.db.raw.prepare(
          "UPDATE energy_reservations SET state = 'released', released_at = ?, energy_wh = ? WHERE reservation_id = ?",
        )
        .run(nowIso, actualWh, reservationId);
    } else {
      this.db.raw.prepare(
          "UPDATE energy_reservations SET state = 'released', released_at = ? WHERE reservation_id = ?",
        )
        .run(nowIso, reservationId);
    }
  }

  getEnergyConstraint(
    opts: { taskEnergyWh?: number; allowEmergencyReserve?: boolean; taskDurationSec?: number } = {},
  ): EnergyConstraintResult {
    const snap = this.getPowerSnapshotSync();
    const thermalStatus = snap.thermal.status;
    const hardConstraints: string[] = [];
    const ac = isAcPowerSource(snap);
    const mode = this.getMode();

    if (thermalStatus === 'critical') {
      hardConstraints.push('thermal_critical');
    }

    const emergencyProtected =
      !opts.allowEmergencyReserve &&
      (mode === 'Emergency Reserve' || (snap.capacityLevel === 'critical' && !ac));
    if (emergencyProtected) {
      hardConstraints.push('emergency_reserve_protected');
    }

    if (!ac) {
      const budget = this.getBudgetState(snap);
      const energyExceeded =
        (typeof opts.taskEnergyWh === 'number' && opts.taskEnergyWh > budget.E_allocatable) ||
        budget.battery_unknown === true && typeof opts.taskEnergyWh === 'number';
      const runtimeExceeded =
        typeof opts.taskDurationSec === 'number' &&
        snap.estimatedRuntimeSec.value !== null &&
        opts.taskDurationSec > snap.estimatedRuntimeSec.value;
      if (energyExceeded || runtimeExceeded) {
        hardConstraints.push('energy_budget_exceeded');
      }
    }

    const reason = hardConstraints[0];
    return {
      allowed: hardConstraints.length === 0,
      ...(reason ? { reason } : {}),
      hardConstraints,
      thermalStatus,
    };
  }

  getMode(): EnergyMode {
    const row = this.db.raw.prepare("SELECT value FROM energy_meta WHERE key = 'mode'").get() as { value: string } | undefined;
    if (row) {
      const parsed = EnergyModeSchema.safeParse(row.value);
      if (parsed.success) return parsed.data;
    }
    return 'Balanced';
  }

  setMode(mode: EnergyMode): void {
    const parsed = EnergyModeSchema.safeParse(mode);
    if (!parsed.success) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Unsupported energy mode: ${String(mode)}`, {
        retryable: false,
      });
    }
    this.db.raw.prepare(
        'INSERT INTO energy_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run('mode', parsed.data);
  }

  observeDischargeRate(actualWatts: number): {
    recalibrate: boolean;
    adjustedEremainingEst: number;
    estimatedWatts: number;
    consecutiveHighCycles: number;
  } {
    if (typeof actualWatts !== 'number' || !(actualWatts >= 0) || !Number.isFinite(actualWatts)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'observeDischargeRate requires non-negative finite watts');
    }
    const storedDischarge = this.getPowerSnapshotSync().dischargeWatts.value;
    const refWatts =
      this.lastEstimatedWatts ?? (storedDischarge !== null && storedDischarge > 0 ? storedDischarge : actualWatts);
    let recalibrate = false;
    if (actualWatts > 1.5 * refWatts) {
      this.dischargeHighStreak += 1;
    } else {
      this.dischargeHighStreak = 0;
      this.baselineWatts = 0.7 * refWatts + 0.3 * actualWatts;
      this.lastEstimatedWatts = this.baselineWatts;
    }

    if (this.dischargeHighStreak >= 2) {
      recalibrate = true;
      this.dischargeHighStreak = 0;
      this.baselineWatts = actualWatts;
      this.lastEstimatedWatts = actualWatts;
    }

    const snap = this.getPowerSnapshotSync();
    const budget = this.getBudgetState(snap);
    const remainingWh = budget.E_now;
    const rateWatts = Math.max(actualWatts, 0.1);
    const adjustedRuntimeSec = remainingWh !== null ? (remainingWh * 3600) / rateWatts : (snap.estimatedRuntimeSec.value ?? 0);
    const info = { recalibrate: true as const, adjustedEremainingEst: adjustedRuntimeSec };
    if (recalibrate) {
      this.onRecalibrate?.(info);
    }

    return {
      recalibrate,
      adjustedEremainingEst: adjustedRuntimeSec,
      estimatedWatts: recalibrate ? actualWatts : refWatts,
      consecutiveHighCycles: this.dischargeHighStreak,
    };
  }
}

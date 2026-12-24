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

export interface EnergySettlementResult {
  reservationId: string;
  taskId: string;
  reservedWh: number;
  actualWh: number;
  deltaWh: number;
  released: boolean;
  settledAt: string;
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
  batterySaverOn?: boolean | null;
  thermalStatus?: string;
  snapshot?: PowerSnapshot;
}

export interface EnergyConstraintResult {
  allowed: boolean;
  reason?: string;
  reasons: string[];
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
  {
    version: 5002,
    name: 'energy_execution_ledger',
    sql: `
      CREATE TABLE IF NOT EXISTS energy_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        reservation_id TEXT,
        history_key TEXT,
        reserved_wh REAL,
        actual_wh REAL,
        delta_wh REAL,
        duration_sec REAL,
        avg_watts REAL,
        energy_wh REAL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_energy_executions_res ON energy_executions(reservation_id);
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
  reservePercent: number;
  defaultFullCapacityWh: number;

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

  /** Incremental runtime tuning; defaults preserve historical values (0.2 / 60Wh). */
  configure(opts: { reservePercent?: number; defaultFullCapacityWh?: number } = {}): void {
    if (typeof opts.reservePercent === 'number' && Number.isFinite(opts.reservePercent)) {
      this.reservePercent = opts.reservePercent;
    }
    if (typeof opts.defaultFullCapacityWh === 'number' && Number.isFinite(opts.defaultFullCapacityWh) && opts.defaultFullCapacityWh > 0) {
      this.defaultFullCapacityWh = opts.defaultFullCapacityWh;
    }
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
    durationSec?: number;
    durationMs?: number;
    avgWatts?: number;
    energyWh?: number;
  }): void {
    if (!input) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'recordExecutionEnergy requires input');
    }
    const durationSec =
      typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec > 0
        ? input.durationSec
        : typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0
          ? input.durationMs / 1000
          : NaN;
    const avgWatts =
      typeof input.avgWatts === 'number' && Number.isFinite(input.avgWatts) && input.avgWatts >= 0
        ? input.avgWatts
        : typeof input.energyWh === 'number' && Number.isFinite(input.energyWh) && input.energyWh >= 0 && durationSec > 0
          ? (input.energyWh * 3600) / durationSec
          : NaN;
    if (!(durationSec > 0) || !(avgWatts >= 0) || !Number.isFinite(avgWatts)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'recordExecutionEnergy requires positive durationSec/durationMs and non-negative avgWatts (or derivable from energyWh)');
    }
    const computeClass = input.computeClass ?? 'light';
    const key = this.historyKey({ ...input, computeClass });
    const energyWh =
      typeof input.energyWh === 'number' && Number.isFinite(input.energyWh) && input.energyWh >= 0
        ? input.energyWh
        : (avgWatts * durationSec) / 3600;
    const alpha = 0.3;
    this.db.tx(() => {
      const existing = this.db.raw.prepare('SELECT key, samples, ewma_watts, ewma_duration_sec, m2 FROM energy_history WHERE key = ?')
        .get(key) as HistoryRow | undefined;
      const nowIso = new Date().toISOString();
      if (!existing) {
        this.db.raw.prepare(
            'INSERT INTO energy_history (key, samples, ewma_watts, ewma_duration_sec, m2, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(key, 1, avgWatts, durationSec, 0, nowIso);
      } else {
        const samples = Number(existing.samples) + 1;
        const prevEwma = Number(existing.ewma_watts);
        const newEwma = alpha * avgWatts + (1 - alpha) * prevEwma;
        const newDur = alpha * durationSec + (1 - alpha) * Number(existing.ewma_duration_sec);
        // EWMA variance recursion: var_t = (1-alpha) * (var_{t-1} + alpha * (x - mean_{t-1})^2)
        const prevVar = Number(existing.m2);
        const newVar = (1 - alpha) * (prevVar + alpha * Math.pow(avgWatts - prevEwma, 2));
        this.db.raw.prepare(
            'UPDATE energy_history SET samples = ?, ewma_watts = ?, ewma_duration_sec = ?, m2 = ?, updated_at = ? WHERE key = ?',
          )
          .run(samples, newEwma, newDur, newVar, nowIso, key);
      }
      this.db.raw.prepare(
          'INSERT INTO energy_executions (kind, reservation_id, history_key, reserved_wh, actual_wh, delta_wh, duration_sec, avg_watts, energy_wh, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run('execution', null, key, null, null, null, durationSec, avgWatts, energyWh, nowIso);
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
    const mode = this.getMode();
    const saverActive = mode === 'Battery Saver' || snap.batterySaverOn === true;
    // Battery Saver tightens allocatable budget by raising the protected reserve floor to 40%.
    const effectiveReservePercent = saverActive ? Math.max(this.reservePercent, 0.4) : this.reservePercent;

    if (ac) {
      return {
        acPower: true,
        E_now: snap.availableEnergyWh.value,
        E_reserve: 0,
        E_committed: committed,
        E_allocatable: Number.POSITIVE_INFINITY,
        reservePercent: effectiveReservePercent,
        usableFullCapacityWh: snap.usableFullCapacityWh.value,
        estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
        batterySaverOn: snap.batterySaverOn,
        thermalStatus: snap.thermal.status,
        snapshot: snap,
      };
    }

    const rawFullCap = snap.usableFullCapacityWh.value ?? this.defaultFullCapacityWh;
    const ratio = snap.health.fullChargeDesignRatio;
    // Apply health design ratio (fullCharge/designCapacity) to shrink usable full capacity.
    const fullCap = typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? rawFullCap * ratio : rawFullCap;
    const reserve = fullCap * effectiveReservePercent;
    let eNow = snap.availableEnergyWh.value;
    if (eNow === null && snap.batteryPercent.value !== null) {
      eNow = (snap.batteryPercent.value / 100) * fullCap;
    } else if (eNow !== null && typeof ratio === 'number' && ratio > 0) {
      // Remaining energy cannot exceed the health-adjusted usable full capacity.
      eNow = Math.min(eNow, fullCap);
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
        reservePercent: effectiveReservePercent,
        usableFullCapacityWh: fullCap,
        estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
        batterySaverOn: snap.batterySaverOn,
        thermalStatus: snap.thermal.status,
        snapshot: snap,
      };
    }

    const allocatable = Math.max(0, eNow - reserve - committed);
    return {
      acPower: false,
      E_now: eNow,
      E_reserve: reserve,
      E_committed: committed,
      E_allocatable: allocatable,
      reservePercent: effectiveReservePercent,
      usableFullCapacityWh: fullCap,
      estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
      batterySaverOn: snap.batterySaverOn,
      thermalStatus: snap.thermal.status,
      snapshot: snap,
    };
  }

  reserveEnergy(input: {
    taskId: string;
    energyWh: number;
    ttlMs?: number;
    reservationId?: string;
  }): EnergyReservation {
    if (!input || typeof input.taskId !== 'string' || !input.taskId || !(input.energyWh >= 0) || !Number.isFinite(input.energyWh)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'reserveEnergy requires taskId and non-negative energyWh');
    }
    const ttlMs = typeof input.ttlMs === 'number' && input.ttlMs > 0 ? input.ttlMs : 10 * 60 * 1000;
    return this.db.tx(() => {
      const nowMs = Date.now();
      // Idempotent replay: return existing reservation without double counting E_committed.
      if (typeof input.reservationId === 'string' && input.reservationId) {
        const existing = this.db.raw.prepare(
            'SELECT reservation_id, task_id, energy_wh, state, valid_until FROM energy_reservations WHERE reservation_id = ?',
          )
          .get(input.reservationId) as
          | { reservation_id: string; task_id: string; energy_wh: number; state: 'active' | 'released' | 'expired'; valid_until: number }
          | undefined;
        if (existing) {
          if (existing.task_id !== input.taskId || Number(existing.energy_wh) !== input.energyWh) {
            throw new PigException('PIG_CONFLICT', `reservationId ${input.reservationId} already exists with different parameters`, {
              retryable: false,
            });
          }
          const state = existing.state === 'active' && Number(existing.valid_until) <= nowMs ? 'expired' : existing.state;
          return {
            reservationId: existing.reservation_id,
            taskId: existing.task_id,
            energyWh: Number(existing.energy_wh),
            validUntilTaskStart: Number(existing.valid_until),
            state,
            validUntil: Number(existing.valid_until),
          };
        }
      }

      // Recompute budget inside the transaction (BEGIN IMMEDIATE serializes concurrent writers).
      const budget = this.getBudgetState();
      if (!budget.acPower && (input.energyWh > budget.E_allocatable || (budget.battery_unknown && input.energyWh > 0))) {
        throw new PigException(
          'PIG_ENERGY_CONSTRAINT',
          `Energy reservation rejected: requested ${input.energyWh}Wh > E_allocatable ${budget.E_allocatable}Wh`,
          {
            retryable: true,
            details: {
              requestedWh: input.energyWh,
              E_allocatable: budget.E_allocatable,
              E_committed: budget.E_committed,
              E_now: budget.E_now,
              battery_unknown: budget.battery_unknown === true,
            },
          },
        );
      }

      const validUntil = nowMs + ttlMs;
      const reservationId = input.reservationId || `res_${randomUUID()}`;
      this.db.raw.prepare(
          "INSERT INTO energy_reservations (reservation_id, task_id, energy_wh, state, valid_until, created_at, released_at) VALUES (?, ?, ?, 'active', ?, ?, NULL)",
        )
        .run(reservationId, input.taskId, input.energyWh, validUntil, new Date(nowMs).toISOString());
      return {
        reservationId,
        taskId: input.taskId,
        energyWh: input.energyWh,
        validUntilTaskStart: validUntil,
        state: 'active' as const,
        validUntil,
      };
    });
  }

  settleReservation(
    reservationId: string,
    actualWh: number,
    opts?: {
      durationSec?: number;
      durationMs?: number;
      avgWatts?: number;
      unitId?: string;
      modelId?: string;
      sizeBucket?: string;
      computeClass?: ComputeClass;
    },
  ): EnergySettlementResult {
    if (
      typeof reservationId !== 'string' ||
      !reservationId ||
      typeof actualWh !== 'number' ||
      !Number.isFinite(actualWh) ||
      actualWh < 0
    ) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'settleReservation requires reservationId and non-negative finite actualWh');
    }
    return this.db.tx(() => {
      const row = this.db.raw.prepare(
          'SELECT reservation_id, task_id, energy_wh, state FROM energy_reservations WHERE reservation_id = ?',
        )
        .get(reservationId) as
        | { reservation_id: string; task_id: string; energy_wh: number; state: string }
        | undefined;
      if (!row) {
        throw new PigException('PIG_NOT_FOUND', `Reservation ${reservationId} not found`, { retryable: false });
      }
      const nowIso = new Date().toISOString();
      if (row.state !== 'active') {
        // Idempotent settlement: never double-count released reservations.
        const prior = this.db.raw.prepare(
            "SELECT reserved_wh, actual_wh, delta_wh FROM energy_executions WHERE reservation_id = ? AND kind = 'settle' ORDER BY id DESC LIMIT 1",
          )
          .get(reservationId) as { reserved_wh: number | null; actual_wh: number | null; delta_wh: number | null } | undefined;
        return {
          reservationId,
          taskId: row.task_id,
          reservedWh: prior?.reserved_wh ?? Number(row.energy_wh),
          actualWh: prior?.actual_wh ?? actualWh,
          deltaWh: prior?.delta_wh ?? 0,
          released: true,
          settledAt: nowIso,
        };
      }

      const reservedWh = Number(row.energy_wh);
      const deltaWh = actualWh - reservedWh;
      this.db.raw.prepare(
          "UPDATE energy_reservations SET state = 'released', released_at = ?, energy_wh = ? WHERE reservation_id = ?",
        )
        .run(nowIso, actualWh, reservationId);

      const durationSec =
        typeof opts?.durationSec === 'number' && opts.durationSec > 0
          ? opts.durationSec
          : typeof opts?.durationMs === 'number' && opts.durationMs > 0
            ? opts.durationMs / 1000
            : 60;
      const avgWatts =
        typeof opts?.avgWatts === 'number' && Number.isFinite(opts.avgWatts) && opts.avgWatts >= 0
          ? opts.avgWatts
          : (actualWh * 3600) / durationSec;
      const key = this.historyKey({
        unitId: opts?.unitId,
        modelId: opts?.modelId,
        sizeBucket: opts?.sizeBucket,
        computeClass: opts?.computeClass ?? 'light',
      });

      // Write settlement delta ledger + update energy_history EWMA so estimation learns from actuals.
      this.db.raw.prepare(
          'INSERT INTO energy_executions (kind, reservation_id, history_key, reserved_wh, actual_wh, delta_wh, duration_sec, avg_watts, energy_wh, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run('settle', reservationId, key, reservedWh, actualWh, deltaWh, durationSec, avgWatts, actualWh, nowIso);
      this.updateEwmaInTx(key, durationSec, avgWatts);
      this.db.raw.prepare(
          'INSERT INTO energy_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`settlement_delta:${reservationId}`, JSON.stringify({ deltaWh, reservedWh, actualWh, settledAt: nowIso }));

      return {
        reservationId,
        taskId: row.task_id,
        reservedWh,
        actualWh,
        deltaWh,
        released: true,
        settledAt: nowIso,
      };
    });
  }

  private updateEwmaInTx(key: string, durationSec: number, avgWatts: number): void {
    const alpha = 0.3;
    const nowIso = new Date().toISOString();
    const existing = this.db.raw.prepare('SELECT key, samples, ewma_watts, ewma_duration_sec, m2 FROM energy_history WHERE key = ?')
      .get(key) as HistoryRow | undefined;
    if (!existing) {
      this.db.raw.prepare(
          'INSERT INTO energy_history (key, samples, ewma_watts, ewma_duration_sec, m2, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(key, 1, avgWatts, durationSec, 0, nowIso);
      return;
    }
    const samples = Number(existing.samples) + 1;
    const prevEwma = Number(existing.ewma_watts);
    const newEwma = alpha * avgWatts + (1 - alpha) * prevEwma;
    const newDur = alpha * durationSec + (1 - alpha) * Number(existing.ewma_duration_sec);
    const prevVar = Number(existing.m2);
    const newVar = (1 - alpha) * (prevVar + alpha * Math.pow(avgWatts - prevEwma, 2));
    this.db.raw.prepare(
        'UPDATE energy_history SET samples = ?, ewma_watts = ?, ewma_duration_sec = ?, m2 = ?, updated_at = ? WHERE key = ?',
      )
      .run(samples, newEwma, newDur, newVar, nowIso, key);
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
      reasons: [...hardConstraints],
      hardConstraints,
      thermalStatus,
    };
  }

  assertEnergyAllowed(opts: {
    energyWh?: number;
    computeClass?: string;
    durationS?: number;
    allowEmergencyReserve?: boolean;
  } = {}): EnergyConstraintResult {
    let taskEnergyWh = opts.energyWh;
    if (typeof taskEnergyWh !== 'number' && opts.computeClass) {
      taskEnergyWh = this.estimateTaskEnergy({
        computeClass: opts.computeClass as ComputeClass,
        ...(opts.durationS !== undefined ? { expectedDurationSec: opts.durationS } : {}),
      }).energyWh.conservative;
    }
    const res = this.getEnergyConstraint({
      ...(typeof taskEnergyWh === 'number' ? { taskEnergyWh } : {}),
      ...(typeof opts.durationS === 'number' ? { taskDurationSec: opts.durationS } : {}),
      ...(opts.allowEmergencyReserve !== undefined ? { allowEmergencyReserve: opts.allowEmergencyReserve } : {}),
    });
    if (!res.allowed) {
      throw new PigException(
        'PIG_ENERGY_CONSTRAINT',
        `Energy constraint rejected: ${res.reasons.join(', ') || res.reason || 'energy_budget_exceeded'}`,
        {
          retryable: true,
          details: {
            reason: res.reason,
            reasons: res.reasons,
            hardConstraints: res.hardConstraints,
            thermalStatus: res.thermalStatus,
            ...(opts.computeClass ? { computeClass: opts.computeClass } : {}),
            ...(typeof opts.energyWh === 'number' ? { energyWh: opts.energyWh } : {}),
          },
        },
      );
    }
    return res;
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

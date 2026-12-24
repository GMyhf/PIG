import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { evaluateDataFlow, PigException, toPigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import type {
  CapabilityDescriptor,
  LlmRanker,
  NodeMeta,
  PlacementCandidateScore,
  PlacementRejected,
  PlacementRequest,
  PlacementResult,
  PlacementUsedLayer,
} from './types.js';

interface EnergyLike {
  getEnergyConstraint?: (opts?: Record<string, unknown>) => any;
  assertEnergyAllowed?: (opts?: Record<string, unknown>) => any;
  reserveEnergy?: (input: { taskId: string; energyWh: number; ttlMs?: number }) => any;
  settleReservation?: (id: string, actualWh: number, opts?: Record<string, unknown>) => any;
  releaseReservation?: (id: string, actualWh?: number) => any;
  recordExecutionEnergy?: (input: Record<string, unknown>) => any;
  getPowerSnapshot?: () => any;
  getMode?: () => any;
  estimateTaskEnergy?: (profile?: Record<string, unknown>) => any;
}

export interface LocalResourceSnapshot {
  deliveryClass: 'official_core';
  nodeId: string;
  cpuModel: string;
  cpuCores: number;
  logicalCores: number;
  cpuUtil: number | null;
  loadAvg: number[];
  totalMemBytes: number;
  freeMemBytes: number;
  memAvailableBytes: number;
  totalMemoryMb: number;
  freeMemoryMb: number;
  availableMemoryMb: number;
  gpuModels: string[];
  gpus: string[];
  collectedAt: string;
}

export interface CalcTaskRecord {
  taskId: string;
  attemptId: number;
  fencingToken: number;
  nodeId: string;
  capabilityId: string;
  status: string;
  checkpointRef: string | null;
  updatedAt: string;
  // snake_case aliases matching calc_tasks columns
  task_id: string;
  attempt_id: number;
  fencing_token: number;
  node_id: string;
  capability_id: string;
  checkpoint_ref: string | null;
  updated_at: string;
}

export interface MigrateTaskOptions {
  checkpointRef?: string;
  capabilityId?: string;
  input?: unknown;
  timeoutMs?: number;
  stopTimeoutMs?: number;
  stopCapabilityId?: string;
  skipInvoke?: boolean;
}

interface PowerInfo {
  powerSource: string;
  isAc: boolean;
  isCharging: boolean;
  netDischarging: boolean;
  thermalStatus: string;
  capacityLevel: string;
  soc: number | null;
  adapterQuality: string;
}

interface CandidateEval {
  nodeId: string;
  descriptor: CapabilityDescriptor;
  meta: NodeMeta;
  power: PowerInfo;
  remoteEnergyUnknown: boolean;
  permissionRestricted: boolean;
  priorityTier: number;
  cost: number;
  score: number;
  reasons: string[];
  tQueue: number;
  tRun: number;
  taskEnergyWh: number;
  eFromBattery: number;
  riskScore: number;
  isBgHeavy: boolean;
}

const PRIOR_WATTS: Record<string, number> = {
  light: 8,
  cpu_heavy: 45,
  gpu_req: 120,
  npu_opt: 18,
};

const MIGRATIONS = [
  {
    version: 5500,
    name: 'calc_core_init',
    sql: `
      CREATE TABLE IF NOT EXISTS node_capabilities (
        capability_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        descriptor_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (capability_id, node_id)
      );
      CREATE INDEX IF NOT EXISTS idx_node_capabilities_node ON node_capabilities(node_id);
      CREATE TABLE IF NOT EXISTS node_meta (
        node_id TEXT PRIMARY KEY,
        meta_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 5501,
    name: 'calc_core_tasks',
    sql: `
      CREATE TABLE IF NOT EXISTS calc_tasks (
        task_id TEXT PRIMARY KEY,
        attempt_id INTEGER NOT NULL DEFAULT 1,
        fencing_token INTEGER NOT NULL DEFAULT 1,
        node_id TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        status TEXT NOT NULL,
        checkpoint_ref TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS calc_task_attempts (
        task_id TEXT NOT NULL,
        attempt_id INTEGER NOT NULL,
        node_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        status TEXT NOT NULL,
        checkpoint_ref TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, attempt_id)
      );
      CREATE TABLE IF NOT EXISTS calc_task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        attempt_id INTEGER NOT NULL,
        node_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        event TEXT NOT NULL,
        detail_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calc_tasks_node_status ON calc_tasks(node_id, status);
    `,
  },
];

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function computeTaskWhEstimate(req: PlacementRequest): number {
  if (typeof req.energyWhEstimate === 'number' && Number.isFinite(req.energyWhEstimate) && req.energyWhEstimate >= 0) {
    return req.energyWhEstimate;
  }
  const computeClass = req.computeProfile?.computeClass ?? 'light';
  const watts = PRIOR_WATTS[computeClass] ?? 20;
  const durationSec = req.computeProfile?.expectedDurationSec ?? 30;
  return (watts * durationSec) / 3600;
}

function extractPowerInfo(
  descriptor: CapabilityDescriptor,
  meta: NodeMeta,
  ps: any,
): PowerInfo {
  const psObj: Record<string, any> = isObj(ps) ? ps : {};
  const powerSource = String(
    psObj.powerSource ?? meta.powerSource ?? descriptor.powerSource ?? descriptor.labels?.powerSource ?? 'unknown',
  );
  const chargingState = psObj.chargingState;
  const isChargingRaw =
    psObj.isCharging ??
    meta.isCharging ??
    descriptor.isCharging ??
    (chargingState === 'charging' ? true : undefined);
  const netDischargingRaw =
    typeof psObj.netDischarging === 'boolean'
      ? psObj.netDischarging
      : typeof meta.netDischarging === 'boolean'
        ? meta.netDischarging
        : powerSource === 'battery'
          ? true
          : powerSource === 'ac'
            ? false
            : undefined;

  const isAc =
    powerSource === 'ac' ||
    powerSource === 'usb' ||
    powerSource === 'dock' ||
    isChargingRaw === true && netDischargingRaw !== true ||
    (chargingState === 'charging' || chargingState === 'full') && netDischargingRaw !== true;

  const netDischarging =
    typeof netDischargingRaw === 'boolean' ? netDischargingRaw : !isAc;

  const bpRaw = psObj.batteryPercent ?? meta.batteryPercent ?? descriptor.batteryPercent;
  const soc =
    typeof psObj.socPercent === 'number'
      ? psObj.socPercent
      : isObj(bpRaw) && typeof bpRaw.value === 'number'
        ? bpRaw.value
        : typeof bpRaw === 'number'
          ? bpRaw
          : null;

  const thermalStatus = String(
    psObj.thermal?.status ?? meta.thermalStatus ?? descriptor.thermalStatus ?? 'nominal',
  );
  const capacityLevel = String(psObj.capacityLevel ?? meta.capacityLevel ?? descriptor.capacityLevel ?? 'unknown');
  const adapterQuality = String(
    psObj.adapterOrInputQuality ?? meta.adapterOrInputQuality ?? descriptor.adapterOrInputQuality ?? 'unknown',
  );

  return {
    powerSource: isAc && powerSource === 'unknown' ? 'ac' : powerSource,
    isAc,
    isCharging: isChargingRaw === true || chargingState === 'charging',
    netDischarging,
    thermalStatus,
    capacityLevel,
    soc,
    adapterQuality,
  };
}

export class CalcCore {
  readonly nodeId: string;
  readonly db: SqliteDb;
  readonly energy?: EnergyLike;
  readonly gateway?: { invoke: (...a: any[]) => Promise<any> };
  readonly policy?: any;
  readonly llmRanker?: LlmRanker;

  private readonly ownsDb: boolean;

  constructor(opts: {
    nodeId: string;
    energy?: any;
    gateway?: { invoke: (...a: any[]) => Promise<any> };
    db?: SqliteDb;
    policy?: any;
    llmRanker?: LlmRanker;
  }) {
    if (!opts || typeof opts.nodeId !== 'string' || !opts.nodeId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'CalcCore requires nodeId');
    }
    this.nodeId = opts.nodeId;
    this.energy = opts.energy;
    this.gateway = opts.gateway;
    this.policy = opts.policy;
    this.llmRanker = opts.llmRanker;
    this.ownsDb = !opts.db;
    if (opts.db) {
      this.db = opts.db;
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-calc-${opts.nodeId}-`));
      this.db = new SqliteDb(path.join(dir, 'calc.db'));
    }
    this.db.migrate(MIGRATIONS);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  registerCapability(nodeId: string, descriptor: CapabilityDescriptor): CapabilityDescriptor {
    if (!nodeId || !descriptor || typeof descriptor.capabilityId !== 'string' || !descriptor.capabilityId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'registerCapability requires nodeId and descriptor.capabilityId');
    }
    const stored: CapabilityDescriptor = { ...descriptor, nodeId };
    this.db.raw.prepare(
        'INSERT INTO node_capabilities (capability_id, node_id, descriptor_json, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(capability_id, node_id) DO UPDATE SET descriptor_json = excluded.descriptor_json, updated_at = excluded.updated_at',
      )
      .run(descriptor.capabilityId, nodeId, JSON.stringify(stored), new Date().toISOString());
    return stored;
  }

  registerNodeCapabilities(nodeId: string, descriptors: CapabilityDescriptor[]): void {
    if (!nodeId || !Array.isArray(descriptors)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'registerNodeCapabilities requires nodeId and descriptors array');
    }
    this.db.tx(() => {
      this.db.raw.prepare('DELETE FROM node_capabilities WHERE node_id = ?').run(nodeId);
      const stmt = this.db.raw.prepare(
        'INSERT INTO node_capabilities (capability_id, node_id, descriptor_json, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(capability_id, node_id) DO UPDATE SET descriptor_json = excluded.descriptor_json, updated_at = excluded.updated_at',
      );
      const nowIso = new Date().toISOString();
      for (const d of descriptors) {
        if (!d || typeof d.capabilityId !== 'string' || !d.capabilityId) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'Descriptor missing capabilityId');
        }
        const stored: CapabilityDescriptor = { ...d, nodeId };
        stmt.run(d.capabilityId, nodeId, JSON.stringify(stored), nowIso);
      }
    });
  }

  removeNodeCapabilities(nodeId: string): void {
    this.db.raw.prepare('DELETE FROM node_capabilities WHERE node_id = ?').run(nodeId);
  }

  listCapabilities(capabilityId?: string): CapabilityDescriptor[] {
    const rows = capabilityId
      ? (this.db.raw.prepare('SELECT descriptor_json FROM node_capabilities WHERE capability_id = ? ORDER BY node_id ASC')
          .all(capabilityId) as Array<{ descriptor_json: string }>)
      : (this.db.raw.prepare('SELECT descriptor_json FROM node_capabilities ORDER BY capability_id ASC, node_id ASC')
          .all() as Array<{ descriptor_json: string }>);
    return rows.map((r) => JSON.parse(r.descriptor_json) as CapabilityDescriptor);
  }

  setNodeMeta(nodeId: string, meta: NodeMeta): NodeMeta {
    const existing = this.getStoredNodeMeta(nodeId) ?? {};
    const merged: NodeMeta = {
      ...existing,
      ...meta,
      labels: { ...(existing.labels ?? {}), ...(meta.labels ?? {}) },
    };
    this.db.raw.prepare(
        'INSERT INTO node_meta (node_id, meta_json, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(node_id) DO UPDATE SET meta_json = excluded.meta_json, updated_at = excluded.updated_at',
      )
      .run(nodeId, JSON.stringify(merged), new Date().toISOString());
    return this.getNodeMeta(nodeId);
  }

  private getStoredNodeMeta(nodeId: string): NodeMeta | null {
    const row = this.db.raw.prepare('SELECT meta_json FROM node_meta WHERE node_id = ?').get(nodeId) as
      | { meta_json: string }
      | undefined;
    return row ? (JSON.parse(row.meta_json) as NodeMeta) : null;
  }

  getNodeMeta(nodeId: string): NodeMeta {
    const stored = this.getStoredNodeMeta(nodeId) ?? {};
    const defaults: NodeMeta = {
      online: true,
      reachable: true,
      isOwnedNode: nodeId === this.nodeId ? true : false,
    };
    return { ...defaults, ...stored, labels: { ...(stored.labels ?? {}) } };
  }

  private knownNodeIds(): string[] {
    const a = this.db.raw.prepare('SELECT DISTINCT node_id FROM node_capabilities').all() as Array<{ node_id: string }>;
    const b = this.db.raw.prepare('SELECT node_id FROM node_meta').all() as Array<{ node_id: string }>;
    const set = new Set<string>();
    for (const r of a) set.add(r.node_id);
    for (const r of b) set.add(r.node_id);
    return Array.from(set).sort();
  }

  private getDescriptorForNode(nodeId: string, capabilityId: string): CapabilityDescriptor | null {
    const row = this.db.raw.prepare('SELECT descriptor_json FROM node_capabilities WHERE capability_id = ? AND node_id = ?')
      .get(capabilityId, nodeId) as { descriptor_json: string } | undefined;
    return row ? (JSON.parse(row.descriptor_json) as CapabilityDescriptor) : null;
  }

  private getPowerSnapshotForNodeSyncOrThrow(nodeId: string, meta: NodeMeta, descriptor: CapabilityDescriptor): any {
    return descriptor.powerSnapshot ?? meta.powerSnapshot ?? null;
  }

  private async readLocalPowerSnapshot(meta: NodeMeta): Promise<any> {
    if (meta.powerSnapshot) return meta.powerSnapshot;
    if (this.energy?.getPowerSnapshot) {
      try {
        return await this.energy.getPowerSnapshot();
      } catch {
        return null;
      }
    }
    return null;
  }

  private async checkLocalEnergyConstraint(taskEnergyWh: number | undefined): Promise<{ allowed: boolean; reason?: string }> {
    if (this.energy?.getEnergyConstraint) {
      try {
        const res = await this.energy.getEnergyConstraint(
          taskEnergyWh !== undefined ? { taskEnergyWh } : {},
        );
        if (res && typeof res.allowed === 'boolean') return { allowed: res.allowed, reason: res.reason };
      } catch (err) {
        const e = toPigException(err);
        return { allowed: false, reason: e.code || 'energy_constraint' };
      }
    }
    return { allowed: true };
  }

  private remoteEnergyGate(
    descriptor: CapabilityDescriptor,
    meta: NodeMeta,
    ps: any,
  ): { allowed: boolean; reason?: string; unknown: boolean } {
    const ecRaw = descriptor.energyConstraint ?? meta.energyConstraint;
    if (isObj(ecRaw) && ecRaw.allowed === false) {
      return { allowed: false, reason: typeof ecRaw.reason === 'string' ? ecRaw.reason : 'remote_energy_constraint', unknown: false };
    }
    const hasEnergyInfo =
      Boolean(ecRaw) || isObj(ps) || Boolean(descriptor.powerSource) || Boolean(meta.powerSource) || Boolean(meta.mode);

    if (isObj(ps)) {
      const pi = extractPowerInfo(descriptor, meta, ps);
      if (pi.thermalStatus === 'critical') return { allowed: false, reason: 'thermal_critical', unknown: false };
      if (pi.capacityLevel === 'critical' && !pi.isAc) {
        return { allowed: false, reason: 'emergency_reserve_protected', unknown: false };
      }
    }
    const mode = meta.mode ?? descriptor.energyMode;
    const pi = extractPowerInfo(descriptor, meta, ps);
    if (mode === 'Emergency Reserve' && !pi.isAc) {
      return { allowed: false, reason: 'emergency_reserve_protected', unknown: false };
    }
    if (pi.thermalStatus === 'critical' && !isObj(ps)) {
      return { allowed: false, reason: 'thermal_critical', unknown: false };
    }
    return { allowed: true, unknown: !hasEnergyInfo };
  }

  private checkPermissions(descriptor: CapabilityDescriptor, meta: NodeMeta): boolean {
    if (descriptor.permissionDenied === true || meta.permissionDenied === true) return true;
    if (Array.isArray(descriptor.requiredPermissions) && descriptor.requiredPermissions.length > 0) {
      const granted: string[] | undefined = descriptor.grantedPermissions ?? meta.grantedPermissions;
      if (Array.isArray(granted) && descriptor.requiredPermissions.some((p) => !granted.includes(p))) {
        return true;
      }
    }
    return false;
  }

  private labelsMatch(required: Record<string, unknown> | undefined, descriptor: CapabilityDescriptor, meta: NodeMeta): boolean {
    if (!required || Object.keys(required).length === 0) return true;
    const dLabels = descriptor.labels ?? {};
    const mLabels = meta.labels ?? {};
    for (const [k, v] of Object.entries(required)) {
      const actual = dLabels[k] !== undefined ? dLabels[k] : mLabels[k];
      if (Array.isArray(actual)) {
        if (!actual.includes(v)) return false;
      } else if (actual !== v) {
        return false;
      }
    }
    return true;
  }

  async scorePlacement(req: PlacementRequest): Promise<PlacementResult> {
    if (!req || typeof req.capabilityId !== 'string' || !req.capabilityId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'scorePlacement requires capabilityId');
    }

    const mode: string = (await Promise.resolve(this.energy?.getMode?.())) ?? 'Balanced';
    const localPs = await this.readLocalPowerSnapshot(this.getNodeMeta(this.nodeId));
    const taskEnergyWhEstimate = computeTaskWhEstimate(req);
    const taskWhForConstraint = typeof req.energyWhEstimate === 'number' ? req.energyWhEstimate : undefined;

    const offlineMode = req.offlineMode ?? 'online';
    const effectiveWanReachable =
      typeof req.wanReachable === 'boolean'
        ? req.wanReachable
        : offlineMode === 'internet_offline' || offlineMode === 'standalone'
          ? false
          : undefined;

    const knownNodes = this.knownNodeIds();
    const rejected: PlacementRejected[] = [];
    const passed: CandidateEval[] = [];

    for (const nodeId of knownNodes) {
      const isLocal = nodeId === this.nodeId;
      const descriptor = this.getDescriptorForNode(nodeId, req.capabilityId);
      if (!descriptor) {
        rejected.push({ nodeId, reason: 'capability_not_registered', detail: `capability ${req.capabilityId} not registered on node` });
        continue;
      }
      const meta = this.getNodeMeta(nodeId);
      const rejectReasons: string[] = [];
      const rejectDetails: string[] = [];
      const addRej = (reason: string, detail?: string) => {
        rejectReasons.push(reason);
        if (detail) rejectDetails.push(`${reason}: ${detail}`);
      };

      // L1.2 Node reachability & offline mode
      const netDep = descriptor.networkDependency ?? 'offline_capable';
      if (offlineMode === 'standalone' && !isLocal) {
        addRej('standalone_local_only', 'standalone mode allows only local node');
      }
      if ((offlineMode === 'standalone' || offlineMode === 'internet_offline') && netDep === 'online_only') {
        addRej(`${offlineMode}_excludes_online_only`, `${netDep} unavailable in ${offlineMode}`);
      }
      if (req.offlineRequirement === 'must_offline' && netDep === 'online_only') {
        addRej('must_offline_excludes_online_only', 'online_only capability violates must_offline');
      }
      if (req.offlineRequirement === 'must_offline' && descriptor.supportsOffline === false) {
        addRej('must_offline_not_offline_capable', 'supportsOffline=false');
      }
      if (offlineMode === 'internet_offline' && (descriptor.labels?.requiresInternet === true || netDep === 'online_required')) {
        addRej('internet_offline_requires_internet', 'capability requires public internet');
      }
      if (effectiveWanReachable === false && netDep === 'online_only') {
        addRej('wan_offline_online_only', 'WAN unreachable and capability is online_only');
      }
      if (Array.isArray(req.reachableNodeIds) && !isLocal && !req.reachableNodeIds.includes(nodeId)) {
        addRej('node_not_reachable', 'node not in reachableNodeIds');
      }
      if (meta.reachable === false) {
        addRej('node_unreachable', 'meta.reachable=false');
      }
      if (!isLocal && meta.online === false && !(Array.isArray(req.reachableNodeIds) && req.reachableNodeIds.includes(nodeId))) {
        addRej('node_offline', 'meta.online=false');
      }
      if (offlineMode === 'grid_partition' && descriptor.partitionPolicy === 'local_only' && !isLocal) {
        addRej('partition_policy_local_only', 'partitionPolicy=local_only');
      }

      // L1.3 Model / Unit readiness
      if (descriptor.modelReady === false) {
        addRej('model_not_ready', 'descriptor.modelReady=false');
      }

      // L1.4 Memory lower bounds
      const memNeed = req.computeProfile?.memoryMb;
      if (typeof memNeed === 'number') {
        const ramLimit = descriptor.estimatedRamMb;
        if (typeof ramLimit === 'number' && memNeed > ramLimit) {
          addRej('memory_insufficient', `required ${memNeed}MB > descriptor limit ${ramLimit}MB`);
        }
        const metaAvailMb =
          typeof meta.availableMemoryMb === 'number'
            ? meta.availableMemoryMb
            : typeof meta.freeMemoryMb === 'number'
              ? meta.freeMemoryMb
              : undefined;
        const psForMem = isLocal ? localPs : this.getPowerSnapshotForNodeSyncOrThrow(nodeId, meta, descriptor);
        const sysAvailBytes = psForMem?.systemLoad?.memAvailableBytes;
        const sysAvailMb = typeof sysAvailBytes === 'number' ? sysAvailBytes / (1024 * 1024) : undefined;
        if (typeof metaAvailMb === 'number' && memNeed > metaAvailMb) {
          addRej('node_memory_insufficient', `required ${memNeed}MB > node available ${metaAvailMb}MB`);
        } else if (typeof sysAvailMb === 'number' && memNeed > sysAvailMb) {
          addRej('node_memory_insufficient', `required ${memNeed}MB > system available ${sysAvailMb}MB`);
        }
      }

      // L1.5 DataFlow
      if (req.dataFlow !== undefined && req.dataFlow !== null) {
        const isOwned = (meta.isOwnedNode ?? (isLocal ? true : false)) === true;
        const target = {
          deployment: isLocal ? 'local' : (meta.deployment ?? (meta.wanReachable === false ? 'lan' : 'lan')),
          isOwnedNode: isOwned,
          trustedLan: meta.trustedLan as boolean | undefined,
          inTrustedLan: meta.inTrustedLan as boolean | undefined,
          providerId: meta.providerId as string | undefined,
          origin: meta.origin as string | undefined,
        };
        if (typeof req.dataFlow === 'string') {
          if (req.dataFlow === 'owned_nodes_only') {
            if (!isOwned) addRej('dataflow_owned_nodes_only', 'candidate is not an owned node (isOwnedNode !== true)');
          } else {
            const df = evaluateDataFlow(req.dataFlow as any, target);
            if (df === 'deny') addRej(`dataflow_${req.dataFlow}_denied`, `evaluateDataFlow denied ${req.dataFlow}`);
          }
        } else {
          const df = evaluateDataFlow(req.dataFlow, target);
          if (df === 'deny') addRej('dataflow_denied', JSON.stringify(req.dataFlow));
        }
      }

      // Required labels
      if (!this.labelsMatch(req.requiredLabels, descriptor, meta)) {
        addRej('required_labels_mismatch', JSON.stringify(req.requiredLabels));
      }

      // L1.6 Energy red lines (local via EnergyCore, remote via descriptor/meta energy info)
      let remoteEnergyUnknown = false;
      const psForNode = isLocal ? localPs : this.getPowerSnapshotForNodeSyncOrThrow(nodeId, meta, descriptor);
      if (isLocal) {
        const ec = await this.checkLocalEnergyConstraint(taskWhForConstraint);
        if (!ec.allowed) {
          addRej('energy_constraint', ec.reason ?? 'local energy constraint rejected');
        }
      } else {
        const remoteEc = descriptor.energyConstraint;
        if (typeof remoteEc === 'function') {
          try {
            const r = await remoteEc({ taskEnergyWh: taskWhForConstraint });
            if (r && r.allowed === false) addRej('energy_constraint', r.reason ?? 'remote energyConstraint rejected');
          } catch {
            addRej('energy_constraint', 'remote energyConstraint function failed');
          }
        } else {
          const gate = this.remoteEnergyGate(descriptor, meta, psForNode);
          remoteEnergyUnknown = gate.unknown;
          if (!gate.allowed) {
            addRej('energy_constraint', gate.reason ?? 'remote energy red line');
          }
        }
      }

      if (rejectReasons.length > 0) {
        for (let i = 0; i < rejectReasons.length; i++) {
          rejected.push({
            nodeId,
            reason: rejectReasons[i],
            ...(rejectDetails[i] ? { detail: rejectDetails[i] } : {}),
          });
        }
        continue;
      }

      const power = extractPowerInfo(descriptor, meta, psForNode);
      const permissionRestricted = this.checkPermissions(descriptor, meta);
      const computeClass = req.computeProfile?.computeClass ?? descriptor.computeProfile?.computeClass;
      const isBgHeavy = !req.userInteractive && computeClass !== 'light';
      const userActiveNow = meta.userActiveNow === true;
      const durationSec = req.computeProfile?.expectedDurationSec ?? 30;
      const tConservativeSec = durationSec * 1.4;
      const deadlineMs = req.deadline ? Date.parse(req.deadline) : NaN;
      const deadlineUrgent =
        Number.isFinite(deadlineMs) && deadlineMs - Date.now() <= tConservativeSec * 1.5 * 1000;
      const isUrgent = req.priorityAutoTask === true || deadlineUrgent;

      // Six-layer deterministic priorityTier (smaller numeric value sorts first)
      const tierReasons: string[] = [];
      const isIdleAc = power.isAc && !userActiveNow && power.adapterQuality !== 'limited' && !power.netDischarging;
      let priorityTier: number;
      if (power.thermalStatus === 'serious' || power.thermalStatus === 'critical' || permissionRestricted) {
        // Principle 1 (safety & permission hard red line): severely restricted nodes sort last (non-essential not dispatched).
        priorityTier = 6;
        tierReasons.push('六层①安全权限硬红线: thermal serious/权限受限严重降档 (priorityTier=6, restricted_last)');
      } else if (isUrgent) {
        // Principle 6 (special cases: deadline red line / priorityAutoTask): boost to top completion tier.
        priorityTier = 1;
        tierReasons.push(
          `六层⑥特殊情况优先完成: ${req.priorityAutoTask ? 'priorityAutoTask' : 'deadline逼近'} 提升优先档 (priorityTier=1)`,
        );
      } else if (userActiveNow && isBgHeavy) {
        // Principle 2 (user experience / active device protection): demote background heavy tasks on active device.
        priorityTier = 5;
        tierReasons.push('六层②用户体验/手边保护: userActiveNow=true 后台重任务降权 (priorityTier=5, demoted)');
      } else if (mode === 'Emergency Reserve' && !power.isAc && tConservativeSec > 0 && taskEnergyWhEstimate > 0.02) {
        priorityTier = 4;
        tierReasons.push('Emergency Reserve 模式非 AC 电池候选降权');
      } else if (isIdleAc) {
        // Principle 5 (idle AC power preferred): AC/discharging-normal node not used by user right now.
        priorityTier = 2;
        tierReasons.push('六层⑤闲置插电优先: AC供电且非手边活跃 (priorityTier=2, preferred)');
      } else {
        // Principle 4 (core power / normal priority, reserve deducted by EnergyCore ledger).
        priorityTier = 4;
        tierReasons.push('六层④核心保电/常规优先级: 默认档扣除E_reserve后分配 (priorityTier=4)');
      }
      tierReasons.push('六层③联系用户保底: 常规顺畅调度不触发 (no_contact_user_needed)');

      // L1 Cost formula weights adjusted by energy mode
      const weights = { w_t: 1, w_e: 2.5, w_d: 0.2, w_r: 1, w_u: 3 };
      if (mode === 'Battery Saver') {
        weights.w_e = 8;
        weights.w_t = 1;
      } else if (mode === 'Performance') {
        weights.w_t = 2.5;
        weights.w_e = 1;
      } else if (mode === 'Emergency Reserve') {
        weights.w_t = 0.8;
        weights.w_e = 20;
      } else if (mode === 'Offline Completion') {
        weights.w_t = 1.2;
        weights.w_e = 3;
        weights.w_d = 0.5;
      }

      const rawQueue =
        typeof descriptor.queueTimeSec === 'number'
          ? descriptor.queueTimeSec
          : typeof meta.queueTimeSec === 'number'
            ? meta.queueTimeSec
            : typeof descriptor.estimatedQueueSec === 'number'
              ? descriptor.estimatedQueueSec
              : 0;
      let tQueue = rawQueue;
      if (meta.busy === true || descriptor.busy === true) tQueue += 30;
      const cpuUtil =
        typeof psForNode?.systemLoad?.cpuUtil === 'number'
          ? psForNode.systemLoad.cpuUtil
          : typeof meta.cpuUtil === 'number'
            ? meta.cpuUtil
            : null;
      if (cpuUtil !== null && cpuUtil > 0.8) tQueue += (cpuUtil - 0.8) * 100;

      const perfFactor =
        typeof descriptor.performanceFactor === 'number' && descriptor.performanceFactor > 0
          ? descriptor.performanceFactor
          : typeof descriptor.speedFactor === 'number' && descriptor.speedFactor > 0
            ? descriptor.speedFactor
            : 1;
      const tRun = durationSec / perfFactor;

      const dataSizeMb = req.computeProfile?.dataSizeMb ?? 0;
      const tData = isLocal ? 0 : dataSizeMb * (meta.deployment === 'cloud' ? 0.2 : 0.03);

      const eFromBattery = power.isAc ? 0 : taskEnergyWhEstimate;

      let riskScore = typeof descriptor.riskScore === 'number' ? descriptor.riskScore : typeof meta.riskScore === 'number' ? meta.riskScore : 0;
      if (remoteEnergyUnknown) {
        riskScore += 1.5;
        tierReasons.push('远端能源数据未知: 不硬拒但加软风险分 (+RiskScore 1.5)');
      }
      if (power.adapterQuality === 'limited') riskScore += 3;
      if (power.isAc && power.netDischarging && power.powerSource !== 'battery') {
        riskScore += 2;
        tierReasons.push('插电倒扣电风险: 非纯充电增益');
      }
      if (!power.isAc && power.soc !== null && power.soc < 20) riskScore += (20 - power.soc) * 0.3;
      if (power.thermalStatus === 'fair') riskScore += 0.5;

      let userBonus = 0;
      if (req.userPreference === 'local_first' && isLocal) userBonus += 5;
      if (req.userPreference === 'lan_prefer' && (isLocal || meta.deployment === 'lan')) userBonus += 3;
      if (req.userPreference === 'remote_prefer' && !isLocal) userBonus += 4;
      if (mode === 'Offline Completion') {
        userBonus += isLocal ? 4 : 1;
        tierReasons.push('Offline Completion 模式: 偏好本地/可达节点完成');
      }
      if (isLocal && req.userInteractive === true) userBonus += 2;

      const costRaw =
        weights.w_t * (tQueue + tRun) +
        weights.w_e * eFromBattery +
        weights.w_d * tData +
        weights.w_r * riskScore -
        weights.w_u * userBonus;
      const cost = Math.round(costRaw * 1e6) / 1e6;

      const reasons = [
        ...tierReasons,
        `Cost=${cost} (w_t*(T_queue+T_run)=${weights.w_t}*${tQueue + tRun}, w_e*E_from_battery=${weights.w_e}*${Number(eFromBattery.toFixed(4))}, w_d*T_data=${weights.w_d}*${tData}, w_r*Risk=${riskScore}, -w_u*UserBonus=-${weights.w_u}*${userBonus}, mode=${mode})`,
      ];
      if (isLocal && power.isAc) reasons.push('本机 AC 供电: E_from_battery=0');
      else if (power.isAc) reasons.push('节点 AC 供电: E_from_battery=0');

      passed.push({
        nodeId,
        descriptor,
        meta,
        power,
        remoteEnergyUnknown,
        permissionRestricted,
        priorityTier,
        cost,
        score: -cost,
        reasons,
        tQueue,
        tRun,
        taskEnergyWh: taskEnergyWhEstimate,
        eFromBattery,
        riskScore,
        isBgHeavy,
      });
    }

    const sorted = [...passed].sort(
      (a, b) => a.priorityTier - b.priorityTier || a.cost - b.cost || a.nodeId.localeCompare(b.nodeId),
    );

    const latestStartTime =
      req.deadline && Number.isFinite(Date.parse(req.deadline))
        ? new Date(Date.parse(req.deadline) - 30 * 1.4 * 1000 - 5000).toISOString()
        : undefined;
    const computedLatestStart = req.deadline
      ? new Date(
          Date.parse(req.deadline) -
            (req.computeProfile?.expectedDurationSec ?? 30) * 1.4 * 1000 -
            5000,
        ).toISOString()
      : latestStartTime;

    if (sorted.length === 0) {
      return {
        selectedNodeId: null,
        ok: false,
        candidates: [],
        rejected,
        usedLayer: 'L1',
        reason: 'no_eligible_candidate: all candidate nodes failed L1 hard gates (DataFlow/Energy/offline gates never relaxed)',
        ...(computedLatestStart ? { latestStartTime: computedLatestStart } : {}),
      };
    }

    const l1Map = new Map<string, CandidateEval>(sorted.map((c) => [c.nodeId, c]));
    const l1Winner = sorted[0];
    let selected: CandidateEval = l1Winner;
    let usedLayer: PlacementUsedLayer = 'L1';
    let reason: string | undefined;
    let orderedCandidates = sorted;

    // L2 A-B three-layer AI conflict arbitration (only when ranker injected & trigger conditions met)
    const closeTopTwo =
      sorted.length >= 2 &&
      Math.abs(sorted[0].cost - sorted[1].cost) <= 0.05 * Math.max(Math.abs(sorted[0].cost), Math.abs(sorted[1].cost), 1);
    if (this.llmRanker && (req.enableAiTieBreak === true || closeTopTwo)) {
      const top3 = sorted.slice(0, 3);
      const payload = top3.map((c) => ({
        nodeId: c.nodeId,
        priorityTier: c.priorityTier,
        cost: c.cost,
        T_queue: c.tQueue,
        T_run_expected: c.tRun,
        expectedDurationSec: req.computeProfile?.expectedDurationSec ?? 30,
        energyWh: Number(c.taskEnergyWh.toFixed(4)),
        eFromBatteryWh: Number(c.eFromBattery.toFixed(4)),
        usesBattery: !c.power.isAc,
        powerSource: c.power.powerSource,
        userActiveNow: c.meta.userActiveNow === true,
        occupiesUserActiveDevice: c.meta.userActiveNow === true && c.isBgHeavy,
        riskScore: c.riskScore,
        reasons: c.reasons,
      }));

      let timer: NodeJS.Timeout | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('llmRanker timeout after 2000ms')), 2000);
        timer.unref?.();
      });

      try {
        const rawRes = await Promise.race([Promise.resolve(this.llmRanker(payload)), timeoutPromise]);
        const rankObj = isObj(rawRes) ? rawRes : null;
        const rankedIds: unknown = Array.isArray(rawRes) ? rawRes : rankObj?.rankedNodeIds;
        if (!Array.isArray(rankedIds) || rankedIds.length === 0 || typeof rankedIds[0] !== 'string') {
          usedLayer = 'fallback_L1';
          reason = 'llmRanker returned empty/invalid ranking; fallback to L1 winner';
        } else {
          const candidateId = rankedIds[0] as string;
          const llmCandidate = l1Map.get(candidateId);
          if (!llmCandidate) {
            usedLayer = 'fallback_L1';
            reason = `llmRanker top choice '${candidateId}' is not an L1-eligible candidate; fallback to L1`;
          } else {
            // Local hard red-line re-check (终审): energy, thermal, DataFlow, reachability.
            let redlineOk = true;
            let recheckReason = '';
            if (llmCandidate.nodeId === this.nodeId) {
              const ec = await this.checkLocalEnergyConstraint(taskWhForConstraint);
              if (!ec.allowed) {
                redlineOk = false;
                recheckReason = ec.reason ?? 'energy_constraint';
              }
            } else {
              const psRecheck = this.getPowerSnapshotForNodeSyncOrThrow(
                llmCandidate.nodeId,
                llmCandidate.meta,
                llmCandidate.descriptor,
              );
              const gate = this.remoteEnergyGate(llmCandidate.descriptor, llmCandidate.meta, psRecheck);
              if (!gate.allowed) {
                redlineOk = false;
                recheckReason = gate.reason ?? 'energy_constraint';
              }
            }
            if (llmCandidate.power.thermalStatus === 'critical') {
              redlineOk = false;
              recheckReason = 'thermal_critical';
            }
            if (req.dataFlow === 'owned_nodes_only' && llmCandidate.meta.isOwnedNode !== true) {
              redlineOk = false;
              recheckReason = 'dataflow_owned_nodes_only';
            }

            if (!redlineOk) {
              usedLayer = 'fallback_L1';
              reason = `llmRanker choice failed local red-line recheck (${recheckReason}); fallback to L1`;
            } else {
              usedLayer = 'L2';
              selected = llmCandidate;
              reason = typeof rankObj?.reason === 'string' ? rankObj.reason : 'llmRanker arbitration accepted after local recheck';
              const seen = new Set<string>();
              const reordered: CandidateEval[] = [];
              for (const id of rankedIds) {
                if (typeof id === 'string' && l1Map.has(id) && !seen.has(id)) {
                  seen.add(id);
                  reordered.push(l1Map.get(id)!);
                }
              }
              for (const c of sorted) {
                if (!seen.has(c.nodeId)) reordered.push(c);
              }
              orderedCandidates = reordered;
            }
          }
        }
      } catch (err) {
        usedLayer = 'fallback_L1';
        const msg = err instanceof Error ? err.message : String(err);
        reason = `llmRanker error/timeout (${msg}); fallback to L1`;
        selected = l1Winner;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    const resultCandidates: PlacementCandidateScore[] = orderedCandidates.map((c) => {
      const epRaw = c.meta.endpointUrl ?? c.descriptor.endpointUrl;
      const endpointUrl = typeof epRaw === 'string' && epRaw ? epRaw : undefined;
      const resourceSnapshot = (c.meta.resourceSnapshot ?? c.descriptor.resourceSnapshot ?? {
        availableMemoryMb: c.meta.availableMemoryMb ?? null,
        totalMemoryMb: c.meta.totalMemoryMb ?? null,
        cpuModel: c.meta.cpuModel ?? null,
        cpuCores: c.meta.cpuCores ?? null,
        gpuModels: c.meta.gpuModels ?? c.meta.gpus ?? [],
        powerSource: c.power.powerSource,
        soc: c.power.soc,
        thermalStatus: c.power.thermalStatus,
      }) as Record<string, unknown> | null;
      return {
        nodeId: c.nodeId,
        score: c.score,
        cost: c.cost,
        priorityTier: c.priorityTier,
        reasons: usedLayer === 'L2' && c.nodeId === selected.nodeId
          ? [`selected by L2 llmRanker: ${reason}`, ...c.reasons]
          : c.reasons,
        ...(endpointUrl !== undefined ? { endpointUrl } : {}),
        resourceSnapshot,
      };
    });

    return {
      selectedNodeId: selected.nodeId,
      ok: true,
      candidates: resultCandidates,
      rejected,
      usedLayer,
      ...(reason ? { reason } : {}),
      ...(computedLatestStart ? { latestStartTime: computedLatestStart } : {}),
    };
  }

  async dispatchTask<T = any>(
    req: PlacementRequest & { input?: unknown },
  ): Promise<{ placement: PlacementResult; result?: T; dispatchedNodeId: string | null }> {
    const placement = await this.scorePlacement(req);
    if (!placement.ok || !placement.selectedNodeId) {
      return { placement, dispatchedNodeId: placement.selectedNodeId };
    }
    if (!this.gateway) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'CalcCore dispatchTask requires a gateway', {
        details: { capabilityId: req.capabilityId },
      });
    }

    const targetNodeId = placement.selectedNodeId;
    const isLocalTarget = targetNodeId === this.nodeId;
    const computeClass = req.computeProfile?.computeClass ?? 'light';
    const unitId = (req as { unitId?: string }).unitId ?? undefined;
    const modelId = (req as { modelId?: string }).modelId ?? undefined;
    const sizeBucket = (req as { sizeBucket?: string }).sizeBucket ?? undefined;

    // Local target: run energy constraint check + reserve estimated energy before invoking.
    let reservationId: string | null = null;
    let estimatedWh = computeTaskWhEstimate(req);
    if (isLocalTarget && this.energy) {
      if (this.energy.estimateTaskEnergy) {
        try {
          const est = this.energy.estimateTaskEnergy({
            computeClass,
            ...(req.computeProfile?.expectedDurationSec !== undefined
              ? { expectedDurationSec: req.computeProfile.expectedDurationSec }
              : {}),
          });
          if (typeof est?.energyWh?.expected === 'number' && est.energyWh.expected >= 0) {
            estimatedWh = est.energyWh.expected;
          }
        } catch {
          // fall back to computeTaskWhEstimate
        }
      }
      if (this.energy.assertEnergyAllowed) {
        this.energy.assertEnergyAllowed({
          energyWh: estimatedWh,
          computeClass,
          ...(req.computeProfile?.expectedDurationSec !== undefined
            ? { durationS: req.computeProfile.expectedDurationSec }
            : {}),
        });
      } else {
        const ec = await this.checkLocalEnergyConstraint(estimatedWh);
        if (!ec.allowed) {
          throw new PigException('PIG_ENERGY_CONSTRAINT', `Local energy constraint rejected dispatch: ${ec.reason ?? 'energy_constraint'}`, {
            retryable: true,
          });
        }
      }
      if (this.energy.reserveEnergy) {
        const taskId = req.taskId ?? `dispatch_${randomUUID()}`;
        const res = this.energy.reserveEnergy({ taskId, energyWh: estimatedWh });
        reservationId = res?.reservationId ?? null;
      }
    }

    const startedAt = Date.now();
    try {
      const result = (await this.gateway.invoke(req.capabilityId, req.input, {
        targetNodeId,
        taskId: req.taskId,
      })) as T;
      const elapsedMs = Date.now() - startedAt;
      const rObj = isObj(result) ? (result as Record<string, any>) : {};
      const execObj = isObj(rObj.execution) ? rObj.execution : isObj(rObj.energy) ? rObj.energy : {};

      if (isLocalTarget && this.energy) {
        const resDurMs =
          typeof rObj.durationMs === 'number' && rObj.durationMs > 0
            ? rObj.durationMs
            : typeof execObj.durationMs === 'number' && execObj.durationMs > 0
              ? execObj.durationMs
              : typeof rObj.durationSec === 'number' && rObj.durationSec > 0
                ? rObj.durationSec * 1000
                : elapsedMs > 0
                  ? elapsedMs
                  : 1;
        const avgWattsFromRes =
          typeof rObj.avgWatts === 'number' && rObj.avgWatts >= 0
            ? rObj.avgWatts
            : typeof execObj.avgWatts === 'number' && execObj.avgWatts >= 0
              ? execObj.avgWatts
              : undefined;
        const explicitWh =
          typeof rObj.energyWh === 'number' && rObj.energyWh >= 0
            ? rObj.energyWh
            : typeof execObj.energyWh === 'number' && execObj.energyWh >= 0
              ? execObj.energyWh
              : undefined;
        const actualWh =
          explicitWh ?? (avgWattsFromRes !== undefined ? (avgWattsFromRes * resDurMs) / 3_600_000 : estimatedWh);
        const resolvedAvgWatts = avgWattsFromRes ?? (resDurMs > 0 ? (actualWh * 3_600_000) / resDurMs : undefined);

        if (reservationId) {
          try {
            if (this.energy.settleReservation) {
              this.energy.settleReservation(reservationId, actualWh, {
                durationMs: resDurMs,
                ...(resolvedAvgWatts !== undefined ? { avgWatts: resolvedAvgWatts } : {}),
                computeClass: (computeClass as any) || 'light',
                ...(unitId ? { unitId } : {}),
                ...(modelId ? { modelId } : {}),
                ...(sizeBucket ? { sizeBucket } : {}),
              });
            } else if (this.energy.releaseReservation) {
              this.energy.releaseReservation(reservationId, actualWh);
              this.energy.recordExecutionEnergy?.({
                ...(unitId ? { unitId } : {}),
                ...(modelId ? { modelId } : {}),
                ...(sizeBucket ? { sizeBucket } : {}),
                computeClass,
                durationMs: resDurMs,
                ...(resolvedAvgWatts !== undefined ? { avgWatts: resolvedAvgWatts } : {}),
                energyWh: actualWh,
              });
            }
          } catch {
            // Never let post-success settlement failure turn a completed task into an exception.
          }
        } else if (this.energy.recordExecutionEnergy && resolvedAvgWatts !== undefined) {
          try {
            this.energy.recordExecutionEnergy({
              ...(unitId ? { unitId } : {}),
              ...(modelId ? { modelId } : {}),
              ...(sizeBucket ? { sizeBucket } : {}),
              computeClass,
              durationMs: resDurMs,
              avgWatts: resolvedAvgWatts,
              energyWh: actualWh,
            });
          } catch {
            // best-effort telemetry
          }
        }
      }
      return { placement, result, dispatchedNodeId: targetNodeId };
    } catch (err) {
      if (reservationId && this.energy?.releaseReservation) {
        try {
          this.energy.releaseReservation(reservationId);
        } catch {
          // best-effort reservation cleanup
        }
      }
      throw err;
    }
  }

  /**
   * 探测本机真实资源（CPU 型号/核数/负载/内存，Windows 下 PowerShell CIM 尽力探测 GPU 型号），
   * 并写入 node_meta（含 availableMemoryMb 与 resourceSnapshot）。GPU 探测 4s 超时失败返回 [] 不阻塞。
   */
  async probeLocalResources(): Promise<LocalResourceSnapshot> {
    const cpus = os.cpus();
    const cpuCores = cpus.length;
    const cpuModel = cpus[0]?.model ?? 'unknown';
    const loadAvg = os.loadavg();
    let totalTicks = 0;
    let idleTicks = 0;
    for (const c of cpus) {
      const t = c.times;
      idleTicks += t.idle;
      totalTicks += t.user + t.nice + t.sys + t.idle + t.irq;
    }
    const cpuUtil = totalTicks > 0 ? Math.max(0, Math.min(1, (totalTicks - idleTicks) / totalTicks)) : null;
    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const gpuModels = await this.probeGpuModels();
    const collectedAt = new Date().toISOString();
    const snapshot: LocalResourceSnapshot = {
      deliveryClass: 'official_core',
      nodeId: this.nodeId,
      cpuModel,
      cpuCores,
      logicalCores: cpuCores,
      cpuUtil,
      loadAvg,
      totalMemBytes,
      freeMemBytes,
      memAvailableBytes: freeMemBytes,
      totalMemoryMb: Math.round(totalMemBytes / (1024 * 1024)),
      freeMemoryMb: Math.round(freeMemBytes / (1024 * 1024)),
      availableMemoryMb: Math.round(freeMemBytes / (1024 * 1024)),
      gpuModels,
      gpus: gpuModels,
      collectedAt,
    };
    this.setNodeMeta(this.nodeId, {
      cpuModel: snapshot.cpuModel,
      cpuCores: snapshot.cpuCores,
      loadAvg: snapshot.loadAvg,
      cpuUtil: snapshot.cpuUtil ?? undefined,
      totalMemoryBytes: totalMemBytes,
      freeMemoryBytes: freeMemBytes,
      totalMemoryMb: snapshot.totalMemoryMb,
      freeMemoryMb: snapshot.freeMemoryMb,
      availableMemoryMb: snapshot.availableMemoryMb,
      gpuModels,
      gpus: gpuModels,
      resourceSnapshot: { ...snapshot } as unknown as Record<string, unknown>,
    });
    return snapshot;
  }

  private probeGpuModels(): Promise<string[]> {
    if (process.platform !== 'win32') return Promise.resolve([]);
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name | ConvertTo-Json -Compress',
          ],
          { shell: false, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
        );
      } catch {
        resolve([]);
        return;
      }
      let out = '';
      let done = false;
      const finish = (val: string[]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish([]);
      }, 4000);
      timer.unref?.();
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.on('error', () => finish([]));
      child.on('close', (code) => {
        if (code !== 0) return finish([]);
        try {
          const trimmed = out.trim();
          if (!trimmed) return finish([]);
          const parsed = JSON.parse(trimmed) as unknown;
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          finish(arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0));
        } catch {
          finish([]);
        }
      });
    });
  }

  private mapTaskRow(r: Record<string, any>): CalcTaskRecord {
    const taskId = String(r.task_id);
    const attemptId = Number(r.attempt_id);
    const fencingToken = Number(r.fencing_token);
    const nodeId = String(r.node_id);
    const capabilityId = String(r.capability_id);
    const status = String(r.status);
    const checkpointRef = r.checkpoint_ref === null || r.checkpoint_ref === undefined ? null : String(r.checkpoint_ref);
    const updatedAt = String(r.updated_at);
    return {
      taskId,
      attemptId,
      fencingToken,
      nodeId,
      capabilityId,
      status,
      checkpointRef,
      updatedAt,
      task_id: taskId,
      attempt_id: attemptId,
      fencing_token: fencingToken,
      node_id: nodeId,
      capability_id: capabilityId,
      checkpoint_ref: checkpointRef,
      updated_at: updatedAt,
    };
  }

  private mustTaskRow(taskId: string): Record<string, any> {
    const row = this.db.raw.prepare('SELECT * FROM calc_tasks WHERE task_id = ?').get(taskId) as Record<string, any> | undefined;
    if (!row) {
      throw new PigException('PIG_NOT_FOUND', `calc task ${taskId} not found`, { retryable: false });
    }
    return row;
  }

  private insertTaskEvent(
    taskId: string,
    attemptId: number,
    nodeId: string,
    fencingToken: number,
    event: string,
    detail?: Record<string, unknown>,
  ): void {
    this.db.raw.prepare(
        'INSERT INTO calc_task_events (task_id, attempt_id, node_id, fencing_token, event, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(taskId, attemptId, nodeId, fencingToken, event, detail ? JSON.stringify(detail) : null, new Date().toISOString());
  }

  getTask(taskId: string): CalcTaskRecord | null {
    const row = this.db.raw.prepare('SELECT * FROM calc_tasks WHERE task_id = ?').get(taskId) as Record<string, any> | undefined;
    return row ? this.mapTaskRow(row) : null;
  }

  beginTask(
    taskId: string,
    nodeId: string,
    opts?: {
      capabilityId?: string;
      attemptId?: number;
      fencingToken?: number;
      checkpointRef?: string;
      status?: string;
    },
  ): CalcTaskRecord {
    if (typeof taskId !== 'string' || !taskId || typeof nodeId !== 'string' || !nodeId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'beginTask requires non-empty taskId and nodeId');
    }
    return this.db.tx(() => {
      const existing = this.db.raw.prepare('SELECT * FROM calc_tasks WHERE task_id = ?').get(taskId) as Record<string, any> | undefined;
      const nowIso = new Date().toISOString();
      const attemptId = opts?.attemptId ?? (existing ? Number(existing.attempt_id) + 1 : 1);
      const fencingToken = opts?.fencingToken ?? (existing ? Number(existing.fencing_token) + 1 : 1);
      const capabilityId = opts?.capabilityId ?? existing?.capability_id ?? 'task.run';
      const status = opts?.status ?? 'running';
      const checkpointRef = opts?.checkpointRef ?? (existing?.checkpoint_ref ?? null);
      if (existing) {
        // Mark previous active attempt superseded so stale holders are fenced out.
        this.db.raw.prepare("UPDATE calc_task_attempts SET status = 'superseded', updated_at = ? WHERE task_id = ? AND attempt_id = ?")
          .run(nowIso, taskId, Number(existing.attempt_id));
        this.db.raw.prepare(
            'UPDATE calc_tasks SET attempt_id = ?, fencing_token = ?, node_id = ?, capability_id = ?, status = ?, checkpoint_ref = ?, updated_at = ? WHERE task_id = ?',
          )
          .run(attemptId, fencingToken, nodeId, capabilityId, status, checkpointRef, nowIso, taskId);
      } else {
        this.db.raw.prepare(
            'INSERT INTO calc_tasks (task_id, attempt_id, fencing_token, node_id, capability_id, status, checkpoint_ref, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(taskId, attemptId, fencingToken, nodeId, capabilityId, status, checkpointRef, nowIso);
      }
      this.db.raw.prepare(
          'INSERT INTO calc_task_attempts (task_id, attempt_id, node_id, fencing_token, status, checkpoint_ref, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(task_id, attempt_id) DO UPDATE SET node_id = excluded.node_id, fencing_token = excluded.fencing_token, status = excluded.status, updated_at = excluded.updated_at',
        )
        .run(taskId, attemptId, nodeId, fencingToken, status, checkpointRef, nowIso);
      this.insertTaskEvent(taskId, attemptId, nodeId, fencingToken, 'begin_task', { previousNodeId: existing?.node_id ?? null });
      return this.mapTaskRow(this.mustTaskRow(taskId));
    });
  }

  heartbeatTask(
    taskId: string,
    token?: number,
    opts?: { checkpointRef?: string },
  ): CalcTaskRecord {
    return this.db.tx(() => {
      const row = this.mustTaskRow(taskId);
      if (typeof token === 'number' && Number(row.fencing_token) !== token) {
        throw new PigException('PIG_LEASE_LOST', `Stale fencing token for task ${taskId}: expected ${row.fencing_token}, got ${token}`, {
          retryable: false,
        });
      }
      const nowIso = new Date().toISOString();
      const checkpointRef = opts?.checkpointRef !== undefined ? opts.checkpointRef : row.checkpoint_ref;
      this.db.raw.prepare('UPDATE calc_tasks SET updated_at = ?, checkpoint_ref = ? WHERE task_id = ?').run(nowIso, checkpointRef, taskId);
      this.db.raw.prepare('UPDATE calc_task_attempts SET updated_at = ?, checkpoint_ref = ? WHERE task_id = ? AND attempt_id = ?')
        .run(nowIso, checkpointRef, taskId, Number(row.attempt_id));
      return this.mapTaskRow(this.mustTaskRow(taskId));
    });
  }

  /** 校验写入者持有的 fencingToken；令牌过期抛 PIG_LEASE_LOST 防止旧主写入。 */
  assertTaskFencing(taskId: string, token: number): CalcTaskRecord {
    const row = this.mustTaskRow(taskId);
    if (Number(row.fencing_token) !== Number(token)) {
      throw new PigException('PIG_LEASE_LOST', `Fencing token mismatch for task ${taskId}: current=${row.fencing_token}, provided=${token}`, {
        retryable: false,
        details: { taskId, currentToken: Number(row.fencing_token), providedToken: Number(token) },
      });
    }
    return this.mapTaskRow(row);
  }

  completeTask(taskId: string, token: number, status = 'completed'): CalcTaskRecord {
    return this.db.tx(() => {
      this.assertTaskFencing(taskId, token);
      const nowIso = new Date().toISOString();
      this.db.raw.prepare('UPDATE calc_tasks SET status = ?, updated_at = ? WHERE task_id = ?').run(status, nowIso, taskId);
      const row = this.mustTaskRow(taskId);
      this.db.raw.prepare('UPDATE calc_task_attempts SET status = ?, updated_at = ? WHERE task_id = ? AND attempt_id = ?')
        .run(status, nowIso, taskId, Number(row.attempt_id));
      return this.mapTaskRow(row);
    });
  }

  /**
   * 任务级 checkpoint 迁移（应用级 handoff）：通过递增 fencingToken/attempt_id、停止旧节点任务并在新节点重新拉起
   * 带新 fencingToken 的执行来防止脑裂双跑。
   * 注意：这是应用层任务级 checkpoint 迁移，不是操作系统/CPU 指令级进程内存热迁移（live process migration）。
   */
  async migrateTask(
    taskId: string,
    toNodeId: string,
    opts: MigrateTaskOptions = {},
  ): Promise<{
    deliveryClass: 'official_core';
    taskId: string;
    nodeId: string;
    attemptId: number;
    fencingToken: number;
    status: string;
    checkpointRef: string | null;
    previousNodeId: string;
    previousAttemptId: number;
    previousFencingToken: number;
    result?: unknown;
    task: CalcTaskRecord;
  }> {
    if (typeof toNodeId !== 'string' || !toNodeId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'migrateTask requires non-empty toNodeId');
    }
    const row = this.mustTaskRow(taskId);
    const fromNodeId = String(row.node_id);
    const previousAttemptId = Number(row.attempt_id);
    const previousFencingToken = Number(row.fencing_token);
    const checkpointRef = opts.checkpointRef ?? (row.checkpoint_ref as string | null);

    if (fromNodeId === toNodeId) {
      const current = this.mapTaskRow(row);
      return {
        deliveryClass: 'official_core',
        taskId: current.taskId,
        nodeId: current.nodeId,
        attemptId: current.attemptId,
        fencingToken: current.fencingToken,
        status: current.status,
        checkpointRef: current.checkpointRef,
        previousNodeId: fromNodeId,
        previousAttemptId,
        previousFencingToken,
        task: current,
      };
    }

    const stopCap = opts.stopCapabilityId ?? 'task.stop';
    const invokeNew = !opts.skipInvoke;

    // Step 1: Confirm old node task stopped BEFORE issuing new credentials (prevents dual-run split brain).
    if (invokeNew) {
      if (fromNodeId !== this.nodeId) {
        if (!this.gateway) {
          throw new PigException('PIG_PRECONDITION_FAILED', `Cannot verify task.stop on remote node ${fromNodeId} without gateway; migration aborted`, {
            retryable: false,
          });
        }
        try {
          await this.gateway.invoke(
            stopCap,
            {
              taskId,
              attemptId: previousAttemptId,
              fencingToken: previousFencingToken,
              reason: 'migrate',
              checkpointRef,
            },
            { targetNodeId: fromNodeId, timeoutMs: opts.stopTimeoutMs ?? 15_000, silent: true },
          );
        } catch (err) {
          this.insertTaskEvent(taskId, previousAttemptId, fromNodeId, previousFencingToken, 'migrate_aborted_stop_failed', {
            toNodeId,
            error: err instanceof Error ? err.message : String(err),
          });
          // Row left untouched: old token & old owner remain authoritative, new node never started.
          throw toPigException(err);
        }
      } else if (this.gateway) {
        // Local old node: best-effort stop (local runtime coordinates own executors).
        try {
          await this.gateway.invoke(
            stopCap,
            { taskId, attemptId: previousAttemptId, fencingToken: previousFencingToken, reason: 'migrate', checkpointRef },
            { targetNodeId: this.nodeId, timeoutMs: opts.stopTimeoutMs ?? 10_000, silent: true },
          );
        } catch {
          // Non-remote old node: proceed after fencing token bump below invalidates local stale writers.
        }
      }
    }

    // Step 2: Atomically fence old attempt (migrating_old_stopped), bump fencing_token & attempt_id for new owner.
    const { newAttemptId, newFencingToken } = this.db.tx(() => {
      const cur = this.mustTaskRow(taskId);
      if (Number(cur.fencing_token) !== previousFencingToken || String(cur.node_id) !== fromNodeId) {
        throw new PigException('PIG_CONFLICT', `Task ${taskId} ownership changed concurrently during migration`, { retryable: false });
      }
      const nowIso = new Date().toISOString();
      const nextAttempt = Number(cur.attempt_id) + 1;
      const nextToken = Number(cur.fencing_token) + 1;
      const capabilityId = opts.capabilityId ?? String(cur.capability_id);

      this.db.raw.prepare("UPDATE calc_task_attempts SET status = 'migrating_old_stopped', updated_at = ? WHERE task_id = ? AND attempt_id = ?")
        .run(nowIso, taskId, Number(cur.attempt_id));
      this.db.raw.prepare(
          'UPDATE calc_tasks SET attempt_id = ?, fencing_token = ?, node_id = ?, capability_id = ?, status = ?, checkpoint_ref = ?, updated_at = ? WHERE task_id = ?',
        )
        .run(nextAttempt, nextToken, toNodeId, capabilityId, 'migrating_old_stopped', checkpointRef, nowIso, taskId);
      this.db.raw.prepare(
          'INSERT INTO calc_task_attempts (task_id, attempt_id, node_id, fencing_token, status, checkpoint_ref, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(taskId, nextAttempt, toNodeId, nextToken, 'migrating_in', checkpointRef, nowIso);
      this.insertTaskEvent(taskId, Number(cur.attempt_id), fromNodeId, previousFencingToken, 'migrating_old_stopped', {
        toNodeId,
        newAttemptId: nextAttempt,
        newFencingToken: nextToken,
      });
      return { newAttemptId: nextAttempt, newFencingToken: nextToken };
    });

    let execResult: unknown;
    let finalStatus = 'running';
    if (invokeNew) {
      if (!this.gateway) {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'CalcCore migrateTask requires gateway to start task on target node');
      }
      const capabilityId = opts.capabilityId ?? String(row.capability_id);
      const payload: Record<string, unknown> = {
        ...(isObj(opts.input) ? opts.input : {}),
        taskId,
        attemptId: newAttemptId,
        fencingToken: newFencingToken,
        ...(checkpointRef !== null ? { checkpointRef } : {}),
        ...(!isObj(opts.input) && opts.input !== undefined ? { input: opts.input } : {}),
      };
      try {
        execResult = await this.gateway.invoke(capabilityId, payload, {
          targetNodeId: toNodeId,
          taskId,
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
        const st = isObj(execResult) ? execResult.status : undefined;
        if (typeof st === 'string' && ['completed', 'succeeded', 'failed', 'queued', 'running'].includes(st)) {
          finalStatus = st === 'succeeded' ? 'completed' : st;
        }
      } catch (err) {
        this.db.tx(() => {
          const nowIso = new Date().toISOString();
          // Keep new fencingToken & toNodeId (fail-safe: old owner never regains write authority).
          this.db.raw.prepare('UPDATE calc_tasks SET status = ?, updated_at = ? WHERE task_id = ?').run('failed', nowIso, taskId);
          this.db.raw.prepare('UPDATE calc_task_attempts SET status = ?, updated_at = ? WHERE task_id = ? AND attempt_id = ?')
            .run('failed', nowIso, taskId, newAttemptId);
          this.insertTaskEvent(taskId, newAttemptId, toNodeId, newFencingToken, 'migrate_target_invoke_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
        throw toPigException(err);
      }
    } else {
      finalStatus = 'migrated';
    }

    const updated = this.db.tx(() => {
      const nowIso = new Date().toISOString();
      this.db.raw.prepare('UPDATE calc_tasks SET status = ?, updated_at = ? WHERE task_id = ?').run(finalStatus, nowIso, taskId);
      this.db.raw.prepare('UPDATE calc_task_attempts SET status = ?, updated_at = ? WHERE task_id = ? AND attempt_id = ?')
        .run(finalStatus, nowIso, taskId, newAttemptId);
      return this.mapTaskRow(this.mustTaskRow(taskId));
    });

    return {
      deliveryClass: 'official_core',
      taskId: updated.taskId,
      nodeId: updated.nodeId,
      attemptId: updated.attemptId,
      fencingToken: updated.fencingToken,
      status: updated.status,
      checkpointRef: updated.checkpointRef,
      previousNodeId: fromNodeId,
      previousAttemptId,
      previousFencingToken,
      ...(execResult !== undefined ? { result: execResult } : {}),
      task: updated,
    };
  }
}

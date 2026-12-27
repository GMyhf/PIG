export const WORKFLOW_MIGRATIONS = [
  {
    version: 6000,
    name: 'pig_workflow_core_v1',
    sql: `
CREATE TABLE IF NOT EXISTS wf_tasks (
  task_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL DEFAULT 1,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT,
  origin_principal TEXT,
  assigned_agent_id TEXT,
  assigned_node_id TEXT,
  priority INTEGER DEFAULT 50,
  priority_auto_task INTEGER DEFAULT 0,
  deadline TEXT,
  latest_start_time TEXT,
  offline_requirement TEXT DEFAULT 'online_required',
  network_dependency TEXT,
  permit_ticket_ref TEXT,
  checkpoint_support TEXT DEFAULT 'step',
  checkpoint_ref TEXT,
  input_refs_json TEXT DEFAULT '[]',
  budgets_json TEXT DEFAULT '{}',
  result_ref TEXT,
  result_json TEXT,
  error_json TEXT,
  lease_holder TEXT,
  lease_epoch INTEGER DEFAULT 1,
  lease_expires_at INTEGER,
  cancel_requested INTEGER DEFAULT 0,
  deferred_reason TEXT,
  dag_json TEXT NOT NULL,
  context_json TEXT DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wf_steps (
  task_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  title TEXT,
  kind TEXT,
  capability_id TEXT,
  status TEXT NOT NULL,
  input_json TEXT,
  output_ref TEXT,
  output_json TEXT,
  error_json TEXT,
  attempt_count INTEGER DEFAULT 0,
  side_effect_class TEXT DEFAULT 'readonly',
  idempotency_key TEXT,
  fencing_token INTEGER,
  started_at TEXT,
  finished_at TEXT,
  PRIMARY KEY(task_id, step_index)
);

CREATE INDEX IF NOT EXISTS idx_wf_steps_task ON wf_steps(task_id, step_index);

CREATE TABLE IF NOT EXISTS wf_ops (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  hlc TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wf_ops_task ON wf_ops(task_id, seq);

CREATE TABLE IF NOT EXISTS wf_leases (
  task_id TEXT PRIMARY KEY,
  holder_node_id TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL,
  fencing_token INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS wf_stream_chunks (
  stream_id TEXT NOT NULL,
  chunk_seq INTEGER NOT NULL,
  chunk_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(stream_id, chunk_seq)
);

CREATE INDEX IF NOT EXISTS idx_wf_stream_chunks_created ON wf_stream_chunks(stream_id, created_at);
`,
  },
  {
    version: 6001,
    name: 'pig_workflow_triggers_and_definitions',
    sql: `
CREATE TABLE IF NOT EXISTS wf_triggers (
  trigger_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  schedule_json TEXT NOT NULL,
  workflow_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wf_triggers_enabled_next ON wf_triggers(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS wf_workflow_defs (
  workflow_id TEXT PRIMARY KEY,
  version TEXT,
  object_ref TEXT,
  spec_json TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
`,
  },
];

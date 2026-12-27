export interface MigrationSpec {
  version: number;
  name: string;
  sql: string;
}

export const MEMORY_MIGRATIONS: MigrationSpec[] = [
  {
    version: 4000,
    name: 'memory_items_init',
    sql: `
CREATE TABLE IF NOT EXISTS memory_items (
  memory_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  body TEXT NOT NULL,
  summary TEXT,
  maturity TEXT NOT NULL,
  status TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  confidence REAL NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  recorded_at TEXT NOT NULL,
  last_reinforced_at TEXT NOT NULL,
  supersedes_json TEXT NOT NULL DEFAULT '[]',
  conflict_group_id TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  scope_namespace TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  hlc TEXT NOT NULL,
  attrs_json TEXT NOT NULL DEFAULT '{}',
  provenance_json TEXT NOT NULL DEFAULT '{}',
  allowed_purposes_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_memory_subject ON memory_items(subject_type, subject_id, status);
CREATE INDEX IF NOT EXISTS idx_memory_ns_valid ON memory_items(scope_namespace, status, valid_to);
`,
  },
  {
    version: 4001,
    name: 'memory_edges_init',
    sql: `
CREATE TABLE IF NOT EXISTS memory_edges (
  memory_id TEXT PRIMARY KEY REFERENCES memory_items(memory_id),
  subject_entity_id TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object_entity_id TEXT,
  object_literal TEXT,
  polarity TEXT NOT NULL DEFAULT 'positive',
  qualifiers_json TEXT,
  strength REAL,
  CHECK (
    (object_entity_id IS NOT NULL AND object_literal IS NULL)
    OR (object_entity_id IS NULL AND object_literal IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_edges_subj ON memory_edges(subject_entity_id, predicate);
CREATE INDEX IF NOT EXISTS idx_edges_obj ON memory_edges(object_entity_id, predicate);
`,
  },
  {
    version: 4002,
    name: 'memory_fts_init',
    sql: `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(memory_id UNINDEXED, tokenized, tokenize = 'unicode61');
`,
  },
  {
    version: 4003,
    name: 'memory_vectors_init',
    sql: `
CREATE TABLE IF NOT EXISTS memory_vectors (
  memory_id TEXT PRIMARY KEY REFERENCES memory_items(memory_id),
  model_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
`,
  },
  {
    version: 4004,
    name: 'memory_ops_init',
    sql: `
CREATE TABLE IF NOT EXISTS memory_ops (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  batch_id TEXT,
  memory_id TEXT NOT NULL,
  op_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  causal_deps_json TEXT NOT NULL DEFAULT '[]',
  hlc TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_ops_batch ON memory_ops(batch_id);
CREATE INDEX IF NOT EXISTS idx_memory_ops_mid ON memory_ops(memory_id, seq);
`,
  },
  {
    version: 4005,
    name: 'suppression_rules_init',
    sql: `
CREATE TABLE IF NOT EXISTS suppression_rules (
  rule_id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  pattern_key TEXT NOT NULL,
  source_episode_ref TEXT,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_suppression_subj_pat ON suppression_rules(subject_id, pattern_key);
`,
  },
  {
    version: 4006,
    name: 'entities_init',
    sql: `
CREATE TABLE IF NOT EXISTS entities (
  entity_id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  summary TEXT,
  merged_into TEXT,
  namespace TEXT NOT NULL,
  identity_json TEXT NOT NULL DEFAULT '{}'
);
`,
  },
  {
    version: 4007,
    name: 'kv_meta_init',
    sql: `
CREATE TABLE IF NOT EXISTS kv_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`,
  },
  {
    version: 4008,
    name: 'memory_diffs_init',
    sql: `
CREATE TABLE IF NOT EXISTS memory_diffs (
  batch_id TEXT PRIMARY KEY,
  created_at TEXT,
  diff_json TEXT
);
`,
  },
  {
    version: 4009,
    name: 'memory_tombstones_and_skills_init',
    sql: `
CREATE TABLE IF NOT EXISTS memory_tombstones (
  memory_id TEXT PRIMARY KEY,
  hlc TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  op_id TEXT
);
CREATE TABLE IF NOT EXISTS skill_index_cards (
  skill_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  when_to_use TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  entry_object_ref TEXT NOT NULL DEFAULT '',
  required_permissions_json TEXT NOT NULL DEFAULT '[]',
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT,
  updated_at TEXT
);
`,
  },
  {
    version: 4010,
    name: 'memory_pending_edges_and_skill_metadata',
    sql: `
ALTER TABLE memory_items ADD COLUMN pending_edges INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_memory_pending_edges ON memory_items(pending_edges, status);
ALTER TABLE skill_index_cards ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';
`,
  },
];

export const migrations = MEMORY_MIGRATIONS;

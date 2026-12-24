export const MIGRATIONS = [
  {
    version: 3000,
    name: 'data_core_base_tables',
    sql: `
CREATE TABLE IF NOT EXISTS namespaces(
  ns TEXT PRIMARY KEY,
  authoritative_node_id TEXT,
  epoch INTEGER NOT NULL DEFAULT 1,
  acl_policy_ref TEXT,
  default_policy_json TEXT,
  manifest_commit_seq INTEGER NOT NULL DEFAULT 0,
  root_hash TEXT NOT NULL DEFAULT '',
  acl_policy_hash TEXT NOT NULL DEFAULT '',
  storage_policy_hash TEXT NOT NULL DEFAULT '',
  bucket_bits INTEGER NOT NULL DEFAULT 8
);
CREATE TABLE IF NOT EXISTS object_meta(
  namespace TEXT NOT NULL,
  object_id TEXT NOT NULL,
  logical_path TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  PRIMARY KEY(namespace, object_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_object_meta_path ON object_meta(namespace, logical_path);
CREATE TABLE IF NOT EXISTS object_versions(
  version_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  parents_json TEXT NOT NULL,
  version_json TEXT NOT NULL,
  PRIMARY KEY(version_id, object_id, namespace)
);
CREATE INDEX IF NOT EXISTS idx_object_versions_object_id ON object_versions(object_id);
CREATE INDEX IF NOT EXISTS idx_object_versions_ns_oid ON object_versions(namespace, object_id);
CREATE TABLE IF NOT EXISTS object_blobs(
  version_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  sha256_hex TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mime TEXT NOT NULL,
  local_path TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS placement(
  namespace TEXT NOT NULL,
  version_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  role TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(namespace, version_id, node_id)
);
CREATE TABLE IF NOT EXISTS object_pins(
  pin_id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  holder_task_id TEXT,
  node_id TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_object_pins_vid ON object_pins(version_id);
CREATE TABLE IF NOT EXISTS backlinks(
  from_namespace TEXT NOT NULL,
  from_object_id TEXT NOT NULL,
  from_version_id TEXT,
  to_ref TEXT NOT NULL,
  ref_kind TEXT NOT NULL,
  to_object_id TEXT,
  status TEXT NOT NULL DEFAULT 'ok'
);
CREATE INDEX IF NOT EXISTS idx_backlinks_to ON backlinks(to_object_id);
CREATE INDEX IF NOT EXISTS idx_backlinks_from ON backlinks(from_object_id);
CREATE TABLE IF NOT EXISTS manifest_commits(
  namespace TEXT NOT NULL,
  seq INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  root_hash TEXT NOT NULL,
  root_json TEXT NOT NULL,
  PRIMARY KEY(namespace, seq)
);
CREATE TABLE IF NOT EXISTS pending_changes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace TEXT NOT NULL,
  proposal_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS object_grants(
  object_key TEXT PRIMARY KEY,
  allow_principals_json TEXT NOT NULL,
  is_public INTEGER NOT NULL DEFAULT 0
);
`,
  },
  {
    version: 3001,
    name: 'data_core_aux_tables',
    sql: `
CREATE TABLE IF NOT EXISTS kv_state(
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS object_aux(
  namespace TEXT NOT NULL,
  object_id TEXT NOT NULL,
  acl_json TEXT,
  removed_tags_json TEXT NOT NULL DEFAULT '[]',
  deleted_at_ms INTEGER,
  merge_conflicts_json TEXT,
  PRIMARY KEY(namespace, object_id)
);
CREATE TABLE IF NOT EXISTS authority_certs(
  namespace TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  cert_json TEXT NOT NULL,
  PRIMARY KEY(namespace, epoch)
);
CREATE TABLE IF NOT EXISTS events_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
];

-- SQLite registry (PER-162): same tables and contract as schema.registry.sql
-- (Spanner), without Google Cloud. Arrays are JSON text, commit timestamps are
-- ISO-8601 strings written by the application clock (now()), BYTES are BLOBs.
-- root_path links a repo to its project folder (and so to its per-project graph
-- at <root_path>/.spannercg/spannercg.db).

CREATE TABLE IF NOT EXISTS repos (
  repo_id           TEXT PRIMARY KEY,
  git_remote        TEXT,
  default_branch    TEXT,
  graph_database    TEXT NOT NULL,
  root_path         TEXT,
  languages         TEXT,
  head_sha          TEXT,
  extractor_version TEXT,
  artifact_policy   TEXT NOT NULL DEFAULT 'optional',
  writer_epoch      INTEGER NOT NULL DEFAULT 0,
  active_job_id     TEXT,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS repos_by_root ON repos(root_path);

CREATE TABLE IF NOT EXISTS registry_files (
  repo_id     TEXT NOT NULL REFERENCES repos(repo_id) ON DELETE CASCADE,
  file_path   TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY (repo_id, file_path)
);

CREATE TABLE IF NOT EXISTS symbol_defs (
  repo_id     TEXT NOT NULL REFERENCES repos(repo_id) ON DELETE CASCADE,
  file_path   TEXT NOT NULL,
  symbol_hash BLOB NOT NULL,
  symbol_norm TEXT NOT NULL,
  symbol_full TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  kind        TEXT,
  PRIMARY KEY (repo_id, file_path, symbol_hash)
);

CREATE INDEX IF NOT EXISTS defs_by_symbol ON symbol_defs(symbol_hash);

CREATE TABLE IF NOT EXISTS symbol_refs (
  repo_id     TEXT NOT NULL REFERENCES repos(repo_id) ON DELETE CASCADE,
  file_path   TEXT NOT NULL,
  symbol_hash BLOB NOT NULL,
  edge_kind   TEXT NOT NULL,
  symbol_norm TEXT NOT NULL,
  symbol_full TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  occ_count   INTEGER NOT NULL DEFAULT 1,
  first_line  INTEGER,
  PRIMARY KEY (repo_id, file_path, symbol_hash, edge_kind)
);

CREATE INDEX IF NOT EXISTS refs_by_symbol ON symbol_refs(symbol_hash);

CREATE TABLE IF NOT EXISTS index_jobs (
  repo_id       TEXT NOT NULL REFERENCES repos(repo_id) ON DELETE CASCADE,
  job_id        TEXT NOT NULL,
  epoch         INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  target_sha    TEXT NOT NULL,
  corpus_hash   TEXT,
  state         TEXT NOT NULL,
  stage_detail  TEXT,
  artifact_uri  TEXT,
  error_stage   TEXT,
  error_message TEXT,
  log_uri       TEXT,
  worker        TEXT,
  heartbeat_at  TEXT,
  created_at    TEXT NOT NULL,
  finished_at   TEXT,
  PRIMARY KEY (repo_id, job_id)
);

CREATE INDEX IF NOT EXISTS jobs_by_created ON index_jobs(repo_id, created_at);

CREATE TABLE IF NOT EXISTS job_planned_files (
  repo_id   TEXT NOT NULL,
  job_id    TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  PRIMARY KEY (repo_id, job_id, seq),
  FOREIGN KEY (repo_id, job_id) REFERENCES index_jobs(repo_id, job_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS job_events (
  repo_id    TEXT NOT NULL,
  job_id     TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  at_time    TEXT NOT NULL,
  from_state TEXT,
  to_state   TEXT NOT NULL,
  detail     TEXT,
  PRIMARY KEY (repo_id, job_id, seq),
  FOREIGN KEY (repo_id, job_id) REFERENCES index_jobs(repo_id, job_id) ON DELETE CASCADE
);

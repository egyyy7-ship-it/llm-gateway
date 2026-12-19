/** SQLite via Node's built-in `node:sqlite` (no native add-ons to compile). */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS api_keys (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  prefix             TEXT NOT NULL,
  hash               TEXT NOT NULL UNIQUE,
  allowed_models     TEXT,
  rpm                INTEGER,
  monthly_budget_usd REAL,
  created_at         INTEGER NOT NULL,
  revoked_at         INTEGER
);
CREATE TABLE IF NOT EXISTS requests (
  id            TEXT PRIMARY KEY,
  ts            INTEGER NOT NULL,
  key_id        TEXT,
  alias         TEXT NOT NULL,
  provider      TEXT,
  model         TEXT,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  http_status   INTEGER NOT NULL,
  error_code    TEXT,
  attempts      INTEGER NOT NULL,
  fallback      INTEGER NOT NULL,
  stream        INTEGER NOT NULL,
  input_tokens  INTEGER,
  output_tokens INTEGER,
  estimated     INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL,
  latency_ms    INTEGER NOT NULL,
  ttft_ms       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests (ts);
CREATE INDEX IF NOT EXISTS idx_requests_key_ts ON requests (key_id, ts);
`;

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  db.exec(SCHEMA);
  return db;
}

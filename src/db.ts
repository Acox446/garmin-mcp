import { createHash } from "node:crypto";
import Database from "better-sqlite3";

export type Db = Database.Database;

const MIGRATIONS = [
  `
  CREATE TABLE activities (
    id INTEGER PRIMARY KEY,
    start_date TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail TEXT,
    laps TEXT
  );
  CREATE INDEX activities_by_start_date ON activities (start_date);

  CREATE TABLE daily_records (
    kind TEXT NOT NULL,
    date TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (kind, date)
  );

  CREATE TABLE fetched_days (
    kind TEXT NOT NULL,
    date TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (kind, date)
  );

  CREATE TABLE sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE oauth_clients (
    client_id TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );

  CREATE TABLE oauth_pending_authorizations (
    upstream_state TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    params TEXT NOT NULL,
    upstream_verifier TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    grant_data TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    client_id TEXT NOT NULL,
    grant_data TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  DROP TABLE oauth_pending_authorizations;
  CREATE TABLE oauth_pending_authorizations (
    id TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    approved INTEGER NOT NULL DEFAULT 0,
    client_id TEXT NOT NULL,
    params TEXT NOT NULL,
    upstream_verifier TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE activities ADD COLUMN detail_fetched_at INTEGER;
  `,
  `
  UPDATE activities SET laps = NULL;
  `,
  `
  CREATE TABLE race_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    date TEXT NOT NULL,
    distance_m REAL NOT NULL,
    target_s INTEGER,
    created_at INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE activities ADD COLUMN analysis TEXT;
  ALTER TABLE activities ADD COLUMN file_parsed_at INTEGER;
  `,
  `
  UPDATE activities SET analysis = NULL, file_parsed_at = NULL WHERE analysis <> 'null';
  `,
  `
  UPDATE oauth_clients SET data = json_set(data, '$.client_secret_expires_at', 0)
  WHERE json_extract(data, '$.client_secret_expires_at') > 0;
  `,
  `
  UPDATE sync_state SET key = 'synced_through' WHERE key = 'backfill_completed_through';
  `,
  `
  ALTER TABLE activities ADD COLUMN file_error TEXT;
  `,
  `
  ALTER TABLE oauth_clients ADD COLUMN secret_hash TEXT;
  UPDATE oauth_clients SET secret_hash = sha256_hex(json_extract(data, '$.client_secret'))
  WHERE json_extract(data, '$.client_secret') IS NOT NULL;
  UPDATE oauth_clients SET data = json_remove(data, '$.client_secret');

  ALTER TABLE oauth_clients ADD COLUMN signed_in INTEGER NOT NULL DEFAULT 0;
  UPDATE oauth_clients SET signed_in = 1 WHERE client_id IN (SELECT client_id FROM oauth_tokens);
  ALTER TABLE oauth_clients ADD COLUMN active_at INTEGER NOT NULL DEFAULT 0;
  UPDATE oauth_clients SET active_at = COALESCE(json_extract(data, '$.client_id_issued_at'), 0) * 1000;

  CREATE TABLE oauth_tokens_with_family (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    client_id TEXT NOT NULL,
    family_id TEXT NOT NULL,
    grant_data TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO oauth_tokens_with_family (token_hash, kind, client_id, family_id, grant_data, expires_at)
  SELECT token_hash, kind, client_id, token_hash, grant_data, expires_at FROM oauth_tokens;
  DROP TABLE oauth_tokens;
  ALTER TABLE oauth_tokens_with_family RENAME TO oauth_tokens;
  `,
  `
  ALTER TABLE activities ADD COLUMN workout TEXT;
  UPDATE activities SET file_parsed_at = NULL;
  `,
  `
  CREATE TABLE planned_workouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    sport TEXT NOT NULL,
    title TEXT NOT NULL,
    note TEXT,
    steps TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX planned_workouts_by_date ON planned_workouts (date);
  `,
];

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function openDatabase(path: string): Db {
  const db = new Database(path);
  db.pragma("busy_timeout = 5000");
  db.pragma("journal_mode = WAL");
  db.function("sha256_hex", { deterministic: true }, (value) => sha256Hex(String(value)));
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  db.transaction(() => {
    const current = db.pragma("user_version", { simple: true }) as number;
    if (current > MIGRATIONS.length) {
      throw new Error(
        `The database is at schema version ${String(current)}, newer than the ${String(MIGRATIONS.length)} this build knows. Deploy the build that wrote it.`,
      );
    }
    for (const sql of MIGRATIONS.slice(current)) db.exec(sql);
    db.pragma(`user_version = ${String(MIGRATIONS.length)}`);
  }).immediate();
}

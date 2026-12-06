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
];

export function openDatabase(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  MIGRATIONS.slice(current).forEach((sql, offset) => {
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${String(current + offset + 1)}`);
    })();
  });
}

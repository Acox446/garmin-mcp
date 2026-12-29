import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { OAuthStore } from "../src/auth/oauth-store.js";
import { openDatabase, sha256Hex } from "../src/db.js";
import { Store } from "../src/store.js";

const CLIENT_SECRET_EXPIRY_MIGRATION = 9;
const SYNC_MARKER_MIGRATION = 10;
const FILE_ERROR_MIGRATION = 11;
const HASHED_SECRETS_MIGRATION = 12;
const WORKOUT_MIGRATION = 13;
const PLAN_MIGRATION = 14;
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function databasePath(): string {
  return join(mkdtempSync(join(tmpdir(), "garmin-mcp-")), "garmin.db");
}

function setSchemaVersion(path: string, version: number): void {
  const db = new Database(path);
  db.pragma(`user_version = ${String(version)}`);
  db.close();
}

function insertClientWithReadableSecret(path: string, client: Record<string, unknown>): void {
  const db = new Database(path);
  db.prepare("INSERT INTO oauth_clients (client_id, data) VALUES (?, ?)").run(client["client_id"], JSON.stringify(client));
  db.close();
}

function rewindTo(path: string, version: number): void {
  const db = new Database(path);
  if (version < PLAN_MIGRATION) db.exec("DROP TABLE planned_workouts");
  if (version < WORKOUT_MIGRATION) db.exec("ALTER TABLE activities DROP COLUMN workout");
  if (version < FILE_ERROR_MIGRATION) db.exec("ALTER TABLE activities DROP COLUMN file_error");
  if (version < HASHED_SECRETS_MIGRATION) {
    db.exec(`
      ALTER TABLE oauth_clients DROP COLUMN secret_hash;
      ALTER TABLE oauth_clients DROP COLUMN signed_in;
      ALTER TABLE oauth_clients DROP COLUMN active_at;
      ALTER TABLE oauth_tokens DROP COLUMN family_id;
      ALTER TABLE oauth_tokens DROP COLUMN used;
    `);
  }
  db.close();
  setSchemaVersion(path, version);
}

describe("database migrations", () => {
  it("removes the expiry from client secrets registered before they stopped expiring", () => {
    const path = databasePath();
    openDatabase(path).close();
    rewindTo(path, CLIENT_SECRET_EXPIRY_MIGRATION - 1);
    insertClientWithReadableSecret(path, {
      client_id: "claude",
      client_secret: "secret",
      client_secret_expires_at: 1_799_275_735,
      redirect_uris: [CLAUDE_CALLBACK],
    });

    const migrated = openDatabase(path);
    const client = new OAuthStore(migrated).client("claude");
    migrated.close();
    expect(client?.client_secret_expires_at).toBe(0);
  });

  it("keeps a signed-in client working with the secret it already has, without keeping the secret readable", () => {
    const path = databasePath();
    openDatabase(path).close();
    rewindTo(path, HASHED_SECRETS_MIGRATION - 1);
    const registeredLongAgo = { client_id_issued_at: 1_700_000_000, redirect_uris: [CLAUDE_CALLBACK] };
    insertClientWithReadableSecret(path, { ...registeredLongAgo, client_id: "claude", client_secret: "claude-secret" });
    insertClientWithReadableSecret(path, { ...registeredLongAgo, client_id: "never-signed-in", client_secret: "other" });
    const old = new Database(path);
    const insertRefreshToken = old.prepare(
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, grant_data, expires_at) VALUES (?, 'refresh', 'claude', ?, ?)",
    );
    const grant = JSON.stringify({ scopes: [], resource: "https://garmin.example.test/mcp", githubUserId: 1 });
    insertRefreshToken.run(sha256Hex("refresh-token"), grant, Date.now() + 60_000);
    insertRefreshToken.run(sha256Hex("refresh-token-of-another-sign-in"), grant, Date.now() + 60_000);
    old.close();

    const migrated = openDatabase(path);
    const store = new OAuthStore(migrated);
    const rows = migrated.prepare("SELECT * FROM oauth_clients").all();
    const acceptsOwnSecret = store.acceptsClientSecret("claude", "claude-secret");
    const acceptsAnotherSecret = store.acceptsClientSecret("claude", "other");
    const refreshToken = store.refreshToken("refresh-token", Date.now());
    const otherSignIn = store.refreshToken("refresh-token-of-another-sign-in", Date.now());
    store.saveClient({ client_id: "new", redirect_uris: [CLAUDE_CALLBACK] });
    const signedInClient = store.client("claude");
    const abandonedClient = store.client("never-signed-in");
    migrated.close();

    expect(JSON.stringify(rows)).not.toMatch(/claude-secret|"other"/);
    expect(acceptsOwnSecret).toBe(true);
    expect(acceptsAnotherSecret).toBe(false);
    expect(refreshToken).toMatchObject({ clientId: "claude", used: false });
    expect(otherSignIn?.familyId).not.toBe(refreshToken?.familyId);
    expect(signedInClient).toBeDefined();
    expect(abandonedClient).toBeUndefined();
  });

  it("carries the date of the first backfill over as the day the sync last completed", () => {
    const path = databasePath();
    const before = openDatabase(path);
    new Store(before).setState("backfill_completed_through", "2026-12-07");
    before.close();
    rewindTo(path, SYNC_MARKER_MIGRATION - 1);

    const migrated = openDatabase(path);
    const syncedThrough = new Store(migrated).state("synced_through");
    migrated.close();
    expect(syncedThrough).toBe("2026-12-07");
  });

  it("downloads files parsed before workouts were stored again, to find the workouts in them", () => {
    const path = databasePath();
    const before = openDatabase(path);
    const day = { start: "2026-12-06", end: "2026-12-06" };
    const store = new Store(before);
    store.replaceActivities(day, [{ activityId: 1, startTimeGMT: "2026-12-06 07:00:00", activityType: { typeKey: "running" } }]);
    store.setActivityFile(1, { laps: [], analysis: null, workout: null }, Date.now());
    expect(store.activityIdsToParse(day)).toEqual([]);
    before.close();
    rewindTo(path, WORKOUT_MIGRATION - 1);

    const migrated = openDatabase(path);
    const toParse = new Store(migrated).activityIdsToParse(day);
    migrated.close();
    expect(toParse).toEqual([1]);
  });

  it("refuses a database written by a newer build instead of lowering its schema version", () => {
    const path = databasePath();
    const current = openDatabase(path);
    const version = current.pragma("user_version", { simple: true }) as number;
    current.close();
    setSchemaVersion(path, version + 1);

    expect(() => openDatabase(path)).toThrow(/newer/);
    const untouched = new Database(path);
    const versionAfter = untouched.pragma("user_version", { simple: true }) as number;
    untouched.close();
    expect(versionAfter).toBe(version + 1);
  });
});

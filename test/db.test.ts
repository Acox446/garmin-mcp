import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { OAuthStore } from "../src/auth/oauth-store.js";
import { openDatabase } from "../src/db.js";

const CLIENT_SECRET_EXPIRY_MIGRATION = 9;

function databasePath(): string {
  return join(mkdtempSync(join(tmpdir(), "garmin-mcp-")), "garmin.db");
}

function setSchemaVersion(path: string, version: number): void {
  const db = new Database(path);
  db.pragma(`user_version = ${String(version)}`);
  db.close();
}

describe("database migrations", () => {
  it("removes the expiry from client secrets registered before they stopped expiring", () => {
    const path = databasePath();
    const before = openDatabase(path);
    new OAuthStore(before).saveClient({
      client_id: "claude",
      client_secret: "secret",
      client_secret_expires_at: 1_799_275_735,
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    });
    before.close();
    setSchemaVersion(path, CLIENT_SECRET_EXPIRY_MIGRATION - 1);

    const migrated = openDatabase(path);
    const client = new OAuthStore(migrated).client("claude");
    migrated.close();
    expect(client?.client_secret_expires_at).toBe(0);
    expect(client?.client_secret).toBe("secret");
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

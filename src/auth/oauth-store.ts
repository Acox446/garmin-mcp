import { createHash, randomBytes } from "node:crypto";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { OAuthClientInformationFullSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import type { Db } from "../db.js";

const grantSchema = z.object({
  scopes: z.array(z.string()),
  resource: z.string(),
  githubUserId: z.number().int(),
});
export type Grant = z.infer<typeof grantSchema>;

const codeGrantSchema = grantSchema.extend({ codeChallenge: z.string(), redirectUri: z.string() });
type CodeGrant = z.infer<typeof codeGrantSchema>;

const pendingParamsSchema = z.object({
  redirectUri: z.string(),
  codeChallenge: z.string(),
  state: z.string().optional(),
  scopes: z.array(z.string()),
  resource: z.string(),
});
type PendingParams = z.infer<typeof pendingParamsSchema>;

export type PendingAuthorization = { clientId: string; params: PendingParams; upstreamVerifier: string };
type PendingRow = { client_id: string; params: string; upstream_verifier: string };
type StoredToken = { kind: "access" | "refresh"; clientId: string; grant: Grant; expiresAt: number };

export function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

function hash(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function toPending(row: PendingRow): PendingAuthorization {
  return {
    clientId: row.client_id,
    params: pendingParamsSchema.parse(JSON.parse(row.params)),
    upstreamVerifier: row.upstream_verifier,
  };
}

export class OAuthStore {
  constructor(private readonly db: Db) {}

  client(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.db
      .prepare<[string], { data: string }>("SELECT data FROM oauth_clients WHERE client_id = ?")
      .get(clientId);
    return row === undefined ? undefined : OAuthClientInformationFullSchema.parse(JSON.parse(row.data));
  }

  saveClient(client: OAuthClientInformationFull): void {
    this.db.prepare("INSERT INTO oauth_clients (client_id, data) VALUES (?, ?)").run(client.client_id, JSON.stringify(client));
  }

  savePending(id: string, browserSecret: string, pending: PendingAuthorization, expiresAt: number): void {
    this.#deleteExpired();
    this.db
      .prepare(
        "INSERT INTO oauth_pending_authorizations (id, browser_hash, client_id, params, upstream_verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, hash(browserSecret), pending.clientId, JSON.stringify(pending.params), pending.upstreamVerifier, expiresAt);
  }

  approvePending(id: string, browserSecret: string, now: number): PendingAuthorization | undefined {
    const row = this.db
      .prepare<[string, string, number], PendingRow>(
        "UPDATE oauth_pending_authorizations SET approved = 1 WHERE id = ? AND browser_hash = ? AND approved = 0 AND expires_at > ? RETURNING client_id, params, upstream_verifier",
      )
      .get(id, hash(browserSecret), now);
    return row === undefined ? undefined : toPending(row);
  }

  takePending(id: string, browserSecret: string, approved: boolean, now: number): PendingAuthorization | undefined {
    const row = this.db
      .prepare<[string, string, number, number], PendingRow>(
        "DELETE FROM oauth_pending_authorizations WHERE id = ? AND browser_hash = ? AND approved = ? AND expires_at > ? RETURNING client_id, params, upstream_verifier",
      )
      .get(id, hash(browserSecret), approved ? 1 : 0, now);
    return row === undefined ? undefined : toPending(row);
  }

  saveCode(code: string, clientId: string, grant: CodeGrant, expiresAt: number): void {
    this.db
      .prepare("INSERT INTO oauth_codes (code_hash, client_id, grant_data, expires_at) VALUES (?, ?, ?, ?)")
      .run(hash(code), clientId, JSON.stringify(grant), expiresAt);
  }

  peekCode(code: string, clientId: string, now: number): CodeGrant | undefined {
    const row = this.db
      .prepare<[string, string, number], { grant_data: string }>(
        "SELECT grant_data FROM oauth_codes WHERE code_hash = ? AND client_id = ? AND expires_at > ?",
      )
      .get(hash(code), clientId, now);
    return row === undefined ? undefined : codeGrantSchema.parse(JSON.parse(row.grant_data));
  }

  takeCode(code: string, clientId: string, now: number): CodeGrant | undefined {
    const row = this.db
      .prepare<[string, string, number], { grant_data: string }>(
        "DELETE FROM oauth_codes WHERE code_hash = ? AND client_id = ? AND expires_at > ? RETURNING grant_data",
      )
      .get(hash(code), clientId, now);
    return row === undefined ? undefined : codeGrantSchema.parse(JSON.parse(row.grant_data));
  }

  saveToken(token: string, stored: StoredToken): void {
    this.#deleteExpired();
    this.db
      .prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, grant_data, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(hash(token), stored.kind, stored.clientId, JSON.stringify(stored.grant), stored.expiresAt);
  }

  token(token: string, kind: StoredToken["kind"], now: number): StoredToken | undefined {
    const row = this.db
      .prepare<[string, string, number], { client_id: string; grant_data: string; expires_at: number }>(
        "SELECT client_id, grant_data, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = ? AND expires_at > ?",
      )
      .get(hash(token), kind, now);
    if (row === undefined) return undefined;
    return {
      kind,
      clientId: row.client_id,
      grant: grantSchema.parse(JSON.parse(row.grant_data)),
      expiresAt: row.expires_at,
    };
  }

  deleteToken(token: string): void {
    this.db.prepare("DELETE FROM oauth_tokens WHERE token_hash = ?").run(hash(token));
  }

  #deleteExpired(): void {
    const now = Date.now();
    this.db.prepare("DELETE FROM oauth_pending_authorizations WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?").run(now);
  }
}

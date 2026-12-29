import { randomBytes } from "node:crypto";
import { OAuthClientInformationFullSchema } from "@modelcontextprotocol/core";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sha256Hex, type Db } from "../db.js";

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
type StoredToken = { clientId: string; familyId: string; grant: Grant; expiresAt: number };
type TokenRow = { client_id: string; family_id: string; grant_data: string; expires_at: number; used: number };

const ABANDONED_CLIENT_AGE_MS = 24 * 60 * 60 * 1000;

export function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

function toStoredToken(row: TokenRow): StoredToken {
  return {
    clientId: row.client_id,
    familyId: row.family_id,
    grant: grantSchema.parse(JSON.parse(row.grant_data)),
    expiresAt: row.expires_at,
  };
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
    this.#deleteAbandonedClients();
    this.db
      .prepare("INSERT INTO oauth_clients (client_id, data, secret_hash, active_at) VALUES (?, ?, ?, ?)")
      .run(
        client.client_id,
        JSON.stringify({ ...client, client_secret: undefined }),
        client.client_secret === undefined ? null : sha256Hex(client.client_secret),
        Date.now(),
      );
  }

  acceptsClientSecret(clientId: string, secret: string | undefined): boolean {
    const row = this.db
      .prepare<[string], { secret_hash: string | null }>("SELECT secret_hash FROM oauth_clients WHERE client_id = ?")
      .get(clientId);
    if (row === undefined) return false;
    if (row.secret_hash === null) return true;
    return secret !== undefined && sha256Hex(secret) === row.secret_hash;
  }

  markActive(clientId: string): void {
    this.db.prepare("UPDATE oauth_clients SET active_at = ? WHERE client_id = ?").run(Date.now(), clientId);
  }

  markSignedIn(clientId: string): void {
    this.db.prepare("UPDATE oauth_clients SET signed_in = 1 WHERE client_id = ?").run(clientId);
  }

  savePending(id: string, browserSecret: string, pending: PendingAuthorization, expiresAt: number): void {
    this.#deleteExpired();
    this.db
      .prepare(
        "INSERT INTO oauth_pending_authorizations (id, browser_hash, client_id, params, upstream_verifier, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, sha256Hex(browserSecret), pending.clientId, JSON.stringify(pending.params), pending.upstreamVerifier, expiresAt);
  }

  approvePending(id: string, browserSecret: string, now: number): PendingAuthorization | undefined {
    const row = this.db
      .prepare<[string, string, number], PendingRow>(
        "UPDATE oauth_pending_authorizations SET approved = 1 WHERE id = ? AND browser_hash = ? AND approved = 0 AND expires_at > ? RETURNING client_id, params, upstream_verifier",
      )
      .get(id, sha256Hex(browserSecret), now);
    return row === undefined ? undefined : toPending(row);
  }

  takePending(id: string, browserSecret: string, approved: boolean, now: number): PendingAuthorization | undefined {
    const row = this.db
      .prepare<[string, string, number, number], PendingRow>(
        "DELETE FROM oauth_pending_authorizations WHERE id = ? AND browser_hash = ? AND approved = ? AND expires_at > ? RETURNING client_id, params, upstream_verifier",
      )
      .get(id, sha256Hex(browserSecret), approved ? 1 : 0, now);
    return row === undefined ? undefined : toPending(row);
  }

  saveCode(code: string, clientId: string, grant: CodeGrant, expiresAt: number): void {
    this.db
      .prepare("INSERT INTO oauth_codes (code_hash, client_id, grant_data, expires_at) VALUES (?, ?, ?, ?)")
      .run(sha256Hex(code), clientId, JSON.stringify(grant), expiresAt);
  }

  codeChallenge(code: string, clientId: string, now: number): string | undefined {
    const row = this.db
      .prepare<[string, string, number], { grant_data: string }>(
        "SELECT grant_data FROM oauth_codes WHERE code_hash = ? AND client_id = ? AND expires_at > ?",
      )
      .get(sha256Hex(code), clientId, now);
    return row === undefined ? undefined : codeGrantSchema.parse(JSON.parse(row.grant_data)).codeChallenge;
  }

  takeCode(code: string, clientId: string, now: number): CodeGrant | undefined {
    const row = this.db
      .prepare<[string, string, number], { grant_data: string }>(
        "DELETE FROM oauth_codes WHERE code_hash = ? AND client_id = ? AND expires_at > ? RETURNING grant_data",
      )
      .get(sha256Hex(code), clientId, now);
    return row === undefined ? undefined : codeGrantSchema.parse(JSON.parse(row.grant_data));
  }

  saveToken(token: string, kind: "access" | "refresh", stored: StoredToken): void {
    this.#deleteExpired();
    this.db
      .prepare(
        "INSERT INTO oauth_tokens (token_hash, kind, client_id, family_id, grant_data, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(sha256Hex(token), kind, stored.clientId, stored.familyId, JSON.stringify(stored.grant), stored.expiresAt);
  }

  accessToken(token: string, now: number): StoredToken | undefined {
    const row = this.#tokenRow(token, "access", now);
    return row === undefined ? undefined : toStoredToken(row);
  }

  refreshToken(token: string, now: number): (StoredToken & { used: boolean }) | undefined {
    const row = this.#tokenRow(token, "refresh", now);
    return row === undefined ? undefined : { ...toStoredToken(row), used: row.used === 1 };
  }

  markRefreshTokenUsed(token: string): void {
    this.db.prepare("UPDATE oauth_tokens SET used = 1 WHERE token_hash = ?").run(sha256Hex(token));
  }

  deleteToken(token: string, clientId: string): void {
    this.db.prepare("DELETE FROM oauth_tokens WHERE token_hash = ? AND client_id = ?").run(sha256Hex(token), clientId);
  }

  deleteTokenFamily(familyId: string): void {
    this.db.prepare("DELETE FROM oauth_tokens WHERE family_id = ?").run(familyId);
  }

  #tokenRow(token: string, kind: "access" | "refresh", now: number): TokenRow | undefined {
    return this.db
      .prepare<[string, string, number], TokenRow>(
        "SELECT client_id, family_id, grant_data, expires_at, used FROM oauth_tokens WHERE token_hash = ? AND kind = ? AND expires_at > ?",
      )
      .get(sha256Hex(token), kind, now);
  }

  #deleteAbandonedClients(): void {
    this.db
      .prepare("DELETE FROM oauth_clients WHERE signed_in = 0 AND active_at <= ?")
      .run(Date.now() - ABANDONED_CLIENT_AGE_MS);
  }

  #deleteExpired(): void {
    const now = Date.now();
    this.db.prepare("DELETE FROM oauth_pending_authorizations WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?").run(now);
  }
}

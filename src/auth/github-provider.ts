import { randomUUID } from "node:crypto";
import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthClientInformationFull,
  type OAuthTokenRevocationRequest,
  type OAuthTokens,
} from "@modelcontextprotocol/server";
import {
  AccessDeniedError,
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  ServerError,
  type AuthorizationParams,
  type OAuthError as AuthorizationServerError,
  type OAuthRegisteredClientsStore,
  type OAuthServerProvider,
} from "@modelcontextprotocol/server-legacy/auth";
import type { GithubUser } from "./github.js";
import type { Response } from "express";
import pkceChallenge, { generateChallenge } from "pkce-challenge";
import { consentPage, consentPageCsp } from "./consent-page.js";
import { newSecret, type Grant, type OAuthStore, type PendingAuthorization } from "./oauth-store.js";

export const BROWSER_COOKIE = "garmin_mcp_auth";
const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const ALLOWED_REDIRECT_URIS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isAllowedRedirectUri(uri: string): boolean {
  const url = new URL(uri);
  return ALLOWED_REDIRECT_URIS.has(uri) || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
}

export type UpstreamIdentity = {
  authorizeUrl(state: string, codeChallenge: string): URL;
  identify(code: string, codeVerifier: string): Promise<GithubUser>;
};

type ProviderOptions = {
  issuerUrl: URL;
  store: OAuthStore;
  github: UpstreamIdentity;
  allowedGithubUserId: number;
  resourceUrl: URL;
};

export class GithubOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  readonly issuerUrl: URL;

  constructor(private readonly options: ProviderOptions) {
    const { store } = options;
    this.issuerUrl = options.issuerUrl;
    this.clientsStore = {
      getClient: (clientId) => store.client(clientId),
      registerClient: (metadata) => {
        const rejected = metadata.redirect_uris.filter((uri) => !isAllowedRedirectUri(uri));
        if (rejected.length > 0) {
          throw new InvalidClientMetadataError(`redirect_uri not allowed: ${rejected.join(", ")}`);
        }
        const client = { ...metadata, client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) };
        store.saveClient(client);
        return client;
      },
    };
  }

  acceptsClientSecret(clientId: string, secret: string | undefined): boolean {
    return this.options.store.acceptsClientSecret(clientId, secret);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const resource = this.#resolveResource(params.resource);
    this.options.store.markActive(client.client_id);
    const consentId = newSecret();
    const browserSecret = newSecret();
    const { code_verifier } = await pkceChallenge();
    this.options.store.savePending(
      consentId,
      browserSecret,
      {
        clientId: client.client_id,
        upstreamVerifier: code_verifier,
        params: {
          redirectUri: params.redirectUri,
          codeChallenge: params.codeChallenge,
          ...(params.state === undefined ? {} : { state: params.state }),
          scopes: params.scopes ?? [],
          resource,
        },
      },
      Date.now() + PENDING_TTL_MS,
    );
    res.cookie(BROWSER_COOKIE, browserSecret, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/oauth",
      maxAge: PENDING_TTL_MS,
    });
    res
      .status(200)
      .set({ "Content-Security-Policy": consentPageCsp(params.redirectUri), "X-Frame-Options": "DENY", "Cache-Control": "no-store" })
      .type("html")
      .send(consentPage(client.client_name ?? "An unnamed client", params.redirectUri, consentId));
  }

  async decideConsent(consentId: string, browserSecret: string, allow: boolean): Promise<URL | undefined> {
    if (!allow) {
      const pending = this.options.store.takePending(consentId, browserSecret, false, Date.now());
      return pending === undefined ? undefined : this.#errorRedirect(pending, new AccessDeniedError("Access was denied"));
    }
    const pending = this.options.store.approvePending(consentId, browserSecret, Date.now());
    if (pending === undefined) return undefined;
    const challenge = await generateChallenge(pending.upstreamVerifier);
    return this.options.github.authorizeUrl(consentId, challenge);
  }

  async completeUpstreamLogin(
    upstreamState: string,
    browserSecret: string,
    upstreamCode: string | undefined,
  ): Promise<URL | undefined> {
    const pending = this.options.store.takePending(upstreamState, browserSecret, true, Date.now());
    if (pending === undefined) return undefined;
    if (upstreamCode === undefined) return this.#errorRedirect(pending, new AccessDeniedError("GitHub sign-in was cancelled"));

    let user: GithubUser;
    try {
      user = await this.options.github.identify(upstreamCode, pending.upstreamVerifier);
    } catch (error) {
      console.error(`${new Date().toISOString()} GitHub login failed:`, error);
      return this.#errorRedirect(pending, new ServerError("GitHub sign-in failed"));
    }
    if (user.id !== this.options.allowedGithubUserId) {
      console.warn(`${new Date().toISOString()} Denied sign-in for GitHub user ${user.login} (${String(user.id)})`);
      return this.#errorRedirect(pending, new AccessDeniedError(`GitHub user ${user.login} is not allowed`));
    }

    const code = newSecret();
    this.options.store.saveCode(
      code,
      pending.clientId,
      {
        scopes: pending.params.scopes,
        resource: pending.params.resource,
        githubUserId: user.id,
        codeChallenge: pending.params.codeChallenge,
        redirectUri: pending.params.redirectUri,
      },
      Date.now() + CODE_TTL_MS,
    );
    return this.#clientRedirect(pending, { code });
  }

  challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const grant = this.options.store.peekCode(authorizationCode, client.client_id, Date.now());
    if (grant === undefined) throw new InvalidGrantError("Invalid or expired authorization code");
    return Promise.resolve(grant.codeChallenge);
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const grant = this.options.store.takeCode(authorizationCode, client.client_id, Date.now());
    if (grant === undefined) throw new InvalidGrantError("Invalid or expired authorization code");
    if (redirectUri !== undefined && redirectUri !== grant.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    if (resource !== undefined && this.#resolveResource(resource) !== grant.resource) {
      throw new InvalidTargetError("resource does not match the authorization request");
    }
    this.options.store.markSignedIn(client.client_id);
    const { scopes, githubUserId } = grant;
    return Promise.resolve(this.#issueTokens(client.client_id, randomUUID(), { scopes, resource: grant.resource, githubUserId }));
  }

  exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const stored = this.options.store.refreshToken(refreshToken, Date.now());
    if (stored === undefined || stored.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    if (stored.used) {
      this.options.store.deleteTokenFamily(stored.familyId);
      console.warn(`${new Date().toISOString()} A used refresh token was presented again; that sign-in is revoked`);
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    if (resource !== undefined && this.#resolveResource(resource) !== stored.grant.resource) {
      throw new InvalidTargetError("resource does not match the original grant");
    }
    if (scopes?.some((scope) => !stored.grant.scopes.includes(scope))) {
      throw new InvalidGrantError("Requested scopes exceed the original grant");
    }
    this.options.store.markRefreshTokenUsed(refreshToken);
    return Promise.resolve(
      this.#issueTokens(client.client_id, stored.familyId, { ...stored.grant, scopes: scopes ?? stored.grant.scopes }),
    );
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    const stored = this.options.store.accessToken(token, Date.now());
    if (stored === undefined) throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid or expired access token");
    if (stored.grant.githubUserId !== this.options.allowedGithubUserId) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Token owner is no longer allowed");
    }
    return Promise.resolve({
      token,
      clientId: stored.clientId,
      scopes: stored.grant.scopes,
      expiresAt: Math.floor(stored.expiresAt / 1000),
      resource: new URL(stored.grant.resource),
    });
  }

  revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    this.options.store.deleteToken(request.token);
    return Promise.resolve();
  }

  #clientRedirect(pending: PendingAuthorization, params: Record<string, string>): URL {
    const redirect = new URL(pending.params.redirectUri);
    for (const [key, value] of Object.entries(params)) redirect.searchParams.set(key, value);
    if (pending.params.state !== undefined) redirect.searchParams.set("state", pending.params.state);
    redirect.searchParams.set("iss", this.issuerUrl.href);
    return redirect;
  }

  #errorRedirect(pending: PendingAuthorization, error: AuthorizationServerError): URL {
    return this.#clientRedirect(pending, { error: error.errorCode, error_description: error.message });
  }

  #resolveResource(requested: URL | undefined): string {
    const expected = this.options.resourceUrl.href;
    if (requested === undefined) return expected;
    const normalized = new URL(requested.href);
    normalized.hash = "";
    if (normalized.href.replace(/\/$/, "") !== expected.replace(/\/$/, "")) {
      throw new InvalidTargetError(`Unknown resource ${requested.href}`);
    }
    return expected;
  }

  #issueTokens(clientId: string, familyId: string, grant: Grant): OAuthTokens {
    const now = Date.now();
    const accessToken = newSecret();
    const refreshToken = newSecret();
    this.options.store.saveToken(accessToken, "access", { clientId, familyId, grant, expiresAt: now + ACCESS_TOKEN_TTL_MS });
    this.options.store.saveToken(refreshToken, "refresh", { clientId, familyId, grant, expiresAt: now + REFRESH_TOKEN_TTL_MS });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_MS / 1000,
      refresh_token: refreshToken,
      ...(grant.scopes.length > 0 ? { scope: grant.scopes.join(" ") } : {}),
    };
  }
}

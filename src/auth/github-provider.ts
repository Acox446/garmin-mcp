import { randomUUID } from "node:crypto";
import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthClientInformationFull,
  type OAuthClientMetadata,
  type OAuthTokens,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import type { GithubUser } from "./github.js";
import type { Response } from "express";
import pkceChallenge, { generateChallenge, verifyChallenge } from "pkce-challenge";
import { isClientMetadataUrl, readClientMetadata, type FetchDocument } from "./client-metadata.js";
import { consentPage, consentPageCsp } from "./consent-page.js";
import { newSecret, type Grant, type OAuthStore } from "./oauth-store.js";
import { isAllowedRedirectUri, matchesRegisteredRedirectUri } from "./redirect-uri.js";

export const BROWSER_COOKIE = "garmin_mcp_auth";
const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type UpstreamIdentity = {
  authorizeUrl(state: string, codeChallenge: string): URL;
  identify(code: string, codeVerifier: string): Promise<GithubUser>;
};

export type Client = Pick<OAuthClientInformationFull, "client_id" | "client_name" | "redirect_uris">;

type RedirectTarget = { redirectUri: string; state?: string | undefined };

type AuthorizationRequest = RedirectTarget & {
  codeChallenge: string;
  scopes: string[];
  resource: URL | undefined;
};

type ProviderOptions = {
  issuerUrl: URL;
  store: OAuthStore;
  github: UpstreamIdentity;
  fetchDocument: FetchDocument;
  allowedGithubUserId: number;
  resourceUrl: URL;
};

export class GithubOAuthProvider implements OAuthTokenVerifier {
  readonly issuerUrl: URL;

  constructor(private readonly options: ProviderOptions) {
    this.issuerUrl = options.issuerUrl;
  }

  registerClient(metadata: OAuthClientMetadata): OAuthClientInformationFull {
    const rejected = metadata.redirect_uris.filter((uri) => !isAllowedRedirectUri(uri));
    if (rejected.length > 0) {
      throw new OAuthError(OAuthErrorCode.InvalidClientMetadata, `redirect_uri not allowed: ${rejected.join(", ")}`);
    }
    const client = {
      ...metadata,
      ...(metadata.token_endpoint_auth_method === "none" ? {} : { client_secret: newSecret(), client_secret_expires_at: 0 }),
      client_id: randomUUID(),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    this.options.store.saveClient(client);
    return client;
  }

  async client(clientId: string): Promise<Client> {
    return isClientMetadataUrl(clientId) ? readClientMetadata(this.options.fetchDocument, clientId) : this.#registeredClient(clientId);
  }

  authenticateClient(clientId: string, secret: string | undefined): void {
    if (isClientMetadataUrl(clientId)) return;
    this.#registeredClient(clientId);
    if (!this.options.store.acceptsClientSecret(clientId, secret)) {
      throw new OAuthError(OAuthErrorCode.InvalidClient, "Invalid client_secret");
    }
  }

  redirectUri(client: Client, requested: string | undefined): string {
    const [registered, ...others] = client.redirect_uris;
    if (requested === undefined) {
      if (registered !== undefined && others.length === 0) return registered;
      throw new OAuthError(OAuthErrorCode.InvalidRequest, "redirect_uri is required when the client registered several");
    }
    if (!client.redirect_uris.some((uri) => matchesRegisteredRedirectUri(requested, uri))) {
      throw new OAuthError(OAuthErrorCode.InvalidRequest, "Unregistered redirect_uri");
    }
    return requested;
  }

  async authorize(client: Client, params: AuthorizationRequest, res: Response): Promise<void> {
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
          scopes: params.scopes,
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
      .set({ "Content-Security-Policy": consentPageCsp(params.redirectUri), "X-Frame-Options": "DENY" })
      .type("html")
      .send(consentPage(client, params.redirectUri, consentId));
  }

  async decideConsent(consentId: string, browserSecret: string, allow: boolean): Promise<URL | undefined> {
    if (!allow) {
      const pending = this.options.store.takePending(consentId, browserSecret, false, Date.now());
      return pending === undefined ? undefined : this.errorRedirect(pending.params, new OAuthError(OAuthErrorCode.AccessDenied, "Access was denied"));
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
    if (upstreamCode === undefined) return this.errorRedirect(pending.params, new OAuthError(OAuthErrorCode.AccessDenied, "GitHub sign-in was cancelled"));

    let user: GithubUser;
    try {
      user = await this.options.github.identify(upstreamCode, pending.upstreamVerifier);
    } catch (error) {
      console.error(`${new Date().toISOString()} GitHub login failed:`, error);
      return this.errorRedirect(pending.params, new OAuthError(OAuthErrorCode.ServerError, "GitHub sign-in failed"));
    }
    if (user.id !== this.options.allowedGithubUserId) {
      console.warn(`${new Date().toISOString()} Denied sign-in for GitHub user ${user.login} (${String(user.id)})`);
      return this.errorRedirect(pending.params, new OAuthError(OAuthErrorCode.AccessDenied, `GitHub user ${user.login} is not allowed`));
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
    return this.#clientRedirect(pending.params, { code });
  }

  async exchangeAuthorizationCode(
    clientId: string,
    authorizationCode: string,
    codeVerifier: string,
    redirectUri: string | undefined,
    resource: URL | undefined,
  ): Promise<OAuthTokens> {
    const challenge = this.options.store.codeChallenge(authorizationCode, clientId, Date.now());
    if (challenge === undefined) throw new OAuthError(OAuthErrorCode.InvalidGrant, "Invalid or expired authorization code");
    if (!(await verifyChallenge(codeVerifier, challenge))) {
      throw new OAuthError(OAuthErrorCode.InvalidGrant, "code_verifier does not match the challenge");
    }
    const grant = this.options.store.takeCode(authorizationCode, clientId, Date.now());
    if (grant === undefined) throw new OAuthError(OAuthErrorCode.InvalidGrant, "Invalid or expired authorization code");
    if (redirectUri !== undefined && redirectUri !== grant.redirectUri) {
      throw new OAuthError(OAuthErrorCode.InvalidGrant, "redirect_uri does not match the authorization request");
    }
    if (resource !== undefined && this.#resolveResource(resource) !== grant.resource) {
      throw new OAuthError(OAuthErrorCode.InvalidTarget, "resource does not match the authorization request");
    }
    this.options.store.markSignedIn(clientId);
    const { scopes, githubUserId } = grant;
    return this.#issueTokens(clientId, randomUUID(), { scopes, resource: grant.resource, githubUserId });
  }

  exchangeRefreshToken(
    clientId: string,
    refreshToken: string,
    scopes: string[] | undefined,
    resource: URL | undefined,
  ): OAuthTokens {
    const stored = this.options.store.refreshToken(refreshToken, Date.now());
    if (stored === undefined || stored.clientId !== clientId) {
      throw new OAuthError(OAuthErrorCode.InvalidGrant, "Invalid or expired refresh token");
    }
    if (stored.used) {
      this.options.store.deleteTokenFamily(stored.familyId);
      console.warn(`${new Date().toISOString()} A used refresh token was presented again; that sign-in is revoked`);
      throw new OAuthError(OAuthErrorCode.InvalidGrant, "Invalid or expired refresh token");
    }
    if (resource !== undefined && this.#resolveResource(resource) !== stored.grant.resource) {
      throw new OAuthError(OAuthErrorCode.InvalidTarget, "resource does not match the original grant");
    }
    if (scopes?.some((scope) => !stored.grant.scopes.includes(scope))) {
      throw new OAuthError(OAuthErrorCode.InvalidGrant, "Requested scopes exceed the original grant");
    }
    this.options.store.markRefreshTokenUsed(refreshToken);
    return this.#issueTokens(clientId, stored.familyId, { ...stored.grant, scopes: scopes ?? stored.grant.scopes });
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

  revokeToken(clientId: string, token: string): void {
    this.options.store.deleteToken(token, clientId);
  }

  errorRedirect(target: RedirectTarget, error: OAuthError): URL {
    return this.#clientRedirect(target, { error: error.code, error_description: error.message });
  }

  #registeredClient(clientId: string): OAuthClientInformationFull {
    const client = this.options.store.client(clientId);
    if (client === undefined) throw new OAuthError(OAuthErrorCode.InvalidClient, "Invalid client_id");
    return client;
  }

  #clientRedirect({ redirectUri, state }: RedirectTarget, params: Record<string, string>): URL {
    const redirect = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) redirect.searchParams.set(key, value);
    if (state !== undefined) redirect.searchParams.set("state", state);
    redirect.searchParams.set("iss", this.issuerUrl.href);
    return redirect;
  }

  #resolveResource(requested: URL | undefined): string {
    const expected = this.options.resourceUrl.href;
    if (requested === undefined) return expected;
    const normalized = new URL(requested.href);
    normalized.hash = "";
    if (normalized.href.replace(/\/$/, "") !== expected.replace(/\/$/, "")) {
      throw new OAuthError(OAuthErrorCode.InvalidTarget, `Unknown resource ${requested.href}`);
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

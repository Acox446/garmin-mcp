import { OAuthClientMetadataSchema } from "@modelcontextprotocol/core";
import { mcpAuthMetadataRouter } from "@modelcontextprotocol/express";
import { OAuthError, OAuthErrorCode, type OAuthMetadata } from "@modelcontextprotocol/server";
import cors from "cors";
import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { GithubOAuthProvider } from "./github-provider.js";
import { parse } from "./parse.js";

const MINUTE_MS = 60 * 1000;

const resourceSchema = z
  .url()
  .transform((value) => new URL(value))
  .optional();

const authorizationTargetSchema = z.object({
  client_id: z.string(),
  redirect_uri: z.url().optional(),
  state: z.string().optional(),
});

const authorizationSchema = z.object({
  response_type: z.literal("code"),
  code_challenge: z.string(),
  code_challenge_method: z.literal("S256"),
  scope: z.string().optional(),
  resource: resourceSchema,
});

const clientCredentialsSchema = z.object({ client_id: z.string(), client_secret: z.string().optional() });

const grantTypeSchema = z.object({ grant_type: z.string() });

const authorizationCodeSchema = z.object({
  code: z.string(),
  code_verifier: z.string(),
  redirect_uri: z.string().optional(),
  resource: resourceSchema,
});

const refreshTokenSchema = z.object({
  refresh_token: z.string(),
  scope: z.string().optional(),
  resource: resourceSchema,
});

const revocationSchema = z.object({ token: z.string() });

function limitRequests(limit: number, windowMs: number): RequestHandler {
  const error = new OAuthError(OAuthErrorCode.TooManyRequests, "Too many requests, try again later");
  return rateLimit({ limit, windowMs, standardHeaders: true, legacyHeaders: false, message: error.toResponseObject() });
}

function forbidCaching(_req: Request, res: Response, next: NextFunction): void {
  res.set("Cache-Control", "no-store");
  next();
}

function handleOAuthError(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (!(error instanceof OAuthError)) {
    next(error);
    return;
  }
  res.status(400).json(error.toResponseObject());
}

function authorizationServerMetadata(issuer: URL): OAuthMetadata {
  return {
    issuer: issuer.href,
    authorization_endpoint: new URL("/authorize", issuer).href,
    token_endpoint: new URL("/token", issuer).href,
    registration_endpoint: new URL("/register", issuer).href,
    revocation_endpoint: new URL("/revoke", issuer).href,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
    revocation_endpoint_auth_methods_supported: ["client_secret_post"],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  };
}

async function handleAuthorize(provider: GithubOAuthProvider, req: Request, res: Response): Promise<void> {
  const target = parse(authorizationTargetSchema, req.query);
  const client = await provider.client(target.client_id);
  const redirectUri = provider.redirectUri(client, target.redirect_uri);
  try {
    const request = parse(authorizationSchema, req.query);
    await provider.authorize(
      client,
      {
        redirectUri,
        state: target.state,
        codeChallenge: request.code_challenge,
        scopes: request.scope?.split(" ") ?? [],
        resource: request.resource,
      },
      res,
    );
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    res.redirect(302, provider.errorRedirect({ redirectUri, state: target.state }, error).href);
  }
}

function authenticatedClientId(provider: GithubOAuthProvider, req: Request): string {
  const { client_id, client_secret } = parse(clientCredentialsSchema, req.body);
  provider.authenticateClient(client_id, client_secret);
  return client_id;
}

async function handleToken(provider: GithubOAuthProvider, req: Request, res: Response): Promise<void> {
  const clientId = authenticatedClientId(provider, req);
  const { grant_type } = parse(grantTypeSchema, req.body);
  switch (grant_type) {
    case "authorization_code": {
      const { code, code_verifier, redirect_uri, resource } = parse(authorizationCodeSchema, req.body);
      res.json(await provider.exchangeAuthorizationCode(clientId, code, code_verifier, redirect_uri, resource));
      return;
    }
    case "refresh_token": {
      const { refresh_token, scope, resource } = parse(refreshTokenSchema, req.body);
      res.json(provider.exchangeRefreshToken(clientId, refresh_token, scope?.split(" "), resource));
      return;
    }
    default:
      throw new OAuthError(OAuthErrorCode.UnsupportedGrantType, "The grant type is not supported by this authorization server");
  }
}

export function oauthRoutes(provider: GithubOAuthProvider, resourceServerUrl: URL): Router {
  const router = express.Router();
  const form = express.urlencoded({ extended: false });

  router.use(
    mcpAuthMetadataRouter({
      oauthMetadata: authorizationServerMetadata(provider.issuerUrl),
      resourceServerUrl,
      resourceName: "Garmin (personal)",
    }),
  );
  router.use(["/token", "/register", "/revoke"], cors());
  router.use(["/authorize", "/token", "/register", "/revoke"], forbidCaching);

  router.get("/authorize", limitRequests(100, 15 * MINUTE_MS), (req, res, next) => {
    handleAuthorize(provider, req, res).catch(next);
  });
  router.post("/token", limitRequests(50, 15 * MINUTE_MS), form, (req, res, next) => {
    handleToken(provider, req, res).catch(next);
  });
  router.post("/register", limitRequests(20, 60 * MINUTE_MS), (req, res) => {
    const metadata = parse(OAuthClientMetadataSchema, req.body, OAuthErrorCode.InvalidClientMetadata);
    res.status(201).json(provider.registerClient(metadata));
  });
  router.post("/revoke", limitRequests(50, 15 * MINUTE_MS), form, (req, res) => {
    const clientId = authenticatedClientId(provider, req);
    provider.revokeToken(clientId, parse(revocationSchema, req.body).token);
    res.json({});
  });
  router.use(handleOAuthError);
  return router;
}

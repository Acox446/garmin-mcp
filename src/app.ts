import {
  createMcpExpressApp,
  getOAuthProtectedResourceMetadataUrl,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { InvalidClientError, mcpAuthRouter } from "@modelcontextprotocol/server-legacy/auth";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { CONSENT_PATH } from "./auth/consent-page.js";
import { BROWSER_COOKIE, type GithubOAuthProvider } from "./auth/github-provider.js";
import type { ServerConfig } from "./config.js";
import type { GarminData } from "./data.js";
import type { GoalStore } from "./goals.js";
import { registerAllTools, SERVER_INSTRUCTIONS } from "./register.js";

export const MCP_PATH = "/mcp";
export const GITHUB_CALLBACK_PATH = "/oauth/github/callback";

const MAX_LOGGED_FIELD_LENGTH = 120;

function loggable(value: string): string {
  return value.slice(0, MAX_LOGGED_FIELD_LENGTH).replace(/[^\x21-\x7e]/g, "?");
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value ? (value as Record<string, unknown>)[key] : undefined;
}

function rpcCall(body: unknown): string {
  const method = field(body, "method");
  if (typeof method !== "string") return "";
  const params = field(body, "params");
  const target = [field(params, "name"), field(params, "uri")].find((value) => typeof value === "string");
  return typeof target === "string" ? ` ${loggable(method)} ${loggable(target)}` : ` ${loggable(method)}`;
}

function logRequests(req: Request, res: Response, next: NextFunction): void {
  const startedAt = performance.now();
  const { method, path } = req;
  res.on("finish", () => {
    const ms = Math.round(performance.now() - startedAt);
    const call = rpcCall(req.body);
    console.log(`${new Date().toISOString()} ${method} ${loggable(path)}${call} ${String(res.statusCode)} ${String(ms)}ms`);
  });
  next();
}

function clientErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) return undefined;
  const { status } = error;
  return typeof status === "number" && status >= 400 && status < 500 ? status : undefined;
}

function handleError(error: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }
  const status = clientErrorStatus(error);
  if (status !== undefined) {
    res.status(status).json({ error: "bad_request" });
    return;
  }
  console.error(`${new Date().toISOString()} ${req.method} ${req.path} failed:`, error);
  res.status(500).json({ error: "internal_error" });
}

const MAX_SUBSCRIPTIONS = 4;

function logMcpError(error: Error): void {
  console.error(`${new Date().toISOString()} MCP request failed:`, error);
}

function mcpHandler(data: GarminData, goals: GoalStore, chartsHtml: string) {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "garmin", version: "0.1.0" }, { instructions: SERVER_INSTRUCTIONS });
      registerAllTools(server, { data, goals, chartsHtml });
      return server;
    },
    { onerror: logMcpError, maxSubscriptions: MAX_SUBSCRIPTIONS },
  );
  return toNodeHandler(handler, { onerror: logMcpError });
}

function browserSecret(req: Request): string | undefined {
  const cookie = req.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${BROWSER_COOKIE}=`));
  return cookie?.slice(BROWSER_COOKIE.length + 1);
}

function invalidAttempt(res: Response): void {
  res.status(400).type("text/plain").send("This sign-in attempt is unknown or expired. Start again from Claude.");
}

async function handleConsent(provider: GithubOAuthProvider, req: Request, res: Response): Promise<void> {
  const body = req.body as Record<string, unknown> | undefined;
  const secret = browserSecret(req);
  const consentId = body?.["consent_id"];
  const decision = body?.["decision"];
  const redirect =
    secret !== undefined && typeof consentId === "string" && (decision === "allow" || decision === "deny")
      ? await provider.decideConsent(consentId, secret, decision === "allow")
      : undefined;
  if (redirect === undefined) {
    invalidAttempt(res);
    return;
  }
  res.redirect(302, redirect.href);
}

async function handleGithubCallback(provider: GithubOAuthProvider, req: Request, res: Response): Promise<void> {
  const { state, code } = req.query;
  const secret = browserSecret(req);
  const redirect =
    typeof state === "string" && secret !== undefined
      ? await provider.completeUpstreamLogin(state, secret, typeof code === "string" ? code : undefined)
      : undefined;
  if (redirect === undefined) {
    invalidAttempt(res);
    return;
  }
  res.clearCookie(BROWSER_COOKIE, { path: "/oauth" });
  res.redirect(302, redirect.href);
}

function requireClientSecret(provider: GithubOAuthProvider) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const clientId = field(req.body, "client_id");
    const secret = field(req.body, "client_secret");
    if (typeof clientId === "string" && !provider.acceptsClientSecret(clientId, typeof secret === "string" ? secret : undefined)) {
      res.status(400).json(new InvalidClientError("Invalid client_secret").toResponseObject());
      return;
    }
    next();
  };
}

export function createApp(
  config: ServerConfig,
  data: GarminData,
  goals: GoalStore,
  provider: GithubOAuthProvider,
  chartsHtml: string,
): Express {
  const mcpUrl = new URL(MCP_PATH, config.publicUrl);
  const app = createMcpExpressApp({
    host: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost", config.publicUrl.hostname],
    allowedOrigins: [config.publicUrl.hostname, "claude.ai", "claude.com", "localhost", "127.0.0.1"],
  });
  app.set("trust proxy", "loopback");
  app.use(logRequests);

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });
  app.post(["/token", "/revoke"], express.urlencoded({ extended: false }), requireClientSecret(provider));
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: provider.issuerUrl,
      resourceServerUrl: mcpUrl,
      resourceName: "Garmin (personal)",
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );
  app.post(CONSENT_PATH, express.urlencoded({ extended: false }), (req, res, next) => {
    handleConsent(provider, req, res).catch(next);
  });
  app.get(GITHUB_CALLBACK_PATH, (req, res, next) => {
    handleGithubCallback(provider, req, res).catch(next);
  });

  app.use(
    MCP_PATH,
    requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
      expectedResource: mcpUrl,
    }),
  );
  const mcp = mcpHandler(data, goals, chartsHtml);
  app.all(MCP_PATH, (req, res, next) => {
    mcp(req, res, req.body).catch(next);
  });
  app.use(handleError);
  return app;
}

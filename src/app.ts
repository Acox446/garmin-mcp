import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Express, NextFunction, Request, Response } from "express";
import type { GithubOAuthProvider } from "./auth/github-provider.js";
import type { ServerConfig } from "./config.js";
import type { GarminData } from "./data.js";
import { registerTools } from "./tools.js";

export const MCP_PATH = "/mcp";
export const GITHUB_CALLBACK_PATH = "/oauth/github/callback";

function logRequests(req: Request, res: Response, next: NextFunction): void {
  const startedAt = performance.now();
  res.on("finish", () => {
    const ms = Math.round(performance.now() - startedAt);
    console.log(`${new Date().toISOString()} ${req.method} ${req.path} ${String(res.statusCode)} ${String(ms)}ms`);
  });
  next();
}

function methodNotAllowed(_req: Request, res: Response): void {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null,
  });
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

async function handleMcp(data: GarminData, req: Request, res: Response): Promise<void> {
  const server = new McpServer({ name: "garmin", version: "0.1.0" });
  registerTools(server, data);
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

async function handleGithubCallback(provider: GithubOAuthProvider, req: Request, res: Response): Promise<void> {
  const { state, code } = req.query;
  const redirect =
    typeof state === "string"
      ? await provider.completeUpstreamLogin(state, typeof code === "string" ? code : undefined)
      : undefined;
  if (redirect === undefined) {
    res.status(400).type("text/plain").send("This sign-in attempt is unknown or expired. Start again from Claude.");
    return;
  }
  res.redirect(302, redirect.href);
}

export function createApp(config: ServerConfig, data: GarminData, provider: GithubOAuthProvider): Express {
  const mcpUrl = new URL(MCP_PATH, config.publicUrl);
  const app = createMcpExpressApp({
    host: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost", config.publicUrl.hostname],
  });
  app.set("trust proxy", "loopback");
  app.use(logRequests);

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(config.publicUrl.origin),
      resourceServerUrl: mcpUrl,
      resourceName: "Garmin (personal)",
    }),
  );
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
  app.post(MCP_PATH, (req, res, next) => {
    handleMcp(data, req, res).catch(next);
  });
  app.get(MCP_PATH, methodNotAllowed);
  app.delete(MCP_PATH, methodNotAllowed);
  app.use(handleError);
  return app;
}

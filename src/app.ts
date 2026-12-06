import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Express, NextFunction, Request, Response } from "express";
import type { ServerConfig } from "./config.js";
import type { GarminData } from "./data.js";
import { registerTools } from "./tools.js";

export const MCP_PATH = "/mcp";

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

export function createApp(config: ServerConfig, data: GarminData): Express {
  const app = createMcpExpressApp({
    host: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost", config.publicUrl.hostname],
  });
  app.set("trust proxy", "loopback");
  app.use(logRequests);

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });
  app.post(MCP_PATH, (req, res, next) => {
    handleMcp(data, req, res).catch(next);
  });
  app.get(MCP_PATH, methodNotAllowed);
  app.delete(MCP_PATH, methodNotAllowed);
  return app;
}

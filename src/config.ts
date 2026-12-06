import { mkdirSync } from "node:fs";
import { join } from "node:path";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`Environment variable ${name} is required`);
  return value;
}

export function databasePath(): string {
  const dataDir = requiredEnv("GARMIN_MCP_DATA_DIR");
  mkdirSync(dataDir, { recursive: true });
  return join(dataDir, "garmin.db");
}

export type ServerConfig = {
  port: number;
  publicUrl: URL;
  allowedGithubLogin: string;
};

export function serverConfig(): ServerConfig {
  const port = Number(requiredEnv("GARMIN_MCP_PORT"));
  if (!Number.isInteger(port) || port <= 0) throw new Error("GARMIN_MCP_PORT must be a positive integer");
  return {
    port,
    publicUrl: new URL(requiredEnv("GARMIN_MCP_PUBLIC_URL")),
    allowedGithubLogin: requiredEnv("GARMIN_MCP_ALLOWED_GITHUB_LOGIN"),
  };
}

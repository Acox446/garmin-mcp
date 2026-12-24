import { mkdirSync } from "node:fs";
import { join } from "node:path";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`Environment variable ${name} is required`);
  return value;
}

export function timeZone(): string {
  return requiredEnv("GARMIN_MCP_TIME_ZONE");
}

export function databasePath(): string {
  const dataDir = requiredEnv("GARMIN_MCP_DATA_DIR");
  mkdirSync(dataDir, { recursive: true });
  return join(dataDir, "garmin.db");
}

export function garminKeyExpiryPath(): string {
  return join(requiredEnv("GARMIN_MCP_DATA_DIR"), "garmin-key-expiry");
}

export function syncMonitorUrl(): URL | undefined {
  const value = process.env.GARMIN_MCP_SYNC_MONITOR_URL;
  return value === undefined || value === "" ? undefined : new URL(value);
}

export type ServerConfig = {
  port: number;
  publicUrl: URL;
  allowedGithubUserId: number;
};

function portNumber(name: string, value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`${name} must be a positive integer`);
  return port;
}

export function privateApiPort(): number | undefined {
  const name = "GARMIN_MCP_PRIVATE_API_PORT";
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : portNumber(name, value);
}

export function serverConfig(): ServerConfig {
  const port = portNumber("GARMIN_MCP_PORT", requiredEnv("GARMIN_MCP_PORT"));
  const allowedGithubUserId = Number(requiredEnv("GARMIN_MCP_ALLOWED_GITHUB_USER_ID"));
  if (!Number.isInteger(allowedGithubUserId)) throw new Error("GARMIN_MCP_ALLOWED_GITHUB_USER_ID must be an integer");
  return {
    port,
    publicUrl: new URL(requiredEnv("GARMIN_MCP_PUBLIC_URL")),
    allowedGithubUserId,
  };
}

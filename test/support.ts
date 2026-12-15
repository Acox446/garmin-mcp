import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { expect, vi } from "vitest";
import { GarminData } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { GarminClient } from "../src/garmin/client.js";
import { GoalStore } from "../src/goals.js";
import { registerAllTools } from "../src/register.js";
import { Store } from "../src/store.js";

const TOKEN = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString("base64url")}.y`;

type GarminRoute = (url: URL) => Response;

export function stubGarmin(route: GarminRoute): void {
  vi.stubGlobal("fetch", (input: URL) =>
    Promise.resolve(input.pathname.startsWith("/personalapitoken-service") ? new Response(TOKEN) : route(input)),
  );
}

export const CHART_HTML = "<!doctype html><title>charts</title>";

export async function connect(): Promise<Client> {
  const server = new McpServer({ name: "garmin-test", version: "1" });
  const db = openDatabase(":memory:");
  const data = new GarminData(new Store(db), new GarminClient(() => Promise.resolve("key")));
  registerAllTools(server, { data, goals: new GoalStore(db), chartsHtml: CHART_HTML });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientTransport);
  return client;
}

export async function callError(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await (await connect()).callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  const [content] = result.content as { type: string; text: string }[];
  return content?.text ?? "";
}

export async function callJson(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await (await connect()).callTool({ name, arguments: args });
  const [content] = result.content as { type: string; text: string }[];
  return JSON.parse(content?.text ?? "null") as Record<string, unknown>;
}

export const TODAY = "2026-12-07";
export const YESTERDAY = "2026-12-06";

export function freezeMadridEvening(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T20:00:00Z`));
}

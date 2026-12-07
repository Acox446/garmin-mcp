import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GarminData } from "../src/data.js";
import { addDays, madridDateTime, todayInMadrid } from "../src/dates.js";
import { openDatabase } from "../src/db.js";
import { GarminClient } from "../src/garmin/client.js";
import { Store } from "../src/store.js";
import { registerTools } from "../src/tools.js";

const TOKEN = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString("base64url")}.y`;

type GarminRoute = (url: URL) => Response;

function stubGarmin(route: GarminRoute): void {
  vi.stubGlobal("fetch", (input: URL) =>
    Promise.resolve(input.pathname.startsWith("/personalapitoken-service") ? new Response(TOKEN) : route(input)),
  );
}

async function connect(): Promise<Client> {
  const server = new McpServer({ name: "garmin-test", version: "1" });
  const data = new GarminData(new Store(openDatabase(":memory:")), new GarminClient(() => Promise.resolve("key")));
  registerTools(server, data);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientTransport);
  return client;
}

async function callError(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await (await connect()).callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  const [content] = result.content as { type: string; text: string }[];
  return content?.text ?? "";
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("range limits", () => {
  it("refuses ranges longer than 92 days and says how to narrow them", async () => {
    stubGarmin(() => new Response("[]"));
    const text = await callError("get_sleep", { start_date: "2026-01-01", end_date: "2026-12-07" });
    expect(text).toContain("341 days");
    expect(text).toContain("at most 92");
  });

  it("accepts a 92-day range", async () => {
    stubGarmin(() => Response.json([]));
    const result = await (await connect()).callTool({
      name: "get_vo2max",
      arguments: { start_date: "2026-06-01", end_date: "2026-08-31" },
    });
    expect(result.isError).toBeFalsy();
  });
});

describe("errors that tell the model what to do next", () => {
  it.each([403, 404])("points to list_activities when Garmin answers %i for an activity", async (status) => {
    stubGarmin(() => new Response("{}", { status }));
    expect(await callError("get_activity", { id: 123 })).toMatch(/no activity 123.*list_activities/i);
  });

  it("explains how to rotate the key when Garmin rejects it", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("Unauthorized", { status: 401 })));
    expect(await callError("get_hr_zones", {})).toContain("set-garmin-key.sh");
  });
});

describe("data freshness", () => {
  const today = todayInMadrid();
  const yesterday = addDays(today, -1);

  function stubDailyData(): void {
    stubGarmin((url) => {
      if (url.pathname.startsWith("/sleep-service")) {
        return Response.json([{ calendarDate: yesterday, sleepTimeSeconds: 27000 }, { calendarDate: null }]);
      }
      if (url.pathname.startsWith("/usersummary-service")) {
        return Response.json({
          data: [{ calendarDate: today, wellnessChronology: { endTimestampGmt: `${today}T05:30:00.0` } }],
        });
      }
      return Response.json([]);
    });
  }

  async function callJson(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await (await connect()).callTool({ name, arguments: args });
    const [content] = result.content as { type: string; text: string }[];
    return JSON.parse(content?.text ?? "null") as Record<string, unknown>;
  }

  it("reports how far the watch has uploaded and which recent days have no record", async () => {
    stubDailyData();
    const sleep = await callJson("get_sleep", { start_date: yesterday, end_date: today });
    expect(sleep["watch_data_through"]).toBe(madridDateTime(Date.parse(`${today}T05:30:00Z`)));
    expect(sleep["missing_dates"]).toEqual([today]);
    expect(sleep["days"]).toMatchObject([{ date: yesterday, total_s: 27000 }]);
  });

  it("leaves out the upload time for ranges that end before yesterday", async () => {
    stubDailyData();
    const sleep = await callJson("get_sleep", { start_date: "2026-11-01", end_date: "2026-11-02" });
    expect(sleep).toEqual({ missing_dates: ["2026-11-01", "2026-11-02"], days: [] });
  });

  it("wraps the activity list with the upload time", async () => {
    stubDailyData();
    const list = await callJson("list_activities", { start_date: yesterday, end_date: today });
    expect(list).toEqual({ watch_data_through: madridDateTime(Date.parse(`${today}T05:30:00Z`)), activities: [] });
  });
});

import type { Client } from "@modelcontextprotocol/client";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runFile, steadyRun } from "./fit-files.js";
import { callJsonOn, connect, freezeMadridEvening, stubGarmin } from "./support.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const DAY = "2026-11-20";
const DAY_MS = 86_400_000;

type Account = { typeKey: string; rpe: number; archive: Uint8Array | string };

function stubAccount(account: Account): void {
  stubGarmin((url) => {
    const activityType = { typeKey: account.typeKey };
    if (url.pathname.startsWith("/activity-service")) {
      return Response.json({
        activityId: 9,
        activityTypeDTO: activityType,
        summaryDTO: { startTimeGMT: `${DAY}T07:00:00.0`, directWorkoutRpe: account.rpe },
      });
    }
    if (url.pathname.startsWith("/download-service")) return new Response(account.archive);
    if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [] });
    if (url.pathname.startsWith("/hrv-service")) return Response.json({ hrvSummaries: [] });
    if (url.pathname.startsWith("/activitylist-service")) {
      return Response.json([{ activityId: 9, startTimeGMT: `${DAY} 07:00:00`, activityType }]);
    }
    return Response.json([]);
  });
}

async function typeAndRpe(client: Client): Promise<unknown> {
  const { type, training } = await callJsonOn(client, "get_activity", { id: 9 });
  return { type, rpe: (training as { rpe: unknown }).rpe };
}

async function lapsAnswer(client: Client): Promise<boolean> {
  return (await client.callTool({ name: "get_activity_laps", arguments: { id: 9 } })).isError !== true;
}

describe("refresh_data", () => {
  it("reads again a day that Garmin changed after this server stopped asking about it", async () => {
    freezeMadridEvening();
    const account: Account = { typeKey: "running", rpe: 30, archive: "not an archive" };
    stubAccount(account);
    const client = await connect();
    expect(await typeAndRpe(client)).toEqual({ type: "running", rpe: 3 });

    account.typeKey = "trail_running";
    account.rpe = 70;
    vi.setSystemTime(Date.now() + DAY_MS);
    expect(await typeAndRpe(client)).toEqual({ type: "running", rpe: 3 });

    expect(await callJsonOn(client, "refresh_data", { start_date: DAY, end_date: DAY })).toEqual({
      range: { start: DAY, end: DAY },
      records: { activities: 1, sleep: 0, hrv: 0, daily_summary: 0, vo2max: 0 },
    });
    expect(await typeAndRpe(client)).toEqual({ type: "trail_running", rpe: 7 });
  });

  it("makes the server try again an activity file it could not read", async () => {
    freezeMadridEvening();
    const account: Account = { typeKey: "running", rpe: 30, archive: "not an archive" };
    stubAccount(account);
    const client = await connect();
    expect(await lapsAnswer(client)).toBe(false);

    account.archive = zipSync({ "activity.fit": runFile(steadyRun(20, 140, 150)) });
    expect(await lapsAnswer(client)).toBe(false);
    await callJsonOn(client, "refresh_data", { start_date: DAY, end_date: DAY });
    expect(await lapsAnswer(client)).toBe(true);
  });

  it("refuses days that have not happened", async () => {
    freezeMadridEvening();
    const result = await (await connect()).callTool({ name: "refresh_data", arguments: { start_date: DAY, end_date: "2026-12-08" } });
    expect(result.isError).toBe(true);
  });
});

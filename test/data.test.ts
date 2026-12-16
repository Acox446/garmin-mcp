import { afterEach, describe, expect, it, vi } from "vitest";
import { callJsonOn, connect, dailySummary, freezeMadridEvening, garminData, stubGarmin, TODAY, YESTERDAY } from "./support.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("GarminData.daily", () => {
  it("asks Garmin once for days fetched less than a minute ago, again after a minute, and always when forced", async () => {
    freezeMadridEvening();
    let requests = 0;
    stubGarmin(() => {
      requests++;
      return Response.json([]);
    });
    const data = garminData();
    const range = { start: YESTERDAY, end: TODAY };
    await data.daily("sleep", range);
    vi.setSystemTime(Date.now() + 59_000);
    await data.daily("sleep", range);
    expect(requests).toBe(1);
    vi.setSystemTime(Date.now() + 2_000);
    await data.daily("sleep", range);
    expect(requests).toBe(2);
    await data.daily("sleep", range, true);
    expect(requests).toBe(3);
  });
});

describe("GarminData.daily on a day read again", () => {
  it("drops a record that Garmin no longer returns", async () => {
    freezeMadridEvening();
    let nights = [{ calendarDate: YESTERDAY, sleepTimeSeconds: 27_000 }];
    stubGarmin(() => Response.json(nights));
    const data = garminData();
    const range = { start: YESTERDAY, end: TODAY };
    expect(await data.daily("sleep", range)).toHaveLength(1);
    nights = [];
    expect(await data.daily("sleep", range, true)).toEqual([]);
  });
});

describe("GarminData.heartRateZones", () => {
  it("asks Garmin once for zones fetched or being fetched less than a minute ago, again after a minute, and again after a failure", async () => {
    freezeMadridEvening();
    let requests = 0;
    let failing = false;
    stubGarmin(() => {
      requests++;
      return failing ? new Response("Service Unavailable", { status: 503 }) : Response.json([]);
    });
    const data = garminData();
    await Promise.all([data.heartRateZones(), data.heartRateZones()]);
    vi.setSystemTime(Date.now() + 59_000);
    await data.heartRateZones();
    expect(requests).toBe(1);
    vi.setSystemTime(Date.now() + 2_000);
    failing = true;
    await expect(data.heartRateZones()).rejects.toThrow(/HTTP 503/);
    failing = false;
    await data.heartRateZones();
    expect(requests).toBe(3);
  });
});

describe("concurrent tool calls", () => {
  function stubActivities(failFirst: boolean): string[] {
    const requests: string[] = [];
    stubGarmin((url) => {
      requests.push(url.pathname);
      if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [dailySummary(TODAY)] });
      const fail = failFirst && requests.filter((path) => path === url.pathname).length === 1;
      return fail ? new Response("Service Unavailable", { status: 503 }) : Response.json([]);
    });
    return requests;
  }

  it("ask Garmin once per kind of data for the days they share", async () => {
    freezeMadridEvening();
    const requests = stubActivities(false);
    const client = await connect();
    await Promise.all([
      callJsonOn(client, "list_activities"),
      callJsonOn(client, "list_activities", { start_date: YESTERDAY }),
    ]);
    expect(requests.sort()).toEqual(["/activitylist-service/activities/search/activities", "/usersummary-service/v2/dailysummaries"]);
  });

  it("answer each with its own result when the first one's fetch fails", async () => {
    freezeMadridEvening();
    const requests = stubActivities(true);
    const client = await connect();
    const [first, second] = await Promise.all([
      client.callTool({ name: "list_activities", arguments: {} }),
      client.callTool({ name: "list_activities", arguments: {} }),
    ]);
    expect(first.isError).toBe(true);
    expect(second.isError).toBeFalsy();
    expect(requests.filter((path) => path.startsWith("/activitylist-service"))).toHaveLength(2);
  });
});

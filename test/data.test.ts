import { afterEach, describe, expect, it, vi } from "vitest";
import { GarminData } from "../src/data.js";
import { openDatabase } from "../src/db.js";
import { GarminClient } from "../src/garmin/client.js";
import { Store } from "../src/store.js";
import { freezeMadridEvening, stubGarmin, TODAY, YESTERDAY } from "./support.js";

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
    const data = new GarminData(new Store(openDatabase(":memory:")), new GarminClient(() => Promise.resolve("key")));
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

describe("GarminData.heartRateZones", () => {
  it("asks Garmin once for zones fetched or being fetched less than a minute ago, again after a minute, and again after a failure", async () => {
    freezeMadridEvening();
    let requests = 0;
    let failing = false;
    stubGarmin(() => {
      requests++;
      return failing ? new Response("Service Unavailable", { status: 503 }) : Response.json([]);
    });
    const data = new GarminData(new Store(openDatabase(":memory:")), new GarminClient(() => Promise.resolve("key")));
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

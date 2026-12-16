import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import { GarminClient } from "../src/garmin/client.js";
import { nightlySync } from "../src/nightly-sync.js";
import { Store } from "../src/store.js";
import { activity, stubGarmin } from "./support.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function at(date: string): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${date}T03:30:00Z`));
}

type Account = { activities: ReturnType<typeof activity>[]; hrvNights?: string[]; broken?: string };

let downloads = 0;

function stubAccount({ activities, hrvNights = [], broken }: Account): void {
  stubGarmin((url) => {
    if (broken !== undefined && url.pathname.startsWith(broken)) return new Response("down", { status: 503 });
    if (url.pathname.startsWith("/download-service")) {
      downloads++;
      return new Response("not an archive");
    }
    if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [] });
    if (url.pathname.startsWith("/hrv-service")) {
      const [start = "", end = ""] = url.pathname.split("/").slice(-2);
      const nights = hrvNights.filter((night) => night >= start && night <= end);
      return Response.json({ hrvSummaries: nights.map((calendarDate) => ({ calendarDate, lastNightAvg: 50 })) });
    }
    if (!url.pathname.startsWith("/activitylist-service")) return Response.json([]);
    const start = url.searchParams.get("startDate");
    const end = url.searchParams.get("endDate");
    if (start === null || end === null) return Response.json(activities.slice(0, 1));
    return Response.json(activities.filter(({ startTimeGMT }) => startTimeGMT >= start && startTimeGMT.slice(0, 10) <= end));
  });
}

function sync(store: Store): Promise<string[]> {
  return nightlySync(store, new GarminClient(() => Promise.resolve("key")), () => undefined);
}

const firstRun = activity(1, "2026-12-01", "running", { manualActivity: true });
const laterRun = activity(2, "2026-12-05", "running", { manualActivity: true });

describe("nightlySync", () => {
  it("covers the days since the last sync that completed, however long ago that was", async () => {
    const store = new Store(openDatabase(":memory:"));
    stubAccount({ activities: [firstRun] });
    at("2026-12-02");
    await sync(store);

    stubAccount({ activities: [firstRun, laterRun] });
    at("2026-12-10");
    await sync(store);
    expect(store.activitiesBetween({ start: "2026-12-01", end: "2026-12-10" })).toMatchObject([
      { activityId: 1 },
      { activityId: 2 },
    ]);
  });

  it("covers the days of a sync that Garmin interrupted again in the next one", async () => {
    const store = new Store(openDatabase(":memory:"));
    const account = { activities: [firstRun], hrvNights: ["2026-12-03"] };
    stubAccount(account);
    at("2026-12-02");
    await sync(store);

    stubAccount({ ...account, broken: "/sleep-service" });
    at("2026-12-04");
    await expect(sync(store)).rejects.toThrow(/HTTP 503/);

    stubAccount(account);
    at("2026-12-08");
    await sync(store);
    expect(store.dailyBetween("hrv", { start: "2026-12-01", end: "2026-12-08" })).toMatchObject([{ calendarDate: "2026-12-03" }]);
  });

  it("reports an activity file it cannot read once, and does not download it again the next night", async () => {
    const store = new Store(openDatabase(":memory:"));
    stubAccount({ activities: [activity(3, "2026-12-01", "running")] });
    downloads = 0;
    at("2026-12-02");
    expect(await sync(store)).toEqual([expect.stringMatching(/^activity file 3: .*cannot be read/)]);
    at("2026-12-03");
    expect(await sync(store)).toEqual([]);
    expect(downloads).toBe(1);
  });

  it("tries an activity file again the next night when Garmin failed to send it", async () => {
    const store = new Store(openDatabase(":memory:"));
    const account = { activities: [activity(3, "2026-12-01", "running")] };
    stubAccount({ ...account, broken: "/download-service" });
    at("2026-12-02");
    expect(await sync(store)).toEqual([expect.stringMatching(/^activity file 3: .*HTTP 503/)]);
    stubAccount(account);
    downloads = 0;
    at("2026-12-03");
    await sync(store);
    expect(downloads).toBe(1);
  });
});

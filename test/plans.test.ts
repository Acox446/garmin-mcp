import type { Client } from "@modelcontextprotocol/client";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workoutFile, type LapSpec } from "./fit-files.js";
import { activity, callError, callJsonOn, connect, freezeMadridEvening, stubGarmin, TODAY } from "./support.js";

const WEDNESDAY = "2026-12-02";

beforeEach(freezeMadridEvening);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Listed = ReturnType<typeof activity>;

function stubActivities(activities: Listed[], laps: LapSpec[] = [], sport: "running" | "cycling" = "running"): { requests: string[] } {
  const requests: string[] = [];
  stubGarmin((url) => {
    requests.push(url.pathname);
    if (url.pathname.startsWith("/download-service")) return new Response(zipSync({ "run.fit": workoutFile([], laps, sport) }));
    if (url.pathname.startsWith("/usersummary-service")) return Response.json({ data: [] });
    if (url.pathname.startsWith("/hrv-service")) return Response.json({ hrvSummaries: [] });
    if (url.pathname.startsWith("/activity-service")) {
      const listed = activities.find(({ activityId }) => url.pathname.endsWith(`/${String(activityId)}`));
      return Response.json({ ...listed, activityTypeDTO: listed?.activityType, summaryDTO: { startTimeGMT: listed?.startTimeGMT } });
    }
    if (!url.pathname.startsWith("/activitylist-service")) return Response.json([]);
    const [start = "", end = ""] = [url.searchParams.get("startDate"), url.searchParams.get("endDate")].map(String);
    return Response.json(activities.filter(({ startTimeGMT }) => startTimeGMT.slice(0, 10) >= start && startTimeGMT.slice(0, 10) <= end));
  });
  return { requests };
}

async function plan(client: Client, date: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return callJsonOn(client, "set_planned_workout", { date, sport: "running", title: "Easy run", ...fields });
}

async function statuses(client: Client, range: Record<string, string>): Promise<unknown[]> {
  const { workouts } = (await callJsonOn(client, "list_planned_workouts", range)) as { workouts: Record<string, unknown>[] };
  return workouts.map(({ id, status, activity_id }) => [id, status, activity_id]);
}

const TRACK = {
  title: "6×800 m at 3:45/km",
  note: "Flat course",
  steps: [
    { steps: [{ type: "warmup", distance_m: 2000 }] },
    {
      repeat: 3,
      steps: [
        { type: "interval", distance_m: 800, target: { metric: "pace", from: "3:50", to: "3:40" } },
        { type: "recovery", duration: "2:00" },
      ],
    },
    { steps: [{ type: "cooldown" }] },
  ],
};

describe("planned workouts", () => {
  it("are saved, changed field by field, listed for the next 7 days and deleted, without asking Garmin when there are none", async () => {
    const garmin = stubActivities([]);
    const client = await connect();
    expect(await callJsonOn(client, "list_planned_workouts")).toEqual({ range: { start: TODAY, end: "2026-12-13" }, workouts: [] });
    expect(garmin.requests).toEqual([]);

    const steps = [
      { repeat: 1, steps: [{ type: "warmup", length: "2 km", target: null }] },
      {
        repeat: 3,
        steps: [
          { type: "interval", length: "800 m", target: "3:40/km to 3:50/km" },
          { type: "recovery", length: "0:02:00", target: null },
        ],
      },
      { repeat: 1, steps: [{ type: "cooldown", length: "until lap button", target: null }] },
    ];
    const saved = { id: 1, date: "2026-12-10", sport: "running", title: TRACK.title, note: "Flat course", steps };
    expect(await plan(client, "2026-12-10", TRACK)).toEqual(saved);
    await plan(client, "2026-12-14");
    await plan(client, "2026-12-15");
    expect(await callJsonOn(client, "set_planned_workout", { id: 3, sport: "cycling", title: "Spin" })).toMatchObject({ date: "2026-12-15", sport: "cycling", title: "Spin" });
    expect(await callJsonOn(client, "set_planned_workout", { id: 1, date: "2026-12-12", note: "" })).toEqual({ ...saved, date: "2026-12-12", note: null });
    expect(await callJsonOn(client, "list_planned_workouts")).toMatchObject({
      workouts: [{ id: 1, date: "2026-12-12", note: null, steps, status: "planned", activity_id: null, activity_date: null }],
    });
    expect(await callJsonOn(client, "delete_planned_workout", { id: 1 })).toEqual({ deleted: 1 });
    expect(await statuses(client, {})).toEqual([]);
  });

  it.each([
    [{ date: TODAY, title: "Run" }, /needs a date, a sport and a title/],
    [{ id: 9, title: "Run" }, /no planned workout 9.*list_planned_workouts/],
    [{ date: TODAY, sport: "running", title: "Run", steps: [{ steps: [{ type: "interval", duration: "5:00", distance_m: 1000 }] }] }, /not both/],
    [{ date: TODAY, sport: "running", title: "Run", steps: [{ steps: [{ type: "interval", target: { metric: "pace", from: "fast", to: "3:40" } }] }] }, /m:ss for pace/],
    [{ date: TODAY, sport: "running", title: "Run", steps: [{ steps: [{ type: "interval", target: { metric: "power", from: "200", to: "lots" } }] }] }, /positive numbers/],
  ])("refuse %j", async (input, message) => {
    expect(await callError("set_planned_workout", input)).toMatch(message);
  });

  it("say when one to delete does not exist", async () => {
    expect(await callError("delete_planned_workout", { id: 4 })).toMatch(/no planned workout 4/);
  });

  it("count as done on their day, as moved on another day of that week, and otherwise as skipped or still planned", async () => {
    vi.setSystemTime(new Date("2026-12-04T20:00:00Z"));
    stubActivities([
      activity(1, "2026-11-29", "running"),
      activity(2, "2026-11-30", "running", { duration: 3600 }),
      activity(3, WEDNESDAY, "strength_training"),
      activity(4, "2026-12-03", "trail_running"),
    ]);
    const client = await connect();
    await plan(client, "2026-11-30");
    await plan(client, "2026-12-01");
    await plan(client, WEDNESDAY);
    await plan(client, WEDNESDAY, { sport: "strength", title: "Legs" });
    await plan(client, "2026-12-04");
    await plan(client, "2026-12-05");
    const week = { start_date: "2026-11-30", end_date: "2026-12-06" };
    expect(await statuses(client, week)).toEqual([
      [1, "done", 2],
      [2, "moved", 4],
      [3, "skipped", null],
      [4, "done", 3],
      [5, "planned", null],
      [6, "planned", null],
    ]);
    const report = (await callJsonOn(client, "get_weekly_report", { week_start: "2026-11-30" }))["planned_workouts"];
    expect(report).toMatchObject({ total: 6, done: 2, moved: 1, skipped: 1, still_to_do: 2 });
    expect((report as { workouts: unknown[] }).workouts[1]).toEqual({
      id: 2, date: "2026-12-01", sport: "running", title: "Easy run", status: "moved", activity_id: 4, activity_date: "2026-12-03",
    });
    expect((await callJsonOn(client, "get_weekly_report", { week_start: "2026-11-23" }))["planned_workouts"]).toBeNull();
  });

  it("pair the longest activities of a day with its plans, in the order they were done", async () => {
    stubActivities([
      activity(1, WEDNESDAY, "running", { startTimeGMT: `${WEDNESDAY} 06:00:00`, duration: 300 }),
      activity(2, WEDNESDAY, "running", { startTimeGMT: `${WEDNESDAY} 18:00:00`, duration: 3000 }),
      activity(3, WEDNESDAY, "running", { startTimeGMT: `${WEDNESDAY} 07:00:00`, duration: 1800 }),
    ]);
    const client = await connect();
    await plan(client, WEDNESDAY, { title: "Morning" });
    await plan(client, WEDNESDAY, { title: "Evening" });
    expect(await statuses(client, { start_date: WEDNESDAY, end_date: WEDNESDAY })).toEqual([[1, "done", 3], [2, "done", 2]]);
  });

  it("take the nearest free activity of the week as the moved one, but not while their own day lasts", async () => {
    const [monday, wednesday, saturday, sunday] = ["2026-11-30", WEDNESDAY, "2026-12-05", "2026-12-06"] as const;
    const on = async (client: Client, date: string) => statuses(client, { start_date: date, end_date: date });
    vi.setSystemTime(new Date(`${sunday}T10:00:00Z`));
    stubActivities([activity(1, monday, "running"), activity(2, "2026-12-03", "running"), activity(3, wednesday, "motorcycling")]);
    const client = await connect();
    await plan(client, saturday);
    await plan(client, sunday);
    await plan(client, wednesday, { sport: "cycling" });
    expect(await on(client, saturday)).toEqual([[1, "moved", 2]]);
    expect(await on(client, sunday)).toEqual([[2, "planned", null]]);
    expect(await on(client, wednesday)).toEqual([[3, "skipped", null]]);
    vi.setSystemTime(new Date("2026-12-07T10:00:00Z"));
    expect(await on(client, sunday)).toEqual([[2, "moved", 1]]);
  });

  it("are listed for the 7 days up to an end date that has passed", async () => {
    stubActivities([]);
    const client = await connect();
    expect(await callJsonOn(client, "list_planned_workouts", { end_date: "2026-12-05" })).toMatchObject({ range: { start: "2026-11-29", end: "2026-12-05" } });
    expect(await callJsonOn(client, "list_planned_workouts", { end_date: "2026-12-09" })).toMatchObject({ range: { start: TODAY, end: "2026-12-09" } });
  });

  it("show in get_today with whether they are done", async () => {
    vi.stubEnv("GARMIN_MCP_DATA_DIR", "/nonexistent");
    stubActivities([activity(8, TODAY, "running")]);
    const client = await connect();
    await plan(client, TODAY);
    await plan(client, TODAY, { sport: "racket", title: "Padel" });
    await plan(client, "2026-12-08");
    expect((await callJsonOn(client, "get_today"))["planned_today"]).toMatchObject([
      { title: "Easy run", status: "done", activity_id: 8 },
      { title: "Padel", status: "planned", activity_id: null },
    ]);
  });
});

describe("a plan against the laps run without a guided workout", () => {
  type Compared = { note?: string; steps: { reps_done: number; done: { laps: number[]; result: string | null }[] }[]; laps_outside_steps: number[] };

  async function comparePlan(steps: unknown, laps: LapSpec[], sport: "running" | "cycling" = "running"): Promise<Compared> {
    stubActivities([activity(5, WEDNESDAY, sport)], laps, sport);
    const client = await connect();
    await plan(client, WEDNESDAY, { ...TRACK, sport, steps });
    return (await callJsonOn(client, "get_activity", { id: 5 }))["plan"] as Compared;
  }

  const km = (seconds = 330): LapSpec => ({ seconds, meters: 1000 });
  const rep = (seconds: number, meters = 800): LapSpec => ({ seconds, meters });
  const jog: LapSpec = { seconds: 100, meters: 200 };
  const auto = (seconds = 330): LapSpec => ({ ...km(seconds), trigger: "distance" });
  const pressed = (lap: LapSpec): LapSpec => ({ ...lap, trigger: "manual" });
  const between = (from: string, to: string) => ({ target: { metric: "pace", from, to } });
  const block = (...steps: Record<string, unknown>[]) => ({ steps });
  const intervalsOf = ({ steps }: Compared, step = 1) => steps[step]?.done.map(({ laps, result }) => [laps, result]);

  it("lines up each rep, a warm-up split by auto-lap and a skipped last recovery", async () => {
    const compared = await comparePlan(TRACK.steps, [km(), km(), rep(180), jog, rep(172, 810), jog, rep(190), auto(), km(400)]);
    expect(compared).toMatchObject({ id: 1, status: "done", plan_note: "Flat course", laps_outside_steps: [] });
    expect(compared.steps.map((step) => step.done.map(({ laps, result }) => [laps, result]))).toEqual([
      [[[1, 2], null]],
      [[[3], "on_target"], [[5], "faster"], [[7], "slower"]],
      [[[4], null], [[6], null]],
      [[[8, 9], null]],
    ]);
  });

  it("keeps back-to-back reps apart and leaves out reps not reached", async () => {
    const compared = await comparePlan([{ repeat: 4, steps: [{ type: "interval", distance_m: 1000 }] }], [km(), rep(320, 950), km()]);
    expect(compared.steps).toMatchObject([{ reps_planned: 4, reps_done: 3, done: [{ laps: [1] }, { laps: [2] }, { laps: [3] }] }]);
  });

  it.each([
    ["distances", { distance_m: 2000 }],
    ["times", { duration: "10:00" }],
  ])("finds a tempo stretch between a warm-up and a cool-down given as %s", async (_, easy) => {
    const plan = [block({ type: "warmup", ...easy }), block({ type: "interval", distance_m: 4000, ...between("3:55", "4:05") }), block({ type: "cooldown", ...easy })];
    const compared = await comparePlan(plan, [auto(300), km(300), auto(240), auto(240), auto(240), auto(240), auto(300), km(300)]);
    expect(intervalsOf(compared)).toEqual([[[3, 4, 5, 6], "on_target"]]);
  });

  it("does not let the warm-up take the first of back-to-back reps", async () => {
    const plan = [block({ type: "warmup", distance_m: 2000 }), { repeat: 3, steps: [{ type: "interval", distance_m: 1000, ...between("3:40", "3:50") }] }, block({ type: "cooldown", distance_m: 2000 })];
    const compared = await comparePlan(plan, [330, 330, 225, 225, 225, 330, 330].map(auto));
    expect(intervalsOf(compared)).toEqual([[[3], "on_target"], [[4], "on_target"], [[5], "on_target"]]);
  });

  const OPEN = [
    block({ type: "warmup" }),
    { repeat: 3, steps: [{ type: "interval", distance_m: 1000, ...between("3:40", "3:50") }, { type: "recovery" }] },
    block({ type: "cooldown" }),
  ];

  it("ends steps without a length where the lap button was pressed", async () => {
    const compared = await comparePlan(OPEN, [auto(), auto(), pressed(km()), auto(225), pressed(jog), auto(225), pressed(jog), auto(225), pressed(jog), auto(), auto()]);
    expect(intervalsOf(compared)).toEqual([[[4], "on_target"], [[6], "on_target"], [[8], "on_target"]]);
    expect(compared.laps_outside_steps).toEqual([]);
  });

  it("does not choose when the laps fit the plan in several ways", async () => {
    expect((await comparePlan(OPEN, Array.from({ length: 10 }, () => pressed(km())))).note).toMatch(/more than one way/);
  });

  it("is not put off by a scrap of a lap next to a rep", async () => {
    const compared = await comparePlan(TRACK.steps, [km(), km(), { seconds: 2, meters: 5 }, rep(180), jog, rep(180), { seconds: 1, meters: 4 }, jog, rep(180), km()]);
    expect(compared.steps[1]).toMatchObject({ reps_done: 3, reps_on_target: 3 });
  });

  it("compares nothing when the reps were far longer than planned", async () => {
    const longRep = rep(270, 1200);
    expect((await comparePlan(TRACK.steps, [km(), km(), longRep, jog, longRep, jog, longRep, km()])).note).toMatch(/do not line up/);
  });

  const easy = (count: number) => Array.from({ length: count }, (_, index) => auto(328 + 4 * (index % 2)));
  const at = (seconds: number, count: number) => Array.from({ length: count }, () => auto(seconds));
  const warmUpAndCoolDown = (warmUp: number, repeat: number, steps: Record<string, unknown>[], coolDown: number) => [
    block({ type: "warmup", distance_m: warmUp }),
    { repeat, steps },
    block({ type: "cooldown", distance_m: coolDown }),
  ];
  const tempo = warmUpAndCoolDown(2000, 1, [{ type: "interval", distance_m: 4000, ...between("3:55", "4:05") }], 2000);
  const longReps = warmUpAndCoolDown(3000, 3, [{ type: "interval", distance_m: 3000, ...between("3:55", "4:05") }, { type: "recovery", distance_m: 1000 }], 2000);
  const kilometres = warmUpAndCoolDown(2000, 4, [{ type: "interval", distance_m: 1000, ...between("3:55", "4:05") }, { type: "recovery", duration: "2:00" }], 2000);

  it.each([
    ["a warm-up longer than planned", tempo, [...easy(3), ...at(240, 4), ...easy(2)], [[4, 5, 6, 7]]],
    ["a warm-up shorter than planned", tempo, [...easy(1), ...at(240, 4), ...easy(3)], [[2, 3, 4, 5]]],
    ["a tempo stretch cut short", tempo, [...easy(2), ...at(240, 2), km(240), ...easy(2)], [[3, 4, 5]]],
    ["recoveries as long as an auto-lap, the last one skipped", longReps, [...easy(3), ...at(240, 3), ...easy(1), ...at(240, 3), ...easy(1), ...at(240, 3), ...easy(2)], [[4, 5, 6], [8, 9, 10], [12, 13, 14]]],
    ["no warm-up", kilometres, [...at(240, 1), jog, ...at(240, 1), jog, ...at(240, 1), jog, ...at(240, 1), ...easy(2)], [[1], [3], [5], [7]]],
    ["a last rep that was never run", kilometres, [...easy(2), ...at(240, 1), jog, ...at(240, 1), jog, ...at(240, 1), jog, ...easy(2)], [[3], [5], [7]]],
    ["a first rep that ran over", kilometres, [...easy(2), rep(270, 1120), jog, ...at(240, 1), jog, ...at(240, 1), jog, ...at(240, 1), ...easy(1)], [[3], [5], [7], [9]]],
    ["standing recoveries", kilometres, [...easy(2), ...at(240, 1), rep(120, 10), ...at(240, 1), rep(120, 10), ...at(240, 1), rep(120, 10), ...at(240, 1), ...easy(2)], [[3], [5], [7], [9]]],
  ])("finds the reps after %s", async (_, plan, laps, reps) => {
    const compared = await comparePlan(plan, laps);
    expect(intervalsOf(compared)).toEqual(reps.map((repLaps) => [repLaps, "on_target"]));
  });

  it("tells reps from a brisk warm-up when the recoveries are slow", async () => {
    const plan = warmUpAndCoolDown(2000, 5, [{ type: "interval", distance_m: 800 }, { type: "recovery", duration: "3:00" }], 1000);
    const slowJog = rep(180, 324);
    const compared = await comparePlan(plan, [...at(322, 2), ...[1, 2, 3, 4, 5].flatMap(() => [rep(222), slowJog]), ...at(335, 1)]);
    expect(intervalsOf(compared)?.map(([laps]) => laps)).toEqual([[3], [5], [7], [9], [11]]);
  });

  const twoSets = [{ repeat: 3, steps: [{ type: "interval", distance_m: 1000 }, { type: "recovery", duration: "2:00" }] }, { repeat: 3, steps: [{ type: "interval", distance_m: 1000 }, { type: "recovery", duration: "2:00" }] }];
  const progression = [block({ type: "warmup", distance_m: 3000 }), ...[1, 2, 3].map(() => block({ type: "interval", distance_m: 3000 })), block({ type: "cooldown", distance_m: 1000 })];
  const twoKilometres = warmUpAndCoolDown(2000, 4, [{ type: "interval", distance_m: 2000 }, { type: "recovery", duration: "3:00" }], 2000);
  const restless = (count: number, lap: LapSpec) => Array.from({ length: count }, () => [lap, jog]).flat();

  it.each([
    ["half of the long reps were done, each split by auto-lap", twoKilometres, [...easy(2), ...at(240, 1), km(240), jog, ...at(240, 1), km(240), jog, ...easy(3)]],
    ["the warm-up could pass for a rep", twoKilometres, [rep(643, 2000), ...restless(2, rep(474, 1973)), rep(641, 2000)]],
    ["the lap button was never pressed", kilometres, [334, 334, 237, 277, 267, 274, 244, 272].map((seconds) => auto(seconds))],
    ["one press was missed and a rep ran into its recovery", kilometres, [...easy(2), km(240), jog, rep(390, 1200), km(240), jog, km(240), jog, ...easy(1)]],
    ["a rep is missing from one of two like sets", twoSets, restless(5, km(240))],
    ["the stretches get faster one by one", progression, [...easy(3), ...at(285, 3), ...at(260, 3), ...at(235, 3), ...easy(1)]],
    ["the laps have no distance", warmUpAndCoolDown(2000, 5, [{ type: "interval", duration: "4:00" }, { type: "recovery", duration: "3:00" }], 1000), [600, 240, 160, 240, 160, 240, 160, 240, 210, 600].map((seconds) => rep(seconds, 0))],
  ])("does not guess when %s", async (_, plan, laps) => {
    expect((await comparePlan(plan, laps)).note).toMatch(/do not line up/);
  });

  it("goes by power on a ride, where descents are faster than the work, and compares nothing without it", async () => {
    const plan = warmUpAndCoolDown(6500, 4, [{ type: "interval", duration: "5:00" }, { type: "recovery", duration: "3:00" }], 4300);
    const ride = (climb: LapSpec, descent: LapSpec): LapSpec[] => [{ ...rep(900, 6500), power: 140 }, ...[1, 2, 3, 4].flatMap(() => [climb, descent]), { ...rep(600, 4300), power: 130 }];
    const withPower = await comparePlan(plan, ride({ ...rep(300, 1300), power: 250 }, { ...rep(180, 1900), power: 60 }), "cycling");
    expect(intervalsOf(withPower)?.map(([laps]) => laps)).toEqual([[2], [4], [6], [8]]);
    const withoutPower = ride(rep(300, 1300), rep(180, 1900)).map(({ seconds, meters }) => rep(seconds, meters));
    expect((await comparePlan(plan, withoutPower, "cycling")).note).toMatch(/do not line up/);
  });

  it.each([
    ["two stretches at one pace could meet at either of two laps", [block({ type: "interval", distance_m: 10_000 }), block({ type: "interval", distance_m: 10_000 })], at(300, 19)],
    ["much of the fast running is not in the plan", tempo, [...easy(2), ...at(240, 4), ...easy(1), ...at(240, 2)]],
  ])("compares nothing when %s", async (_, plan, laps) => {
    expect((await comparePlan(plan, laps)).note).toMatch(/more than one way/);
  });

  it("does not take part of an evenly paced run for a tempo stretch", async () => {
    expect((await comparePlan(tempo, [...easy(3), ...at(318, 2), ...easy(3)])).note).toMatch(/do not line up/);
  });

  it("does not choose between the reps when one more was run than planned", async () => {
    const reps = [1, 2, 3, 4, 5].flatMap(() => [...at(240, 1), jog]);
    expect((await comparePlan(kilometres, [...easy(2), ...reps, ...easy(2)])).note).toMatch(/more than one way/);
  });

  it("accepts a last rep cut short before the cool-down", async () => {
    const compared = await comparePlan(TRACK.steps, [km(), km(), rep(180), jog, rep(180), jog, rep(120, 500), km(), km()]);
    expect(intervalsOf(compared)).toEqual([[[3], "on_target"], [[5], "on_target"], [[7], "slower"]]);
  });

  it("keeps a last rep whole when auto-lap split it and the recovery after it was skipped", async () => {
    const plan = [block({ type: "warmup" }), { repeat: 3, steps: [{ type: "interval", duration: "6:00" }, { type: "recovery", duration: "2:00" }] }, block({ type: "cooldown" })];
    const long = [auto(260), { seconds: 100, meters: 380 }];
    const compared = await comparePlan(plan, [pressed(km()), ...long, { ...jog, seconds: 120 }, ...long, { ...jog, seconds: 120 }, ...long, km()]);
    expect(intervalsOf(compared)?.map(([laps]) => laps)).toEqual([[2, 3], [5, 6], [8, 9]]);
  });

  it("does not take half of the planned reps for the workout", async () => {
    expect((await comparePlan(TRACK.steps.with(1, { ...TRACK.steps[1], repeat: 4 } as never), [km(), km(), rep(180), jog, rep(180)])).note).toMatch(/do not line up/);
  });

  it("does not count a rep that was barely started", async () => {
    const compared = await comparePlan([{ repeat: 3, steps: [{ type: "interval", distance_m: 1000 }] }], [km(), km(), { seconds: 15, meters: 50 }]);
    expect(compared).toMatchObject({ steps: [{ reps_done: 2 }] });
  });

  it("compares nothing when one planned step is far shorter than the run", async () => {
    const compared = await comparePlan([block({ type: "interval", distance_m: 5000, ...between("3:55", "4:05") })], Array.from({ length: 10 }, () => km()));
    expect(compared.note).toMatch(/do not line up/);
  });

  it.each([
    ["running", { metric: "speed", from: "14", to: "16" }],
    ["cycling", { metric: "pace", from: "3:50", to: "4:10" }],
  ] as const)("judges a target for %s given as %j", async (sport, target) => {
    const compared = await comparePlan([block({ type: "interval", distance_m: 2000, target })], [km(240), km(240)], sport);
    expect(compared.steps[0]?.done[0]?.result).toBe("on_target");
    const single = await comparePlan([block({ type: "interval", distance_m: 1000, target })], [km(240)], sport);
    expect(single.steps[0]?.done[0]?.result).toBe("on_target");
  });

  it("says so when the file cannot be read", async () => {
    stubActivities([activity(5, WEDNESDAY, "running")]);
    const client = await connect();
    await plan(client, WEDNESDAY, TRACK);
    const garmin = globalThis.fetch;
    vi.stubGlobal("fetch", (url: URL, init: RequestInit) => (new URL(url).pathname.startsWith("/download-service") ? Promise.resolve(new Response("no file")) : garmin(url, init)));
    expect((await callJsonOn(client, "get_activity", { id: 5 }))["plan"]).toMatchObject({ note: expect.stringMatching(/could not be read/) as unknown });
  });

  it("takes the whole run as the one step of a steady run", async () => {
    const compared = await comparePlan([{ steps: [{ type: "interval", duration: "45:00" }] }], [km(), km(), km()]);
    expect(compared.steps).toMatchObject([{ reps_done: 1, done: [{ laps: [1, 2, 3], duration: "0:16:30" }] }]);
  });

  it("give what was measured in the unit the plan judges, whatever the sport", async () => {
    const plan = (metric: string, from: string, to: string) => [{ steps: [{ type: "interval", duration: "45:00", target: { metric, from, to } }] }];
    const run = await comparePlan(plan("speed", "10", "12"), [km(), km(), km()]);
    expect(run.steps[0]?.done).toMatchObject([{ avg_speed_kmh: 10.9, result: "on_target" }]);
    const ride = await comparePlan(plan("pace", "5:00", "6:00"), [km(), km(), km()], "cycling");
    expect(ride.steps[0]?.done).toMatchObject([{ avg_pace: "5:30/km", result: "on_target" }]);
  });

  it.each([
    ["fixed lengths", TRACK.steps],
    ["an open warm-up that could swallow every lap", [{ steps: [{ type: "warmup" }] }, { repeat: 5, steps: [{ type: "interval", distance_m: 1000 }, { type: "recovery", duration: "2:00" }] }]],
  ])("does not guess when an evenly lapped run has nothing to do with a plan with %s", async (_, steps) => {
    const compared = await comparePlan(steps, Array.from({ length: 10 }, () => km()));
    expect(compared.note).toMatch(/do not line up/);
    expect(compared).not.toHaveProperty("steps");
  });

  it("is null for an activity no plan asked for, and downloads no file for a plan without steps", async () => {
    const garmin = stubActivities([activity(5, WEDNESDAY, "running"), activity(6, WEDNESDAY, "cycling")]);
    const client = await connect();
    await plan(client, WEDNESDAY);
    expect((await callJsonOn(client, "get_activity", { id: 6 }))["plan"]).toBeNull();
    expect((await callJsonOn(client, "get_activity", { id: 5 }))["plan"]).toMatchObject({ title: "Easy run", status: "done", steps: [] });
    expect(garmin.requests.filter((path) => path.startsWith("/download-service"))).toEqual([]);
  });
});

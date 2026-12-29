import type { WorkoutStepMesg } from "@garmin/fitsdk";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workoutFile, type LapSpec } from "./fit-files.js";
import { activity, callJson, freezeMadridEvening, stubGarmin, YESTERDAY } from "./support.js";

beforeEach(freezeMadridEvening);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ID = 7;
let downloads = 0;

function stubActivity(file: Uint8Array, complianceScore: number | null, typeKey = "running"): void {
  downloads = 0;
  const listed = activity(ID, YESTERDAY, typeKey);
  stubGarmin((url) => {
    if (url.pathname.startsWith("/download-service")) {
      downloads++;
      return new Response(zipSync({ "activity.fit": file }));
    }
    if (url.pathname.startsWith("/activity-service")) {
      return Response.json({
        activityId: ID,
        activityTypeDTO: { typeKey },
        summaryDTO: { startTimeGMT: listed.startTimeGMT, directWorkoutComplianceScore: complianceScore },
      });
    }
    return Response.json([listed]);
  });
}

type StepView = Record<string, unknown> & { done: Record<string, unknown>[] };
type FollowedWorkout = { steps: StepView[]; laps_outside_steps: number[] };

async function followed(steps: WorkoutStepMesg[], laps: LapSpec[], sport: "running" | "cycling" = "running"): Promise<FollowedWorkout> {
  stubActivity(workoutFile(steps, laps, sport), 49, sport);
  return (await callJson("get_activity", { id: ID }))["followed_workout"] as FollowedWorkout;
}

const time = (minutes: number): WorkoutStepMesg => ({ durationType: "time", durationValue: minutes * 60_000 });
const distance = (meters: number): WorkoutStepMesg => ({ durationType: "distance", durationValue: meters * 100 });
const repeat = (firstStep: number, reps: number): WorkoutStepMesg => ({
  durationType: "repeatUntilStepsCmplt",
  durationValue: firstStep,
  targetValue: reps,
});
const paceTarget: WorkoutStepMesg = { targetType: "speed", targetValue: 0, customTargetValueLow: 3876, customTargetValueHigh: 3968 };

const VO2MAX: WorkoutStepMesg[] = [
  { ...time(10), targetType: "open", intensity: "warmup" },
  { ...time(6), ...paceTarget, intensity: "active" },
  { ...time(2), targetType: "open", intensity: "recovery" },
  repeat(1, 3),
  { durationType: "open", targetType: "open", intensity: "cooldown" },
];

describe("a workout followed on the watch", () => {
  it("compares every rep with its target, joining the laps that auto-lap split a step into", async () => {
    const workout = await followed(VO2MAX, [
      { step: 0, seconds: 340, meters: 1000, heartRate: 130 },
      { step: 0, seconds: 260, meters: 600, heartRate: 140 },
      { step: 1, seconds: 250, meters: 1000, heartRate: 160 },
      { step: 1, seconds: 110, meters: 440, heartRate: 175 },
      { step: 2, seconds: 120, meters: 250 },
      { step: 1, seconds: 254, meters: 1000 },
      { step: 1, seconds: 106, meters: 417 },
      { step: 2, seconds: 120, meters: 250 },
      { step: 1, seconds: 126, meters: 434 },
      { step: 4, seconds: 300, meters: 700 },
      { seconds: 60, meters: 80 },
    ]);
    expect(workout).toMatchObject({ name: "Track night", compliance_score: 49, laps_outside_steps: [11] });
    expect(workout.steps.map(({ done, ...step }) => step)).toEqual([
      { step: 1, type: "warmup", length: "0:10:00", target: null, reps_planned: 1, reps_done: 1, reps_on_target: null },
      { step: 2, type: "interval", length: "0:06:00", target: "4:12/km to 4:18/km", reps_planned: 3, reps_done: 3, reps_on_target: 1 },
      { step: 3, type: "recovery", length: "0:02:00", target: null, reps_planned: 3, reps_done: 2, reps_on_target: null },
      { step: 4, type: "cooldown", length: "until lap button", target: null, reps_planned: 1, reps_done: 1, reps_on_target: null },
    ]);
    expect(workout.steps[0]?.done).toMatchObject([{ laps: [1, 2], duration: "0:10:00", distance_m: 1600, avg_pace: "6:15/km", avg_hr: 134 }]);
    expect(workout.steps[1]?.done).toMatchObject([
      { laps: [3, 4], duration: "0:06:00", avg_pace: "4:10/km", avg_hr: 165, result: "faster" },
      { laps: [6, 7], duration: "0:06:00", avg_pace: "4:14/km", result: "on_target" },
      { laps: [9], duration: "0:02:06", avg_pace: "4:50/km", result: "slower" },
    ]);
  });

  it("does not take the last seconds of a rep, split off by auto-lap, for another rep", async () => {
    const workout = await followed(
      [{ ...time(5), ...paceTarget }, { ...time(1), intensity: "recovery" }, repeat(0, 2)],
      [
        { step: 0, seconds: 298, meters: 1000 },
        { step: 0, seconds: 2, meters: 4 },
        { step: 1, seconds: 60, meters: 100 },
        { step: 0, seconds: 298, meters: 1000 },
        { step: 0, seconds: 2, meters: 4 },
      ],
    );
    expect(workout.steps[0]).toMatchObject({ reps_planned: 2, reps_done: 2, done: [{ laps: [1, 2] }, { laps: [4, 5] }] });
  });

  it.each([
    ["split just before its end", [299.4, 0.6, 299.4, 0.6], [[1, 2], [3, 4]]],
    ["that ended slightly early", [297, 300], [[1], [2]]],
    ["stopped with the lap button", [200, 300], [[1], [2]]],
  ])("keeps apart back-to-back reps, one %s", async (_, seconds, laps) => {
    const workout = await followed([time(5), repeat(0, 2)], seconds.map((lap) => ({ step: 0, seconds: lap, meters: lap * 3 })));
    expect(workout.steps[0]?.done.map((rep) => rep["laps"])).toEqual(laps);
  });

  it("counts one long rep when a step inside a repeat overruns", async () => {
    const workout = await followed(
      [distance(1000), { ...time(1), intensity: "rest" }, repeat(0, 2)],
      [{ step: 0, seconds: 300, meters: 1000 }, { step: 0, seconds: 30, meters: 100 }, { step: 1, seconds: 60, meters: 0 }],
    );
    expect(workout.steps[0]).toMatchObject({ reps_done: 1, done: [{ laps: [1, 2] }] });
  });

  it("says so when the laps do not carry the step they belong to", async () => {
    expect(await followed(VO2MAX, [{ seconds: 600, meters: 1000 }])).toEqual({
      name: "Track night",
      compliance_score: 49,
      note: expect.stringMatching(/do not say which step/) as unknown,
    });
  });

  it("counts the reps of a step repeated with nothing in between, and of repeats inside repeats", async () => {
    const back2back = await followed(
      [distance(1600), repeat(0, 2), { ...time(1), intensity: "rest" }, repeat(0, 2)],
      [
        { step: 0, seconds: 300, meters: 1000 },
        { step: 0, seconds: 180, meters: 600 },
        { step: 0, seconds: 300, meters: 1000 },
        { step: 0, seconds: 180, meters: 600 },
        { step: 2, seconds: 60, meters: 0 },
        { step: 0, seconds: 480, meters: 1600 },
      ],
    );
    expect(back2back.steps).toMatchObject([
      { length: "1.6 km", reps_planned: 4, reps_done: 3, done: [{ laps: [1, 2] }, { laps: [3, 4] }, { laps: [6] }] },
      { type: "rest", reps_planned: 2, reps_done: 1 },
    ]);
  });

  it("turns heart-rate, power and speed targets into bpm, watts and km/h", async () => {
    const target = (targetType: NonNullable<WorkoutStepMesg["targetType"]>, low: number, high: number): WorkoutStepMesg => ({
      ...time(5),
      targetType,
      targetValue: 0,
      customTargetValueLow: low,
      customTargetValueHigh: high,
    });
    const steps: WorkoutStepMesg[] = [
      target("heartRate", 70, 80),
      target("heartRate", 70, 100),
      target("heartRate", 250, 260),
      { ...time(5), targetType: "heartRate", targetValue: 2 },
      { ...time(5), targetType: "heartRate", targetValue: 5 },
      target("power", 90, 100),
      target("power", 1200, 1220),
      target("power", 1000, 1220),
      target("power", 0, 80),
      target("heartRate", 100, 240),
      target("power3s", 1200, 1220),
      target("power10s", 1200, 1220),
      target("power30s", 1200, 1220),
      target("powerLap", 1200, 1220),
      target("heartRateLap", 250, 260),
      { ...time(5), targetType: "power", targetValue: 1 },
      { ...time(5), targetType: "power", targetValue: 2 },
      { ...time(5), targetType: "power", targetValue: 6 },
      target("speed", 8000, 9000),
      target("speedLap", 8000, 9000),
      { ...time(5), targetType: "swimStroke", targetValue: 3 },
      { ...time(5), targetType: "cadence", targetValue: 3 },
    ];
    const ride = await followed(steps, steps.map((_, step) => ({ step, seconds: 300, meters: 2550, heartRate: 150, power: 210 })), "cycling");
    expect(ride.steps.map((step) => [step["target"], step.done[0]?.["result"]])).toEqual([
      ["140 to 160 bpm", "on_target"],
      ["140 to 200 bpm", "on_target"],
      ["150 to 160 bpm", "on_target"],
      ["142 to 158 bpm", "on_target"],
      ["177 to 200 bpm", "below"],
      ["270 to 300 W", "below"],
      ["200 to 220 W", "on_target"],
      ["0 to 220 W", "on_target"],
      ["0 to 240 W", "on_target"],
      ["0 to 140 bpm", "above"],
      ["200 to 220 W", "on_target"],
      ["200 to 220 W", "on_target"],
      ["200 to 220 W", "on_target"],
      ["200 to 220 W", "on_target"],
      ["150 to 160 bpm", "on_target"],
      ["0 to 165 W", "above"],
      ["165 to 225 W", "on_target"],
      ["power zone 6", null],
      ["28.8 to 32.4 km/h", "on_target"],
      ["28.8 to 32.4 km/h", "on_target"],
      ["swim_stroke", null],
      ["cadence zone 3", null],
    ]);
  });

  it("is null, without downloading the file, when Garmin gave no compliance score", async () => {
    stubActivity(workoutFile(VO2MAX, []), null);
    expect((await callJson("get_activity", { id: ID }))["followed_workout"]).toBeNull();
    expect(downloads).toBe(0);
  });

  it("keeps the score and says why the steps are missing when the file cannot be read", async () => {
    stubActivity(new Uint8Array(20), 64);
    expect((await callJson("get_activity", { id: ID }))["followed_workout"]).toEqual({
      compliance_score: 64,
      note: expect.stringMatching(/could not be read/) as unknown,
    });
  });

  it("marks each lap with its step in get_activity_laps", async () => {
    stubActivity(workoutFile(VO2MAX, [{ step: 4, seconds: 60, meters: 200 }, { seconds: 60, meters: 200 }]), 49);
    expect((await callJson("get_activity_laps", { id: ID }))["laps"]).toMatchObject([{ workout_step: 4 }, { workout_step: null }]);
  });
});

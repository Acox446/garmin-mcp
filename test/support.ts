import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { expect, vi } from "vitest";
import { GarminData } from "../src/data.js";
import { openDatabase, type Db } from "../src/db.js";
import { GarminClient } from "../src/garmin/client.js";
import { GoalStore } from "../src/goals.js";
import { PlanStore } from "../src/plans.js";
import { registerAllTools, SERVER_INSTRUCTIONS } from "../src/register.js";
import { Store } from "../src/store.js";

const TOKEN = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString("base64url")}.y`;

type GarminRoute = (url: URL) => Response | Promise<Response>;

export function stubGarmin(route: GarminRoute): void {
  vi.stubGlobal("fetch", (input: URL) =>
    Promise.resolve(input.pathname.startsWith("/personalapitoken-service") ? new Response(TOKEN) : route(input)),
  );
}

export const CHART_HTML = "<!doctype html><title>charts</title>";

export function garminData(db = openDatabase(":memory:")): GarminData {
  return new GarminData(new Store(db), new GarminClient(() => Promise.resolve("key")));
}

export async function connect(db = openDatabase(":memory:")): Promise<Client> {
  const server = new McpServer({ name: "garmin-test", version: "1" }, { instructions: SERVER_INSTRUCTIONS });
  registerAllTools(server, { data: garminData(db), goals: new GoalStore(db), plans: new PlanStore(db), chartsHtml: CHART_HTML });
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

export async function callJsonOn(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  const [content] = result.content as { type: string; text: string }[];
  return JSON.parse(content?.text ?? "null") as Record<string, unknown>;
}

export async function callJson(name: string, args: Record<string, unknown>, db?: Db): Promise<Record<string, unknown>> {
  return callJsonOn(await connect(db), name, args);
}

export const TODAY = "2026-12-07";
export const YESTERDAY = "2026-12-06";

export function freezeMadridEvening(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T20:00:00Z`));
}

export function activity(activityId: number, date: string, typeKey: string, fields: Record<string, unknown> = {}) {
  return { activityId, startTimeGMT: `${date} 07:00:00`, activityType: { typeKey }, ...fields };
}

export const FITNESS_AGE = {
  chronologicalAge: 35,
  fitnessAge: 29.46,
  previousFitnessAge: 30.12,
  achievableFitnessAge: 27,
  components: {
    vigorousDaysAvg: { value: 2.1, targetValue: 3, potentialAge: 28.2, priority: 1, stale: false },
    rhr: { value: 50, stale: false },
  },
  lastUpdated: `${TODAY}T00:00:00.0`,
};

export function sleepNight(calendarDate: string) {
  const end = Date.parse(`${calendarDate}T06:10:00Z`);
  const score = (value: number, qualifierKey: string) => ({ value, qualifierKey });
  return {
    calendarDate,
    sleepTimeSeconds: 26_520,
    deepSleepSeconds: 5_100,
    lightSleepSeconds: 14_460,
    remSleepSeconds: 6_960,
    awakeSleepSeconds: 780,
    sleepStartTimestampGMT: end - 27_300_000,
    sleepEndTimestampGMT: end,
    sleepScores: {
      overall: score(82, "GOOD"),
      totalDuration: score(80, "GOOD"),
      stress: score(90, "EXCELLENT"),
      awakeCount: score(70, "FAIR"),
      remPercentage: score(85, "GOOD"),
      restlessness: score(75, "FAIR"),
      lightPercentage: score(88, "EXCELLENT"),
      deepPercentage: score(84, "GOOD"),
    },
    sleepScoreFeedback: "POSITIVE_LONG_AND_DEEP",
    napTimeSeconds: 1_200,
    averageRespirationValue: 14.2,
    lowestRespirationValue: 11,
    highestRespirationValue: 19,
    awakeCount: 2,
    avgSleepStress: 14.6,
    avgHeartRate: 49,
    sleepNeed: { baseline: 480, actual: 470, feedback: "NO_CHANGE_BALANCED" },
    nextSleepNeed: { baseline: 480, actual: 460, feedback: "DECREASED" },
  };
}

export function dailySummary(calendarDate: string) {
  const event = (eventType: string, hour: string, impact: number, shortFeedback: string) => ({
    eventType,
    eventStartTimeGmt: `${calendarDate}T${hour}:00:00.0`,
    durationInMillis: 3_600_000,
    bodyBatteryImpact: impact,
    shortFeedback,
  });
  return {
    calendarDate,
    includesWellnessData: true,
    wellnessChronology: { endTimestampGmt: `${calendarDate}T21:00:00.0` },
    heartRate: { restingValue: 48, minValue: 44, maxValue: 162 },
    stress: {
      avgLevel: 27,
      maxLevel: 96,
      qualifier: "BALANCED",
      restDurationInMillis: 31_200_000,
      lowStressDurationInMillis: 19_800_000,
      mediumStressDurationInMillis: 7_200_000,
      highStressDurationInMillis: 1_800_000,
      activityDurationInMillis: 5_400_000,
      uncategorizedDurationInMillis: 2_400_000,
    },
    bodyBattery: {
      minValue: 22,
      maxValue: 88,
      chargedValue: 61,
      drainedValue: 58,
      latestValue: 31,
      activityEvents: [
        event("SLEEP", "00", 55, "SLEEP_RESTFUL_PERIOD"),
        event("ACTIVITY", "08", -14, "EXERCISE_TRAINING_AEROBIC"),
        event("STRESS", "12", -6, "HIGH_STRESS_LEVEL"),
        event("RECOVERY", "15", 4, "RESTFUL_PERIOD"),
      ],
    },
    respiration: { avgValue: 15, minValue: 10, maxValue: 24 },
    calories: { burnedActive: 820, burnedTotal: 2_610 },
    movement: { steps: { value: 11_284, goal: 9_000 } },
    intensityMinutes: { moderate: 22, vigorous: 41, goal: 150 },
  };
}

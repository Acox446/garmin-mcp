import { describe, expect, it } from "vitest";
import { patterns, type PatternInputs } from "../src/analytics/patterns.js";
import { addDays, eachDate } from "../src/dates.js";
import { activity, dailySummary, sleepNight } from "./support.js";

const AS_OF = "2026-12-20";
const HISTORY_START = addDays(AS_OF, -39);
const DATES = eachDate({ start: HISTORY_START, end: AS_OF });

function hrvNight(calendarDate: string, lastNightAvg: number) {
  return { calendarDate, lastNightAvg };
}

function inputs(overrides: Partial<PatternInputs> = {}): PatternInputs {
  return {
    asOf: AS_OF,
    historyStart: HISTORY_START,
    days: DATES.map(dailySummary),
    sleep: DATES.map(sleepNight),
    hrv: DATES.map((date, index) => hrvNight(date, 64 + (index % 3))),
    activities: [],
    ...overrides,
  };
}

function hardRun(date: string, index: number, fields: Record<string, unknown> = {}) {
  return activity(index + 1, date, "running", { duration: 3600, activityTrainingLoad: 120, hrTimeInZone_4: 900, ...fields });
}

function outcome(report: ReturnType<typeof patterns>, event: string, measure: string) {
  return report.comparisons.find((item) => item.event === event)?.outcomes.find((item) => item.measure === measure);
}

describe("comparisons", () => {
  const hardDates = DATES.filter((_, index) => index % 4 === 0);
  const activities = hardDates.map((date, index) => hardRun(date, index));

  it("finds a drop on the night after a hard day, not on the night before it", () => {
    const hrv = DATES.map((date, index) => hrvNight(date, (index % 4 === 1 ? 54 : 65) + (index % 3)));
    const { result } = outcome(patterns(inputs({ activities, hrv })), "hard_day", "hrv") ?? {};
    expect(result).toMatchObject({ clear: true });
    expect(result?.difference).toBeLessThan(-9);
    expect(result?.likely_high).toBeLessThan(0);
  });

  it("does not call a difference clear when the nights are alike", () => {
    expect(outcome(patterns(inputs({ activities })), "hard_day", "hrv")?.result).toMatchObject({ clear: false });
  });

  it("gives no result with fewer than 8 days on one side, but still counts them", () => {
    const report = outcome(patterns(inputs({ activities: activities.slice(0, 7) })), "hard_day", "hrv");
    expect(report?.result).toBeNull();
    expect(report?.with_event).toHaveLength(7);
  });

  it("counts a session as a late finish only when it ends within 4 hours of the usual time of falling asleep", () => {
    const evening = (startTimeGMT: string) =>
      hardDates.map((date, index) => hardRun(date, index, { startTimeGMT: `${date} ${startTimeGMT}` }));
    const late = (startTimeGMT: string) =>
      outcome(patterns(inputs({ activities: evening(startTimeGMT) })), "late_finish", "sleep_hours")?.with_event.length;
    expect(late("17:40:00")).toBe(10);
    expect(late("17:30:00")).toBe(0);
  });
});

describe("sleep timing", () => {
  it("works out tonight's bedtime from the usual wake-up time, the need and the time awake", () => {
    expect(patterns(inputs()).sleep_timing).toMatchObject({
      usual: { asleep: "23:35", awake: "07:10" },
      tonight: { asleep_by: "23:15", need_min: 460, earlier_than_usual_min: 20 },
    });
  });

  it("has no bedtime for tonight until last night has synced", () => {
    expect(patterns(inputs({ sleep: DATES.slice(0, -1).map(sleepNight) })).sleep_timing.tonight).toBeNull();
  });

  it("measures how much later weekend nights are", () => {
    const sleep = DATES.map((date) => {
      const night = sleepNight(date);
      const later = [0, 6].includes(new Date(date).getUTCDay()) ? 3_600_000 : 0;
      return { ...night, sleepStartTimestampGMT: night.sleepStartTimestampGMT + later, sleepEndTimestampGMT: night.sleepEndTimestampGMT + later };
    });
    expect(patterns(inputs({ sleep })).sleep_timing.weekend_shift).toMatchObject({ later_min: 60 });
  });
});

describe("usual load", () => {
  const daily = (load: (index: number) => number) =>
    DATES.map((date, index) => activity(index + 1, date, "running", { duration: 1800, activityTrainingLoad: load(index) }));

  it("leaves today the load that brings the week to its usual total", () => {
    const { range } = patterns(inputs({ activities: daily((index) => (index === DATES.length - 1 ? 0 : 50)) })).usual_load;
    expect(range).toMatchObject({ low: 50, high: 50, week_low: 350, week_high: 350, last_6_days: 300, today: 0 });
  });

  it("counts the week that ended yesterday among the past weeks", () => {
    const start = addDays(AS_OF, -20);
    const activities = daily((index) => (index === DATES.length - 2 ? 1000 : 0));
    const { range } = patterns(inputs({ historyStart: start, activities })).usual_load;
    expect(range?.week_high).toBe(0);
    const twoBig = daily((index) => (index >= DATES.length - 5 && index < DATES.length - 1 ? 1000 : 0));
    expect(patterns(inputs({ historyStart: start, activities: twoBig })).usual_load.range?.week_high).toBe(750);
  });

  it("waits for 21 days of history", () => {
    expect(patterns(inputs({ historyStart: addDays(AS_OF, -19) })).usual_load).toEqual({ days: 20, days_needed: 21, range: null });
  });
});

describe("training", () => {
  it("summarises what each sport costs in Body Battery", () => {
    const activities = [
      activity(1, AS_OF, "running", { duration: 3600, activityTrainingLoad: 110, differenceBodyBattery: -12 }),
      activity(2, AS_OF, "running", { duration: 1800, activityTrainingLoad: 60, differenceBodyBattery: -8 }),
      activity(3, AS_OF, "strength_training", { duration: 3600, differenceBodyBattery: -3 }),
      activity(4, AS_OF, "hiit", { duration: 1800 }),
    ];
    expect(patterns(inputs({ activities })).session_costs).toEqual([
      { type: "running", sessions: 2, load: 85, body_battery: 10, body_battery_min: 8, body_battery_max: 12, body_battery_per_hour: 14 },
      { type: "strength_training", sessions: 1, load: 0, body_battery: 3, body_battery_min: 3, body_battery_max: 3, body_battery_per_hour: 3 },
    ]);
  });

  it("splits running time by effort and suggests at most 10% over the longest run of the last 30 days", () => {
    const activities = [
      hardRun(addDays(AS_OF, -35), 0, { distance: 20_000 }),
      hardRun(addDays(AS_OF, -3), 1, { distance: 10_000, hrTimeInZone_1: 600, hrTimeInZone_2: 1200, hrTimeInZone_3: 300 }),
    ];
    const { running, hard_days } = patterns(inputs({ activities }));
    expect(running.mix_28d).toMatchObject({ easy_min: 30, moderate_min: 5, hard_min: 15 });
    expect(running.long_run).toMatchObject({ longest_km: 10, next_up_to_km: 11, provisional: false });
    expect(hard_days.dates).toEqual([addDays(AS_OF, -35), addDays(AS_OF, -3)]);
  });
});

describe("usual day", () => {
  it("covers the middle 80% of the days before today", () => {
    const hrv = DATES.map((date, index) => hrvNight(date, date === AS_OF ? 500 : 50 + index));
    expect(patterns(inputs({ hrv })).usual_day["hrv"]).toEqual({ low: 53.8, middle: 69, high: 84.2, days: 39 });
  });
});

describe("unusual days", () => {
  it("flags a night far from the 28 before it, but not ordinary ones", () => {
    const short = addDays(AS_OF, -2);
    const sleep = DATES.map((date) => ({ ...sleepNight(date), ...(date === short ? { sleepTimeSeconds: 13_000 } : {}) }));
    expect(patterns(inputs({ sleep })).unusual_days).toEqual([
      { date: short, measures: [expect.objectContaining({ measure: "sleep_hours", value: 3.61, usual: 7.37 })] },
    ]);
  });

  it("leaves today's stress out, because the day is not over", () => {
    const days = DATES.map((date) => ({ ...dailySummary(date), stress: { avgLevel: date === AS_OF ? 80 : 27 } }));
    expect(patterns(inputs({ days })).unusual_days).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { readiness, type ReadinessInputs } from "../src/analytics/readiness.js";
import { addDays, eachDate } from "../src/dates.js";

const AS_OF = "2026-12-31";
const HISTORY_START = "2026-10-01";
const DATES = eachDate({ start: HISTORY_START, end: AS_OF });
const LAST_7 = new Set(DATES.slice(-7));

type DayValues = { hrv?: number; rhr?: number; sleepHours?: number; needMin?: number; breathing?: number; bedtime?: string };

function inputs(valuesFor: (date: string, index: number) => DayValues, overrides: Partial<ReadinessInputs> = {}): ReadinessInputs {
  const hrv = [];
  const sleep = [];
  const days = [];
  for (const [index, date] of DATES.entries()) {
    const values = valuesFor(date, index);
    hrv.push({ calendarDate: date, lastNightAvg: values.hrv ?? null });
    const bedtime = Date.parse(`${addDays(date, -1)}T${values.bedtime ?? "22:30"}:00Z`);
    const hours = values.sleepHours ?? 8;
    sleep.push({
      calendarDate: date,
      sleepTimeSeconds: hours * 3600,
      sleepStartTimestampGMT: bedtime,
      sleepEndTimestampGMT: bedtime + hours * 3600 * 1000,
      averageRespirationValue: values.breathing ?? 14,
      sleepNeed: { actual: values.needMin ?? 480 },
    });
    days.push({ calendarDate: date, heartRate: { restingValue: values.rhr ?? null }, stress: { avgLevel: 25 } });
  }
  return {
    asOf: AS_OF,
    historyStart: HISTORY_START,
    hrv,
    sleep,
    days,
    load: { history_days: DATES.length, form_tsb: -5, load_spike: false, acute_chronic_ratio: 1.1 },
    ...overrides,
  };
}

const steady = (_date: string, index: number): DayValues => ({ hrv: index % 2 === 0 ? 60 : 70, rhr: index % 2 === 0 ? 50 : 52 });

describe("readiness", () => {
  it("is green when every signal is within its personal normal range", () => {
    const result = readiness(inputs(steady));
    expect(result.verdict).toBe("green");
    expect(result.flags).toEqual([]);
    expect(result.baselines.hrv.status).toBe("within");
    expect(result.baselines.resting_hr.status).toBe("within");
  });

  it("computes the HRV band on the log scale and reports it in milliseconds", () => {
    const { baseline } = readiness(inputs(steady)).baselines.hrv;
    expect(baseline?.n).toBe(60);
    expect(baseline?.mean).toBeCloseTo(Math.exp((Math.log(60) + Math.log(70)) / 2), 0);
    expect(baseline?.band_low).toBeLessThan(baseline?.mean ?? 0);
    expect(baseline?.band_high).toBeGreaterThan(baseline?.mean ?? 0);
  });

  it("flags HRV below the normal range and turns amber", () => {
    const result = readiness(inputs((date, index) => ({ ...steady(date, index), ...(LAST_7.has(date) ? { hrv: 48 } : {}) })));
    expect(result.verdict).toBe("amber");
    expect(result.flags.map((flag) => flag.name)).toEqual(["hrv_below_normal"]);
    expect(result.flags[0]?.rule).toMatch(/7-day mean/);
  });

  it("adds up sleep debt against Garmin's sleep need and flags more than 3 hours in 7 nights", () => {
    const result = readiness(inputs((date, index) => ({ ...steady(date, index), ...(LAST_7.has(date) ? { sleepHours: 6.5 } : {}) })));
    expect(result.sleep.debt_7d_min).toBe(630);
    expect(result.flags.map((flag) => flag.name)).toContain("sleep_debt");
  });

  it("raises the illness watch and turns red when resting HR jumps for 2 days with HRV down", () => {
    const sick = new Set(DATES.slice(-2));
    const result = readiness(
      inputs((date, index) => ({ ...steady(date, index), ...(sick.has(date) ? { rhr: 60, hrv: 45 } : {}) })),
    );
    expect(result.illness_watch.triggered).toBe(true);
    expect(result.verdict).toBe("red");
  });

  it("measures bedtime regularity across midnight", () => {
    const result = readiness(
      inputs((date, index) => ({ ...steady(date, index), bedtime: index % 2 === 0 ? "22:30" : "23:30" })),
    );
    expect(result.sleep.bedtime_sd_min).toBeCloseTo(30, 0);
  });

  it("reports insufficient data instead of a verdict while baselines are building", () => {
    const short = inputs(steady, { historyStart: addDays(AS_OF, -7) });
    const result = readiness(short);
    expect(result.verdict).toBe("insufficient_data");
    expect(result.baselines.hrv.baseline).toBeNull();
    expect(result.baselines.hrv.status).toBe("insufficient_data");
    expect(result.notes[0]).toMatch(/14 days/);
  });

  it("turns amber on a load spike or deep fatigue once training history is long enough", () => {
    const spiking = readiness(inputs(steady, { load: { history_days: 60, form_tsb: -35, load_spike: true, acute_chronic_ratio: 1.7 } }));
    expect(spiking.flags.map((flag) => flag.name)).toEqual(["load_spike", "deep_fatigue"]);
    expect(spiking.verdict).toBe("amber");
  });
});

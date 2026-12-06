import { readFileSync } from "node:fs";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { fitFromZip, parseLaps } from "../src/fit.js";

const runFit = new Uint8Array(readFileSync(new URL("fixtures/run-14-laps.fit", import.meta.url)));

describe("parseLaps on a real 14-lap run", () => {
  const laps = parseLaps(runFit);

  it("returns every lap in order with 1-based indexes", () => {
    expect(laps.map((lap) => lap.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  });

  it("reports the auto-lap distance trigger and the closing session-end lap", () => {
    expect(laps.slice(0, 13).every((lap) => lap.trigger === "distance")).toBe(true);
    expect(laps[13]?.trigger).toBe("sessionEnd");
  });

  it("computes duration, distance, pace, heart rate and step cadence for the first lap", () => {
    expect(laps[0]).toEqual({
      index: 1,
      trigger: "distance",
      duration_s: 349.8,
      distance_m: 1000,
      avg_pace_s_per_km: 350,
      avg_pace: "5:50/km",
      avg_hr: 142,
      max_hr: 157,
      avg_cadence: 155,
      cadence_unit: "spm",
    });
  });

  it("handles the short final lap", () => {
    expect(laps[13]).toMatchObject({ distance_m: 85.7, duration_s: 26.1, avg_pace: "5:04/km", avg_hr: 169 });
  });

  it("sums lap distances to the run's total", () => {
    const total = laps.reduce((sum, lap) => sum + (lap.distance_m ?? 0), 0);
    expect(total).toBeCloseTo(13085.7, 0);
  });
});

describe("fitFromZip", () => {
  it("extracts the single .fit file from a Garmin original-file archive", () => {
    const zip = zipSync({ "25310231686_ACTIVITY.fit": runFit });
    expect(fitFromZip(zip)).toEqual(runFit);
  });

  it("rejects an archive without a .fit file", () => {
    const zip = zipSync({ "activity.gpx": new TextEncoder().encode("<gpx/>") });
    expect(() => fitFromZip(zip)).toThrow(/found 0/);
  });
});

it("rejects a corrupted FIT file", () => {
  const corrupted = runFit.slice();
  corrupted[200] = (corrupted[200] ?? 0) ^ 0xff;
  expect(() => parseLaps(corrupted)).toThrow(/integrity/);
});

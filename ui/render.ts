import type { ChartData, HrvChart, HrZonesChart, TrainingLoadChart } from "../src/chart-types.js";
import {
  column,
  dataTable,
  el,
  formatDate,
  formatNumber,
  formatRange,
  header,
  hover,
  legend,
  linePath,
  niceDomain,
  panel,
  svg,
} from "./plot.js";

const FITNESS_SETTLES_DAYS = 42;
const ZONES = [1, 2, 3, 4, 5];
const DAY_MS = 86_400_000;
const SEGMENT_GAP_PX = 2;

function present(values: (number | null)[]): number[] {
  return values.filter((value): value is number => value !== null);
}

function renderHrv(root: HTMLElement, chart: HrvChart, width: number): void {
  header(root, "HRV", `Nightly average, ${formatRange(chart.start_date, chart.end_date)}`);
  const { nights } = chart;
  const values = present(
    nights.flatMap((night) => [
      night.last_night_avg_ms,
      night.rolling_7_night_mean_ms,
      night.balanced_from_ms,
      night.balanced_to_ms,
    ]),
  );
  if (values.length === 0) {
    el("p", root, "No HRV readings in this range.", "message");
    return;
  }
  const hasBaseline = nights.some((night) => night.balanced_from_ms !== null);
  legend(root, [
    { label: "Nightly HRV", mark: "dot" },
    { label: "7-night mean", mark: "line-2" },
    ...(hasBaseline ? [{ label: "Garmin balanced range", mark: "band" }] : []),
  ]);
  const plot = el("div", root, "", "plot");
  const dates = nights.map((night) => night.date);
  const view = panel(plot, "HRV per night", { width, height: 220 }, niceDomain(values), dates);
  nights.forEach((night, index) => {
    if (night.balanced_from_ms === null || night.balanced_to_ms === null) return;
    const left = view.x(index) - view.band / 2;
    svg(
      "rect",
      {
        x: left,
        width: view.band,
        y: view.y(night.balanced_to_ms),
        height: view.y(night.balanced_from_ms) - view.y(night.balanced_to_ms),
        class: "band",
      },
      view.svg,
    );
  });
  svg("path", { d: linePath(view, nights.map((night) => night.rolling_7_night_mean_ms)), class: "line-2" }, view.svg);
  nights.forEach((night, index) => {
    if (night.last_night_avg_ms === null) return;
    svg("circle", { cx: view.x(index), cy: view.y(night.last_night_avg_ms), r: 4, class: "dot" }, view.svg);
  });
  const range = (from: number | null, to: number | null, unit = "") =>
    from === null || to === null ? "–" : `${String(from)}–${String(to)}${unit}`;
  hover(plot, [view], nights, (night) => ({
    title: formatDate(night.date, true),
    rows: [
      { mark: "dot", label: "Nightly", value: formatNumber(night.last_night_avg_ms, " ms") },
      { mark: "line-2", label: "7-night mean", value: formatNumber(night.rolling_7_night_mean_ms, " ms") },
      { mark: "band", label: "Balanced", value: range(night.balanced_from_ms, night.balanced_to_ms, " ms") },
    ],
  }));
  dataTable(
    root,
    ["Night", "Nightly (ms)", "7-night mean (ms)", "Balanced range (ms)"],
    nights.map((night) => [
      formatDate(night.date, true),
      formatNumber(night.last_night_avg_ms),
      formatNumber(night.rolling_7_night_mean_ms),
      range(night.balanced_from_ms, night.balanced_to_ms),
    ]),
  );
}

function historyNote(chart: TrainingLoadChart): string {
  const days = (Date.parse(chart.end_date) - Date.parse(chart.history_start)) / DAY_MS + 1;
  return days < FITNESS_SETTLES_DAYS
    ? `. History starts ${formatDate(chart.history_start)}; fitness needs about ${String(FITNESS_SETTLES_DAYS)} days to settle`
    : "";
}

function renderLoad(root: HTMLElement, chart: TrainingLoadChart, width: number): void {
  header(root, "Training load", `Daily Garmin training load, ${formatRange(chart.start_date, chart.end_date)}${historyNote(chart)}`);
  const { days } = chart;
  legend(root, [
    { label: "Daily load", mark: "bar-neutral" },
    { label: "Fitness (CTL)", mark: "line-1" },
    { label: "Fatigue (ATL)", mark: "line-2" },
  ]);
  const plot = el("div", root, "", "plot");
  const dates = days.map((day) => day.date);
  const load = panel(
    plot,
    "Daily load, fitness and fatigue",
    { width, height: 200 },
    niceDomain(days.flatMap((day) => [day.load, day.fitness_ctl, day.fatigue_atl]), { includeZero: true }),
    dates,
  );
  days.forEach((day, index) => {
    if (day.load > 0) svg("path", { d: column(load, index, 0, day.load), class: "bar-neutral" }, load.svg);
  });
  svg("path", { d: linePath(load, days.map((day) => day.fitness_ctl)), class: "line-1" }, load.svg);
  svg("path", { d: linePath(load, days.map((day) => day.fatigue_atl)), class: "line-2" }, load.svg);
  el("p", plot, "Form (TSB): above 0 fresher, below 0 more fatigued", "panel-label");
  const form = panel(plot, "Form per day", { width, height: 110 }, niceDomain(days.map((day) => day.form_tsb), { symmetric: true }), dates);
  days.forEach((day, index) => {
    if (day.form_tsb === 0) return;
    svg("path", { d: column(form, index, 0, day.form_tsb), class: day.form_tsb > 0 ? "bar-positive" : "bar-negative" }, form.svg);
  });
  hover(plot, [load, form], days, (day) => ({
    title: formatDate(day.date, true),
    rows: [
      { mark: "bar-neutral", label: "Load", value: formatNumber(day.load) },
      { mark: "line-1", label: "Fitness", value: formatNumber(day.fitness_ctl) },
      { mark: "line-2", label: "Fatigue", value: formatNumber(day.fatigue_atl) },
      { mark: day.form_tsb >= 0 ? "bar-positive" : "bar-negative", label: "Form", value: formatNumber(day.form_tsb) },
    ],
  }));
  dataTable(
    root,
    ["Day", "Load", "Fitness", "Fatigue", "Form"],
    days.map((day) => [
      formatDate(day.date, true),
      formatNumber(day.load),
      formatNumber(day.fitness_ctl),
      formatNumber(day.fatigue_atl),
      formatNumber(day.form_tsb),
    ]),
  );
}

type Week = HrZonesChart["weeks"][number];

function partialNote(week: Week): string {
  return week.days_in_range < 7 ? ` (${String(week.days_in_range)} of 7 days)` : "";
}

function total(minutes: number[]): number {
  return minutes.reduce((sum, value) => sum + value, 0);
}

function renderZones(root: HTMLElement, chart: HrZonesChart, width: number): void {
  header(root, "Time in heart-rate zones", `Minutes per week, weeks starting Monday, ${formatRange(chart.start_date, chart.end_date)}`);
  const { weeks } = chart;
  if (weeks.every((week) => total(week.zone_minutes) === 0)) {
    el("p", root, "No heart-rate zone time in this range.", "message");
    return;
  }
  legend(root, ZONES.map((zone) => ({ label: `Zone ${String(zone)}`, mark: `zone-${String(zone)}` })));
  const plot = el("div", root, "", "plot");
  const view = panel(
    plot,
    "Minutes per heart-rate zone per week",
    { width, height: 220 },
    niceDomain(weeks.map((week) => total(week.zone_minutes)), { includeZero: true }),
    weeks.map((week) => week.week_start),
  );
  weeks.forEach((week, index) => {
    const parts = week.zone_minutes.map((minutes, zone) => ({ minutes, zone: zone + 1 })).filter((part) => part.minutes > 0);
    let floor = 0;
    parts.forEach((part, position) => {
      const gap = position === 0 ? 0 : SEGMENT_GAP_PX;
      if (view.y(floor) - view.y(floor + part.minutes) > gap) {
        const roundEnd = position === parts.length - 1;
        const d = column(view, index, floor, floor + part.minutes, { roundEnd, gap });
        svg("path", { d, class: `zone-${String(part.zone)}` }, view.svg);
      }
      floor += part.minutes;
    });
  });
  hover(plot, [view], weeks, (week) => ({
    title: `Week of ${formatDate(week.week_start)}${partialNote(week)}`,
    rows: [
      ...[...ZONES].reverse().map((zone) => ({
        mark: `zone-${String(zone)}`,
        label: `Zone ${String(zone)}`,
        value: `${formatNumber(week.zone_minutes[zone - 1] ?? 0)} min`,
      })),
      { mark: "", label: "Total", value: `${formatNumber(total(week.zone_minutes))} min` },
    ],
  }));
  dataTable(
    root,
    ["Week of", ...ZONES.map((zone) => `Z${String(zone)}`), "Total (min)"],
    weeks.map((week) => [
      `${formatDate(week.week_start)}${partialNote(week)}`,
      ...week.zone_minutes.map((minutes) => formatNumber(minutes)),
      formatNumber(total(week.zone_minutes)),
    ]),
  );
}

export function render(root: HTMLElement, chart: ChartData, width: number): void {
  root.replaceChildren();
  switch (chart.chart) {
    case "hrv":
      renderHrv(root, chart, width);
      break;
    case "training_load":
      renderLoad(root, chart, width);
      break;
    case "hr_zones":
      renderZones(root, chart, width);
      break;
  }
}

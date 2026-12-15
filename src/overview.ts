import type { McpServer } from "@modelcontextprotocol/server";
import type { GarminData } from "./data.js";
import { addDays, localToday } from "./dates.js";
import type { DailySleep, DailySummary, HrvSummary, SummarizedActivity } from "./garmin/schemas.js";
import { raceGoalView, type GoalStore, type RaceGoal } from "./goals.js";
import { readinessReport, trainingLoadReport } from "./insights.js";
import { json, READ_ONLY } from "./tools.js";
import { mapPresent } from "./units.js";
import { activityListItem, dailySummaryBriefView, hrvDays, hrvFetchRange, sleepBriefView } from "./views.js";

type TrainingLoadReport = Awaited<ReturnType<typeof trainingLoadReport>>;
type ReadinessReport = Awaited<ReturnType<typeof readinessReport>>;

type TodayData = {
  today: string;
  watchDataThrough: string | null;
  night: DailySleep | undefined;
  hrv: HrvSummary[];
  summary: DailySummary | undefined;
  readiness: ReadinessReport;
  load: TrainingLoadReport;
  activities: SummarizedActivity[];
  goals: RaceGoal[];
};

function upcomingRaceGoals(goals: RaceGoal[], today: string) {
  return goals.map((goal) => raceGoalView(goal, today)).filter((goal) => goal.days_to_go >= 0);
}

function uniqueNotes(...notes: string[][]): string[] {
  return [...new Set(notes.flat())];
}

function lastNightHrv(nights: HrvSummary[], today: string) {
  if (!nights.some((night) => night.calendarDate === today)) return null;
  const [night] = hrvDays(nights, { start: today, end: today });
  return mapPresent(night, ({ last_night_avg_ms, rolling_7_night_mean_ms, status, garmin_baseline }) => ({
    last_night_avg_ms,
    rolling_7_night_mean_ms,
    status,
    garmin_baseline,
  }));
}

function readinessToday({ verdict, flags, illness_watch, sleep }: ReadinessReport) {
  return { verdict, flags, illness_watch, sleep_debt_7d_min: sleep.debt_7d_min };
}

function loadToday({
  fitness_ctl,
  fatigue_atl,
  form_tsb,
  ramp_7d,
  acute_chronic_ratio,
  load_spike,
  load_7d,
}: TrainingLoadReport) {
  return { fitness_ctl, fatigue_atl, form_tsb, ramp_7d, acute_chronic_ratio, load_spike, load_7d };
}

function todayAnswer({ today, watchDataThrough, night, hrv, summary, readiness, load, activities, goals }: TodayData) {
  return {
    date: today,
    watch_data_through: watchDataThrough,
    sleep: mapPresent(night, sleepBriefView),
    hrv: lastNightHrv(hrv, today),
    day: mapPresent(summary, dailySummaryBriefView),
    readiness: readinessToday(readiness),
    load: loadToday(load),
    recent_activities: activities.map(activityListItem),
    next_race: upcomingRaceGoals(goals, today)[0] ?? null,
    notes: uniqueNotes(readiness.notes, load.notes),
  };
}

async function fetchToday(data: GarminData, goals: GoalStore, today: string): Promise<TodayData> {
  const readiness = await readinessReport(data, today);
  const load = await trainingLoadReport(data, today);
  const todayOnly = { start: today, end: today };
  const [watchDataThrough, [night], hrv, [summary], activities] = await Promise.all([
    data.watchDataThrough(),
    data.daily("sleep", todayOnly),
    data.daily("hrv", hrvFetchRange(todayOnly)),
    data.daily("daily_summary", todayOnly),
    data.activities({ start: addDays(today, -1), end: today }),
  ]);
  return { today, watchDataThrough, night, hrv, summary, readiness, load, activities, goals: goals.all() };
}

export function registerOverviewTools(server: McpServer, data: GarminData, goals: GoalStore): void {
  server.registerTool(
    "get_today",
    {
      title: "Get today",
      description:
        'Call this first when the user asks how they are today or whether to train hard today. Returns last night\'s sleep and HRV (with its 7-night mean and Garmin baseline), today\'s daily summary, the readiness verdict with its flags, illness watch and 7-day sleep debt, training load (fitness, fatigue, form, ramp, acute:chronic ratio), activities from yesterday and today, and the next race goal; a part is null until the watch has synced it. For more: get_readiness for baselines, get_sleep with detail "full" for sleep factors, get_activity for one session.',
      annotations: READ_ONLY,
    },
    async () => json(todayAnswer(await fetchToday(data, goals, localToday()))),
  );
}

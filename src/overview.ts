import type { McpServer } from "@modelcontextprotocol/server";
import { present, sum } from "./analytics/stats.js";
import type { GarminData } from "./data.js";
import { addDays, localToday, TIME_ZONE, type DateRange } from "./dates.js";
import type {
  DailySleep,
  DailySummary,
  HeartRateZones,
  HrvSummary,
  MaxMet,
  SummarizedActivity,
} from "./garmin/schemas.js";
import { raceGoalView, type GoalStore, type RaceGoal } from "./goals.js";
import { readinessReport, restingHrAverage, runningReport, trainingLoadReport } from "./insights.js";
import { outcomesBetween, planOutcomeView, type PlanOutcome, type PlanStore } from "./plans.js";
import { keyExpiryWarnings, readKeyExpiry, type KeyExpiry } from "./status.js";
import { json, READ_ONLY } from "./tools.js";
import { mapPresent, round } from "./units.js";
import {
  activityListItem,
  dailySummaryBriefView,
  fitnessAgeView,
  hrvDays,
  hrvFetchRange,
  hrZonesView,
  sleepBriefView,
  vo2maxView,
} from "./views.js";

type TrainingLoadReport = Awaited<ReturnType<typeof trainingLoadReport>>;
type ReadinessReport = Awaited<ReturnType<typeof readinessReport>>;
type RunningReport = Awaited<ReturnType<typeof runningReport>>;

type TodayData = {
  today: string;
  watchDataThrough: string | null;
  night: DailySleep | undefined;
  hrv: HrvSummary[];
  summary: DailySummary | undefined;
  readiness: ReadinessReport;
  load: TrainingLoadReport;
  activities: SummarizedActivity[];
  plans: PlanOutcome[];
  goals: RaceGoal[];
  keyExpiry: KeyExpiry;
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

export function todayAnswer({ today, watchDataThrough, night, hrv, summary, readiness, load, activities, plans, goals, keyExpiry }: TodayData) {
  return {
    date: today,
    watch_data_through: watchDataThrough,
    sleep: mapPresent(night, sleepBriefView),
    hrv: lastNightHrv(hrv, today),
    day: mapPresent(summary, dailySummaryBriefView),
    readiness: readinessToday(readiness),
    load: loadToday(load),
    recent_activities: activities.map(activityListItem),
    planned_today: plans.map(planOutcomeView),
    next_race: upcomingRaceGoals(goals, today)[0] ?? null,
    notes: uniqueNotes(
      keyExpiry.state === "recorded" ? keyExpiryWarnings(keyExpiry.date, today) : [],
      readiness.notes,
      load.notes,
    ),
  };
}

export async function fetchToday(data: GarminData, goals: GoalStore, planStore: PlanStore, today: string, planned: DateRange): Promise<TodayData> {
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
  const plans = await outcomesBetween(data, planStore, planned, today);
  return { today, watchDataThrough, night, hrv, summary, readiness, load, activities, plans, goals: goals.all(), keyExpiry: readKeyExpiry() };
}

const VO2MAX_DAYS = 90;
const FITNESS_AGE_FAILED = "Garmin did not give the fitness age just now; everything else is complete. Ask again later.";
const SPORT_MIX_DAYS = 28;

type AthleteData = {
  today: string;
  load: TrainingLoadReport;
  zones: HeartRateZones[];
  restingHr: number | null;
  fitness: Awaited<ReturnType<typeof fetchFitness>>;
  running: RunningReport;
  activities: SummarizedActivity[];
  goals: RaceGoal[];
};

function sportMix(activities: SummarizedActivity[]) {
  const items = activities.map(activityListItem);
  const totalLoad = sum(present(items.map((item) => item.training_load)));
  const byType = Map.groupBy(items, (item) => item.type);
  return [...byType]
    .map(([type, sessions]) => {
      const load = sum(present(sessions.map((session) => session.training_load)));
      const distances = present(sessions.map((session) => session.distance_km));
      return {
        type,
        sessions: sessions.length,
        hours: round(sum(present(sessions.map((session) => session.duration_s))) / 3600, 1),
        distance_km: distances.length === 0 ? null : round(sum(distances), 1),
        load: round(load, 1),
        load_pct: totalLoad === 0 ? null : round((load / totalLoad) * 100),
      };
    })
    .sort((a, b) => b.load - a.load);
}

function trainingLoadContext({
  fitness_ctl,
  fatigue_atl,
  form_tsb,
  ramp_7d,
  load_7d,
  load_28d,
  intensity_28d,
}: TrainingLoadReport) {
  return { fitness_ctl, fatigue_atl, form_tsb, ramp_7d, load_7d, load_28d, intensity_28d };
}

function runningContext({ vdot, fitness, predictions, training_paces, best_efforts }: RunningReport) {
  return {
    vdot,
    vdot_source: fitness.used_for_predictions,
    predictions: predictions.map(({ distance, time, pace }) => ({ distance, time, pace })),
    training_paces,
    best_efforts: best_efforts.map(({ distance, time, date }) => ({ distance, time, date })),
  };
}

function latestVo2max(records: MaxMet[]) {
  const days = records.map(vo2maxView);
  const running = days.findLast((day) => day.running_or_generic !== null);
  const cycling = days.findLast((day) => day.cycling !== null);
  if (running === undefined && cycling === undefined) return null;
  return {
    running_or_generic: running?.running_or_generic ?? null,
    running_or_generic_date: running?.date ?? null,
    cycling: cycling?.cycling ?? null,
    cycling_date: cycling?.date ?? null,
  };
}

function athleteContextAnswer({ today, load, zones, restingHr, fitness, running, activities, goals }: AthleteData) {
  return {
    as_of: today,
    time_zone: TIME_ZONE,
    data_since: { history_start: load.history_start, history_days: load.history_days },
    heart_rate: {
      hr_zones: zones.map(hrZonesView),
      resting_hr_30d_avg: mapPresent(restingHr, (average) => round(average, 1)),
    },
    ...fitnessAnswer(fitness),
    training_load: trainingLoadContext(load),
    running: runningContext(running),
    sport_mix_28d: sportMix(activities),
    race_goals: upcomingRaceGoals(goals, today),
    notes: uniqueNotes(fitness.fitnessAge === null ? [FITNESS_AGE_FAILED] : [], load.notes, running.notes),
  };
}

export async function fetchFitness(data: GarminData, today: string) {
  const [vo2max, fitnessAge] = await Promise.all([
    data.daily("vo2max", { start: addDays(today, -(VO2MAX_DAYS - 1)), end: today }),
    data.fitnessAgeToday().catch(() => null),
  ]);
  return { vo2max, fitnessAge };
}

export function fitnessAnswer({ vo2max, fitnessAge }: Awaited<ReturnType<typeof fetchFitness>>) {
  return { vo2max: latestVo2max(vo2max), fitness_age: mapPresent(fitnessAge, fitnessAgeView) };
}

async function fetchAthleteContext(data: GarminData, goals: GoalStore, today: string): Promise<AthleteData> {
  const load = await trainingLoadReport(data, today);
  const [zones, restingHr, fitness, running, activities] = await Promise.all([
    data.heartRateZones(),
    restingHrAverage(data, today),
    fetchFitness(data, today),
    runningReport(data, goals, today),
    data.activities({ start: addDays(today, -(SPORT_MIX_DAYS - 1)), end: today }),
  ]);
  return { today, load, zones, restingHr, fitness, running, activities, goals: goals.all() };
}

export function registerOverviewTools(server: McpServer, data: GarminData, goals: GoalStore, plans: PlanStore): void {
  server.registerTool(
    "get_today",
    {
      title: "Get today",
      description:
        "Call first when the user asks how they are today or whether to train hard today. Returns watch_data_through; last night's sleep and HRV (7-night mean, Garmin baseline); today's daily summary; the readiness verdict with flags, illness watch and 7-day sleep debt; training load (fitness, fatigue, form, ramp, acute:chronic ratio, load spike, 7-day load); yesterday's and today's activities; planned_today, the workouts planned for today and whether they are done; the next race goal; notes, including a warning from 30 days before the Garmin key expires. A part is null until the watch has synced it. For more on one part: get_readiness, get_sleep, get_activity.",
      annotations: READ_ONLY,
    },
    async () => {
      const today = localToday();
      return json(todayAnswer(await fetchToday(data, goals, plans, today, { start: today, end: today })));
    },
  );

  server.registerTool(
    "get_athlete_context",
    {
      title: "Get athlete context",
      description:
        "Call once at the start of a training conversation, before planning or judging sessions. Returns history start; heart-rate zones per sport with the measured 30-day mean resting HR (Garmin's configured one is often out of date); the latest running and cycling VO2 max, each with its date; Garmin's fitness age with the previous one, the achievable one when Garmin gives it, and what it is based on; fitness, fatigue, form, ramp, 7- and 28-day load and 28-day intensity split; running VDOT and its source, race predictions, training paces and best efforts; the last 28 days per sport (sessions, hours, distance, load share); upcoming race goals; notes. For more: get_running_performance, get_training_load.",
      annotations: READ_ONLY,
    },
    async () => json(athleteContextAnswer(await fetchAthleteContext(data, goals, localToday()))),
  );
}

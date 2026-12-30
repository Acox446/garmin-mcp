import { createMcpExpressApp } from "@modelcontextprotocol/express";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { activityReport } from "./activity-report.js";
import { effortMinutes, middleOfUsualNight, TIMING_NIGHTS } from "./analytics/patterns.js";
import { readinessTrends, TREND_LEAD_IN_DAYS } from "./analytics/readiness.js";
import { present, quantile, sum } from "./analytics/stats.js";
import { uploadedThrough, type GarminData } from "./data.js";
import { addDays, eachDate, localDateTime, localMidnight, localToday, mondayOf, within, type DateRange } from "./dates.js";
import { GarminTemporarilyUnavailable, MissingActivity } from "./garmin/client.js";
import type { GoalStore } from "./goals.js";
import { dailyLoadReport, patternsReport, readinessSummary, runningReport, trainingLoadSummary } from "./insights.js";
import { fetchFitness, fetchToday, fitnessAnswer, todayAnswer } from "./overview.js";
import type { PlanStore } from "./plans.js";
import { mapPresent } from "./units.js";
import { activityListItem, dailySummaryBriefView, dailySummaryView, sleepBriefView } from "./views.js";

const WEEK_DAYS = 7;
const PREVIOUS_WEEKS = 4;
const PLANNED_DAYS_AHEAD = 13;

const historyQuery = z.object({ days: z.coerce.number().int().min(WEEK_DAYS).max(92) });
const activityPath = z.object({ id: z.coerce.number().int().positive() });

type Day = { date: string; endsAt: number };

async function currentDay(data: GarminData): Promise<Day> {
  const today = localToday();
  const yesterday = addDays(today, -1);
  const nights = await data.daily("sleep", { start: addDays(today, -TIMING_NIGHTS), end: today });
  const middle = Math.max(0, middleOfUsualNight(nights) ?? 0);
  const endOf = (date: string) => localMidnight(addDays(date, 1)) + middle * 60_000;
  const slept = nights.some((night) => night.calendarDate === today);
  const date = !slept && Date.now() < endOf(yesterday) ? yesterday : today;
  return { date, endsAt: endOf(date) };
}

async function watchSince(data: GarminData, date: string) {
  const summaries = await data.daily("daily_summary", { start: date, end: localToday() });
  const views = summaries.map(dailySummaryBriefView);
  return {
    through: summaries.map(uploadedThrough).findLast((time) => time !== null) ?? null,
    bodyBattery: {
      body_battery_min: quantile(present(views.map((view) => view.body_battery_min)), 0),
      body_battery_max: quantile(present(views.map((view) => view.body_battery_max)), 1),
      body_battery_latest: present(views.map((view) => view.body_battery_latest)).at(-1) ?? null,
    },
  };
}

async function previousWeekLoads(data: GarminData, lastDay: string): Promise<number[]> {
  const end = addDays(lastDay, -WEEK_DAYS);
  const { days } = await dailyLoadReport(data, { start: addDays(end, 1 - PREVIOUS_WEEKS * WEEK_DAYS), end });
  const newestFirst = days.map((day) => day.load).reverse();
  return Array.from({ length: Math.floor(newestFirst.length / WEEK_DAYS) }, (_, week) =>
    Math.round(sum(newestFirst.slice(week * WEEK_DAYS, (week + 1) * WEEK_DAYS))),
  );
}

async function today(data: GarminData, goals: GoalStore, plans: PlanStore) {
  const { date, endsAt } = await currentDay(data);
  const facts = await fetchToday(data, goals, plans, date, { start: mondayOf(date), end: addDays(date, PLANNED_DAYS_AHEAD) });
  const lastDay = facts.load.last_14_days.at(-1)?.date;
  const { recent_activities, planned_today: planned, day, ...answer } = todayAnswer(facts);
  const watch = await watchSince(data, date);
  const activities = await data.activities({ start: addDays(date, 1 - WEEK_DAYS), end: date });
  return {
    ...answer,
    day_ends_at: localDateTime(endsAt),
    watch_data_through: watch.through,
    day: mapPresent(day, (summary) => ({ ...summary, ...watch.bodyBattery })),
    last_7_days_activities: activities.map(activityListItem),
    planned,
    readiness: readinessSummary(facts.readiness),
    load: {
      ...trainingLoadSummary(facts.load),
      previous_weeks_load: lastDay === undefined ? [] : await previousWeekLoads(data, lastDay),
    },
  };
}

async function history(data: GarminData, range: DateRange) {
  const withLeadIn = { start: addDays(range.start, -TREND_LEAD_IN_DAYS), end: range.end };
  const [sleep, hrv, days, activities] = await Promise.all([
    data.daily("sleep", withLeadIn),
    data.daily("hrv", withLeadIn),
    data.daily("daily_summary", withLeadIn),
    data.activities(range),
  ]);
  return {
    range,
    trends: readinessTrends({ hrv, sleep, days }, eachDate(range)),
    body_battery: days
      .filter((day) => within(range, day.calendarDate))
      .map(dailySummaryView)
      .map(({ date, body_battery_min, body_battery_max, body_battery_charged, body_battery_drained }) => ({
        date,
        body_battery_min,
        body_battery_max,
        body_battery_charged,
        body_battery_drained,
      })),
    sleep: sleep.filter((night) => within(range, night.calendarDate)).map(sleepBriefView),
    activities: activities.map((activity) => ({
      ...activityListItem(activity),
      ...effortMinutes([activity]),
      body_battery_cost: mapPresent(activity.differenceBodyBattery, (change) => -change),
    })),
  };
}

async function patterns(data: GarminData, goals: GoalStore) {
  const { date } = await currentDay(data);
  const report = await patternsReport(data, date);
  const [{ method, ...running_performance }, fitness] = await Promise.all([runningReport(data, goals, date), fetchFitness(data, date)]);
  return { ...report, running_performance, fitness: fitnessAnswer(fitness) };
}

async function answer(req: Request, res: Response, read: () => Promise<unknown>): Promise<void> {
  try {
    res.json(await read());
  } catch (error) {
    if (error instanceof MissingActivity) {
      res.status(404).json({ error: "Garmin no longer has this activity." });
      return;
    }
    console.error(`${new Date().toISOString()} ${req.method} ${req.path} failed:`, error);
    const temporary = error instanceof GarminTemporarilyUnavailable;
    res.status(temporary ? 503 : 500).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

function refuse(res: Response, error: z.ZodError): void {
  res.status(400).json({ error: z.prettifyError(error) });
}

export function createPrivateApi(data: GarminData, goals: GoalStore, plans: PlanStore): Express {
  const app = createMcpExpressApp({ host: "127.0.0.1" });
  app.get("/today", (req, res) => answer(req, res, () => today(data, goals, plans)));
  app.get("/patterns", (req, res) => answer(req, res, () => patterns(data, goals)));
  app.get("/activities/:id", (req, res) => {
    const path = activityPath.safeParse(req.params);
    if (!path.success) {
      refuse(res, path.error);
      return;
    }
    return answer(req, res, async () => activityReport(data, plans, path.data.id, (await currentDay(data)).date));
  });
  app.get("/history", (req, res) => {
    const query = historyQuery.safeParse(req.query);
    if (!query.success) {
      refuse(res, query.error);
      return;
    }
    const { days } = query.data;
    return answer(req, res, async () => {
      const { date } = await currentDay(data);
      return history(data, { start: addDays(date, 1 - days), end: date });
    });
  });
  app.post("/refresh", (req, res) =>
    answer(req, res, () => {
      const today = localToday();
      return data.refresh({ start: addDays(today, -1), end: today });
    }),
  );
  return app;
}

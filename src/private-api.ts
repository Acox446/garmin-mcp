import { createMcpExpressApp } from "@modelcontextprotocol/express";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { effortMinutes } from "./analytics/patterns.js";
import { readinessTrends, TREND_LEAD_IN_DAYS } from "./analytics/readiness.js";
import { sum } from "./analytics/stats.js";
import type { GarminData } from "./data.js";
import { addDays, eachDate, localToday, within, type DateRange } from "./dates.js";
import { GarminTemporarilyUnavailable } from "./garmin/client.js";
import type { GoalStore } from "./goals.js";
import { dailyLoadReport, patternsReport, readinessSummary, runningReport, trainingLoadSummary } from "./insights.js";
import { fetchToday, todayAnswer } from "./overview.js";
import { mapPresent } from "./units.js";
import { activityListItem, sleepBriefView } from "./views.js";

const WEEK_DAYS = 7;
const PREVIOUS_WEEKS = 4;

const historyQuery = z.object({ days: z.coerce.number().int().min(WEEK_DAYS).max(92) });

async function previousWeekLoads(data: GarminData, lastDay: string): Promise<number[]> {
  const end = addDays(lastDay, -WEEK_DAYS);
  const { days } = await dailyLoadReport(data, { start: addDays(end, 1 - PREVIOUS_WEEKS * WEEK_DAYS), end });
  const newestFirst = days.map((day) => day.load).reverse();
  return Array.from({ length: Math.floor(newestFirst.length / WEEK_DAYS) }, (_, week) =>
    Math.round(sum(newestFirst.slice(week * WEEK_DAYS, (week + 1) * WEEK_DAYS))),
  );
}

async function today(data: GarminData, goals: GoalStore) {
  const date = localToday();
  const facts = await fetchToday(data, goals, date);
  const lastDay = facts.load.last_14_days.at(-1)?.date;
  const { recent_activities, ...answer } = todayAnswer(facts);
  const activities = await data.activities({ start: addDays(date, 1 - WEEK_DAYS), end: date });
  return {
    ...answer,
    last_7_days_activities: activities.map(activityListItem),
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
    sleep: sleep.filter((night) => within(range, night.calendarDate)).map(sleepBriefView),
    activities: activities.map((activity) => ({
      ...activityListItem(activity),
      ...effortMinutes([activity]),
      body_battery_cost: mapPresent(activity.differenceBodyBattery, (change) => -change),
    })),
  };
}

async function patterns(data: GarminData, goals: GoalStore) {
  const date = localToday();
  const report = await patternsReport(data, date);
  const { method, ...running_performance } = await runningReport(data, goals, date);
  return { ...report, running_performance };
}

async function answer(req: Request, res: Response, read: () => Promise<unknown>): Promise<void> {
  try {
    res.json(await read());
  } catch (error) {
    console.error(`${new Date().toISOString()} ${req.method} ${req.path} failed:`, error);
    const temporary = error instanceof GarminTemporarilyUnavailable;
    res.status(temporary ? 503 : 500).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

export function createPrivateApi(data: GarminData, goals: GoalStore): Express {
  const app = createMcpExpressApp({ host: "127.0.0.1" });
  app.get("/today", (req, res) => answer(req, res, () => today(data, goals)));
  app.get("/patterns", (req, res) => answer(req, res, () => patterns(data, goals)));
  app.get("/history", (req, res) => {
    const query = historyQuery.safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ error: z.prettifyError(query.error) });
      return;
    }
    const end = localToday();
    return answer(req, res, () => history(data, { start: addDays(end, 1 - query.data.days), end }));
  });
  return app;
}

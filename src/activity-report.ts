import type { GarminData } from "./data.js";
import { followedWorkoutReport } from "./insights.js";
import { planOfActivity, type PlanStore } from "./plans.js";
import { activityView } from "./views.js";

export async function activityReport(data: GarminData, plans: PlanStore, id: number, today: string) {
  const { summary, detail } = await data.activity(id);
  return {
    ...activityView(summary, detail),
    followed_workout: await followedWorkoutReport(data, detail),
    plan: await planOfActivity(data, plans, summary, today),
  };
}

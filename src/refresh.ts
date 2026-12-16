import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { GarminData } from "./data.js";
import { localToday, TIME_ZONE } from "./dates.js";
import { isoDate, json, READ_ONLY, toRange } from "./tools.js";

const refreshInput = z.object({
  start_date: isoDate.describe(`First day to read again, inclusive, YYYY-MM-DD in ${TIME_ZONE}`),
  end_date: isoDate
    .refine((date) => date <= localToday(), `end_date cannot be after today (${TIME_ZONE}); only days that have happened can be read again`)
    .describe(`Last day to read again, inclusive, YYYY-MM-DD in ${TIME_ZONE}, not after today`),
});

export function registerRefreshTools(server: McpServer, data: GarminData): void {
  server.registerTool(
    "refresh_data",
    {
      title: "Read past days again from Garmin",
      description:
        "Call when a day more than a week old still shows what it did before the user edited or deleted an activity in Garmin Connect, or before the watch uploaded that day late. Days from the last week are read fresh on every call and never need this. Reads the given days again from Garmin and replaces what this server holds for them: activities, sleep, HRV, daily summaries and VO2 max; activity details are read again when next asked for, and an activity file that could not be read is tried again. Returns how many records Garmin now has for those days per data type. At most 92 days per call.",
      inputSchema: refreshInput,
      annotations: READ_ONLY,
    },
    async (args) => {
      const range = toRange(args);
      return json({ range, records: await data.refresh(range) });
    },
  );
}

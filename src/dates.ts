import { timeZone } from "./config.js";

export const TIME_ZONE = timeZone();
const GARMIN_MAX_RANGE_DAYS = 28;

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type DateRange = { start: string; end: string };

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function toEpochDay(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / DAY_MS;
}

function fromEpochDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return fromEpochDay(toEpochDay(date) + days);
}

export function dayCount({ start, end }: DateRange): number {
  return toEpochDay(end) - toEpochDay(start) + 1;
}

export function within({ start, end }: DateRange, date: string): boolean {
  return date >= start && date <= end;
}

export function eachDate({ start, end }: DateRange): string[] {
  const dates: string[] = [];
  for (let day = toEpochDay(start); day <= toEpochDay(end); day++) dates.push(fromEpochDay(day));
  return dates;
}

export function mondayOf(date: string): string {
  return addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
}

export function splitDateRange({ start, end }: DateRange): DateRange[] {
  if (start > end) throw new RangeError(`Start date ${start} is after end date ${end}`);
  const chunks: DateRange[] = [];
  for (let chunkStart = start; chunkStart <= end; chunkStart = addDays(chunkStart, GARMIN_MAX_RANGE_DAYS)) {
    const chunkEnd = addDays(chunkStart, GARMIN_MAX_RANGE_DAYS - 1);
    chunks.push({ start: chunkStart, end: chunkEnd < end ? chunkEnd : end });
  }
  return chunks;
}

const localParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "longOffset",
});

type LocalParts = Record<"year" | "month" | "day" | "hour" | "minute" | "second" | "offset", string>;

function partsAt(epochMs: number): LocalParts {
  const byType = new Map(localParts.formatToParts(epochMs).map((part) => [part.type, part.value]));
  const get = (type: Intl.DateTimeFormatPartTypes): string => byType.get(type) ?? "";
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
    offset: get("timeZoneName").replace("GMT", ""),
  };
}

export function localDate(epochMs: number): string {
  const { year, month, day } = partsAt(epochMs);
  return `${year}-${month}-${day}`;
}

export function localDateTime(epochMs: number): string {
  const { year, month, day, hour, minute, second, offset } = partsAt(epochMs);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${offset}`;
}

export function localMinutesOfDay(epochMs: number): number {
  const { hour, minute } = partsAt(epochMs);
  return Number(hour) * 60 + Number(minute);
}

export function localMidnight(date: string): number {
  const { offset } = partsAt(Date.parse(`${date}T00:00:00Z`));
  return Date.parse(`${date}T00:00:00${offset}`);
}

export function localToday(now = Date.now()): string {
  return localDate(now);
}

export function parseGarminGmt(value: string): number {
  return Date.parse(`${value.replace(" ", "T")}Z`);
}

export function localDateOfGarminGmt(value: string): string {
  return localDate(parseGarminGmt(value));
}

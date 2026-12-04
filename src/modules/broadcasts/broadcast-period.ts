import { errors } from "../../lib/errors.js";

export type BroadcastPeriodType = "month" | "week";

const WEEK_RE = /^(\d{4})-W(\d{2})$/;

/** ISO week key → Monday 00:00 UTC of that week. */
export function mondayOfIsoWeek(weekKey: string): Date {
  const match = WEEK_RE.exec(weekKey.trim());
  if (!match) {
    throw errors.badRequest("Week must look like YYYY-Www (ISO week)");
  }
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (!year || week < 1 || week > 53) {
    throw errors.badRequest("Invalid ISO week");
  }
  // ISO: week 1 contains the year’s first Thursday.
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7; // Mon=1 … Sun=7
  const week1Monday = new Date(jan4);
  week1Monday.setUTCDate(jan4.getUTCDate() - (jan4Day - 1));
  const monday = new Date(week1Monday);
  monday.setUTCDate(week1Monday.getUTCDate() + (week - 1) * 7);
  return monday;
}

export function formatWeekLabel(weekKey: string): string {
  const monday = mondayOfIsoWeek(weekKey);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const opts: Intl.DateTimeFormatOptions = {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  };
  const from = monday.toLocaleDateString("en-GB", opts);
  const to = sunday.toLocaleDateString("en-GB", opts);
  return `Week ${weekKey.slice(-2)} · ${from} – ${to}`;
}

/** Containing calendar month (YYYY-MM) for performance lookups. */
export function monthFromIsoWeek(weekKey: string): string {
  const monday = mondayOfIsoWeek(weekKey);
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  const y = thursday.getUTCFullYear();
  const m = String(thursday.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function currentIsoWeekKey(date = new Date()): string {
  const target = new Date(
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()),
  );
  const day = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil(
    ((target.getTime() - yearStart.getTime()) / 86400000 + 1) / 7,
  );
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function assertValidWeek(weekKey: string) {
  mondayOfIsoWeek(weekKey);
}

/*
 * Days, weeks and months as they are in Israel (Asia/Jerusalem, with its daylight saving), whatever the server's or the
 * browser's own time zone is. A report of "today" starts at 00:00 Israeli time, never at midnight UTC.
 * Pure functions (no server imports): the screen and the tests use them as well.
 */

export const IL_TZ = "Asia/Jerusalem";

const partsFormat = new Intl.DateTimeFormat("en-CA", { timeZone: IL_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

function parts(d: Date) {
  const o: Record<string, number> = {};
  for (const p of partsFormat.formatToParts(d)) if (p.type !== "literal") o[p.type] = Number(p.value);
  return o as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** Israel's offset from UTC at this instant, in milliseconds (+2h or +3h) */
function offsetMs(d: Date) {
  const p = parts(d);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(d.getTime() / 1000) * 1000;
}

/** "2026-12-01": the Israeli calendar date of an instant */
export function israelDate(d: Date): string {
  const p = parts(d);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** The instant at which this Israeli calendar day begins (00:00 Israeli time). */
export function israelStartOfDay(date: string): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  // the offset on that day: taken at the guess, then once more at the corrected instant (a day that changes the offset)
  let t = guess - offsetMs(new Date(guess));
  t = guess - offsetMs(new Date(t));
  return new Date(t);
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const x = new Date(Date.UTC(y, m - 1, d + n));
  return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, "0")}-${String(x.getUTCDate()).padStart(2, "0")}`;
}

/** 0 = Sunday (the first day of the week in Israel) */
export function weekday(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export const startOfWeek = (date: string) => addDays(date, -weekday(date));
export const startOfMonth = (date: string) => `${date.slice(0, 7)}-01`;

export type RangePreset = "today" | "week" | "month" | "custom";

export interface Range {
  /** inclusive start instant */
  from: Date;
  /** exclusive end instant */
  to: Date;
  /** the first and last Israeli calendar day covered */
  fromDate: string;
  toDate: string;
  days: number;
}

/**
 * The period of a preset, up to NOW ("today" = since 00:00 Israeli time, "week" = since Sunday, "month" = since the 1st), or
 * a custom pair of Israeli dates (both days included).
 */
export function rangeFor(preset: RangePreset, now: Date, custom?: { from: string; to: string }): Range {
  const today = israelDate(now);
  let fromDate = today;
  let toDate = today;
  if (preset === "week") fromDate = startOfWeek(today);
  else if (preset === "month") fromDate = startOfMonth(today);
  else if (preset === "custom" && custom) {
    fromDate = custom.from <= custom.to ? custom.from : custom.to;
    toDate = custom.from <= custom.to ? custom.to : custom.from;
  }
  const from = israelStartOfDay(fromDate);
  const to = israelStartOfDay(addDays(toDate, 1));
  const days = Math.round((israelStartOfDay(addDays(toDate, 1)).getTime() - from.getTime()) / 86_400_000);
  return { from, to, fromDate, toDate, days };
}

/** The period of the same number of calendar days right before this one ("compare with the previous period"). */
export function previousRange(r: Range): Range {
  const days = Math.max(1, Math.round((r.to.getTime() - r.from.getTime()) / 86_400_000));
  const fromDate = addDays(r.fromDate, -days);
  const toDate = addDays(r.fromDate, -1);
  return { from: israelStartOfDay(fromDate), to: r.from, fromDate, toDate, days };
}

/** every Israeli calendar day of the range, as "YYYY-MM-DD" (for the chart's x axis) */
export function daysOf(r: Range): string[] {
  const out: string[] = [];
  for (let d = r.fromDate; d <= r.toDate && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
}

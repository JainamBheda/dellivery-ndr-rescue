import type { Slot } from "../tms/types.ts";
import { SLOTS } from "../tms/types.ts";

export const DAYS_AHEAD = 3;
const DAY = 86_400_000;
const IST = 5.5 * 3_600_000;

/** Latest IST hour at which a same-day slot can still be booked. */
const SAME_DAY_CUTOFF: Record<Slot, number> = { morning: 9, afternoon: 13, evening: 17 };

export type DayRef =
  | { kind: "offset"; days: number }
  | { kind: "weekday"; weekday: number }
  | { kind: "date"; dom: number; month?: number }
  | { kind: "asap" };

export type DayProblem = "sunday" | "too_far" | "past" | "slot_gone";

export function istToday(now: Date): string {
  return new Date(now.getTime() + IST).toISOString().slice(0, 10);
}
export function istHour(now: Date): number {
  return new Date(now.getTime() + IST).getUTCHours();
}
export function addDays(iso: string, n: number): string {
  return new Date(Date.parse(iso) + n * DAY).toISOString().slice(0, 10);
}
export function weekdayOf(iso: string): number {
  return new Date(Date.parse(iso)).getUTCDay();
}
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY);
}

export function resolveDay(ref: DayRef, now: Date): string {
  const today = istToday(now);
  switch (ref.kind) {
    case "offset":
      return addDays(today, ref.days);
    case "asap":
      return firstOpen(now).date;
    case "weekday": {
      const ahead = (ref.weekday - weekdayOf(today) + 7) % 7;
      return addDays(today, ahead);
    }
    case "date": {
      const [y, m, d] = today.split("-").map(Number) as [number, number, number];
      if (ref.month) {
        const same = isoDate(y, ref.month, ref.dom);
        // "2 Jan" said in December means next year.
        return daysBetween(today, same) < -60 ? isoDate(y + 1, ref.month, ref.dom) : same;
      }
      return ref.dom >= d ? isoDate(y, m, ref.dom) : isoDate(m === 12 ? y + 1 : y, (m % 12) + 1, ref.dom);
    }
  }
}
function isoDate(y: number, m: number, d: number): string {
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
}

/** The brief's rule: today to 3 days ahead, never a Sunday, and not a slot that has passed. */
export function checkDay(date: string, slot: Slot | null, now: Date): DayProblem | null {
  const ahead = daysBetween(istToday(now), date);
  if (ahead < 0) return "past";
  if (ahead > DAYS_AHEAD) return "too_far";
  if (weekdayOf(date) === 0) return "sunday";
  if (ahead === 0) {
    const h = istHour(now);
    if (slot ? h >= SAME_DAY_CUTOFF[slot] : h >= SAME_DAY_CUTOFF.evening) return "slot_gone";
  }
  return null;
}

export function openDays(now: Date): string[] {
  const today = istToday(now);
  return Array.from({ length: DAYS_AHEAD + 1 }, (_, i) => addDays(today, i)).filter((d) => !checkDay(d, null, now));
}

/** Soonest bookable date, optionally for one slot and not before a given date. */
export function firstOpen(now: Date, slot?: Slot | null, from?: string): { date: string; slot: Slot } {
  const today = istToday(now);
  for (let i = 0; i <= DAYS_AHEAD; i++) {
    const date = addDays(today, i);
    if (from && date < from) continue;
    for (const s of slot ? [slot] : SLOTS) if (!checkDay(date, s, now)) return { date, slot: s };
  }
  const last = openDays(now).at(-1)!;
  return { date: last, slot: slot ?? "morning" };
}

export function slotForHour(hour: number, half?: "am" | "pm"): Slot | null {
  let h = hour;
  if (half === "pm" && h < 12) h += 12;
  // "5 baje" is five in the evening; nobody asks a courier to come at 5 am.
  if (!half && h >= 1 && h <= 7) h += 12;
  if (h >= 8 && h < 12) return "morning";
  if (h >= 12 && h < 16) return "afternoon";
  if (h >= 16 && h <= 22) return "evening";
  return null;
}

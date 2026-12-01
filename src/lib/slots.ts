// Works out bookable start times. Pure functions with no database, shared by the booking
// page (what to offer) and the booking transaction (whether a chosen time is allowed).
//
// Opening hours are wall-clock times in the business's time zone; everything else is an
// exact instant in epoch milliseconds. The conversion happens once per window, so a day
// when the clocks change simply has a shorter or longer window.

import { Temporal } from "temporal-polyfill";

export const MINUTE = 60_000;

/** Opening hours on one weekday (1 is Monday), in minutes after midnight. */
export type Window = { weekday: number; startMin: number; endMin: number };
/** From start up to, but not including, end. */
export type Interval = { start: number; end: number };

export type SlotRules = {
  timeZone: string;
  hours: Window[];
  /** Existing bookings, each including its service's buffer. */
  busy: Interval[];
  timeOff: Interval[];
  durationMin: number;
  bufferMin: number;
  stepMin: number;
  /** Earliest and latest allowed start. */
  notBefore: number;
  notAfter: number;
};

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    // Named zones only: a fixed offset such as "+05:00" ignores clock changes.
    return /^[A-Za-z]/.test(value);
  } catch {
    return false;
  }
}

export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  try {
    Temporal.PlainDate.from(value, { overflow: "reject" });
    return true;
  } catch {
    return false;
  }
}

export function dateIn(timeZone: string, instant: number): string {
  return Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(timeZone).toPlainDate().toString();
}

export function addDays(date: string, days: number): string {
  return Temporal.PlainDate.from(date).add({ days }).toString();
}

/**
 * The instant of a wall-clock time. A time the clocks skip moves forward by the gap, and a
 * time that happens twice means the first one (Temporal's "compatible" rule).
 */
export function instantOf(date: string, minute: number, timeZone: string): number {
  return Temporal.PlainDate.from(date)
    .add({ days: Math.floor(minute / 1440) })
    .toPlainDateTime({ hour: Math.floor((minute % 1440) / 60), minute: minute % 60 })
    .toZonedDateTime(timeZone, { disambiguation: "compatible" }).epochMilliseconds;
}

/** The whole of one local day as instants: 23, 24 or 25 hours long, or empty if the zone skipped it. */
export function dayInterval(date: string, timeZone: string): Interval {
  const start = Temporal.PlainDate.from(date).toZonedDateTime(timeZone).epochMilliseconds;
  const end = Temporal.PlainDate.from(date).add({ days: 1 }).toZonedDateTime(timeZone).epochMilliseconds;
  return { start, end };
}

const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;

/** Start times on one local date, in order. */
export function slotsForDay(date: string, r: SlotRules): number[] {
  const weekday = Temporal.PlainDate.from(date).dayOfWeek;
  const day = dayInterval(date, r.timeZone);
  const out = new Set<number>();
  for (const w of r.hours) {
    if (w.weekday !== weekday) continue;
    const open = instantOf(date, w.startMin, r.timeZone);
    const close = instantOf(date, w.endMin, r.timeZone);
    for (let start = open; start + r.durationMin * MINUTE <= close; start += r.stepMin * MINUTE) {
      if (start < r.notBefore || start > r.notAfter) continue;
      const service = { start, end: start + r.durationMin * MINUTE };
      const block = { start, end: service.end + r.bufferMin * MINUTE };
      // The buffer must not run into the next booking, but may run into time off or closing.
      if (r.busy.some((b) => overlaps(block, b))) continue;
      if (r.timeOff.some((t) => overlaps(service, t))) continue;
      // A date the zone skipped entirely would otherwise land on the day after it.
      if (start < day.start || start >= day.end) continue;
      out.add(start);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** Start times within a range of instants, whichever local dates it covers. */
export function slotsInRange(range: Interval, r: SlotRules): number[] {
  const out: number[] = [];
  const last = dateIn(r.timeZone, range.end - 1);
  for (let date = dateIn(r.timeZone, range.start); date <= last; date = addDays(date, 1)) {
    for (const s of slotsForDay(date, r)) if (s >= range.start && s < range.end) out.push(s);
  }
  return out;
}

/** Whether a start time is one the engine would offer. */
export function isOffered(start: number, r: SlotRules): boolean {
  return slotsForDay(dateIn(r.timeZone, start), r).includes(start);
}

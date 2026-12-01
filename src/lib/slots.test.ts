import assert from "node:assert/strict";
import { test } from "node:test";
import { dateIn, dayInterval, isDate, isOffered, isTimeZone, MINUTE, slotsForDay, slotsInRange, type SlotRules, type Window } from "./slots";

const everyDay = (startMin: number, endMin: number): Window[] => [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, startMin, endMin }));

const rules = (over: Partial<SlotRules> = {}): SlotRules => ({
  timeZone: "Asia/Karachi",
  hours: everyDay(9 * 60, 17 * 60),
  busy: [],
  timeOff: [],
  durationMin: 60,
  bufferMin: 0,
  stepMin: 30,
  notBefore: -Infinity,
  notAfter: Infinity,
  ...over,
});
const utc = (iso: string) => Date.parse(iso);
const iso = (list: number[]) => list.map((t) => new Date(t).toISOString().slice(0, 16));

/** Wall-clock time using Intl, so the tests don't check Temporal with Temporal. */
const cached = (make: (timeZone: string) => Intl.DateTimeFormat) => {
  const byZone = new Map<string, Intl.DateTimeFormat>();
  return (t: number, timeZone: string) => {
    if (!byZone.has(timeZone)) byZone.set(timeZone, make(timeZone));
    return byZone.get(timeZone)!.format(t);
  };
};
const wallClock = cached((timeZone) => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
const localDate = cached((timeZone) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }));

test("an ordinary day: every start that leaves room to finish before closing", () => {
  const s = slotsForDay("2026-12-07", rules({ hours: everyDay(9 * 60, 11 * 60) }));
  assert.deepEqual(iso(s), ["2026-12-07T04:00", "2026-12-07T04:30", "2026-12-07T05:00"]); // 9:00, 9:30, 10:00 in Lahore
});

test("only the right weekday's hours apply, and split shifts work", () => {
  const hours = [
    { weekday: 1, startMin: 9 * 60, endMin: 10 * 60 },
    { weekday: 1, startMin: 14 * 60, endMin: 15 * 60 },
    { weekday: 2, startMin: 6 * 60, endMin: 23 * 60 },
  ];
  assert.deepEqual(slotsForDay("2026-12-07", rules({ hours })).map((t) => wallClock(t, "Asia/Karachi")), ["09:00", "14:00"]);
  assert.deepEqual(slotsForDay("2026-12-06", rules({ hours })), []);
});

test("bookings, buffers and time off remove exactly the starts they collide with", () => {
  const at = (h: number, m = 0) => utc("2026-12-07T00:00Z") - 5 * 60 * MINUTE + (h * 60 + m) * MINUTE;
  const names = (over: Partial<SlotRules>) =>
    slotsForDay("2026-12-07", rules({ hours: everyDay(9 * 60, 13 * 60), ...over })).map((t) => wallClock(t, "Asia/Karachi"));
  // Booked 10:00-11:00. Touching at 10:00 or 11:00 is fine.
  assert.deepEqual(names({ busy: [{ start: at(10), end: at(11) }] }), ["09:00", "11:00", "11:30", "12:00"]);
  // A 15-minute buffer after a new 9:00 booking would run into the 10:00 one.
  assert.deepEqual(names({ bufferMin: 15, busy: [{ start: at(10), end: at(11) }] }), ["11:00", "11:30", "12:00"]);
  // Off 11:15-11:45.
  assert.deepEqual(names({ timeOff: [{ start: at(11, 15), end: at(11, 45) }] }), ["09:00", "09:30", "10:00", "12:00"]);
  // The buffer may run into time off and past closing, because nobody is being served then.
  assert.deepEqual(names({ bufferMin: 60, timeOff: [{ start: at(10), end: at(11) }] }), ["09:00", "11:00", "11:30", "12:00"]);
});

test("minimum notice and booking horizon are inclusive limits", () => {
  const all = slotsForDay("2026-12-07", rules());
  const s = slotsForDay("2026-12-07", rules({ notBefore: all[2], notAfter: all[5] }));
  assert.deepEqual(s, all.slice(2, 6));
});

test("spring forward: the missing hour is never offered (New York, 8 March 2026)", () => {
  const s = slotsForDay("2026-03-08", rules({ timeZone: "America/New_York", hours: everyDay(60, 5 * 60) }));
  assert.deepEqual(s.map((t) => wallClock(t, "America/New_York")), ["01:00", "01:30", "03:00", "03:30", "04:00"]);
});

test("autumn back: the repeated hour is offered twice (New York, 1 November 2026)", () => {
  const s = slotsForDay("2026-11-01", rules({ timeZone: "America/New_York", hours: everyDay(60, 3 * 60), stepMin: 60 }));
  assert.deepEqual(iso(s), ["2026-11-01T05:00", "2026-11-01T06:00", "2026-11-01T07:00"]);
  assert.deepEqual(s.map((t) => wallClock(t, "America/New_York")), ["01:00", "01:00", "02:00"]);
});

test("hours that open inside the missing hour start when the clocks do", () => {
  const s = slotsForDay("2026-03-29", rules({ timeZone: "Europe/London", hours: everyDay(90, 4 * 60) }));
  assert.equal(wallClock(s[0], "Europe/London"), "02:30");
});

test("clocks that change at midnight (Beirut) and by half an hour (Lord Howe)", () => {
  const beirut = slotsForDay("2026-03-29", rules({ timeZone: "Asia/Beirut", hours: everyDay(0, 3 * 60) }));
  assert.deepEqual(beirut.map((t) => wallClock(t, "Asia/Beirut")), ["01:00", "01:30", "02:00"]);
  const lordHowe = slotsForDay("2026-10-04", rules({ timeZone: "Australia/Lord_Howe", hours: everyDay(60, 4 * 60) }));
  assert.deepEqual(lordHowe.map((t) => wallClock(t, "Australia/Lord_Howe")), ["01:00", "01:30", "02:30", "03:00"]);
});

test("a date the zone skipped has no slots, and doesn't spill onto the next day (Samoa, 2011)", () => {
  assert.deepEqual(slotsForDay("2011-12-30", rules({ timeZone: "Pacific/Apia" })), []);
  assert.ok(slotsForDay("2011-12-31", rules({ timeZone: "Pacific/Apia" })).length > 0);
});

test("open until midnight", () => {
  const s = slotsForDay("2026-12-07", rules({ hours: everyDay(22 * 60, 24 * 60) }));
  assert.deepEqual(s.map((t) => wallClock(t, "Asia/Karachi")), ["22:00", "22:30", "23:00"]);
});

test("a customer's day in another time zone can span two business days", () => {
  // Monday in Los Angeles runs from 1 pm on Monday to 1 pm on Tuesday in Lahore.
  const day = dayInterval("2026-12-07", "America/Los_Angeles");
  const s = slotsInRange(day, rules({ stepMin: 60 }));
  assert.deepEqual(
    s.map((t) => `${localDate(t, "Asia/Karachi").slice(8)} ${wallClock(t, "Asia/Karachi")}`),
    ["07 13:00", "07 14:00", "07 15:00", "07 16:00", "08 09:00", "08 10:00", "08 11:00", "08 12:00"],
  );
  assert.deepEqual([...new Set(s.map((t) => localDate(t, "America/Los_Angeles")))], ["2026-12-07"]);
  const auckland = slotsInRange(dayInterval("2026-12-07", "Pacific/Auckland"), rules({ hours: everyDay(0, 1440) }));
  assert.deepEqual([...new Set(auckland.map((t) => localDate(t, "Asia/Karachi")))], ["2026-12-06", "2026-12-07"]);
});

test("isOffered agrees with the list and rejects anything in between", () => {
  const r = rules();
  const s = slotsForDay("2026-12-07", r);
  assert.ok(s.every((t) => isOffered(t, r)));
  assert.equal(isOffered(s[0] + 1, r), false);
  assert.equal(isOffered(s[0] + 15 * MINUTE, r), false);
  assert.equal(isOffered(s[0] - 30 * MINUTE, r), false);
  assert.equal(isOffered(s.at(-1)! + 30 * MINUTE, r), false);
});

test("dates and time zones are validated", () => {
  for (const ok of ["2026-02-28", "2028-02-29"]) assert.ok(isDate(ok), ok);
  for (const bad of ["2026-02-29", "2026-13-01", "2026-1-1", "", "today"]) assert.ok(!isDate(bad), bad);
  for (const ok of ["Asia/Karachi", "UTC", "America/Argentina/Buenos_Aires"]) assert.ok(isTimeZone(ok), ok);
  for (const bad of ["Mars/Olympus", "", "+05:00", "5"]) assert.ok(!isTimeZone(bad), bad);
});

test("days around clock changes are 23, 24 or 25 hours long", () => {
  const hours = (date: string, tz: string) => {
    const d = dayInterval(date, tz);
    return (d.end - d.start) / 3_600_000;
  };
  assert.equal(hours("2026-03-08", "America/New_York"), 23);
  assert.equal(hours("2026-11-01", "America/New_York"), 25);
  assert.equal(hours("2026-12-07", "Asia/Karachi"), 24);
  assert.equal(hours("2026-10-04", "Australia/Lord_Howe"), 23.5);
});

/*
 * The same rules worked out a completely different way: walk every five minutes of real
 * time, ask Intl what the clock on the wall says, and keep the starts whose whole service
 * falls inside opening hours. Run over random days, zones and bookings, weighted towards
 * clock changes. Skips the starts where the two grids can't line up (see below).
 */
test("agrees with a brute-force model over 1,500 random schedules", () => {
  let seed = 20261201;
  const rnd = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const pick = <T,>(list: T[]) => list[rnd(list.length)];
  const zones = ["America/New_York", "Europe/London", "Asia/Karachi", "Asia/Kathmandu", "America/Sao_Paulo", "Australia/Sydney", "Asia/Tehran", "America/St_Johns"];
  const changeDays = ["2026-03-08", "2026-11-01", "2026-03-29", "2026-10-25", "2026-04-05", "2026-10-04"];
  const minuteOfDay = (t: number, tz: string) => {
    const [h, m] = wallClock(t, tz).split(":").map(Number);
    return h * 60 + m;
  };
  let offered = 0;
  for (let i = 0; i < 1500; i++) {
    const timeZone = pick(zones);
    const date = rnd(3) ? pick(changeDays) : `2026-${String(1 + rnd(12)).padStart(2, "0")}-${String(1 + rnd(28)).padStart(2, "0")}`;
    // Windows start and end on the hour, outside 00:00-04:00 where clocks change, so "open
    // at this instant" means the same thing to both. The clock-change tests above cover the rest.
    const startMin = (4 + rnd(10)) * 60;
    const endMin = startMin + (1 + rnd(Math.floor((1440 - startMin) / 60))) * 60;
    const durationMin = pick([15, 30, 45, 60, 90]);
    const bufferMin = pick([0, 10, 15]);
    const stepMin = pick([5, 10, 15, 30, 60]);
    const base = utc(`${date}T00:00Z`);
    const some = (n: number) =>
      Array.from({ length: rnd(n) }, () => {
        const start = base + (rnd(48 * 12) - 12 * 12) * 5 * MINUTE;
        return { start, end: start + (1 + rnd(24)) * 5 * MINUTE };
      });
    const r = rules({ timeZone, hours: everyDay(startMin, endMin), durationMin, bufferMin, stepMin, busy: some(6), timeOff: some(3) });

    const expected: number[] = [];
    for (let t = base - 14 * 60 * MINUTE; t < base + 38 * 60 * MINUTE; t += 5 * MINUTE) {
      if (localDate(t, timeZone) !== date) continue;
      const m = minuteOfDay(t, timeZone);
      if (m < startMin || m + durationMin > endMin || (m - startMin) % stepMin !== 0) continue;
      const hits = (list: { start: number; end: number }[], end: number) => {
        for (const x of list) for (let u = t; u < end; u += 5 * MINUTE) if (u >= x.start && u < x.end) return true;
        return false;
      };
      if (hits(r.busy, t + (durationMin + bufferMin) * MINUTE) || hits(r.timeOff, t + durationMin * MINUTE)) continue;
      expected.push(t);
    }
    const actual = slotsForDay(date, r);
    assert.deepEqual(iso(actual), iso(expected), `${date} ${timeZone} ${startMin}-${endMin} d${durationMin} b${bufferMin} s${stepMin}`);
    assert.ok(actual.every((t) => dateIn(timeZone, t) === date));
    offered += actual.length;
  }
  assert.ok(offered > 10_000, `only ${offered} slots were compared`);
});

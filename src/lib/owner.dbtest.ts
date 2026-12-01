// What the owner can do from the dashboard, against a real PostgreSQL.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { testBusiness, testDatabase, type TestBusiness, type TestDb } from "./testing";

let t: TestDb;
let m: typeof import("./owner") & typeof import("./bookings");
let w: TestBusiness;
let other: TestBusiness;
const DAY = 24 * 60 * 60 * 1000;

before(async () => {
  t = await testDatabase();
  m = { ...(await import("./owner")), ...(await import("./bookings")) };
});
after(() => t?.close());
beforeEach(async () => {
  w = await testBusiness(t.admin);
  other = await testBusiness(t.admin);
});

const run = (action: unknown, id = w.id) => m.runOwnerAction(id, m.OwnerAction.parse(action));
const invalid = (action: unknown) => assert.equal(m.OwnerAction.safeParse(action).success, false, JSON.stringify(action));
const rows = async (sql: string, ...params: unknown[]) => (await t.admin.query(sql, params)).rows;
const service = (over: object = {}) => ({
  action: "saveService",
  id: null,
  name: "New",
  description: "",
  durationMin: 30,
  bufferMin: 0,
  priceCents: 5000,
  depositCents: 0,
  active: true,
  staffIds: w.staff,
  ...over,
});
const book = async () => {
  const startsAt = (Math.floor(Date.now() / DAY) + 5) * DAY + 10 * 3_600_000;
  const { booking } = await m.createBooking(
    w.id,
    { serviceId: w.service, staffId: w.staff[0], startsAt, customerName: "C", customerEmail: "c@example.com", customerTimeZone: "UTC", notes: "", idempotencyKey: crypto.randomUUID() },
    { gateway: null },
  );
  return booking;
};

test("hours are replaced as a whole, or not at all", async () => {
  const hours = [
    { weekday: 1, startMin: 540, endMin: 720 },
    { weekday: 1, startMin: 780, endMin: 1020 },
  ];
  await run({ action: "setHours", staffId: w.staff[0], hours });
  const read = () => rows('SELECT weekday, start_min AS "startMin", end_min AS "endMin" FROM weekly_hours WHERE staff_id = $1 ORDER BY weekday, start_min', w.staff[0]);
  assert.deepEqual(await read(), hours);
  await assert.rejects(run({ action: "setHours", staffId: w.staff[0], hours: [hours[0], { weekday: 1, startMin: 700, endMin: 800 }] }), /overlap/);
  await assert.rejects(run({ action: "setHours", staffId: w.staff[0], hours: [{ weekday: 1, startMin: 700, endMin: 700 }] }), /end after/);
  assert.deepEqual(await read(), hours);
  await run({ action: "setHours", staffId: w.staff[0], hours: [] });
  assert.deepEqual(await read(), []);
});

test("two saves of the same hours at once leave one of them, not a mixture", async () => {
  const one = [{ weekday: 1, startMin: 0, endMin: 60 }, { weekday: 2, startMin: 0, endMin: 60 }];
  const two = [{ weekday: 3, startMin: 0, endMin: 60 }, { weekday: 4, startMin: 0, endMin: 60 }];
  await Promise.all(Array.from({ length: 8 }, (_, i) => run({ action: "setHours", staffId: w.staff[0], hours: i % 2 ? one : two })));
  const days = (await rows("SELECT weekday FROM weekly_hours WHERE staff_id = $1 ORDER BY weekday", w.staff[0])).map((r) => r.weekday).join();
  assert.ok(["1,2", "3,4"].includes(days), days);
});

test("saving hours waits for anyone else who is changing that person's day", async () => {
  await t.admin.query("BEGIN");
  await t.admin.query("SELECT id FROM staff WHERE id = $1 FOR NO KEY UPDATE", [w.staff[0]]);
  let settled = false;
  const save = run({ action: "setHours", staffId: w.staff[0], hours: [] }).finally(() => (settled = true));
  await new Promise((r) => setTimeout(r, 300));
  const waited = !settled;
  await t.admin.query("COMMIT");
  await save;
  assert.ok(waited, "it didn't wait for the lock");
});

test("a service can be added and changed, with only this business's people", async () => {
  await run(service({ name: "Added", staffIds: [w.staff[0], other.staff[0]] }));
  const [s] = await rows("SELECT * FROM services WHERE business_id = $1 AND name = 'Added'", w.id);
  assert.deepEqual((await rows("SELECT staff_id FROM staff_services WHERE service_id = $1", s.id)).map((r) => r.staff_id), [w.staff[0]]);
  await run(service({ id: s.id, name: "Changed", priceCents: 100, depositCents: 100, staffIds: [w.staff[1]] }));
  const [c] = await rows("SELECT * FROM services WHERE id = $1", s.id);
  assert.deepEqual([c.name, c.price_cents, c.deposit_cents], ["Changed", 100, 100]);
  await assert.rejects(run(service({ priceCents: 100, depositCents: 101 })), /more than the price/);
  await assert.rejects(run(service({ depositCents: 49 })), /at least/);
});

test("the number of services is limited", async () => {
  for (let i = 0; i < 28; i++) await run(service({ name: `S${i}` }));
  await assert.rejects(run(service({ name: "Too many" })), /up to 30/);
});

test("changing a service leaves existing bookings alone", async () => {
  const b = await book();
  await run(service({ id: w.service, name: "Longer", durationMin: 240, priceCents: 1 }));
  const [after] = await rows("SELECT * FROM bookings WHERE id = $1", b.id);
  assert.deepEqual([after.ends_at.getTime(), after.price_cents], [b.endsAt, b.priceCents]);
});

test("nothing can be done to another business by naming its ids", async () => {
  const theirs = async () => JSON.stringify([await rows("SELECT * FROM services WHERE business_id = $1 ORDER BY id", other.id), await rows("SELECT * FROM weekly_hours WHERE business_id = $1 ORDER BY id", other.id), await rows("SELECT * FROM time_off WHERE business_id = $1", other.id), await rows("SELECT * FROM staff_services WHERE business_id = $1 ORDER BY 2, 3", other.id)]);
  await run({ action: "addTimeOff", staffId: other.staff[0], date: "2031-01-06", startMin: 0, endMin: 60 }, other.id);
  const before = await theirs();
  const [off] = await rows("SELECT id FROM time_off WHERE business_id = $1", other.id);
  await run({ action: "removeTimeOff", id: off.id });
  await assert.rejects(run({ action: "setHours", staffId: other.staff[0], hours: [] }), /wasn't found/);
  await assert.rejects(run(service({ id: other.service })), /wasn't found/);
  await assert.rejects(run({ action: "addTimeOff", staffId: other.staff[0], date: "2031-01-07", startMin: 0, endMin: 60 }), /wasn't found/);
  const b = await book();
  await assert.rejects(run({ action: "cancelBooking", bookingId: b.id }, other.id), /wasn't found/);
  assert.equal(await theirs(), before);
});

test("time off is in the business's time zone, and refused when the clocks skip it", async () => {
  await t.admin.query("UPDATE businesses SET time_zone = 'America/New_York' WHERE id = $1", [w.id]);
  await run({ action: "addTimeOff", staffId: w.staff[0], date: "2027-07-01", startMin: 9 * 60, endMin: 24 * 60, reason: "Holiday" });
  const [off] = await rows("SELECT * FROM time_off WHERE business_id = $1", w.id);
  assert.deepEqual([off.starts_at.toISOString(), off.ends_at.toISOString()], ["2027-07-01T13:00:00.000Z", "2027-07-02T04:00:00.000Z"]);
  await assert.rejects(run({ action: "addTimeOff", staffId: w.staff[0], date: "2027-03-14", startMin: 120, endMin: 120 }), /after the start/);
  await run({ action: "removeTimeOff", id: off.id });
  assert.deepEqual(await rows("SELECT 1 FROM time_off WHERE business_id = $1", w.id), []);
});

test("cancelling from the dashboard is recorded as the business's doing", async () => {
  const b = await book();
  await run({ action: "cancelBooking", bookingId: b.id });
  const [after] = await rows("SELECT status, cancelled_by FROM bookings WHERE id = $1", b.id);
  assert.deepEqual(after, { status: "cancelled", cancelled_by: "business" });
});

test("settings and the feed version change only this business", async () => {
  const settings = { action: "saveSettings", name: "Renamed", timeZone: "Europe/London", slotStepMin: 30, minNoticeMin: 120, horizonDays: 10, cancelNoticeHours: 48 };
  await run(settings);
  await run({ action: "rotateFeed" });
  const [mine] = await rows("SELECT * FROM businesses WHERE id = $1", w.id);
  assert.deepEqual([mine.name, mine.time_zone, mine.slot_step_min, mine.feed_version], ["Renamed", "Europe/London", 30, 2]);
  const [theirs] = await rows("SELECT * FROM businesses WHERE id = $1", other.id);
  assert.deepEqual([theirs.name, theirs.feed_version], ["Test business", 1]);
});

test("bad input is refused before it reaches the database", () => {
  const settings = { action: "saveSettings", name: "X", timeZone: "UTC", slotStepMin: 30, minNoticeMin: 0, horizonDays: 10, cancelNoticeHours: 0 };
  assert.ok(m.OwnerAction.safeParse(settings).success);
  for (const bad of [
    { ...settings, timeZone: "Mars/Olympus" },
    { ...settings, slotStepMin: 7 },
    { ...settings, horizonDays: 0 },
    { ...settings, name: "   " },
    { action: "dropEverything" },
    service({ priceCents: 1.5 }),
    service({ durationMin: 4 }),
    service({ staffIds: ["nope"] }),
    { action: "addTimeOff", staffId: w.staff[0], date: "2026-02-30", startMin: 0, endMin: 60 },
    { action: "addTimeOff", staffId: w.staff[0], date: "2026-02-20", startMin: -1, endMin: 60 },
    { action: "setHours", staffId: w.staff[0], hours: [{ weekday: 8, startMin: 0, endMin: 60 }] },
    { action: "cancelBooking", bookingId: "1; DROP TABLE bookings" },
  ])
    invalid(bad);
});

test("the dashboard never includes the payment provider's ids", async () => {
  const b = await book();
  await t.admin.query("UPDATE bookings SET stripe_session_id = 'cs_secret', stripe_payment_id = 'pi_secret' WHERE id = $1", [b.id]);
  const data = JSON.stringify(await m.loadDashboard(w.id, b.startsAt - DAY, b.startsAt + DAY));
  assert.ok(data.includes(b.id));
  assert.ok(!/cs_secret|pi_secret/.test(data));
});

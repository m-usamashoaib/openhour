// Bookings against a real PostgreSQL, with requests genuinely running at the same time.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { MINUTE } from "./slots";
import { fakeGateway, testBusiness, testDatabase, type TestBusiness, type TestDb } from "./testing";
import type { NewBooking } from "./bookings";

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-07T00:00:00Z");
const at = (hours: number) => NOW + hours * HOUR;

let t: TestDb;
let m: typeof import("./bookings") & typeof import("./messages") & { withTenant: typeof import("./db").withTenant };
let w: TestBusiness;

before(async () => {
  t = await testDatabase();
  m = { ...(await import("./bookings")), ...(await import("./messages")), withTenant: (await import("./db")).withTenant };
});
after(() => t?.close());
beforeEach(async () => {
  w = await testBusiness(t.admin);
});

const request = (over: Partial<NewBooking> = {}): NewBooking => ({
  serviceId: w.service,
  staffId: w.staff[0],
  startsAt: at(48),
  customerName: "Casey",
  customerEmail: "casey@example.com",
  customerTimeZone: "Europe/London",
  notes: "",
  idempotencyKey: crypto.randomUUID(),
  ...over,
});
const book = (over: Partial<NewBooking> = {}, opts = {}) => m.createBooking(w.id, request(over), { now: NOW, gateway: null, ...opts });

/** Runs everything at once and sorts the outcomes by booking error. */
async function race<T>(list: (() => Promise<T>)[]) {
  const results = await Promise.allSettled(list.map((f) => f()));
  const ok: T[] = [];
  const codes: string[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") ok.push(r.value);
    else codes.push((r.reason as { code?: string }).code ?? String(r.reason));
  }
  return { ok, codes };
}
const times = <T,>(n: number, f: (i: number) => Promise<T>) => Array.from({ length: n }, (_, i) => () => f(i));
const stored = async (id: string) => (await t.admin.query("SELECT * FROM bookings WHERE id = $1", [id])).rows[0];
const active = async () => (await t.admin.query("SELECT * FROM bookings WHERE business_id = $1 AND status IN ('pending', 'confirmed') ORDER BY starts_at", [w.id])).rows;
const messages = async (id: string) => (await t.admin.query("SELECT kind, send_at FROM messages WHERE booking_id = $1 ORDER BY send_at, kind", [id])).rows.map((r) => r.kind);
const fails = (code: string, p: Promise<unknown>) => assert.rejects(p, (e) => (e as { code?: string }).code === code);

async function assertNoOverlaps() {
  const { rows } = await t.admin.query(
    `SELECT a.id FROM bookings a JOIN bookings b ON a.staff_id = b.staff_id AND a.id < b.id
     WHERE a.status IN ('pending','confirmed') AND b.status IN ('pending','confirmed')
       AND a.starts_at < b.blocked_until AND b.starts_at < a.blocked_until`,
  );
  assert.deepEqual(rows, []);
}

/* ---------------- Double booking ---------------- */

test("40 people booking the same slot at once: exactly one gets it", async () => {
  const { ok, codes } = await race(times(40, () => book()));
  assert.equal(ok.length, 1);
  assert.deepEqual(new Set(codes), new Set(["slot_taken"]));
  assert.equal((await active()).length, 1);
});

test("40 people asking for anyone at that time: one booking per person on staff", async () => {
  const { ok, codes } = await race(times(40, () => book({ staffId: null })));
  assert.equal(ok.length, 2);
  assert.equal(codes.length, 38);
  assert.deepEqual(new Set(ok.map((r) => r.booking.staffId)), new Set(w.staff));
});

test("200 requests for overlapping times never overlap, and never fail in an unexpected way", async () => {
  const { ok, codes } = await race(times(200, (i) => book({ startsAt: at(48) + (i % 24) * 15 * MINUTE, staffId: i % 3 ? w.staff[i % 2] : null })));
  assert.ok(ok.length >= 8, `${ok.length} booked`);
  assert.deepEqual(new Set(codes), new Set(["slot_taken"]));
  await assertNoOverlaps();
});

test("the database itself refuses an overlap, even when the app's checks are skipped", async () => {
  const { booking: b } = await book();
  const insert = (start: number, end: number, blocked: number, status = "confirmed", staff = w.staff[0]) =>
    t.admin.query(
      `INSERT INTO bookings (id, business_id, staff_id, service_id, idempotency_key, status, starts_at, ends_at, blocked_until, hold_expires_at,
         customer_name, customer_email, customer_time_zone, price_cents, deposit_cents)
       VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), $4, $5, $6, $7, $8, 'C', 'c@example.com', 'UTC', 0, 0)`,
      [w.id, staff, w.service, status, new Date(start), new Date(end), new Date(blocked), status === "pending" ? new Date(end) : null],
    );
  const overlap = { code: "23P01", constraint: "bookings_no_overlap" };
  await assert.rejects(insert(b.startsAt + 30 * MINUTE, b.endsAt + HOUR, b.endsAt + HOUR), overlap);
  await assert.rejects(insert(b.startsAt - HOUR, b.startsAt, b.startsAt + 1), overlap, "its buffer runs into the booking");
  await assert.rejects(insert(b.endsAt, b.endsAt + HOUR, b.endsAt + HOUR), overlap, "starts inside the booking's buffer");
  await assert.rejects(insert(b.startsAt, b.endsAt, b.endsAt, "pending"), overlap, "a held slot counts too");
  await insert(b.blockedUntil, b.blockedUntil + HOUR, b.blockedUntil + HOUR); // touching is fine
  await insert(b.startsAt, b.endsAt, b.endsAt, "cancelled"); // so is a cancelled one
  await insert(b.startsAt, b.endsAt, b.endsAt, "confirmed", w.staff[1]); // and someone else
});

test("only times the booking page would offer can be booked", async () => {
  await fails("not_offered", book({ startsAt: at(48) + 7 * MINUTE }));
  await fails("not_offered", book({ startsAt: at(-1) }));
  await fails("not_offered", book({ startsAt: NOW + 61 * DAY }));
  await fails("not_found", book({ serviceId: crypto.randomUUID() }));
  await fails("not_offered", book({ staffId: crypto.randomUUID() }));
  const other = await testBusiness(t.admin);
  await fails("not_found", book({ serviceId: other.service }));
  await fails("not_offered", book({ staffId: other.staff[0] }));
  await t.admin.query("UPDATE services SET active = false WHERE id = $1", [w.service]);
  await fails("not_found", book());
});

test("someone who has left, or doesn't offer the service, can't be booked", async () => {
  await t.admin.query("DELETE FROM staff_services WHERE staff_id = $1 AND service_id = $2", [w.staff[0], w.paid]);
  await fails("not_offered", book({ serviceId: w.paid }));
  assert.equal((await book({ serviceId: w.paid, staffId: null })).booking.staffId, w.staff[1]);
  await t.admin.query("UPDATE staff SET active = false WHERE id = $1", [w.staff[0]]);
  await fails("not_offered", book());
  const offered = await m.availability(w.id, { serviceId: w.service, staffId: w.staff[0], range: { start: at(48), end: at(60) } }, { now: NOW });
  assert.deepEqual(offered, []);
});

test("the minimum notice and the horizon apply to booking, not just to what's shown", async () => {
  await t.admin.query("UPDATE businesses SET min_notice_min = 120, horizon_days = 3 WHERE id = $1", [w.id]);
  await fails("not_offered", book({ startsAt: at(2) - 15 * MINUTE }));
  await book({ startsAt: at(2) });
  await book({ startsAt: at(72) });
  await fails("not_offered", book({ startsAt: at(72) + 15 * MINUTE, staffId: w.staff[1] }));
});

test("a customer keeps the cancellation terms they booked with", async () => {
  const { booking, gateway } = await paidBooking();
  await pay(booking.id, {}, { gateway });
  await t.admin.query("UPDATE businesses SET cancel_notice_hours = 336 WHERE id = $1", [w.id]);
  await m.rescheduleBooking(w.id, booking.id, at(50), { now: NOW });
  const b = await m.cancelBooking(w.id, booking.id, "customer", { now: at(50) - 24 * HOUR, gateway });
  assert.equal(b.paymentStatus, "refunded");
});

test("every time that's offered can be booked, and then it's no longer offered", async () => {
  const range = { start: at(48), end: at(54) };
  const list = () => m.availability(w.id, { serviceId: w.service, staffId: w.staff[0], range }, { now: NOW });
  let guard = 0;
  for (let open = await list(); open.length; open = await list()) {
    const pick = open[Math.floor(open.length / 2)];
    await book({ startsAt: pick });
    assert.ok(!(await list()).includes(pick));
    assert.ok(++guard < 30);
  }
  await assertNoOverlaps();
});

test("booking with anyone shares the day out", async () => {
  const picked = [];
  for (let i = 0; i < 6; i++) picked.push((await book({ staffId: null, startsAt: at(48 + i * 2) })).booking.staffId);
  for (const s of w.staff) assert.equal(picked.filter((p) => p === s).length, 3);
});

test("the booking limit holds", async () => {
  await t.admin.query(
    `INSERT INTO bookings (id, business_id, staff_id, service_id, idempotency_key, status, starts_at, ends_at, blocked_until,
       customer_name, customer_email, customer_time_zone, price_cents, deposit_cents)
     SELECT gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'cancelled', '2026-01-01', '2026-01-02', '2026-01-02', 'C', 'c@example.com', 'UTC', 0, 0
     FROM generate_series(1, $4)`,
    [w.id, w.staff[0], w.service, m.MAX_BOOKINGS],
  );
  await fails("limit", book());
});

/* ---------------- Retries ---------------- */

test("the same request sent 10 times at once makes one booking, and all get it back", async () => {
  const r = request();
  const { ok, codes } = await race(times(10, () => m.createBooking(w.id, r, { now: NOW, gateway: null })));
  assert.deepEqual(codes, []);
  assert.equal(new Set(ok.map((x) => x.booking.id)).size, 1);
  assert.equal(new Set(ok.map((x) => x.token)).size, 1);
  assert.deepEqual(await messages(ok[0].booking.id), ["confirmation", "reminder"]);
});

test("a retry with a deposit returns to the same payment page", async () => {
  const gateway = fakeGateway();
  const r = request({ serviceId: w.paid });
  const first = await m.createBooking(w.id, r, { now: NOW, gateway, baseUrl: "https://x" });
  const again = await m.createBooking(w.id, r, { now: NOW + 90_000, gateway, baseUrl: "https://x" });
  assert.equal(first.checkoutUrl, again.checkoutUrl);
  assert.deepEqual(gateway.calls.checkouts[0], gateway.calls.checkouts[1], "Stripe only treats an identical request as a retry");
});

/* ---------------- Time off ---------------- */

test("time off and bookings can't both win", async () => {
  for (let round = 0; round < 12; round++) {
    const start = at(72 + round * 6);
    const off = () => m.addTimeOff(w.id, { staffId: w.staff[0], startsAt: start, endsAt: start + HOUR, reason: "" }, { now: NOW });
    const { ok } = await race<unknown>([() => book({ startsAt: start }), off]);
    assert.equal(ok.length, 1, `round ${round}`);
  }
});

/**
 * Another transaction holds the person's lock, as a booking does. `job` must wait for it,
 * and then see what that transaction did.
 */
async function whileLocked<T>(job: () => Promise<T>, meanwhile: string, params: unknown[]) {
  await t.admin.query("BEGIN");
  await t.admin.query("SELECT id FROM staff WHERE id = $1 FOR NO KEY UPDATE", [w.staff[0]]);
  let settled = false;
  const result = job().finally(() => (settled = true));
  result.catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  const waited = !settled;
  await t.admin.query(meanwhile, params);
  await t.admin.query("COMMIT");
  assert.ok(waited, "it didn't wait for the lock");
  return result;
}
const INSERT_BOOKING = `INSERT INTO bookings (id, business_id, staff_id, service_id, idempotency_key, status, starts_at, ends_at, blocked_until,
     customer_name, customer_email, customer_time_zone, price_cents, deposit_cents)
   VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'confirmed', $4, $5, $5, 'C', 'c@example.com', 'UTC', 0, 0)`;
const direct = (staff = w.staff[0]) => [w.id, staff, w.service, new Date(at(48)), new Date(at(49))];

test("time off waits for a booking in progress, then sees it", async () => {
  const off = () => m.addTimeOff(w.id, { staffId: w.staff[0], startsAt: at(48), endsAt: at(49), reason: "" }, { now: NOW });
  await fails("slot_taken", whileLocked(off, INSERT_BOOKING, direct()));
});

test("a booking, and a move, wait for time off in progress, then see it", async () => {
  const addOff = "INSERT INTO time_off (id, business_id, staff_id, starts_at, ends_at) VALUES (gen_random_uuid(), $1, $2, $3, $4)";
  await fails("not_offered", whileLocked(() => book(), addOff, [w.id, w.staff[0], new Date(at(48)), new Date(at(49))]));
  const { booking } = await book({ startsAt: at(60) });
  const move = () => m.rescheduleBooking(w.id, booking.id, at(72), { now: NOW });
  await fails("not_offered", whileLocked(move, addOff, [w.id, w.staff[0], new Date(at(72)), new Date(at(73))]));
});

test("a booking made without taking the lock is still handled: someone else, or a clear answer", async () => {
  for (const [staffId, expected] of [[null, w.staff[1]], [w.staff[0], "slot_taken"]] as const) {
    await t.admin.query("DELETE FROM bookings WHERE business_id = $1", [w.id]);
    // Not committed yet, so the app's check can't see it and only the constraint can.
    await t.admin.query("BEGIN");
    await t.admin.query(INSERT_BOOKING, direct());
    const result = book({ staffId }).then((r) => r.booking.staffId, (e) => e.code);
    await new Promise((r) => setTimeout(r, 300));
    await t.admin.query("COMMIT");
    assert.equal(await result, expected);
  }
});

test("time off is refused over a booking, and blocks new ones", async () => {
  await book();
  await fails("slot_taken", m.addTimeOff(w.id, { staffId: w.staff[0], startsAt: at(47), endsAt: at(49), reason: "" }, { now: NOW }));
  await m.addTimeOff(w.id, { staffId: w.staff[0], startsAt: at(60), endsAt: at(62), reason: "Dentist" }, { now: NOW });
  await fails("not_offered", book({ startsAt: at(61) }));
  await fails("not_found", m.addTimeOff(w.id, { staffId: crypto.randomUUID(), startsAt: at(60), endsAt: at(62), reason: "" }, { now: NOW }));
});

/* ---------------- Deposits ---------------- */

const paidBooking = async (gateway = fakeGateway(), over: Partial<NewBooking> = {}, now = NOW) => {
  const r = await m.createBooking(w.id, request({ serviceId: w.paid, ...over }), { now, gateway, baseUrl: "https://x" });
  return { ...r, gateway };
};
const pay = (bookingId: string, over: object = {}, opts = {}) =>
  m.recordPayment(
    w.id,
    { eventId: `evt_${crypto.randomUUID()}`, bookingId, sessionId: `cs_${bookingId}`, paymentId: `pi_${bookingId}`, amountCents: 2000, currency: "usd", ...over },
    { now: NOW + 5 * MINUTE, ...opts },
  );

test("a deposit holds the slot, and paying confirms it", async () => {
  const { booking, checkoutUrl, gateway } = await paidBooking();
  assert.equal(booking.status, "pending");
  assert.ok(checkoutUrl);
  assert.equal(gateway.calls.checkouts[0].amountCents, 2000);
  assert.ok(booking.holdExpiresAt! > gateway.calls.checkouts[0].expiresAt, "the hold outlasts the payment page");
  assert.deepEqual(await messages(booking.id), [], "nothing is confirmed yet");
  await fails("slot_taken", book());

  assert.equal(await pay(booking.id, {}, { gateway }), "confirmed");
  const b = await stored(booking.id);
  assert.equal(b.status, "confirmed");
  assert.equal(b.payment_status, "paid");
  assert.deepEqual(await messages(booking.id), ["confirmation", "reminder"]);
});

test("without Stripe, a service with a deposit is booked without one", async () => {
  const { booking, checkoutUrl } = await book({ serviceId: w.paid });
  assert.deepEqual([booking.status, booking.depositCents, booking.paymentStatus, checkoutUrl], ["confirmed", 0, "none", null]);
});

test("an unpaid hold frees the slot when it runs out, with no job needed", async () => {
  const { booking } = await paidBooking();
  const later = booking.holdExpiresAt!;
  await fails("slot_taken", book({}, { now: later - 1 }));
  assert.ok((await m.availability(w.id, { serviceId: w.service, staffId: w.staff[0], range: { start: at(48), end: at(49) } }, { now: later })).includes(at(48)));
  await book({}, { now: later });
  assert.equal((await stored(booking.id)).status, "expired");
});

test("the same webhook delivered 8 times at once counts once", async () => {
  const { booking, gateway } = await paidBooking();
  const { ok } = await race(times(8, () => pay(booking.id, { eventId: "evt_same" }, { gateway })));
  assert.equal(ok.filter((r) => r === "confirmed").length, 1);
  assert.equal(ok.filter((r) => r === "duplicate").length, 7);
  assert.deepEqual(await messages(booking.id), ["confirmation", "reminder"]);
  assert.equal(await pay(booking.id, {}, { gateway }), "duplicate", "a different event about the same payment");
  assert.deepEqual(gateway.calls.refunds, []);
});

test("paid after the hold ran out: the slot is taken back if it's still free", async () => {
  const { booking, gateway } = await paidBooking();
  assert.equal(await pay(booking.id, {}, { gateway, now: NOW + 2 * HOUR }), "confirmed");
  assert.equal((await stored(booking.id)).status, "confirmed");
  assert.deepEqual(gateway.calls.refunds, []);
});

test("a held slot isn't offered to anyone else", async () => {
  const { booking } = await paidBooking();
  const offered = (now: number) => m.availability(w.id, { serviceId: w.service, staffId: w.staff[0], range: { start: at(46), end: at(51) } }, { now });
  assert.ok(!(await offered(NOW)).some((s) => s < booking.blockedUntil && s + 70 * MINUTE > booking.startsAt));
  assert.ok((await offered(booking.holdExpiresAt!)).includes(booking.startsAt));
});

test("paid after the hold was released: taken back if the time is still to come, refunded if not", async () => {
  const one = await paidBooking();
  await m.releaseHolds(w.id, { now: one.booking.holdExpiresAt! });
  assert.equal((await stored(one.booking.id)).status, "expired");
  assert.equal(await pay(one.booking.id, {}, { gateway: one.gateway, now: NOW + 2 * HOUR }), "confirmed");
  assert.deepEqual(one.gateway.calls.refunds, []);

  const two = await paidBooking(fakeGateway(), { startsAt: at(72) });
  await m.releaseHolds(w.id, { now: two.booking.holdExpiresAt! });
  assert.equal(await pay(two.booking.id, {}, { gateway: two.gateway, now: at(72) }), "refunding");
  assert.equal((await stored(two.booking.id)).payment_status, "refunded");
});

test("paid after someone else got the slot: refunded, and their booking stands", async () => {
  const { booking, gateway } = await paidBooking();
  const { booking: winner } = await book({}, { now: booking.holdExpiresAt! });
  assert.equal(await pay(booking.id, {}, { gateway, now: NOW + 2 * HOUR }), "refunding");
  const b = await stored(booking.id);
  assert.deepEqual([b.status, b.payment_status], ["expired", "refunded"]);
  assert.deepEqual(gateway.calls.refunds, [`pi_${booking.id}`]);
  assert.equal((await stored(winner.id)).status, "confirmed");
  assert.deepEqual(await messages(booking.id), ["refunded"]);
});

test("a late payment racing a new booking: one gets the slot, and money is kept only for that one", async () => {
  for (let i = 0; i < 12; i++) {
    const startsAt = at(96 + i * 4);
    const { booking, gateway } = await paidBooking(fakeGateway(), { startsAt });
    const now = booking.holdExpiresAt! + MINUTE;
    const { ok } = await race<unknown>([() => pay(booking.id, {}, { gateway, now }), () => book({ startsAt }, { now })]);
    const b = await stored(booking.id);
    if (b.status === "confirmed") {
      assert.deepEqual([ok.length, b.payment_status, gateway.calls.refunds.length], [1, "paid", 0]);
    } else {
      assert.deepEqual([ok.length, b.payment_status, gateway.calls.refunds.length], [2, "refunded", 1]);
    }
  }
  await assertNoOverlaps();
});

test("paid after cancelling, for the wrong amount, or for an unknown booking", async () => {
  const one = await paidBooking();
  await m.cancelBooking(w.id, one.booking.id, "customer", { now: NOW, gateway: one.gateway });
  assert.deepEqual(one.gateway.calls.expired, [`cs_${one.booking.id}`], "the payment page is closed");
  assert.equal(await pay(one.booking.id, {}, { gateway: one.gateway }), "refunding");
  assert.deepEqual([(await stored(one.booking.id)).status, one.gateway.calls.refunds.length], ["cancelled", 1]);

  const two = await paidBooking(fakeGateway(), { startsAt: at(72) });
  assert.equal(await pay(two.booking.id, { amountCents: 1 }, { gateway: two.gateway }), "refunding");
  assert.deepEqual([(await stored(two.booking.id)).status, two.gateway.calls.refunds.length], ["expired", 1]);

  // The right number in the wrong currency isn't the right amount.
  const three = await paidBooking(fakeGateway(), { startsAt: at(80) });
  assert.equal(await pay(three.booking.id, { currency: "pkr" }, { gateway: three.gateway }), "refunding");
  assert.deepEqual([(await stored(three.booking.id)).status, three.gateway.calls.refunds.length], ["expired", 1]);

  assert.equal(await pay(crypto.randomUUID()), "not_found");
});

test("a second payment for a paid booking is sent back without disturbing the first", async () => {
  const { booking, gateway } = await paidBooking();
  await pay(booking.id, {}, { gateway });
  gateway.calls.failRefund = true;
  await assert.rejects(pay(booking.id, { paymentId: "pi_extra", eventId: "evt_x" }, { gateway }), /refunds are down/);
  gateway.calls.failRefund = false;
  assert.equal(await pay(booking.id, { paymentId: "pi_extra", eventId: "evt_x" }, { gateway }), "extra", "Stripe's retry isn't mistaken for a duplicate");
  assert.deepEqual(gateway.calls.refunds, ["pi_extra"]);
  const b = await stored(booking.id);
  assert.deepEqual([b.status, b.payment_status, b.stripe_payment_id], ["confirmed", "paid", `pi_${booking.id}`]);
});

test("a payment can't confirm another business's booking", async () => {
  const { booking, gateway } = await paidBooking();
  const other = await testBusiness(t.admin);
  const result = await m.recordPayment(
    other.id,
    { eventId: "evt_z", bookingId: booking.id, sessionId: "cs", paymentId: "pi", amountCents: 2000, currency: "usd" },
    { now: NOW, gateway },
  );
  assert.equal(result, "not_found");
  assert.equal((await stored(booking.id)).status, "pending");
});

test("if the payment page can't be opened, the slot isn't left held", async () => {
  const gateway = fakeGateway();
  gateway.calls.failCheckout = true;
  await fails("payment_failed", paidBooking(gateway));
  await book();
});

test("Stripe saying the page expired frees the slot, but never undoes a payment", async () => {
  const one = await paidBooking();
  await m.recordCheckoutExpired(w.id, one.booking.id);
  await book();
  const two = await paidBooking(fakeGateway(), { startsAt: at(72) });
  await pay(two.booking.id, {}, { gateway: two.gateway });
  await m.recordCheckoutExpired(w.id, two.booking.id);
  assert.equal((await stored(two.booking.id)).status, "confirmed");
});

/* ---------------- Cancelling ---------------- */

test("cancelling frees the slot and drops the reminder", async () => {
  const { booking } = await book();
  const b = await m.cancelBooking(w.id, booking.id, "customer", { now: NOW, gateway: null });
  assert.deepEqual([b.status, b.cancelledBy, b.revision], ["cancelled", "customer", 1]);
  assert.deepEqual(await messages(booking.id), ["cancelled"], "unsent messages about it are gone");
  await book();
  await fails("wrong_state", m.cancelBooking(w.id, booking.id, "customer", { now: NOW, gateway: null }));
});

test("deposit: refunded in time, kept when late, always refunded if the business cancels", async () => {
  const cases = [
    { by: "customer" as const, before: 24 * HOUR, expect: "refunded" },
    { by: "customer" as const, before: 24 * HOUR - 1, expect: "kept" },
    { by: "business" as const, before: MINUTE, expect: "refunded" },
  ];
  for (const [i, c] of cases.entries()) {
    const startsAt = at(72 + i * 4);
    const { booking, gateway } = await paidBooking(fakeGateway(), { startsAt });
    await pay(booking.id, {}, { gateway });
    const b = await m.cancelBooking(w.id, booking.id, c.by, { now: startsAt - c.before, gateway });
    assert.equal(b.paymentStatus, c.expect, JSON.stringify(c));
    assert.equal((await stored(booking.id)).payment_status, c.expect);
    assert.equal(gateway.calls.refunds.length, c.expect === "refunded" ? 1 : 0);
  }
});

test("cancelling 8 times at once refunds once", async () => {
  const { booking, gateway } = await paidBooking();
  await pay(booking.id, {}, { gateway });
  const { ok, codes } = await race(times(8, () => m.cancelBooking(w.id, booking.id, "customer", { now: NOW, gateway })));
  assert.equal(ok.length, 1);
  assert.deepEqual(new Set(codes), new Set(["wrong_state"]));
  assert.deepEqual(gateway.calls.refunds, [`pi_${booking.id}`]);
  assert.deepEqual((await messages(booking.id)).sort(), ["cancelled", "refunded"]);
});

test("a refund that fails is remembered, retried, and recorded once", async () => {
  const { booking, gateway } = await paidBooking();
  await pay(booking.id, {}, { gateway });
  gateway.calls.failRefund = true;
  const b = await m.cancelBooking(w.id, booking.id, "business", { now: NOW, gateway });
  assert.deepEqual([b.status, b.paymentStatus], ["cancelled", "refund_due"]);
  const { rows } = await t.admin.query("SELECT * FROM businesses_with_work(1000) AS id");
  assert.ok(rows.some((r) => r.id === w.id), "the scheduled job will find it");
  gateway.calls.failRefund = false;
  await Promise.all(times(4, () => m.settleRefund(w.id, booking.id, { now: NOW, gateway })).map((f) => f()));
  assert.equal((await stored(booking.id)).payment_status, "refunded");
  assert.equal((await messages(booking.id)).filter((k) => k === "refunded").length, 1);
  assert.equal(await m.settleRefund(w.id, booking.id, { now: NOW, gateway }), false);
});

test("a booking that has started can't be cancelled", async () => {
  const { booking } = await book();
  await fails("too_late", m.cancelBooking(w.id, booking.id, "business", { now: booking.startsAt, gateway: null }));
});

/* ---------------- Moving ---------------- */

test("moving keeps the length, the deposit and the person, and resets the reminder", async () => {
  const { booking, gateway } = await paidBooking();
  await pay(booking.id, {}, { gateway });
  const b = await m.rescheduleBooking(w.id, booking.id, at(96), { now: NOW });
  assert.deepEqual([b.startsAt, b.endsAt, b.blockedUntil], [at(96), at(97), at(97) + 10 * MINUTE]);
  assert.deepEqual([b.staffId, b.paymentStatus, b.revision], [booking.staffId, "paid", 1]);
  assert.deepEqual(await messages(booking.id), ["rescheduled", "reminder"]);
  const { rows } = await t.admin.query("SELECT send_at FROM messages WHERE booking_id = $1 AND kind = 'reminder'", [booking.id]);
  assert.equal(rows[0].send_at.getTime(), at(72));
  await book({ startsAt: at(48) });
});

test("a booking can be moved by less than its own length", async () => {
  const { booking } = await book();
  assert.equal((await m.rescheduleBooking(w.id, booking.id, at(48) + 15 * MINUTE, { now: NOW })).startsAt, at(48) + 15 * MINUTE);
});

test("a move that fails leaves the booking exactly as it was", async () => {
  const { booking } = await book();
  await book({ startsAt: at(72) });
  const before = await stored(booking.id);
  await fails("slot_taken", m.rescheduleBooking(w.id, booking.id, at(72), { now: NOW }));
  await fails("not_offered", m.rescheduleBooking(w.id, booking.id, at(72) + 1, { now: NOW }));
  await fails("too_late", m.rescheduleBooking(w.id, booking.id, at(96), { now: at(48) - 24 * HOUR + 1 }));
  assert.deepEqual(await stored(booking.id), before);
  await m.cancelBooking(w.id, booking.id, "customer", { now: NOW, gateway: null });
  await fails("wrong_state", m.rescheduleBooking(w.id, booking.id, at(96), { now: NOW }));
});

test("10 bookings moved to the same time at once: one moves, nine stay put", async () => {
  const list = [];
  for (let i = 0; i < 10; i++) list.push((await book({ startsAt: at(48 + i * 2) })).booking);
  const { ok, codes } = await race(list.map((b) => () => m.rescheduleBooking(w.id, b.id, at(120), { now: NOW })));
  assert.equal(ok.length, 1);
  assert.deepEqual([...new Set(codes)], ["slot_taken"]);
  assert.equal((await active()).length, 10);
  await assertNoOverlaps();
});

test("bookings, moves and cancellations all at once leave no overlap and no deadlock", async () => {
  const list = [];
  for (let i = 0; i < 12; i++) list.push((await book({ startsAt: at(48 + i * 2), staffId: w.staff[i % 2] })).booking);
  const jobs = list.flatMap((b, i) => [
    () => m.rescheduleBooking(w.id, b.id, at(49 + i * 2), { now: NOW }),
    () => book({ startsAt: at(48 + i * 2) + 30 * MINUTE, staffId: null }),
    ...(i % 3 ? [] : [() => m.cancelBooking(w.id, b.id, "customer", { now: NOW, gateway: null })]),
  ]);
  const { codes } = await race<unknown>(jobs);
  assert.ok(codes.every((c) => ["slot_taken", "wrong_state"].includes(c)), [...new Set(codes)].join());
  await assertNoOverlaps();
});

test("the times offered for a move leave out the current one and everyone else's", async () => {
  const { booking } = await book();
  await book({ startsAt: at(50) });
  const options = await m.moveOptions(w.id, booking.id, { start: at(48), end: at(52) }, { now: NOW });
  assert.ok(!options.includes(at(48)) && !options.includes(at(50)));
  assert.ok(options.includes(at(48) + 15 * MINUTE));
  for (const o of [options[0], options.at(-1)!]) await m.rescheduleBooking(w.id, booking.id, o, { now: NOW });
});

/* ---------------- Messages ---------------- */

test("two senders running at once never send the same message twice", async () => {
  for (let i = 0; i < 8; i++) await book({ startsAt: at(48 + i * 2) });
  const sent: string[] = [];
  const mailer = async (msg: { subject: string }) => {
    await new Promise((r) => setTimeout(r, 5));
    sent.push(msg.subject);
  };
  const counts = await Promise.all(Array.from({ length: 4 }, () => m.sendDueMessages(w.id, { now: NOW, mailer })));
  assert.equal(counts.reduce((x, y) => x + y, 0), 8);
  assert.equal(new Set(sent).size, 8);
  assert.equal(await m.sendDueMessages(w.id, { now: NOW, mailer }), 0);
});

test("a message that fails is tried again, and doesn't hold up the others", async () => {
  await book();
  await book({ startsAt: at(60) });
  let calls = 0;
  const flaky = async () => {
    if (calls++ === 0) throw new Error("mail server is down");
  };
  assert.equal(await m.sendDueMessages(w.id, { now: NOW, mailer: flaky }), 1);
  assert.equal(await m.sendDueMessages(w.id, { now: NOW, mailer: flaky }), 1);
});

test("reminders wait for their time, and aren't sent for a booking made the day before", async () => {
  await book();
  await m.sendDueMessages(w.id, { now: NOW });
  assert.equal(await m.sendDueMessages(w.id, { now: at(24) - 1 }), 0);
  assert.equal(await m.sendDueMessages(w.id, { now: at(24) }), 1);
  const { booking } = await book({ startsAt: at(20), staffId: w.staff[1] });
  assert.deepEqual(await messages(booking.id), ["confirmation"]);
});

test("messages are in the customer's time zone", async () => {
  const { booking } = await book({ customerTimeZone: "America/Los_Angeles" });
  const [msg] = (await m.recentMessages(w.id)).filter((x) => x.bookingId === booking.id && x.kind === "confirmation");
  assert.match(msg.subject, /Tuesday, December 8/); // midnight UTC on the 9th
  assert.match(msg.body, /4:00 PM PST/);
});

/* ---------------- Demo workspaces ---------------- */

test("a demo workspace is ready to use in any time zone, and expires", async () => {
  const { createDemo } = await import("./demo");
  for (const tz of ["Asia/Karachi", "America/New_York", "Pacific/Apia", "Asia/Kathmandu"]) {
    for (const day of [0, 1, 2, 3, 4, 5, 6]) {
      const now = NOW + day * DAY + 13 * HOUR;
      const { id } = await createDemo(tz, { now });
      const { rows } = await t.admin.query("SELECT count(*)::int AS n FROM bookings WHERE business_id = $1", [id]);
      assert.equal(rows[0].n, 10, tz);
    }
  }
  await assertNoOverlaps();
});

test("the daily limit on demo workspaces holds", async () => {
  const { createDemo, DemoLimitError } = await import("./demo");
  const { rows } = await t.admin.query("SELECT demos_created_since($1) AS n", [new Date(NOW - DAY)]);
  await createDemo("UTC", { now: NOW, dailyLimit: rows[0].n + 1 });
  await assert.rejects(createDemo("UTC", { now: NOW, dailyLimit: rows[0].n + 1 }), DemoLimitError);
});

import "server-only";
import { isOverlap, withTenant, type Tx } from "./db";
import { payments, type PaymentGateway } from "./payments";
import { findByIdempotencyKey, loadBooking, loadBusiness, loadHours, loadService, loadTimeOff } from "./records";
import { dateIn, dayInterval, isOffered, MINUTE, slotsInRange, type Interval, type SlotRules } from "./slots";
import { manageToken } from "./tokens";
import type { Booking, Business, Service } from "./types";

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Stripe's shortest checkout lifetime is 30 minutes; the hold outlasts it. */
const CHECKOUT_MS = 31 * MINUTE;
const HOLD_MS = 36 * MINUTE;
const REMINDER_BEFORE = 24 * HOUR;
export const MAX_BOOKINGS = 300;

export class BookingError extends Error {
  constructor(
    readonly code: "not_found" | "slot_taken" | "not_offered" | "too_late" | "wrong_state" | "limit" | "payment_failed",
    message: string,
  ) {
    super(message);
  }
}

type Options = { now?: number; gateway?: PaymentGateway | null; baseUrl?: string };

/* ---------------- Availability ---------------- */

type RulesRequest = {
  business: Business;
  staffIds: string[];
  durationMin: number;
  bufferMin: number;
  range: Interval;
  now: number;
  /** A booking being moved doesn't get in its own way. */
  ignoreBooking?: string;
};

async function rulesFor(tx: Tx, q: RulesRequest): Promise<Map<string, SlotRules>> {
  const from = q.range.start - DAY;
  const to = q.range.end + DAY;
  const hours = await loadHours(tx, q.staffIds);
  const timeOff = await loadTimeOff(tx, q.staffIds, from, to);
  const busy = await tx.query<{ staff_id: string; starts_at: Date; blocked_until: Date }>(
    `SELECT staff_id, starts_at, blocked_until FROM bookings
     WHERE staff_id = ANY ($1) AND starts_at < $3 AND blocked_until > $2 AND id IS DISTINCT FROM $4
       AND (status = 'confirmed' OR (status = 'pending' AND hold_expires_at > $5))`,
    [q.staffIds, new Date(from), new Date(to), q.ignoreBooking ?? null, new Date(q.now)],
  );
  return new Map(
    q.staffIds.map((id) => [
      id,
      {
        timeZone: q.business.timeZone,
        hours: hours.filter((h) => h.staffId === id),
        busy: busy.filter((b) => b.staff_id === id).map((b) => ({ start: b.starts_at.getTime(), end: b.blocked_until.getTime() })),
        timeOff: timeOff.filter((t) => t.staffId === id).map((t) => ({ start: t.startsAt, end: t.endsAt })),
        durationMin: q.durationMin,
        bufferMin: q.bufferMin,
        stepMin: q.business.slotStepMin,
        notBefore: q.now + q.business.minNoticeMin * MINUTE,
        notAfter: q.now + q.business.horizonDays * DAY,
      },
    ]),
  );
}

async function staffFor(tx: Tx, serviceId: string, staffId: string | null, lock = false): Promise<string[]> {
  // Always locked in the same order, so two bookings can't each wait for the other.
  const rows = await tx.query<{ id: string }>(
    `SELECT s.id FROM staff s
     WHERE s.active AND ($2::uuid IS NULL OR s.id = $2)
       AND EXISTS (SELECT 1 FROM staff_services x WHERE x.staff_id = s.id AND x.service_id = $1)
     ORDER BY s.id ${lock ? "FOR NO KEY UPDATE OF s" : ""}`,
    [serviceId, staffId],
  );
  return rows.map((r) => r.id);
}

/** Start times a customer can choose within a range, for one person or anyone. */
export async function availability(
  businessId: string,
  q: { serviceId: string; staffId: string | null; range: Interval },
  { now = Date.now() }: Options = {},
): Promise<number[]> {
  return withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    const service = await loadService(tx, q.serviceId);
    if (!business || !service?.active) throw new BookingError("not_found", "That service isn't available.");
    const staffIds = await staffFor(tx, service.id, q.staffId);
    const rules = await rulesFor(tx, { business, staffIds, durationMin: service.durationMin, bufferMin: service.bufferMin, range: q.range, now });
    const starts = new Set<number>();
    for (const r of rules.values()) for (const s of slotsInRange(q.range, r)) starts.add(s);
    return [...starts].sort((a, b) => a - b);
  });
}

/** Start times one booking could be moved to. */
export async function moveOptions(
  businessId: string,
  bookingId: string,
  range: Interval,
  { now = Date.now() }: Options = {},
): Promise<number[]> {
  return withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    const b = await loadBooking(tx, bookingId);
    if (!business || !b) throw new BookingError("not_found", "That booking wasn't found.");
    const rules = await rulesFor(tx, { business, staffIds: [b.staffId], ...lengthOf(b), range, now, ignoreBooking: b.id });
    return slotsInRange(range, rules.get(b.staffId)!).filter((s) => s !== b.startsAt);
  });
}

const lengthOf = (b: Booking) => ({
  durationMin: (b.endsAt - b.startsAt) / MINUTE,
  bufferMin: (b.blockedUntil - b.endsAt) / MINUTE,
});

/* ---------------- Shared steps ---------------- */

/** Frees slots whose deposit wasn't paid in time. Callers hold the staff lock. */
async function releaseExpiredHolds(tx: Tx, staffIds: string[], now: number) {
  await tx.query(
    `UPDATE bookings SET status = 'expired', hold_expires_at = NULL, payment_status = 'none'
     WHERE staff_id = ANY ($1) AND status = 'pending' AND hold_expires_at <= $2`,
    [staffIds, new Date(now)],
  );
}

async function lockStaff(tx: Tx, staffId: string) {
  await tx.query("SELECT id FROM staff WHERE id = $1 FOR NO KEY UPDATE", [staffId]);
}

async function addMessage(tx: Tx, businessId: string, bookingId: string, kind: string, sendAt: number) {
  await tx.query("INSERT INTO messages (id, business_id, booking_id, kind, send_at) VALUES (gen_random_uuid(), $1, $2, $3, $4)", [
    businessId,
    bookingId,
    kind,
    new Date(sendAt),
  ]);
}

/** Queues the message about what just happened, and a fresh reminder for the new time. */
async function queueMessages(tx: Tx, businessId: string, b: { id: string; startsAt: number }, kind: "confirmation" | "rescheduled", now: number) {
  await tx.query("DELETE FROM messages WHERE booking_id = $1 AND sent_at IS NULL", [b.id]);
  await addMessage(tx, businessId, b.id, kind, now);
  const remindAt = b.startsAt - REMINDER_BEFORE;
  // No reminder for something booked the day before: the confirmation is the reminder.
  if (remindAt > now + 2 * HOUR) await addMessage(tx, businessId, b.id, "reminder", remindAt);
}

const SLOT_TAKEN = () => new BookingError("slot_taken", "Sorry, that time has just been taken. Please pick another.");
const NOT_OFFERED = () => new BookingError("not_offered", "That time isn't available. Please pick another.");

/* ---------------- Creating ---------------- */

export type NewBooking = {
  serviceId: string;
  /** Null means whoever is free. */
  staffId: string | null;
  startsAt: number;
  customerName: string;
  customerEmail: string;
  customerTimeZone: string;
  notes: string;
  /** Chosen by the browser and sent again on a retry. */
  idempotencyKey: string;
};

export type CreatedBooking = { booking: Booking; token: string; checkoutUrl: string | null };

export async function createBooking(
  businessId: string,
  input: NewBooking,
  { now = Date.now(), gateway = payments(), baseUrl = "" }: Options = {},
): Promise<CreatedBooking> {
  const { booking, service, business } = await withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    const service = await loadService(tx, input.serviceId);
    if (!business || !service?.active) throw new BookingError("not_found", "That service isn't available.");

    const staffIds = await staffFor(tx, service.id, input.staffId, true);
    // Checked after taking the lock, so a retry sent at the same moment finds the first one.
    const repeat = await findByIdempotencyKey(tx, input.idempotencyKey);
    if (repeat) return { booking: repeat, service, business };

    const [{ count }] = await tx.query<{ count: number }>("SELECT count(*) AS count FROM bookings");
    if (count >= MAX_BOOKINGS) throw new BookingError("limit", "This demo business has reached its booking limit.");

    await releaseExpiredHolds(tx, staffIds, now);
    const range = { start: input.startsAt, end: input.startsAt + 1 };
    const rules = await rulesFor(tx, { business, staffIds, durationMin: service.durationMin, bufferMin: service.bufferMin, range, now });
    const free = staffIds.filter((id) => isOffered(input.startsAt, rules.get(id)!));
    if (free.length === 0) throw await whyNot(input.startsAt, staffIds, rules);

    for (const staffId of await leastBusyFirst(tx, free, input.startsAt, business.timeZone)) {
      try {
        const booking = await tx.savepoint(() => insertBooking(tx, business, service, staffId, input, now, gateway !== null));
        if (booking.status === "confirmed") await queueMessages(tx, businessId, booking, "confirmation", now);
        return { booking, service, business };
      } catch (err) {
        if (!isOverlap(err)) throw err;
      }
    }
    throw SLOT_TAKEN();
  });

  return { booking, token: manageToken(booking.id), checkoutUrl: await checkoutFor(business, service, booking, { now, gateway, baseUrl }) };
}

/** Tells "someone got there first" apart from "that was never a bookable time". */
async function whyNot(start: number, staffIds: string[], rules: Map<string, SlotRules>): Promise<BookingError> {
  const openIfEmpty = staffIds.some((id) => isOffered(start, { ...rules.get(id)!, busy: [] }));
  return openIfEmpty ? SLOT_TAKEN() : NOT_OFFERED();
}

async function leastBusyFirst(tx: Tx, staffIds: string[], start: number, timeZone: string): Promise<string[]> {
  const day = dayInterval(dateIn(timeZone, start), timeZone);
  const rows = await tx.query<{ staff_id: string; n: number }>(
    `SELECT staff_id, count(*) AS n FROM bookings
     WHERE staff_id = ANY ($1) AND status IN ('pending', 'confirmed') AND starts_at >= $2 AND starts_at < $3 GROUP BY staff_id`,
    [staffIds, new Date(day.start), new Date(day.end)],
  );
  const load = new Map(rows.map((r) => [r.staff_id, r.n]));
  return [...staffIds].sort((a, b) => (load.get(a) ?? 0) - (load.get(b) ?? 0) || a.localeCompare(b));
}

async function insertBooking(tx: Tx, business: Business, service: Service, staffId: string, input: NewBooking, now: number, takesPayment: boolean) {
  const id = crypto.randomUUID();
  const ends = input.startsAt + service.durationMin * MINUTE;
  const deposit = takesPayment ? service.depositCents : 0;
  await tx.query(
    `INSERT INTO bookings (id, business_id, staff_id, service_id, idempotency_key, status, starts_at, ends_at, blocked_until,
       hold_expires_at, customer_name, customer_email, customer_time_zone, notes, price_cents, deposit_cents, payment_status, created_at, notice_hours)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [
      id,
      business.id,
      staffId,
      service.id,
      input.idempotencyKey,
      deposit ? "pending" : "confirmed",
      new Date(input.startsAt),
      new Date(ends),
      new Date(ends + service.bufferMin * MINUTE),
      deposit ? new Date(now + HOLD_MS) : null,
      input.customerName,
      input.customerEmail,
      input.customerTimeZone,
      input.notes,
      service.priceCents,
      deposit,
      deposit ? "awaiting" : "none",
      new Date(now),
      business.cancelNoticeHours,
    ],
  );
  return (await loadBooking(tx, id))!;
}

/** The payment page for a booking that's waiting for its deposit, or null if it isn't. */
async function checkoutFor(
  business: Business,
  service: Service,
  booking: Booking,
  { now, gateway, baseUrl }: { now: number; gateway: PaymentGateway | null; baseUrl: string },
): Promise<string | null> {
  if (booking.status !== "pending" || !gateway || (booking.holdExpiresAt ?? 0) <= now) return null;
  let session: { id: string; url: string };
  try {
    session = await gateway.createCheckout({
      bookingId: booking.id,
      businessId: business.id,
      description: `Deposit: ${service.name} at ${business.name}`,
      amountCents: booking.depositCents,
      currency: business.currency,
      email: booking.customerEmail,
      // Fixed by the booking, not the clock, so a retry sends Stripe an identical request.
      expiresAt: booking.createdAt + CHECKOUT_MS,
      returnUrl: `${baseUrl}/m/${manageToken(booking.id)}`,
    });
  } catch (err) {
    console.error("Checkout could not be created", err);
    await withTenant(business.id, (tx) =>
      tx.query(
        "UPDATE bookings SET status = 'expired', hold_expires_at = NULL, payment_status = 'none' WHERE id = $1 AND status = 'pending'",
        [booking.id],
      ),
    );
    throw new BookingError("payment_failed", "The payment page couldn't be opened, so nothing was booked. Please try again.");
  }
  await withTenant(business.id, (tx) =>
    tx.query("UPDATE bookings SET stripe_session_id = $2 WHERE id = $1 AND stripe_session_id IS NULL", [booking.id, session.id]),
  );
  return session.url;
}

/** Lets a customer who left the payment page return to it. */
export async function resumeCheckout(
  businessId: string,
  bookingId: string,
  { now = Date.now(), gateway = payments(), baseUrl = "" }: Options = {},
): Promise<string | null> {
  const found = await withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    const booking = await loadBooking(tx, bookingId);
    const service = booking && (await loadService(tx, booking.serviceId));
    return business && booking && service ? { business, booking, service } : null;
  });
  return found ? checkoutFor(found.business, found.service, found.booking, { now, gateway, baseUrl }) : null;
}

/* ---------------- Payments ---------------- */

export type Payment = { eventId: string; bookingId: string; sessionId: string; paymentId: string; amountCents: number; currency: string };

/**
 * A deposit has been paid. Usually that confirms the booking. If the hold ran out first,
 * the slot is taken back when it's still free and the money is returned when it isn't.
 */
export async function recordPayment(
  businessId: string,
  p: Payment,
  { now = Date.now(), gateway = payments() }: Options = {},
): Promise<"confirmed" | "refunding" | "duplicate" | "extra" | "not_found"> {
  const outcome = await withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    const seen = await loadBooking(tx, p.bookingId);
    if (!business || !seen) return "not_found" as const;
    await lockStaff(tx, seen.staffId);
    const b = (await loadBooking(tx, p.bookingId, { lock: true }))!;
    // A different payment for a booking that already has one: send that one back and leave
    // the booking alone. No event is recorded, so a failed refund is tried again by Stripe.
    if (b.stripePaymentId && b.stripePaymentId !== p.paymentId) return "extra" as const;
    const fresh = await tx.query(
      "INSERT INTO stripe_events (business_id, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING event_id",
      [businessId, p.eventId],
    );
    // A different event about a payment that's already been counted is also a duplicate.
    if (fresh.length === 0 || b.stripePaymentId === p.paymentId) return "duplicate" as const;

    const set = (status: string, payment: string) =>
      tx.query(
        `UPDATE bookings SET status = $2, payment_status = $3, hold_expires_at = NULL, stripe_payment_id = $4,
           stripe_session_id = coalesce(stripe_session_id, $5) WHERE id = $1`,
        [b.id, status, payment, p.paymentId, p.sessionId],
      );
    const exact = p.amountCents === b.depositCents && p.currency === business.currency;
    const payable = exact && (b.status === "pending" || (b.status === "expired" && b.startsAt > now));
    if (payable) {
      try {
        await releaseExpiredHolds(tx, [b.staffId], now);
        await tx.savepoint(() => set("confirmed", "paid"));
        await queueMessages(tx, businessId, b, "confirmation", now);
        return "confirmed" as const;
      } catch (err) {
        if (!isOverlap(err)) throw err;
      }
    }
    await set(b.status === "pending" ? "expired" : b.status, "refund_due");
    return "refunding" as const;
  });
  if (outcome === "extra") await gateway?.refund(p.paymentId);
  if (outcome === "refunding") await settleRefund(businessId, p.bookingId, { now, gateway });
  return outcome;
}

/** Stripe gave up waiting for the payment: free the slot now instead of when the hold ends. */
export async function recordCheckoutExpired(businessId: string, bookingId: string): Promise<void> {
  await withTenant(businessId, (tx) =>
    tx.query("UPDATE bookings SET status = 'expired', hold_expires_at = NULL, payment_status = 'none' WHERE id = $1 AND status = 'pending'", [
      bookingId,
    ]),
  );
}

/**
 * Sends a refund that's owed. The booking is marked first, so if Stripe can't be reached
 * the debt is remembered and the scheduled job tries again. Stripe ignores a repeat.
 */
export async function settleRefund(
  businessId: string,
  bookingId: string,
  { now = Date.now(), gateway = payments() }: Options = {},
): Promise<boolean> {
  const b = await withTenant(businessId, (tx) => loadBooking(tx, bookingId));
  if (!b || b.paymentStatus !== "refund_due" || !b.stripePaymentId || !gateway) return false;
  try {
    await gateway.refund(b.stripePaymentId);
  } catch (err) {
    console.error(`Refund for booking ${bookingId} failed and will be retried`, err);
    return false;
  }
  await withTenant(businessId, async (tx) => {
    const done = await tx.query("UPDATE bookings SET payment_status = 'refunded' WHERE id = $1 AND payment_status = 'refund_due' RETURNING id", [
      bookingId,
    ]);
    if (done.length) await addMessage(tx, businessId, bookingId, "refunded", now);
  });
  return true;
}

/* ---------------- Cancelling and moving ---------------- */

/** Whether the customer can still cancel for a refund, or move the booking, themselves. */
export const withinNotice = (b: Booking, now: number) => b.startsAt - now >= b.noticeHours * HOUR;

export async function cancelBooking(
  businessId: string,
  bookingId: string,
  by: "customer" | "business",
  { now = Date.now(), gateway = payments() }: Options = {},
): Promise<Booking> {
  const { booking, session } = await withTenant(businessId, async (tx) => {
    const b = await loadBooking(tx, bookingId, { lock: true });
    if (!b) throw new BookingError("not_found", "That booking wasn't found.");
    if (b.status !== "pending" && b.status !== "confirmed") throw new BookingError("wrong_state", "This booking is already cancelled.");
    if (b.startsAt <= now) throw new BookingError("too_late", "This booking has already started.");
    const refund = by === "business" || withinNotice(b, now);
    const payment = b.paymentStatus === "paid" ? (refund ? "refund_due" : "kept") : "none";
    await tx.query(
      "UPDATE bookings SET status = 'cancelled', cancelled_by = $2, payment_status = $3, hold_expires_at = NULL, revision = revision + 1 WHERE id = $1",
      [b.id, by, payment],
    );
    await tx.query("DELETE FROM messages WHERE booking_id = $1 AND sent_at IS NULL", [b.id]);
    if (b.status === "confirmed") await addMessage(tx, businessId, b.id, "cancelled", now);
    return { booking: (await loadBooking(tx, b.id))!, session: b.status === "pending" ? b.stripeSessionId : null };
  });

  // Close the payment page. If it's paid anyway at this very moment, recordPayment refunds it.
  if (session && gateway) await gateway.expireCheckout(session).catch((err) => console.error("Checkout could not be closed", err));
  if (booking.paymentStatus === "refund_due" && (await settleRefund(businessId, bookingId, { now, gateway })))
    return { ...booking, paymentStatus: "refunded" };
  return booking;
}

export async function rescheduleBooking(
  businessId: string,
  bookingId: string,
  startsAt: number,
  { now = Date.now() }: Options = {},
): Promise<Booking> {
  return withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    const seen = await loadBooking(tx, bookingId);
    if (!business || !seen) throw new BookingError("not_found", "That booking wasn't found.");
    await lockStaff(tx, seen.staffId);
    const b = (await loadBooking(tx, bookingId, { lock: true }))!;
    if (b.status !== "confirmed") throw new BookingError("wrong_state", "Only a confirmed booking can be moved.");
    if (!withinNotice(b, now))
      throw new BookingError("too_late", `This booking could be moved until ${b.noticeHours} hours before its start.`);
    if (b.startsAt === startsAt) return b;

    await releaseExpiredHolds(tx, [b.staffId], now);
    const length = lengthOf(b);
    const rules = await rulesFor(tx, {
      business,
      staffIds: [b.staffId],
      ...length,
      range: { start: startsAt, end: startsAt + 1 },
      now,
      ignoreBooking: b.id,
    });
    if (!isOffered(startsAt, rules.get(b.staffId)!)) throw await whyNot(startsAt, [b.staffId], rules);
    const ends = startsAt + length.durationMin * MINUTE;
    try {
      // One statement, so the old time is given up only if the new one is secured.
      await tx.savepoint(() =>
        tx.query("UPDATE bookings SET starts_at = $2, ends_at = $3, blocked_until = $4, revision = revision + 1 WHERE id = $1", [
          b.id,
          new Date(startsAt),
          new Date(ends),
          new Date(ends + length.bufferMin * MINUTE),
        ]),
      );
    } catch (err) {
      if (isOverlap(err)) throw SLOT_TAKEN();
      throw err;
    }
    await queueMessages(tx, businessId, { id: b.id, startsAt }, "rescheduled", now);
    return (await loadBooking(tx, b.id))!;
  });
}

/** Frees every slot in a business whose deposit wasn't paid in time. */
export async function releaseHolds(businessId: string, { now = Date.now() }: Options = {}): Promise<void> {
  await withTenant(businessId, async (tx) => {
    const staff = await tx.query<{ id: string }>(
      "SELECT id FROM staff WHERE id IN (SELECT staff_id FROM bookings WHERE status = 'pending') ORDER BY id FOR NO KEY UPDATE",
    );
    await releaseExpiredHolds(tx, staff.map((s) => s.id), now);
  });
}

/* ---------------- Time off ---------------- */

/** Blocks out time for one person. Refused if it would cover a booking, so nobody is stood up. */
export async function addTimeOff(
  businessId: string,
  t: { staffId: string; startsAt: number; endsAt: number; reason: string },
  { now = Date.now() }: Options = {},
): Promise<string> {
  return withTenant(businessId, async (tx) => {
    // Bookings take the same lock, so one can't slip in between the check and the insert.
    const [staff] = await tx.query("SELECT id FROM staff WHERE id = $1 FOR NO KEY UPDATE", [t.staffId]);
    if (!staff) throw new BookingError("not_found", "That person wasn't found.");
    await releaseExpiredHolds(tx, [t.staffId], now);
    const [{ count }] = await tx.query<{ count: number }>(
      `SELECT count(*) AS count FROM bookings
       WHERE staff_id = $1 AND status IN ('pending', 'confirmed') AND starts_at < $3 AND ends_at > $2`,
      [t.staffId, new Date(t.startsAt), new Date(t.endsAt)],
    );
    if (count > 0)
      throw new BookingError("slot_taken", `There ${count === 1 ? "is 1 booking" : `are ${count} bookings`} in that time. Cancel or move ${count === 1 ? "it" : "them"} first.`);
    const id = crypto.randomUUID();
    await tx.query("INSERT INTO time_off (id, business_id, staff_id, starts_at, ends_at, reason) VALUES ($1, $2, $3, $4, $5, $6)", [
      id,
      businessId,
      t.staffId,
      new Date(t.startsAt),
      new Date(t.endsAt),
      t.reason,
    ]);
    return id;
  });
}

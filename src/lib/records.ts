import "server-only";
import type { Tx } from "./db";
import type { Booking, Business, Hours, Service, Staff, TimeOff } from "./types";

// Reads and row mapping. Nothing here filters by business: row-level security does.

const ms = (d: Date | null) => (d ? d.getTime() : null);

export async function loadBusiness(tx: Tx): Promise<Business | null> {
  const [r] = await tx.query<Record<string, never>>("SELECT * FROM businesses");
  if (!r) return null;
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    timeZone: r.time_zone,
    currency: r.currency,
    slotStepMin: r.slot_step_min,
    minNoticeMin: r.min_notice_min,
    horizonDays: r.horizon_days,
    cancelNoticeHours: r.cancel_notice_hours,
    feedVersion: r.feed_version,
    expiresAt: ms(r.expires_at),
  };
}

export async function loadServices(tx: Tx, { activeOnly = false } = {}): Promise<Service[]> {
  const rows = await tx.query<Record<string, never>>(
    `SELECT * FROM services ${activeOnly ? "WHERE active" : ""} ORDER BY position, name`,
  );
  return rows.map(toService);
}

export async function loadService(tx: Tx, id: string): Promise<Service | null> {
  const [r] = await tx.query<Record<string, never>>("SELECT * FROM services WHERE id = $1", [id]);
  return r ? toService(r) : null;
}

const toService = (r: Record<string, never>): Service => ({
  id: r.id,
  name: r.name,
  description: r.description,
  durationMin: r.duration_min,
  bufferMin: r.buffer_min,
  priceCents: r.price_cents,
  depositCents: r.deposit_cents,
  active: r.active,
});

export async function loadStaff(tx: Tx, { activeOnly = false } = {}): Promise<Staff[]> {
  return tx.query<Staff>(
    `SELECT s.id, s.name, s.color, s.active,
            coalesce(array_agg(x.service_id) FILTER (WHERE x.service_id IS NOT NULL), '{}') AS "serviceIds"
     FROM staff s LEFT JOIN staff_services x ON x.staff_id = s.id
     ${activeOnly ? "WHERE s.active" : ""}
     GROUP BY s.id ORDER BY s.name`,
  );
}

export async function loadHours(tx: Tx, staffIds: string[]): Promise<Hours[]> {
  return tx.query<Hours>(
    `SELECT staff_id AS "staffId", weekday, start_min AS "startMin", end_min AS "endMin"
     FROM weekly_hours WHERE staff_id = ANY ($1) ORDER BY weekday, start_min`,
    [staffIds],
  );
}

export async function loadTimeOff(tx: Tx, staffIds: string[], from: number, to: number): Promise<TimeOff[]> {
  const rows = await tx.query<Record<string, never>>(
    `SELECT * FROM time_off WHERE staff_id = ANY ($1) AND tstzrange(starts_at, ends_at) && tstzrange($2, $3) ORDER BY starts_at`,
    [staffIds, new Date(from), new Date(to)],
  );
  return rows.map((r) => ({ id: r.id, staffId: r.staff_id, startsAt: ms(r.starts_at)!, endsAt: ms(r.ends_at)!, reason: r.reason }));
}

const BOOKING_COLUMNS = `b.*, s.name AS staff_name, v.name AS service_name`;
const BOOKING_FROM = `bookings b JOIN staff s ON s.id = b.staff_id JOIN services v ON v.id = b.service_id`;

const toBooking = (r: Record<string, never>): Booking => ({
  id: r.id,
  staffId: r.staff_id,
  serviceId: r.service_id,
  staffName: r.staff_name,
  serviceName: r.service_name,
  status: r.status,
  startsAt: ms(r.starts_at)!,
  endsAt: ms(r.ends_at)!,
  blockedUntil: ms(r.blocked_until)!,
  holdExpiresAt: ms(r.hold_expires_at),
  customerName: r.customer_name,
  customerEmail: r.customer_email,
  customerTimeZone: r.customer_time_zone,
  notes: r.notes,
  priceCents: r.price_cents,
  depositCents: r.deposit_cents,
  noticeHours: r.notice_hours,
  paymentStatus: r.payment_status,
  stripeSessionId: r.stripe_session_id,
  stripePaymentId: r.stripe_payment_id,
  cancelledBy: r.cancelled_by,
  revision: r.revision,
  createdAt: ms(r.created_at)!,
});

export async function loadBooking(tx: Tx, id: string, { lock = false } = {}): Promise<Booking | null> {
  const [r] = await tx.query<Record<string, never>>(
    `SELECT ${BOOKING_COLUMNS} FROM ${BOOKING_FROM} WHERE b.id = $1 ${lock ? "FOR UPDATE OF b" : ""}`,
    [id],
  );
  return r ? toBooking(r) : null;
}

export async function findByIdempotencyKey(tx: Tx, key: string): Promise<Booking | null> {
  const [r] = await tx.query<Record<string, never>>(
    `SELECT ${BOOKING_COLUMNS} FROM ${BOOKING_FROM} WHERE b.idempotency_key = $1`,
    [key],
  );
  return r ? toBooking(r) : null;
}

export async function loadBookings(tx: Tx, from: number, to: number): Promise<Booking[]> {
  const rows = await tx.query<Record<string, never>>(
    `SELECT ${BOOKING_COLUMNS} FROM ${BOOKING_FROM}
     WHERE b.starts_at < $2 AND b.ends_at > $1 ORDER BY b.starts_at, s.name`,
    [new Date(from), new Date(to)],
  );
  return rows.map(toBooking);
}

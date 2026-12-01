import "server-only";
import { z } from "zod";
import { addTimeOff, BookingError, cancelBooking } from "./bookings";
import { pgCode, withTenant } from "./db";
import { loadBusiness, loadBookings, loadHours, loadServices, loadStaff, loadTimeOff } from "./records";
import { instantOf, isDate, isTimeZone } from "./slots";

// Everything the business owner can do from the dashboard.

const id = z.string().uuid();
const minute = z.number().int().min(0).max(1440);
const text = (max: number) => z.string().trim().min(1).max(max);

export const OwnerAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("cancelBooking"), bookingId: id }),
  z.object({
    action: z.literal("addTimeOff"),
    staffId: id,
    date: z.string().refine(isDate, "Choose a date."),
    startMin: minute,
    endMin: minute,
    reason: z.string().trim().max(120).default(""),
  }),
  z.object({ action: z.literal("removeTimeOff"), id }),
  z.object({
    action: z.literal("setHours"),
    staffId: id,
    hours: z.array(z.object({ weekday: z.number().int().min(1).max(7), startMin: minute, endMin: minute })).max(28),
  }),
  z.object({
    action: z.literal("saveService"),
    id: id.nullable(),
    name: text(80),
    description: z.string().trim().max(400),
    durationMin: z.number().int().min(5).max(480),
    bufferMin: z.number().int().min(0).max(120),
    priceCents: z.number().int().min(0).max(1_000_000),
    depositCents: z.number().int().min(0).max(1_000_000),
    active: z.boolean(),
    staffIds: z.array(id).max(50),
  }),
  z.object({
    action: z.literal("saveSettings"),
    name: text(80),
    timeZone: z.string().refine(isTimeZone, "Choose a time zone."),
    slotStepMin: z.literal([5, 10, 15, 20, 30, 60]),
    minNoticeMin: z.number().int().min(0).max(20160),
    horizonDays: z.number().int().min(1).max(365),
    cancelNoticeHours: z.number().int().min(0).max(336),
  }),
  z.object({ action: z.literal("rotateFeed") }),
]);
export type OwnerAction = z.infer<typeof OwnerAction>;

export class OwnerError extends Error {}

/** Stripe's smallest card payment in most currencies is 50 cents. */
const MIN_DEPOSIT = 50;
const MAX_SERVICES = 30;

export async function runOwnerAction(businessId: string, a: OwnerAction): Promise<void> {
  switch (a.action) {
    case "cancelBooking":
      await cancelBooking(businessId, a.bookingId, "business");
      return;

    case "addTimeOff": {
      if (a.startMin >= a.endMin) throw new OwnerError("The end time must be after the start time.");
      const zone = await withTenant(businessId, async (tx) => (await loadBusiness(tx))!.timeZone);
      const startsAt = instantOf(a.date, a.startMin, zone);
      const endsAt = instantOf(a.date, a.endMin, zone);
      // Both can fall on the same instant when the whole period is skipped by a clock change.
      if (startsAt >= endsAt) throw new OwnerError("The clocks skip that time.");
      await addTimeOff(businessId, { staffId: a.staffId, startsAt, endsAt, reason: a.reason });
      return;
    }

    case "removeTimeOff":
      await withTenant(businessId, (tx) => tx.query("DELETE FROM time_off WHERE id = $1", [a.id]));
      return;

    case "setHours":
      await withTenant(businessId, async (tx) => {
        // The lock keeps two saves from interleaving, and a booking sees all of the old hours or all of the new.
        const [staff] = await tx.query("SELECT id FROM staff WHERE id = $1 FOR NO KEY UPDATE", [a.staffId]);
        if (!staff) throw new BookingError("not_found", "That person wasn't found.");
        if (a.hours.some((h) => h.startMin >= h.endMin)) throw new OwnerError("Each shift must end after it starts.");
        await tx.query("DELETE FROM weekly_hours WHERE staff_id = $1", [a.staffId]);
        try {
          for (const h of a.hours)
            await tx.query(
              "INSERT INTO weekly_hours (id, business_id, staff_id, weekday, start_min, end_min) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)",
              [businessId, a.staffId, h.weekday, h.startMin, h.endMin],
            );
        } catch (err) {
          if (pgCode(err) === "23P01") throw new OwnerError("Two shifts on the same day overlap.");
          throw err;
        }
      });
      return;

    case "saveService":
      if (a.depositCents > a.priceCents) throw new OwnerError("The deposit can't be more than the price.");
      if (a.depositCents > 0 && a.depositCents < MIN_DEPOSIT) throw new OwnerError("A deposit must be at least 0.50.");
      await withTenant(businessId, async (tx) => {
        const values = [a.name, a.description, a.durationMin, a.bufferMin, a.priceCents, a.depositCents, a.active];
        let serviceId = a.id;
        if (serviceId) {
          const done = await tx.query(
            `UPDATE services SET name = $2, description = $3, duration_min = $4, buffer_min = $5, price_cents = $6, deposit_cents = $7, active = $8
             WHERE id = $1 RETURNING id`,
            [serviceId, ...values],
          );
          if (!done.length) throw new BookingError("not_found", "That service wasn't found.");
        } else {
          const [{ n }] = await tx.query<{ n: number }>("SELECT count(*) AS n FROM services");
          if (n >= MAX_SERVICES) throw new OwnerError(`A business can have up to ${MAX_SERVICES} services.`);
          serviceId = crypto.randomUUID();
          await tx.query(
            `INSERT INTO services (id, business_id, name, description, duration_min, buffer_min, price_cents, deposit_cents, active, position)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [serviceId, businessId, ...values, n],
          );
        }
        await tx.query("DELETE FROM staff_services WHERE service_id = $1", [serviceId]);
        // Only this business's people match, so an id from elsewhere adds nothing.
        await tx.query(
          "INSERT INTO staff_services (business_id, staff_id, service_id) SELECT business_id, id, $1 FROM staff WHERE id = ANY ($2)",
          [serviceId, a.staffIds],
        );
      });
      return;

    case "saveSettings":
      await withTenant(businessId, (tx) =>
        tx.query(
          "UPDATE businesses SET name = $1, time_zone = $2, slot_step_min = $3, min_notice_min = $4, horizon_days = $5, cancel_notice_hours = $6",
          [a.name, a.timeZone, a.slotStepMin, a.minNoticeMin, a.horizonDays, a.cancelNoticeHours],
        ),
      );
      return;

    case "rotateFeed":
      await withTenant(businessId, (tx) => tx.query("UPDATE businesses SET feed_version = feed_version + 1"));
      return;
  }
}

const UPCOMING = 180 * 24 * 60 * 60 * 1000;

/** Everything the dashboard shows, for one span of days. */
export async function loadDashboard(businessId: string, from: number, to: number, now = Date.now()) {
  return withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    if (!business) return null;
    const staff = await loadStaff(tx);
    const staffIds = staff.map((s) => s.id);
    return {
      business,
      staff,
      services: await loadServices(tx),
      hours: await loadHours(tx, staffIds),
      timeOff: await loadTimeOff(tx, staffIds, from, to),
      upcomingTimeOff: await loadTimeOff(tx, staffIds, now, now + UPCOMING),
      // Ids from the payment provider are no use to the browser, so they stay here.
      bookings: (await loadBookings(tx, from, to)).map((b) => ({ ...b, stripeSessionId: null, stripePaymentId: null })),
    };
  });
}

export type Dashboard = NonNullable<Awaited<ReturnType<typeof loadDashboard>>>;

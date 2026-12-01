import "server-only";
import { withoutTenant, withTenant, type Tx } from "./db";
import { addDays, dateIn, instantOf, MINUTE } from "./slots";

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const DEMO_HOURS = 24;

export class DemoLimitError extends Error {}

const SERVICES = [
  { name: "First consultation", description: "A 30-minute chat about what you need. No charge.", durationMin: 30, bufferMin: 0, priceCents: 0, depositCents: 0 },
  { name: "Sports massage", description: "Deep-tissue work for tired or injured muscles.", durationMin: 60, bufferMin: 15, priceCents: 6500, depositCents: 0 },
  { name: "Physiotherapy assessment", description: "A full assessment and a recovery plan. Takes a deposit.", durationMin: 60, bufferMin: 10, priceCents: 8000, depositCents: 2000 },
  { name: "Follow-up session", description: "Continue your recovery plan.", durationMin: 45, bufferMin: 0, priceCents: 5000, depositCents: 0 },
];
const STAFF = [
  { name: "Amara Okafor", color: "#0f766e", services: [0, 1, 2, 3] },
  { name: "Jonas Lindqvist", color: "#7c3aed", services: [0, 2, 3] },
  { name: "Priya Raman", color: "#c2410c", services: [0, 1] },
];
// Working days from today, staff, service and starting minute: spread out so that slots remain.
const BOOKINGS: [day: number, staff: number, service: number, minute: number, customer: string][] = [
  [0, 0, 1, 600, "Leah Morgan"],
  [0, 1, 2, 840, "Tom Becker"],
  [1, 0, 3, 570, "Sofia Alvarez"],
  [1, 2, 1, 660, "Daniel Kim"],
  [2, 1, 3, 630, "Grace Osei"],
  [2, 0, 2, 870, "Hugo Laurent"],
  [3, 2, 1, 780, "Nadia Haddad"],
  [4, 0, 0, 540, "Ben Carter"],
  [5, 1, 2, 690, "Yuki Tanaka"],
  [7, 0, 1, 900, "Elena Rossi"],
];

/** A private workspace for one visitor, filled with sample data and deleted after a day. */
export async function createDemo(timeZone: string, { now = Date.now(), dailyLimit = Number(process.env.DEMOS_PER_DAY ?? 200) } = {}) {
  const created = await withoutTenant(async (tx) => {
    const [r] = await tx.query<{ n: number }>("SELECT demos_created_since($1) AS n", [new Date(now - DAY)]);
    return r.n;
  });
  if (created >= dailyLimit) throw new DemoLimitError("Today's limit of demo workspaces has been reached. Please try again tomorrow.");

  const id = crypto.randomUUID();
  const slug = `tidewell-${crypto.randomUUID().slice(0, 8)}`;
  // Row-level security already limits this transaction to the id it's about to create.
  await withTenant(id, (tx) => seed(tx, { id, slug, timeZone, now }));
  return { id, slug };
}

async function seed(tx: Tx, { id, slug, timeZone, now }: { id: string; slug: string; timeZone: string; now: number }) {
  await tx.query(
    "INSERT INTO businesses (id, slug, name, time_zone, slot_step_min, min_notice_min, created_at, expires_at) VALUES ($1, $2, 'Tidewell Physio', $3, 15, 60, $4, $5)",
    [id, slug, timeZone, new Date(now), new Date(now + DEMO_HOURS * HOUR)],
  );
  const services = SERVICES.map((s) => ({ ...s, id: crypto.randomUUID() }));
  for (const [i, s] of services.entries()) {
    await tx.query(
      "INSERT INTO services (id, business_id, name, description, duration_min, buffer_min, price_cents, deposit_cents, position) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [s.id, id, s.name, s.description, s.durationMin, s.bufferMin, s.priceCents, s.depositCents, i],
    );
  }
  const staff = STAFF.map((p) => ({ ...p, id: crypto.randomUUID() }));
  for (const p of staff) {
    await tx.query("INSERT INTO staff (id, business_id, name, color) VALUES ($1, $2, $3, $4)", [p.id, id, p.name, p.color]);
    for (const s of p.services) await tx.query("INSERT INTO staff_services (business_id, staff_id, service_id) VALUES ($1, $2, $3)", [id, p.id, services[s].id]);
    for (let weekday = 1; weekday <= 6; weekday++) {
      const shifts = weekday === 6 ? [[10 * 60, 14 * 60]] : [[9 * 60, 12 * 60 + 30], [13 * 60, 18 * 60]];
      for (const [start, end] of shifts)
        await tx.query("INSERT INTO weekly_hours (id, business_id, staff_id, weekday, start_min, end_min) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)", [id, p.id, weekday, start, end]);
    }
  }
  const workingDays: string[] = [];
  for (let date = dateIn(timeZone, now); workingDays.length < 8; date = addDays(date, 1)) {
    if (![0, 6].includes(new Date(`${date}T12:00Z`).getUTCDay())) workingDays.push(date);
  }
  for (const [day, s, v, minute, name] of BOOKINGS) {
    const service = services[v];
    const start = instantOf(workingDays[day], minute, timeZone);
    const end = start + service.durationMin * MINUTE;
    await tx.query(
      `INSERT INTO bookings (id, business_id, staff_id, service_id, idempotency_key, status, starts_at, ends_at, blocked_until,
         customer_name, customer_email, customer_time_zone, price_cents, deposit_cents)
       VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'confirmed', $4, $5, $6, $7, $8, $9, $10, 0)`,
      [id, staff[s].id, service.id, new Date(start), new Date(end), new Date(end + service.bufferMin * MINUTE), name, `${name.split(" ")[0].toLowerCase()}@example.com`, timeZone, service.priceCents],
    );
  }
}

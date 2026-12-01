// Helpers for the *.dbtest.ts files. Each file gets its own throwaway PostgreSQL server.
import { Client } from "pg";
import { migrate } from "../../scripts/migrations";
import { startThrowawayPostgres, type LocalPostgres } from "../../scripts/postgres";
import type { CheckoutRequest, PaymentGateway } from "./payments";
import type { SlotRules } from "./slots";

export type TestDb = { pg: LocalPostgres; admin: Client; close: () => Promise<void> };

/** Start it before importing anything that reads the environment. */
export async function testDatabase(): Promise<TestDb> {
  const pg = await startThrowawayPostgres();
  try {
    await pg.createDatabase("test");
    // Hosted databases don't hand out a superuser, so neither do the tests: the app and the
    // migrations run as an owner with only the powers a service such as Neon gives.
    const setup = new Client({ connectionString: pg.url("test") });
    await setup.connect();
    await setup.query("CREATE ROLE hosted_owner LOGIN PASSWORD 'local-only' NOSUPERUSER CREATEROLE CREATEDB NOBYPASSRLS");
    await setup.query("ALTER DATABASE test OWNER TO hosted_owner");
    await setup.end();
    const owner = new URL(pg.url("test"));
    owner.username = "hosted_owner";
    await migrate(owner.href, () => {});
    await migrate(owner.href, () => {}); // running it again changes nothing
    process.env.DATABASE_URL = owner.href;
    process.env.DATABASE_POOL_MAX = "40";
    process.env.APP_SECRET = "test-secret-that-is-long-enough-to-use";
    delete process.env.STRIPE_SECRET_KEY;
    /** Connected as a superuser: sees everything, for checking what was stored. */
    const admin = new Client({ connectionString: pg.url("test") });
    await admin.connect();
    return {
      pg,
      admin,
      close: async () => {
        const { closePool } = await import("./db");
        await closePool();
        await admin.end();
        pg.destroy();
      },
    };
  } catch (err) {
    pg.destroy();
    throw err;
  }
}

export type TestBusiness = { id: string; slug: string; staff: string[]; service: string; paid: string };

/**
 * A business in UTC that's open 24 hours a day, so tests choose times freely. Two people,
 * a 60-minute service with a 10-minute buffer, and the same with a $20 deposit.
 */
export async function testBusiness(admin: Client, { people = 2 } = {}): Promise<TestBusiness> {
  const id = crypto.randomUUID();
  const slug = `biz-${id.slice(0, 8)}`;
  await admin.query("INSERT INTO businesses (id, slug, name, time_zone, min_notice_min) VALUES ($1, $2, 'Test business', 'UTC', 0)", [id, slug]);
  const [service, paid] = [crypto.randomUUID(), crypto.randomUUID()];
  await admin.query("INSERT INTO services (id, business_id, name, duration_min, buffer_min, price_cents) VALUES ($1, $2, 'Plain', 60, 10, 5000)", [service, id]);
  await admin.query(
    "INSERT INTO services (id, business_id, name, duration_min, buffer_min, price_cents, deposit_cents) VALUES ($1, $2, 'With deposit', 60, 10, 8000, 2000)",
    [paid, id],
  );
  const staff = Array.from({ length: people }, () => crypto.randomUUID()).sort();
  for (const [i, s] of staff.entries()) {
    await admin.query("INSERT INTO staff (id, business_id, name) VALUES ($1, $2, $3)", [s, id, `Person ${i + 1}`]);
    for (const v of [service, paid]) await admin.query("INSERT INTO staff_services (business_id, staff_id, service_id) VALUES ($1, $2, $3)", [id, s, v]);
    for (let d = 1; d <= 7; d++)
      await admin.query("INSERT INTO weekly_hours (id, business_id, staff_id, weekday, start_min, end_min) VALUES (gen_random_uuid(), $1, $2, $3, 0, 1440)", [id, s, d]);
  }
  return { id, slug, staff, service, paid };
}

/** A payment provider that records what it was asked to do, and can be told to fail. */
export function fakeGateway() {
  const g = {
    checkouts: [] as CheckoutRequest[],
    expired: [] as string[],
    refunds: [] as string[],
    failCheckout: false,
    failRefund: false,
  };
  const gateway: PaymentGateway = {
    async createCheckout(req) {
      if (g.failCheckout) throw new Error("checkout is down");
      g.checkouts.push(req);
      return { id: `cs_${req.bookingId}`, url: `https://pay.example/${req.bookingId}` };
    },
    async expireCheckout(id) {
      g.expired.push(id);
    },
    async refund(id) {
      if (g.failRefund) throw new Error("refunds are down");
      g.refunds.push(id);
    },
    parseWebhook: () => ({ type: "ignored" }),
  };
  return Object.assign(gateway, { calls: g });
}

export const openRules = (over: Partial<SlotRules> = {}): SlotRules => ({
  timeZone: "UTC",
  hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, startMin: 0, endMin: 1440 })),
  busy: [],
  timeOff: [],
  durationMin: 60,
  bufferMin: 10,
  stepMin: 15,
  notBefore: -Infinity,
  notAfter: Infinity,
  ...over,
});

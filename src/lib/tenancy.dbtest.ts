// One business must never see or touch another's data, even if the app asks it to.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { testBusiness, testDatabase, type TestBusiness, type TestDb } from "./testing";

let t: TestDb;
let db: typeof import("./db");
let a: TestBusiness;
let b: TestBusiness;
let tables: string[];

/** Tables whose rows belong to a business, with the column that says which. */
const tenantColumn = (table: string) => (table === "businesses" ? "id" : "business_id");

before(async () => {
  t = await testDatabase();
  db = await import("./db");
  a = await testBusiness(t.admin);
  b = await testBusiness(t.admin);
  // Give both businesses a row in every table.
  for (const w of [a, b]) {
    const booking = crypto.randomUUID();
    await t.admin.query(
      `INSERT INTO bookings (id, business_id, staff_id, service_id, idempotency_key, status, starts_at, ends_at, blocked_until,
         customer_name, customer_email, customer_time_zone, price_cents, deposit_cents)
       VALUES ($1, $2, $3, $4, gen_random_uuid(), 'confirmed', '2030-01-07T10:00Z', '2030-01-07T11:00Z', '2030-01-07T11:10Z', 'C', 'c@example.com', 'UTC', 0, 0)`,
      [booking, w.id, w.staff[0], w.service],
    );
    await t.admin.query("INSERT INTO messages (id, business_id, booking_id, kind, send_at) VALUES (gen_random_uuid(), $1, $2, 'confirmation', now())", [w.id, booking]);
    await t.admin.query("INSERT INTO time_off (id, business_id, staff_id, starts_at, ends_at) VALUES (gen_random_uuid(), $1, $2, '2030-02-01', '2030-02-02')", [w.id, w.staff[0]]);
    await t.admin.query("INSERT INTO stripe_events (business_id, event_id) VALUES ($1, 'evt_1')", [w.id]);
  }
  const { rows } = await t.admin.query<{ relname: string }>(
    "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relname <> 'schema_migrations' ORDER BY relname",
  );
  tables = rows.map((r) => r.relname);
});
after(() => t?.close());

const rejectsWith = (code: string | RegExp, p: Promise<unknown>, message?: string) =>
  assert.rejects(p, (err) => (typeof code === "string" ? db.pgCode(err) === code : code.test(db.pgCode(err) ?? "")), message);

test("the role the app runs as has no special powers and owns nothing", async () => {
  const [role] = await db.withTenant(a.id, (tx) =>
    tx.query("SELECT current_user::text AS name, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = current_user"),
  );
  assert.deepEqual(role, { name: "openhour_app", rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolcanlogin: false });
  const { rows } = await t.admin.query("SELECT relname FROM pg_class WHERE relowner = 'openhour_app'::regrole");
  assert.deepEqual(rows, []);
});

test("every table is protected, including any added later", async () => {
  const { rows } = await t.admin.query<{ relname: string; on: boolean; policies: number; col: number }>(
    `SELECT c.relname, c.relrowsecurity AS on,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL) AS policies
     FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> 'schema_migrations'`,
  );
  assert.ok(rows.length >= 9);
  for (const r of rows) assert.deepEqual({ on: r.on, policies: r.policies }, { on: true, policies: 1 }, r.relname);
});

test("every foreign key between a business's tables includes the business", async () => {
  const { rows } = await t.admin.query<{ name: string; cols: string[]; target: string }>(
    `SELECT c.conname AS name, c.confrelid::regclass::text AS target,
            array(SELECT a.attname::text FROM unnest(c.conkey) k JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k) AS cols
     FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`,
  );
  assert.ok(rows.length >= 8);
  for (const r of rows) assert.ok(r.cols.includes("business_id"), `${r.name} → ${r.target}`);
});

test("a business sees its own rows in every table, and only those", async () => {
  for (const table of tables) {
    const col = tenantColumn(table);
    const rows = await db.withTenant(a.id, (tx) => tx.query<Record<string, string>>(`SELECT ${col} FROM ${table}`));
    assert.ok(rows.length > 0, `${table} has rows to see`);
    assert.ok(rows.every((r) => r[col] === a.id), table);
    const theirs = await db.withTenant(a.id, (tx) => tx.query(`SELECT 1 FROM ${table} WHERE ${col} = $1`, [b.id]));
    assert.deepEqual(theirs, [], table);
  }
});

test("with no business set, no table shows anything", async () => {
  for (const table of tables) assert.deepEqual(await db.withoutTenant((tx) => tx.query(`SELECT 1 FROM ${table}`)), [], table);
});

test("the business doesn't carry over to the next transaction on the same connection", async () => {
  await db.withTenant(a.id, (tx) => tx.query("SELECT 1"));
  for (let i = 0; i < 5; i++) {
    const [r] = await db.withoutTenant((tx) => tx.query<{ n: number }>("SELECT count(*) AS n FROM businesses"));
    assert.equal(r.n, 0);
  }
  // And outside a transaction the connection is back to its own role.
  await assert.rejects(db.withTenant(a.id, async () => Promise.reject(new Error("stop"))), /stop/);
  const [r] = await db.withoutTenant((tx) => tx.query<{ n: number }>("SELECT count(*) AS n FROM staff"));
  assert.equal(r.n, 0);
});

test("another business's rows can't be changed or deleted", async () => {
  const snapshot = async () =>
    JSON.stringify(
      await Promise.all(tables.map(async (x) => (await t.admin.query(`SELECT * FROM ${x} WHERE ${tenantColumn(x)} = $1 ORDER BY 1, 2`, [b.id])).rows)),
    );
  const before = await snapshot();
  for (const table of tables) {
    const col = tenantColumn(table);
    for (const sql of [`UPDATE ${table} SET ${col} = ${col} WHERE ${col} = $1 RETURNING 1`, `DELETE FROM ${table} WHERE ${col} = $1 RETURNING 1`]) {
      // Either the app isn't allowed to do this at all, or it finds nothing to do it to.
      const rows = await db.withTenant(a.id, (tx) => tx.query(sql, [b.id])).catch((err) => {
        assert.equal(db.pgCode(err), "42501", `${table}: ${err}`);
        return [];
      });
      assert.deepEqual(rows, [], `${table}: ${sql}`);
    }
  }
  assert.equal(await snapshot(), before);
});

test("rows can't be added to another business, or moved into it", async () => {
  await rejectsWith("42501", db.withTenant(a.id, (tx) => tx.query("INSERT INTO staff (id, business_id, name) VALUES (gen_random_uuid(), $1, 'Spy')", [b.id])));
  await rejectsWith("42501", db.withTenant(a.id, (tx) => tx.query("UPDATE staff SET business_id = $1 WHERE id = $2", [b.id, a.staff[0]])));
  await rejectsWith("42501", db.withTenant(a.id, (tx) => tx.query("INSERT INTO businesses (id, slug, name, time_zone) VALUES (gen_random_uuid(), 'sneaky', 'S', 'UTC')")));
});

test("a row can't point at another business's staff or service", async () => {
  const insert = (staff: string, service: string) =>
    db.withTenant(a.id, (tx) =>
      tx.query(
        `INSERT INTO bookings (id, business_id, staff_id, service_id, idempotency_key, status, starts_at, ends_at, blocked_until,
           customer_name, customer_email, customer_time_zone, price_cents, deposit_cents)
         VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'confirmed', '2031-01-07T10:00Z', '2031-01-07T11:00Z', '2031-01-07T11:00Z', 'C', 'c@example.com', 'UTC', 0, 0)`,
        [a.id, staff, service],
      ),
    );
  await rejectsWith("23503", insert(b.staff[0], a.service));
  await rejectsWith("23503", insert(a.staff[0], b.service));
  await rejectsWith("23503", db.withTenant(a.id, (tx) => tx.query("INSERT INTO staff_services (business_id, staff_id, service_id) VALUES ($1, $2, $3)", [a.id, b.staff[0], a.service])));
});

test("the app's role can't switch protection off, change the schema or delete bookings", async () => {
  for (const sql of [
    "ALTER TABLE staff DISABLE ROW LEVEL SECURITY",
    "DROP POLICY tenant ON staff",
    "CREATE TABLE x (id int)",
    "SELECT * FROM schema_migrations",
    "TRUNCATE bookings",
    "DELETE FROM bookings",
    "DELETE FROM businesses",
  ])
    await rejectsWith("42501", db.withTenant(a.id, (tx) => tx.query(sql)), sql);
  // Postgres only warns about a GRANT you can't make, so check that it had no effect.
  await db.withTenant(a.id, (tx) => tx.query("GRANT SELECT ON staff TO PUBLIC"));
  const { rows } = await t.admin.query("SELECT 1 FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee = 'PUBLIC'");
  assert.deepEqual(rows, []);
});

test("lookups return an id and nothing about expired workspaces", async () => {
  const bySlug = (slug: string) => db.withoutTenant(async (tx) => (await tx.query<{ id: string | null }>("SELECT find_business_by_slug($1) AS id", [slug]))[0].id);
  assert.equal(await bySlug(a.slug), a.id);
  assert.equal(await bySlug("nope"), null);
  const old = await testBusiness(t.admin);
  await t.admin.query("UPDATE businesses SET expires_at = now() - interval '1 minute' WHERE id = $1", [old.id]);
  assert.equal(await bySlug(old.slug), null);
});

test("purging removes expired workspaces, but not one that still owes a refund", async () => {
  const gone = await testBusiness(t.admin);
  const owes = await testBusiness(t.admin);
  await t.admin.query(
    `INSERT INTO bookings (id, business_id, staff_id, service_id, idempotency_key, status, starts_at, ends_at, blocked_until,
       customer_name, customer_email, customer_time_zone, price_cents, deposit_cents, payment_status, stripe_payment_id)
     VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'cancelled', '2030-01-07T10:00Z', '2030-01-07T11:00Z', '2030-01-07T11:00Z', 'C', 'c@example.com', 'UTC', 0, 0, 'refund_due', 'pi_1')`,
    [owes.id, owes.staff[0], owes.service],
  );
  await t.admin.query("UPDATE businesses SET expires_at = now() - interval '1 minute' WHERE id = ANY ($1)", [[gone.id, owes.id]]);
  await db.withoutTenant((tx) => tx.query("SELECT purge_expired_demos()"));
  const { rows } = await t.admin.query("SELECT id FROM businesses WHERE id = ANY ($1)", [[a.id, b.id, gone.id, owes.id]]);
  assert.deepEqual(new Set(rows.map((r) => r.id)), new Set([a.id, b.id, owes.id]));
});

test("no other code talks to the database directly", () => {
  const root = join(import.meta.dirname, "..");
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => f.replaceAll("\\", "/"));
  const offenders = files.filter((f) => !f.endsWith("test.ts") && /from "pg"|require\("pg"\)/.test(readFileSync(join(root, f), "utf8")));
  assert.deepEqual(offenders.sort(), ["lib/db.ts", "lib/testing.ts"]);
  const imports = files.filter((f) => /from ".*\/testing"/.test(readFileSync(join(root, f), "utf8")) && !/\.(db)?test\.ts$/.test(f));
  assert.deepEqual(imports, [], "test helpers stay out of the app");
});

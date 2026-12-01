// Everything the browser tests need: a fresh PostgreSQL, a stand-in Stripe and the built app.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { migrate } from "../scripts/migrations";
import { startPostgres } from "../scripts/postgres";
import { startFakeStripe } from "./fake-stripe";
import { APP_PORT, APP_URL, CRON_SECRET, DB_DIR, DB_PORT, STRIPE_KEY, STRIPE_PORT, STRIPE_URL, WEBHOOK_SECRET } from "./settings";
import { removeDatabase } from "./teardown";

const root = join(import.meta.dirname, "..");

async function main() {
  if (!existsSync(join(root, ".next", "BUILD_ID"))) throw new Error("Run `npm run build` first.");
  removeDatabase(); // left over from an interrupted run
  const pg = await startPostgres({ dir: DB_DIR, port: DB_PORT });
  await pg.createDatabase("openhour");
  await migrate(pg.url("openhour"));
  startFakeStripe(STRIPE_PORT, `${APP_URL}/api/stripe/webhook`);

  const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
  const app = spawn(process.execPath, [next, "start", root, "--port", String(APP_PORT)], {
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: pg.url("openhour"),
      DATABASE_POOL_MAX: "20",
      APP_SECRET: "e2e-secret-that-is-long-enough-to-be-used",
      CRON_SECRET,
      STRIPE_SECRET_KEY: STRIPE_KEY,
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_API_URL: STRIPE_URL,
      DEMOS_PER_DAY: "10000",
    },
  });
  app.on("exit", (code) => process.exit(code ?? 1));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

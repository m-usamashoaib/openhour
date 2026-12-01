import { tmpdir } from "node:os";
import { join } from "node:path";

export const APP_PORT = 3501;
export const STRIPE_PORT = 3502;
export const DB_PORT = 5441;
/** Set to test a deployed site instead. Tests that need the local database or Stripe are skipped. */
export const LIVE = process.env.E2E_APP_URL?.replace(/\/$/, "");
export const APP_URL = LIVE ?? `http://localhost:${APP_PORT}`;
export const STRIPE_URL = `http://localhost:${STRIPE_PORT}`;
export const DB_DIR = join(tmpdir(), "openhour-e2e-db");
// Values that only ever exist on this machine, for the length of a test run.
export const CRON_SECRET = "e2e-cron-secret";
export const WEBHOOK_SECRET = "whsec_e2e";
export const STRIPE_KEY = "sk_test_e2e";

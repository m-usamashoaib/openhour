import { existsSync, rmSync } from "node:fs";
import { stopPostgres } from "../scripts/postgres";
import { DB_DIR } from "./settings";

/** PostgreSQL runs on its own, so it has to be stopped even if the test server was killed. */
export function removeDatabase() {
  if (!existsSync(DB_DIR)) return;
  try {
    stopPostgres(DB_DIR, "immediate");
  } catch {
    // It wasn't running.
  }
  rmSync(DB_DIR, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  rmSync(`${DB_DIR}.log`, { force: true, maxRetries: 20, retryDelay: 250 });
}

export default function teardown() {
  removeDatabase();
}

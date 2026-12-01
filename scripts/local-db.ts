// Runs a local PostgreSQL for development, migrated and ready: npm run db:local
// Its data is kept in the temp folder between runs. Stop it with Ctrl+C.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "./migrations";
import { startPostgres } from "./postgres";

const port = Number(process.env.LOCAL_DB_PORT ?? 5439);

async function main() {
  const pg = await startPostgres({ dir: join(tmpdir(), "openhour-local-db"), port });
  const stop = () => {
    pg.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await pg.createDatabase("openhour");
  await migrate(pg.url("openhour"));
  console.log(`Local database ready. Put this in .env.local:\nDATABASE_URL=${pg.url("openhour")}`);
  setInterval(() => {}, 60_000); // stay running
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

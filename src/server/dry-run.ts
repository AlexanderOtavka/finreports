import { writeFileSync } from "node:fs";
import { createPool } from "./db.js";
import { dryRun, renderReport } from "./projection/dry-run.js";

/**
 * `npm run dry-run -- --copy [--out report.md]`: migrates the database DATABASE_URL (or PG*)
 * names to the event-sourced model and reports where the projection differs from the state
 * before. It changes that database for good, so it must be a copy: `--copy` says it is.
 * Exits 1 when anything differs.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (!args.includes("--copy")) {
    console.error("This migrates the database for good. Run it on a copy, and pass --copy to say it is one.");
    process.exit(2);
  }
  const outAt = args.indexOf("--out");
  const db = createPool(process.env.DATABASE_URL);
  try {
    const report = await dryRun(db);
    const text = renderReport(report);
    if (outAt >= 0 && args[outAt + 1]) writeFileSync(args[outAt + 1]!, text);
    console.log(text);
    const differs = report.migration.differing + report.migration.differingDeleted + report.rebuild.differing + report.rebuild.differingDeleted;
    const catalog = [...report.migration.differences, ...report.rebuild.differences].some((d) => !/^\(deleted\) |^[a-z_]+:/.test(d.change));
    process.exitCode = differs > 0 || catalog ? 1 : 0;
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

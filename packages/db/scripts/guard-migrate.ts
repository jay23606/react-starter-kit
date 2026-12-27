/**
 * @file Refuses `db:migrate` when Drizzle would skip a migration and still
 * report success. Reads the database and changes nothing.
 */

import { readAppliedMigrations, readMigrationFiles } from "./migration-history";
import { findSkippedMigrations } from "./skipped-migrations";

const skipped = findSkippedMigrations(
  readMigrationFiles(),
  await readAppliedMigrations(),
);

if (skipped.length > 0) {
  console.error(
    [
      ``,
      `Refusing to migrate. Drizzle would skip these and report success:`,
      ``,
      ...skipped.map((line) => `  ${line}`),
      ``,
      `If the database is disposable, drop it and migrate again. Otherwise see`,
      `"When db:migrate Refuses" in docs/database/migrations.md.`,
      ``,
    ].join("\n"),
  );
  process.exit(1);
}

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Client, escapeIdentifier } from "pg";

import config from "../drizzle.config";

const folder = fileURLToPath(new URL("../migrations", import.meta.url));
// Not a URL per file: a migration name can contain `#`.
const read = (path: string) => readFileSync(`${folder}/${path}`, "utf8");

/** Reads the migrations that the journal lists, in order. */
export function readMigrationFiles() {
  const journal: { entries: { tag: string; when: number }[] } = JSON.parse(
    read("meta/_journal.json"),
  );
  return journal.entries.map(({ tag, when }) => ({
    tag,
    when,
    sql: read(`${tag}.sql`),
  }));
}

/** Reads which migrations the database at `DATABASE_URL` ran. */
export async function readAppliedMigrations() {
  const client = new Client(process.env.DATABASE_URL!);
  try {
    await client.connect();
    // Drizzle's defaults. With a wrong name, every database would look new and pass.
    const { schema = "drizzle", table = "__drizzle_migrations" } =
      config.migrations ?? {};
    const migrationsTable = [schema, table].map(escapeIdentifier).join(".");
    const { rows: found } = await client.query(
      "select to_regclass($1) is not null as exists",
      [migrationsTable],
    );
    if (!found[0].exists) return [];

    const { rows } = await client.query<{ created_at: string; hash: string }>(
      `select created_at, hash from ${migrationsTable}`,
    );
    return rows.map((row) => ({
      when: Number(row.created_at),
      hash: row.hash,
    }));
  } finally {
    await client.end();
  }
}

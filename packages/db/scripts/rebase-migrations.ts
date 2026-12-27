/**
 * @file Moves the branch's migrations after the ones that a merge of `main`
 * brings in, while the merge is in progress.
 *
 * Renames the SQL files and never rewrites them, and only if Drizzle generates
 * the same SQL on top of the merged history. So no SQL is lost and no rename is
 * guessed. Checks everything before the first write. Connects to no database.
 */

import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";

type Snapshot = Record<string, unknown> & { id: string };
type Entry = { idx: number; when: number; tag: string };
type Journal = { entries: Entry[] };

const BY_HAND = `Follow "Merge by Hand" in docs/database/migrations.md.`;
const ref = process.argv[2] ?? "origin/main";

process.chdir(join(import.meta.dir, "../migrations"));

if (!run("rev-parse", "--verify", "--quiet", "MERGE_HEAD").success)
  refuse(
    `No merge is in progress. Start one with \`git merge --no-commit ${ref}\`. If you already committed it: ${BY_HAND}`,
  );
// Merging a branch into `main`, or a kit update, keeps our history instead.
if (!run("merge-base", "--is-ancestor", "MERGE_HEAD", ref).success)
  refuse(
    `The merge in progress is not of ${ref}. If you merged \`main\` under another name, pass it: \`bun db:rebase main\`. For a React Starter Kit update: ${BY_HAND}`,
  );

// The checks read the working tree, but the merge commits what is staged.
const unstaged = git("status", "--porcelain", "--", "../schema")
  .split("\n")
  .filter((line) => line && line[1] !== " ");
if (unstaged.length)
  refuse(
    `Resolve and \`git add\` these schema files, then run this again:\n${unstaged.join("\n")}`,
  );

const base = git("merge-base", "HEAD", "MERGE_HEAD").trim();
const shared = journalAt(base).entries;
const merged = journalAt("MERGE_HEAD");
const own = added("HEAD");
const last = merged.entries.at(-1);
const fork = shared.at(-1);
if (!own.length || !added("MERGE_HEAD").length || !last || !fork) {
  console.log("Nothing to move: only one side of the merge added migrations.");
  process.exit(0);
}

const sameName = own.filter(({ tag }) =>
  merged.entries.some((entry) => entry.tag === tag),
);
if (sameName.length)
  refuse(`Both sides added ${sameName.map(sqlFile).join(", ")}. ${BY_HAND}`);

// A stray file could be overwritten below, and Drizzle would generate the next
// migration from a stray snapshot.
const listed = [...merged.entries, ...own].flatMap((entry) => [
  sqlFile(entry),
  snapshotFile(entry),
]);
const strays = git(
  "ls-files",
  "--cached",
  "--others",
  "--",
  ":(glob)*.sql",
  ":(glob)meta/*_snapshot.json",
)
  .split("\n")
  .filter((path) => path && !listed.includes(path));
if (strays.length)
  refuse(
    `Neither journal lists these files in packages/db/migrations. Move them out until the merge is committed:\n${strays.join("\n")}`,
  );

// Neither an edit nor a conflict may end up in a migration, staged or not.
for (const [side, entries] of [
  ["HEAD", own],
  ["MERGE_HEAD", merged.entries],
] as const) {
  const files = entries.map(sqlFile);
  const edited =
    git("diff", "--name-only", side, "--", ...files) ||
    git("diff", "--name-only", "--cached", side, "--", ...files);
  if (edited)
    refuse(
      `These differ from what ${side} committed:\n${edited}If this command already ran, commit the merge. If you edited them, undo that.`,
    );
}

// Drizzle rejects a second promise when it can't ask about a rename. The first
// one is caught below.
process.on("unhandledRejection", () => {});

const forkSnapshot = snapshotAt(base, fork);
const mergedSnapshot = snapshotAt("MERGE_HEAD", last);
const moves: { from: Entry; to: Entry; snapshot: Snapshot }[] = [];
let previous = mergedSnapshot;

for (const [index, from] of own.entries()) {
  const idx = last.idx + 1 + index;
  const to = {
    ...from,
    idx,
    tag: from.tag.replace(/^\d+/, String(idx).padStart(4, "0")),
    // Drizzle skips a migration that isn't newer than the last one, which
    // another computer's clock may have dated in the future.
    when: Math.max(Date.now(), last.when + 1) + index,
  };

  // The same on every side of the merge below, which would refuse to pick one.
  const ids = { id: crypto.randomUUID(), prevId: previous.id };
  const withIds = (value: Snapshot) => ({ ...value, ...ids });
  let snapshot: Snapshot;
  let sql: string;
  try {
    // The last one comes from the schema, so the SQL also shows a mistake in
    // an earlier one, or a change lost while resolving the schema.
    snapshot =
      index === own.length - 1
        ? generateDrizzleJson(
            await import("../schema"),
            undefined,
            undefined,
            "snake_case",
          )
        : (merge(
            withIds(forkSnapshot),
            withIds(snapshotAt("HEAD", from)),
            withIds(mergedSnapshot),
          ) as Snapshot);
    snapshot = withIds(snapshot);
    // Asks about a possible rename, and throws without a terminal. A wrong
    // answer gives other SQL.
    const statements = await generateMigration(
      previous as Parameters<typeof generateMigration>[0],
      snapshot as Parameters<typeof generateMigration>[1],
    );
    sql = statements.join("--> statement-breakpoint\n");
  } catch (error) {
    if (String(error).includes("require a TTY"))
      refuse(
        `Drizzle needs to ask whether a table or column was renamed. If ${from.tag} renames one, run this in a terminal. If not, one was lost: check how you resolved packages/db/schema, index.ts included.`,
      );
    refuse(`Could not generate ${from.tag} again: ${error}\n${BY_HAND}`);
  }
  if (sql !== show("HEAD", sqlFile(from)))
    refuse(
      `${from.tag} has other SQL than Drizzle generates after the merge:\n\n${sql || "(nothing)"}\n\nIf a change is missing or undone, check how you resolved packages/db/schema, index.ts included. If the schema has a change without a migration, take it out until the merge is committed. If the migration has SQL written by hand: ${BY_HAND}`,
    );
  moves.push({ from, to, snapshot });
  previous = snapshot;
}

// The merged side's snapshots replace the branch's with the same number.
for (const entry of merged.entries.slice(shared.length))
  writeFileSync(snapshotFile(entry), show("MERGE_HEAD", snapshotFile(entry)));
// Last first, because a new name can be the old name of the next one.
for (const { from, to, snapshot } of moves.toReversed()) {
  renameSync(sqlFile(from), sqlFile(to));
  writeJson(snapshotFile(to), snapshot);
}
writeJson("meta/_journal.json", {
  ...merged,
  entries: [...merged.entries, ...moves.map(({ to }) => to)],
});
const touched = moves.flatMap(({ from, to }) => [sqlFile(from), sqlFile(to)]);
git("add", "--all", "--", "meta", ...touched);

console.log(`Moved on top of ${ref}, with the same SQL, and staged:

${moves.map(({ from, to }) => `  ${from.tag} → ${to.tag}`).join("\n")}

Check with \`bun db:check && bun run test --run\`, then commit the merge.

If your local database ran them under the old numbers, \`bun db:migrate\` can fail on it. In a worktree, this creates it again, without its data:

  bun db:drop && bun db:migrate
`);

/** Three-way merge of snapshots. Throws where both sides changed a value. */
function merge(
  before: unknown,
  ours: unknown,
  theirs: unknown,
  path = "snapshot",
): unknown {
  if (isDeepStrictEqual(theirs, before) || isDeepStrictEqual(theirs, ours))
    return ours;
  if (isDeepStrictEqual(ours, before)) return theirs;
  if (!isRecord(ours) || !isRecord(theirs))
    throw new Error(`both sides changed ${path}`);

  const result: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
    const old = isRecord(before) ? before[key] : undefined;
    const value = merge(old, ours[key], theirs[key], `${path} > ${key}`);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The migrations that a side added after the ones both have. */
function added(side: string) {
  const { entries } = journalAt(side);
  if (!isDeepStrictEqual(entries.slice(0, shared.length), shared))
    refuse(
      `${side} edited, renumbered or removed a migration that both sides had. ${BY_HAND}`,
    );
  return entries.slice(shared.length);
}

function journalAt(side: string): Journal {
  return JSON.parse(show(side, "meta/_journal.json"));
}

function snapshotAt(side: string, entry: Entry): Snapshot {
  return JSON.parse(show(side, snapshotFile(entry)));
}

function sqlFile({ tag }: Entry) {
  return `${tag}.sql`;
}

function snapshotFile({ tag }: Entry) {
  return `meta/${tag.split("_")[0]}_snapshot.json`;
}

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function show(side: string, path: string) {
  return git("show", `${side}:./${path}`);
}

function git(...args: string[]) {
  const { stdout, stderr, success } = run(...args);
  if (!success) refuse(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.toString();
}

function run(...args: string[]) {
  return Bun.spawnSync(["git", ...args]);
}

/** Only before the first write. */
function refuse(reason: string): never {
  console.error(`Nothing was changed.\n\n${reason}`);
  process.exit(1);
}

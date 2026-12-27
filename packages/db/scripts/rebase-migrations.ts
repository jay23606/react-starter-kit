/**
 * @file Puts the branch's own migrations on top of the ones it got by merging
 * `main`, during the merge or after it.
 *
 * Moves a migration only if Drizzle generates the same SQL for it before and
 * after the move, so none is lost and no rename is guessed. Calls Drizzle's API,
 * because `drizzle-kit generate` exits with 0 even when it fails. Works out and
 * checks the whole result before it changes a file. Reads the database, never
 * writes to it. See docs/adr/0021-kit-and-project-migrations.md.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { Client, DatabaseError } from "pg";

import config from "../drizzle.config";
import { isLocalDatabase } from "./local-database";
import { diffSnapshots, mergeSnapshots } from "./merge-snapshots";
import { readAppliedMigrations, readMigrationFiles } from "./migration-history";
import { ranDiscardedMigration } from "./skipped-migrations";

type Snapshot = ReturnType<typeof generateDrizzleJson>;
type Entry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};
type Journal = { entries: Entry[] };

const MANUAL = `follow "Merge by Hand" in docs/database/migrations.md`;
// Only what Drizzle writes. A README in the folder merges like any other file.
const GENERATED = [":(glob)migrations/*.sql", "migrations/meta"];

process.chdir(join(import.meta.dir, ".."));

// Drizzle's API asks about possible renames in a terminal, and throws without
// one. An answer given here could differ from the one that wrote the SQL.
process.stdin.isTTY = false;

const ref = process.argv[2] ?? "origin/main";
if (!commit(ref)) refuse(`${ref} is not a commit. Pass the branch you merged.`);

const unresolved = git(
  "diff",
  "--name-only",
  "--relative",
  "--diff-filter=U",
  "--",
  ".",
  ":!migrations",
);
if (unresolved)
  refuse(
    `Resolve these in packages/db and \`git add\` them first:`,
    unresolved,
  );

const schema = await import("../schema").catch((error) =>
  refuse(`The schema does not load: ${error}`),
);
const current = plain(
  generateDrizzleJson(schema, undefined, undefined, config.casing),
);

const merge = findMerge();
const keep = merge?.keep ?? git("merge-base", ref, "HEAD");
const kept = journalAt(keep);
const isMerging = merge !== undefined && !merge.last;
const own = merge ? ownMigrations(merge) : [];

const problem = findProblem("migrations");
if (!problem) {
  if (!isMerging && git("diff", "--name-only", keep, ref, "--", ...GENERATED))
    refuse(`${ref} has migrations that this branch lacks. Merge it first.`);
  console.log("The migrations are already in order. Nothing to do.");
} else if (!merge) {
  refuse(
    `${problem}, and this branch has no merge of ${ref} to work from.`,
    `If you only changed the schema, run \`bun db:generate\`. Otherwise merge ${ref}, or ${MANUAL}.`,
  );
} else {
  refuseUncommittedEdits(merge);
  // The migrations are checked against these files, but the merge commits what
  // is staged.
  const unstaged = git(
    "ls-files",
    "--modified",
    "--deleted",
    "--others",
    "--exclude-standard",
    "--deduplicate",
    "--",
    "schema",
  );
  if (unstaged) refuse(`\`git add\` these schema files first:`, unstaged);
  await moveMigrations();
}
await reportDatabase();

/** The merge in progress, or the branch's last one: the side to keep and ours. */
function findMerge() {
  // `git rev-parse` would read only the first of several.
  const file = git("rev-parse", "--git-path", "MERGE_HEAD");
  const heads = readIfExists(file)?.trim().split("\n");
  if (heads) {
    // Refuses a kit update, and a feature branch merged into `main`: both keep
    // our history, not theirs.
    if (heads.length > 1 || !isAncestor(heads[0], ref))
      refuse(
        `The merge in progress is not of ${ref}. If you merged another copy of the main branch, pass its name, such as \`bun db:rebase main\`.`,
        `For a React Starter Kit update, ${MANUAL}.`,
      );
    return { keep: heads[0], ours: "HEAD" };
  }

  const last = git(
    "rev-list",
    "--first-parent",
    "--merges",
    "-1",
    `${ref}..HEAD`,
  );
  if (!last || commit(`${last}^3`) || !isAncestor(`${last}^2`, ref)) return;
  return { keep: git("rev-parse", `${last}^2`), ours: `${last}^1`, last };
}

/** The branch's migrations, once each is known to hold only generated SQL. */
function ownMigrations({ keep, ours }: { keep: string; ours: string }) {
  const base = git("merge-base", keep, ours);
  const shared = journalAt(base).length;
  for (const [side, name] of [
    [keep, ref],
    [ours, "This branch"],
  ]) {
    // Restoring one side would remove SQL that its journal doesn't list.
    const files = parseFiles(git("ls-tree", side, "migrations/"))
      .map(({ path }) => path)
      .filter((path) => path.endsWith(".sql"));
    const listed = journalAt(side).map(({ tag }) => `migrations/${tag}.sql`);
    const mismatched = [
      ...files.filter((path) => !listed.includes(path)),
      ...listed.filter((path) => !files.includes(path)),
    ];
    if (mismatched.length)
      refuse(
        `${name} has a journal that does not match its migration files:`,
        mismatched.join("\n"),
        `Undo the commit that broke it, or ${MANUAL}.`,
      );
    const isAppendOnly =
      Bun.deepEquals(journalAt(side).slice(0, shared), journalAt(base)) &&
      !git(
        "diff",
        "--name-only",
        "--diff-filter=a",
        base,
        side,
        "--",
        GENERATED[0],
      );
    if (!isAppendOnly)
      refuse(
        `${name} edited, renumbered or removed a migration that both sides had.`,
        `In your project, ${MANUAL}. In React Starter Kit itself, follow .github/CONTRIBUTING.md.`,
      );
  }

  const entries = journalAt(ours);
  return entries.slice(shared).map((entry, index) => ({
    entry,
    sql: show(ours, `${entry.tag}.sql`),
    before: snapshotAt(ours, entries[shared + index - 1]),
    after: snapshotAt(ours, entry),
  }));
}

/** Refuses to replace SQL that no commit holds. */
function refuseUncommittedEdits({
  keep,
  ours,
  last,
}: NonNullable<ReturnType<typeof findMerge>>) {
  const untracked = git("ls-files", "--others", "--", "migrations");
  if (untracked) refuse(`Commit or remove these files first:`, untracked);

  if (last) {
    if (git("status", "--porcelain", "--", "migrations"))
      refuse(`Commit or undo your changes in packages/db/migrations first.`);
    if (git("diff", "--name-only", last, "HEAD", "--", ...GENERATED))
      refuse(
        `Migrations changed after the merge of ${ref}, in a later commit.`,
        `If you only changed the schema since then, run \`bun db:generate\`. Otherwise undo that commit's changes to the migrations, or ${MANUAL}.`,
      );
  }

  // Resolving a conflict changes the journal and the snapshots, which are
  // rebuilt here, but SQL must come unchanged from one of the sides. After a
  // merge this finds SQL that was edited in the merge commit.
  const committed = [keep, ours].flatMap((side) =>
    parseFiles(git("ls-tree", "-r", side, "migrations")),
  );
  // Under its own name, or under a new one that replaces it: a second file with
  // the same SQL runs it twice, which can be meant.
  const isCommitted = (path: string, blob: string) =>
    committed.some(
      (file) =>
        file.blob === blob && (file.path === path || !existsSync(file.path)),
    );
  // If both sides added a file with this name, Git wrote conflict markers,
  // whose labels depend on how the merge was started.
  const withoutLabels = (text: string) =>
    text.replace(/^([<>|]{7}) .*$/gm, "$1").replaceAll("\r\n", "\n");
  const [conflicted] = spawnGit("merge-tree", "--write-tree", ours, keep)
    .stdout.toString()
    .split("\n");
  const isKnown = (path: string) =>
    isCommitted(path, git("hash-object", path)) ||
    withoutLabels(readFileSync(path, "utf8")) ===
      withoutLabels(tryGit("show", `${conflicted}:./${path}`) ?? "");
  const edited = [
    ...parseFiles(git("ls-files", "--stage", "--", GENERATED[0]))
      .filter(({ path, blob }) => !isCommitted(path, blob))
      .map(({ path }) => path),
    ...sqlFiles("migrations")
      .map((name) => `migrations/${name}`)
      .filter((path) => !isKnown(path)),
  ];
  if (edited.length)
    refuse(
      `These migrations have edits that neither side of the merge committed:`,
      [...new Set(edited)].join("\n"),
      `Undo the edits and add the SQL again after this command. If an earlier run wrote the file, remove it.`,
    );
}

async function moveMigrations() {
  const temp = mkdtempSync(join(tmpdir(), "db-rebase-"));
  // Also on `process.exit()`, which skips `finally`.
  process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
  const folder = join(temp, "migrations");
  mkdirSync(join(folder, "meta"), { recursive: true });
  for (const path of git(
    "ls-tree",
    "-r",
    "--name-only",
    keep,
    "migrations",
  ).split("\n"))
    if (/^migrations\/([^/]+\.sql|meta\/[^/]+\.json)$/.test(path))
      writeFileSync(
        join(temp, path),
        show(keep, path.slice("migrations/".length)),
      );

  const journal: Journal = readJson(join(folder, "meta/_journal.json"));
  let latest = snapshotAt(keep, kept.at(-1)!);
  const moved: string[] = [];

  for (const { entry, sql, before, after } of own) {
    if ((await generate(before, after)) !== sql)
      refuse(
        `${entry.tag} is not what Drizzle generates for its schema change: it has SQL written by hand, or a possible rename.`,
        `To keep that, ${MANUAL}.`,
      );

    const conflicts: string[] = [];
    const next = {
      ...(mergeSnapshots(
        definitions(before),
        definitions(after),
        definitions(latest),
        conflicts,
      ) as Snapshot),
      id: after.id,
      prevId: latest.id,
      _meta: after._meta,
    };
    if (conflicts.length)
      refuse(
        `${entry.tag} and ${ref} changed the same definitions:`,
        conflicts.join("\n"),
        `To combine them, ${MANUAL}.`,
      );
    if ((await generate(latest, next)) !== sql)
      refuse(
        `${entry.tag} would need other SQL on top of ${ref}. To write it, ${MANUAL}.`,
      );

    const previous = journal.entries.at(-1)!;
    const idx = previous.idx + 1;
    const prefix = String(idx).padStart(4, "0");
    const tag = entry.tag.replace(/^\d+/, prefix);
    // Drizzle skips a migration that isn't newer than the last one, which
    // another computer's clock may have dated in the future.
    const when = Math.max(Date.now(), previous.when + 1);
    journal.entries.push({ ...entry, idx, when, tag });
    writeJson(join(folder, `meta/${prefix}_snapshot.json`), next);
    writeFileSync(join(folder, `${tag}.sql`), sql);
    moved.push(entry.tag === tag ? tag : `${entry.tag} → ${tag}`);
    latest = next;
  }
  writeJson(join(folder, "meta/_journal.json"), journal);

  const differences = diffSnapshots(definitions(latest), definitions(current));
  if (differences.length)
    refuse(
      `The schema is not ${ref} plus this branch's migrations. It differs in:`,
      differences.join("\n"),
      `Check how you resolved packages/db/schema, index.ts included. If the change is deliberate and has no migration yet, take it out, run this command, then put it back and run \`bun db:generate\`.`,
    );
  const problem = findProblem(folder);
  if (problem) refuse(`${problem}.`);
  const check = Bun.spawnSync(
    [
      "bun",
      "--bun",
      "drizzle-kit",
      "check",
      "--dialect",
      config.dialect,
      // Drizzle Kit puts `./` in front of any path.
      "--out",
      relative(".", folder),
    ],
    { stderr: "pipe" },
  );
  if (!check.success)
    refuse(
      `The result does not pass \`drizzle-kit check\`:`,
      `${check.stdout}${check.stderr}`,
    );

  git(
    "restore",
    `--source=${keep}`,
    "--staged",
    "--worktree",
    "--",
    ...GENERATED,
  );
  cpSync(folder, "migrations", { recursive: true });
  git("add", "--", ...GENERATED);

  if (moved.length)
    console.log(
      `Moved on top of ${ref}, with the same SQL:\n\n${indent(moved.join("\n"))}\n`,
    );
  else
    console.log(`Restored the migrations of ${ref}; this branch has none.\n`);
  console.log(
    `Staged packages/db/migrations. Commit it${isMerging ? " with the merge" : ""} after \`bun run test --run\`.`,
  );
}

/** Why Drizzle can't use the history in a folder as it is, if so. */
function findProblem(folder: string) {
  let entries: Entry[];
  try {
    entries = readJson<Journal>(join(folder, "meta/_journal.json")).entries;
  } catch {
    return "The journal is missing or has conflicts";
  }
  const listed = entries.map(({ tag }) => `${tag}.sql`);
  if (!Bun.deepEquals(listed.toSorted(), sqlFiles(folder).toSorted()))
    return "The journal does not list the same migrations as the folder";
  // Drizzle generates the next migration from the last snapshot in the folder.
  const snapshots = entries.map((entry) => snapshotPath(entry));
  if (
    readdirSync(join(folder, "meta")).some(
      (name) =>
        name.endsWith("_snapshot.json") && !snapshots.includes(`meta/${name}`),
    )
  )
    return "The folder has a snapshot that the journal does not list";
  if (!Bun.deepEquals(entries.slice(0, kept.length), kept))
    return `The journal does not start with the migrations of ${ref}`;
  const sqlOf = (tag: string) =>
    readFileSync(join(folder, `${tag}.sql`), "utf8");
  if (kept.some(({ tag }) => sqlOf(tag) !== show(keep, `${tag}.sql`)))
    return `A migration differs from the one in ${ref}`;
  const added = entries.slice(kept.length);
  // In order, and one file each: two data migrations can hold the same SQL.
  let found = 0;
  for (const { tag } of added) if (sqlOf(tag) === own[found]?.sql) found++;
  if (found < own.length) return "A migration of this branch is missing";

  let previous = entries[kept.length - 1];
  let latest = snapshotIn(folder, previous);
  for (const entry of added) {
    const snapshot = snapshotIn(folder, entry);
    if (
      !latest ||
      snapshot?.prevId !== latest.id ||
      entry.when <= previous.when
    )
      return `${entry.tag} does not follow ${previous.tag}`;
    [previous, latest] = [entry, snapshot];
  }
  if (
    !latest ||
    diffSnapshots(definitions(latest), definitions(current)).length
  )
    return "The newest snapshot does not match the schema";
}

async function reportDatabase() {
  const url = process.env.DATABASE_URL!;
  if (!isLocalDatabase(url)) {
    console.log(
      "Did not check the development database, because it is not local.",
    );
    return;
  }
  const { database, host, port, user } = new Client(url);
  try {
    if (
      !ranDiscardedMigration(
        readMigrationFiles(),
        await readAppliedMigrations(),
      )
    )
      return;
  } catch (error) {
    const isMissing = error instanceof DatabaseError && error.code === "3D000";
    if (!isMissing)
      console.log(
        `Could not check whether database ${database} ran an old version: ${error}`,
      );
    return;
  }
  const isLinked =
    git("rev-parse", "--absolute-git-dir") !==
    git("rev-parse", "--path-format=absolute", "--git-common-dir");
  const drop = isLinked
    ? "bun db:drop"
    : `dropdb -h ${host} -p ${port} -U ${user} ${database}`;
  console.log(
    `\nDatabase ${database} ran a migration that is no longer in the history, so \`bun db:migrate\` can fail on it. If you don't need its data, create it again:\n\n  ${drop} && bun db:migrate\n`,
  );
}

/** The SQL file Drizzle writes for a change, or undefined if it has to ask. */
async function generate(before: Snapshot, after: Snapshot) {
  try {
    const statements = await generateMigration(before, after);
    return statements.join("--> statement-breakpoint\n");
  } catch (error) {
    if (String(error).includes("Interactive prompts require a TTY")) return;
    throw error;
  }
}

/** What a snapshot says about the schema, without its place in the history. */
function definitions({ id, prevId, _meta, ...rest }: Snapshot) {
  return rest;
}

/** Parses the output of `git ls-tree` and `git ls-files --stage`. */
function parseFiles(output: string) {
  return [...output.matchAll(/\b([0-9a-f]{40,64})\b.*\t(.+)$/gm)].map(
    ([, blob, path]) => ({ blob, path }),
  );
}

function journalAt(side: string) {
  return (JSON.parse(show(side, "meta/_journal.json")) as Journal).entries;
}

function snapshotAt(side: string, entry: Entry): Snapshot {
  return JSON.parse(show(side, snapshotPath(entry)));
}

function snapshotIn(folder: string, entry: Entry) {
  const text = readIfExists(join(folder, snapshotPath(entry)));
  return text && (JSON.parse(text) as Snapshot);
}

function snapshotPath({ tag }: Entry) {
  return `meta/${tag.split("_")[0]}_snapshot.json`;
}

function sqlFiles(folder: string) {
  return readdirSync(folder).filter((name) => name.endsWith(".sql"));
}

function show(side: string, path: string) {
  return gitRaw("show", `${side}:./migrations/${path}`);
}

function commit(name: string) {
  return tryGit("rev-parse", "--verify", "--quiet", `${name}^{commit}`);
}

function isAncestor(a: string, b: string) {
  return tryGit("merge-base", "--is-ancestor", a, b) !== undefined;
}

function git(...args: string[]) {
  return gitRaw(...args).trim();
}

function spawnGit(...args: string[]) {
  return Bun.spawnSync(["git", ...args]);
}

function tryGit(...args: string[]) {
  const { stdout, success } = spawnGit(...args);
  return success ? stdout.toString() : undefined;
}

function gitRaw(...args: string[]) {
  const { stdout, stderr, success } = spawnGit(...args);
  if (!success) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.toString();
}

function readIfExists(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return;
    throw error;
  }
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** As Drizzle Kit writes it, without a final newline. */
function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** Without `undefined` values, as a snapshot file has it. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function indent(text: string) {
  return text.trim().replace(/^/gm, "  ");
}

/** Only before the first change to the working tree. */
function refuse(reason: string, ...details: string[]): never {
  // Lists are indented; sentences are not.
  const lines = details.map((text) =>
    /[.]$/.test(text) ? text : indent(text),
  );
  console.error(
    ["", "Nothing was changed.", reason, ...lines, ""].join("\n\n").trim(),
  );
  process.exit(1);
}

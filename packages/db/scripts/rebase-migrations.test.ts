import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";

// The script acts on the checkout it lives in, so each test runs a copy in a
// temporary repository, where `main` and `HEAD` each added a migration.
// Node APIs only: `coverage` runs Vitest on Node.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const source = join(import.meta.dirname, "..");
let repo: string;
let db: string;

function run(...command: string[]) {
  const [file, ...args] = command;
  const { PATH, HOME } = process.env;
  const { status, stdout, stderr } = spawnSync(file, args, {
    cwd: db,
    // Personal and system Git settings, such as commit signing, must not apply.
    env: {
      PATH,
      HOME,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      DATABASE_ENV: "development",
    },
    encoding: "utf8",
  });
  return { status, output: stdout + stderr };
}

function ok(...command: string[]) {
  const { status, output } = run(...command);
  expect(status, output).toBe(0);
  return output;
}

const git = (...args: string[]) => ok("git", ...args);
const rebase = (...args: string[]) =>
  run("bun", "scripts/rebase-migrations.ts", ...args);
const read = (path: string) => readFileSync(join(db, path), "utf8");
const write = (path: string, text: string) =>
  writeFileSync(join(db, path), text);
const entries = (): { tag: string; when: number }[] =>
  JSON.parse(read("migrations/meta/_journal.json")).entries;
const tags = () => entries().map(({ tag }) => tag);

function commitAll(message: string) {
  git("add", "--all", ".");
  git("commit", "--message", message);
}

/** A schema file of its own, exported from the barrel. */
function writeTable(name: string, columns = "") {
  write(
    `schema/${name}.ts`,
    `import { pgTable, text } from "drizzle-orm/pg-core";\n` +
      `export const ${name} = pgTable("${name}", { id: text().primaryKey(), ${columns} });\n`,
  );
  if (!read("schema/index.ts").includes(`"./${name}"`))
    appendFileSync(join(db, "schema/index.ts"), `export * from "./${name}";\n`);
}

function generate(name: string) {
  ok("bun", "--bun", "drizzle-kit", "generate", "--name", name);
}

function addTable(name: string) {
  writeTable(name);
  generate(name);
  commitAll(name);
}

/** Merges and keeps both sides of the barrel, as a person would. */
function mergeMain() {
  run("git", "merge", "--no-commit", "--no-ff", "main");
  write(
    "schema/index.ts",
    read("schema/index.ts").replace(/^[<>=]{7}.*\n/gm, ""),
  );
  git("add", "schema");
}

/** Expects a refusal that leaves the index and the working tree alone. */
function expectRefusal(message: string, ...args: string[]) {
  const state = () => [
    git("status", "--porcelain"),
    git("ls-files", "--stage"),
    readdirSync(join(db, "migrations"), { recursive: true }).toSorted(),
    readdirSync(join(db, "migrations"))
      .filter((name) => name.endsWith(".sql"))
      .map((name) => read(`migrations/${name}`)),
    read("migrations/meta/_journal.json"),
  ];
  const before = state();
  const { status, output } = rebase(...args);
  expect(output).toContain(message);
  expect(output).toContain("Nothing was changed.");
  expect(status).toBe(1);
  expect(state()).toEqual(before);
}

const temp = () =>
  realpathSync(mkdtempSync(join(tmpdir(), "rebase-migrations-")));
const use = (path: string) => {
  repo = path;
  db = join(repo, "packages/db");
};
let template: string;

beforeAll(() => {
  template = temp();
  use(template);
  cpSync(join(source, "scripts"), join(db, "scripts"), { recursive: true });
  cpSync(join(source, "drizzle.config.ts"), join(db, "drizzle.config.ts"));
  symlinkSync(join(source, "node_modules"), join(db, "node_modules"));
  // Nothing listens on port 1, so no test can reach a real database.
  writeFileSync(
    join(repo, ".env"),
    "DATABASE_URL=postgres://postgres@localhost:1/example\n",
  );
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  git("init", "--initial-branch=main", repo);
  mkdirSync(join(db, "schema"));
  write("schema/index.ts", "");
  addTable("origin");
  git("switch", "--create", "feature");
  git("switch", "main");
  addTable("alpha");
  git("switch", "feature");
});

beforeEach(() => {
  use(temp());
  cpSync(template, repo, { recursive: true, verbatimSymlinks: true });
});

afterEach(() => rmSync(repo, { recursive: true }));
afterAll(() => rmSync(template, { recursive: true }));

test("moves the branch's migrations on top during a merge", () => {
  addTable("beta");
  const sql = read("migrations/0001_beta.sql");
  addTable("gamma");
  mergeMain();

  const { status, output } = rebase("main");
  expect(status, output).toBe(0);
  expect(output).toContain("0001_beta → 0002_beta");
  expect(output).toContain("Could not check whether database example ran");
  expect(tags()).toEqual([
    "0000_origin",
    "0001_alpha",
    "0002_beta",
    "0003_gamma",
  ]);
  expect(read("migrations/0002_beta.sql")).toBe(sql);
  expect(git("diff", "--name-only", "--diff-filter=U")).toBe("");
  expect(git("diff", "main", "--", "migrations/0001_alpha.sql")).toBe("");
  ok("bun", "--bun", "drizzle-kit", "check");

  // Drizzle finds nothing left to generate, and a second run nothing to do.
  git("commit", "--message", "merge");
  generate("nothing");
  expect(tags()).toHaveLength(4);
  expect(rebase("main").output).toContain("already in order");
});

test("repairs a merge that was committed with only main's journal", () => {
  addTable("beta");
  mergeMain();
  git("checkout", "--theirs", "migrations/meta");
  git("rm", "--force", "migrations/0001_beta.sql");
  // A leftover, from which Drizzle would generate the next migration.
  write("migrations/meta/0009_snapshot.json", "{}");
  commitAll("merge");
  write("notes.txt", "");
  commitAll("unrelated");

  const { status, output } = rebase("main");
  expect(status, output).toBe(0);
  expect(tags()).toEqual(["0000_origin", "0001_alpha", "0002_beta"]);
  expect(existsSync(join(db, "migrations/meta/0009_snapshot.json"))).toBe(
    false,
  );
});

test("reports a snapshot that the journal does not list", () => {
  write("migrations/meta/0009_snapshot.json", "{}");
  commitAll("stray");
  expectRefusal("a snapshot that the journal does not list", "main");
});

test("refuses a branch whose journal lacks one of its migrations", () => {
  write("migrations/0001_data.sql", "SELECT 1;");
  commitAll("unlisted");
  addTable("beta");
  mergeMain();
  expectRefusal("migrations/0001_data.sql", "main");
});

test("refuses a schema that is not staged", () => {
  addTable("beta");
  mergeMain();
  const barrel = read("schema/index.ts");
  write("schema/index.ts", barrel.replace(/.*alpha.*\n/, ""));
  git("add", "schema");
  write("schema/index.ts", barrel);
  expectRefusal("schema files first", "main");
});

test("moves a migration that has the same file name as one on main", () => {
  writeTable("beta");
  generate("alpha");
  commitAll("beta");
  mergeMain();
  const conflict = read("migrations/0001_alpha.sql");
  expect(conflict).toContain("<<<<<<<");

  // An edit that only removes lines, so each one left is in a commit.
  write("migrations/0001_alpha.sql", conflict.replace(/^=.*\n/m, ""));
  expectRefusal("migrations/0001_alpha.sql", "main");
  write("migrations/0001_alpha.sql", conflict);

  const { status, output } = rebase("main");
  expect(status, output).toBe(0);
  expect(tags()).toEqual(["0000_origin", "0001_alpha", "0002_alpha"]);
  expect(read("migrations/0002_alpha.sql")).toContain('"beta"');
});

test("dates a migration after one from a clock that runs ahead", () => {
  git("switch", "main");
  const journal = JSON.parse(read("migrations/meta/_journal.json"));
  const future = Date.now() + 86_400_000;
  journal.entries[1].when = future;
  write("migrations/meta/_journal.json", JSON.stringify(journal, null, 2));
  commitAll("ahead");
  git("switch", "feature");
  addTable("beta");
  mergeMain();

  expect(rebase("main").status).toBe(0);
  expect(entries()[2].when).toBe(future + 1);
});

test("refuses SQL written by hand", () => {
  writeTable("beta");
  generate("beta");
  appendFileSync(
    join(db, "migrations/0001_beta.sql"),
    `--> statement-breakpoint\nINSERT INTO "beta" VALUES ('a');`,
  );
  commitAll("beta");
  mergeMain();
  expectRefusal("SQL written by hand", "main");
});

test("refuses a discarded data migration even if the history looks complete", () => {
  ok("bun", "--bun", "drizzle-kit", "generate", "--custom", "--name", "data");
  commitAll("data");
  mergeMain();
  git("checkout", "main", "--", "migrations");
  git("rm", "--force", "migrations/0001_data.sql");
  expectRefusal("SQL written by hand", "main");
});

test("notices that one of two identical migrations is missing", () => {
  const custom = ["drizzle-kit", "generate", "--custom", "--name"];
  ok("bun", "--bun", ...custom, "first");
  ok("bun", "--bun", ...custom, "second");
  commitAll("data");
  mergeMain();
  git("checkout", "main", "--", "migrations");
  git(
    "rm",
    "--force",
    "migrations/0001_first.sql",
    "migrations/0002_second.sql",
  );
  ok("bun", "--bun", ...custom, "first");
  git("add", "migrations");
  expectRefusal("SQL written by hand", "main");
});

test("refuses a possible rename", () => {
  writeTable("origin", "before: text()");
  generate("before");
  commitAll("before");
  // As if a terminal had answered that this is not a rename.
  writeTable("origin", "after: text()");
  ok("bun", "--bun", "drizzle-kit", "generate", "--custom", "--name", "after");
  const snapshot = JSON.parse(read("migrations/meta/0002_snapshot.json"));
  const { columns } = snapshot.tables["public.origin"];
  columns.after = { ...columns.before, name: "after" };
  delete columns.before;
  write(
    "migrations/meta/0002_snapshot.json",
    JSON.stringify(snapshot, null, 2),
  );
  commitAll("after");
  mergeMain();
  expectRefusal("a possible rename", "main");
});

test("refuses unresolved schema conflicts", () => {
  addTable("beta");
  run("git", "merge", "--no-commit", "main");
  expectRefusal("schema/index.ts", "main");
});

test("refuses migration edits that are not committed", () => {
  addTable("beta");
  mergeMain();
  const path = join(db, "migrations/0001_beta.sql");
  const sql = readFileSync(path);
  appendFileSync(path, "\nSELECT 1;");
  expectRefusal("migrations/0001_beta.sql", "main");

  // Only in the index, from which `git add` would remove it.
  git("add", "migrations/0001_beta.sql");
  writeFileSync(path, sql);
  expectRefusal("migrations/0001_beta.sql", "main");

  git("add", "migrations/0001_beta.sql");
  write("migrations/0002_data.sql", "SELECT 1;");
  expectRefusal("migrations/0002_data.sql", "main");

  // The same SQL a second time.
  write("migrations/0002_data.sql", sql.toString());
  git("add", "migrations/0002_data.sql");
  expectRefusal("migrations/0002_data.sql", "main");
});

test("refuses a schema that lost one side's change", () => {
  addTable("beta");
  mergeMain();
  write(
    "schema/index.ts",
    read("schema/index.ts").replace(`export * from "./alpha";\n`, ""),
  );
  git("add", "schema");
  expectRefusal("tables > public.alpha", "main");
});

test("refuses when both sides changed the same definition", () => {
  writeTable("alpha", "other: text()");
  generate("alpha");
  commitAll("alpha");
  run("git", "merge", "--no-commit", "main");
  git("checkout", "--ours", "schema");
  git("add", "schema");
  expectRefusal("changed the same definitions", "main");
});

test("refuses a side that rewrote a shared migration", () => {
  git("switch", "main");
  appendFileSync(join(db, "migrations/0000_origin.sql"), "\n-- edited");
  commitAll("rewrite");
  git("switch", "feature");
  addTable("beta");
  mergeMain();
  expectRefusal("main edited, renumbered or removed", "main");
});

test("refuses when the merge is not of the main branch, or there is none", () => {
  addTable("beta");
  expectRefusal("Merge it first", "main");
  expectRefusal("origin/main is not a commit");

  git("switch", "main");
  run("git", "merge", "--no-commit", "feature");
  git("checkout", "--theirs", "schema");
  git("add", "schema");
  expectRefusal("not of main", "main");
});

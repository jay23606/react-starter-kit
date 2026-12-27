import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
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

test("moves several migrations, each with its own SQL", () => {
  // As one migration, this would leave existing rows without a value.
  writeTable("origin", `plan: text().default("free")`);
  generate("plan");
  writeTable("origin", "plan: text()");
  generate("no-default");
  addTable("beta");
  const names = ["plan", "no-default", "beta"];
  const sql = names.map((name, i) =>
    read(`migrations/000${i + 1}_${name}.sql`),
  );
  mergeMain();

  const { status, output } = rebase("main");
  expect(status, output).toBe(0);
  expect(output).toContain("0001_plan → 0002_plan");
  const moved = names.map((name, i) => `000${i + 2}_${name}`);
  expect(tags()).toEqual(["0000_origin", "0001_alpha", ...moved]);
  expect(moved.map((tag) => read(`migrations/${tag}.sql`))).toEqual(sql);

  // Everything is staged, and Drizzle accepts the history and has nothing to add.
  expect(git("diff", "--name-only")).toBe("");
  git("commit", "--message", "merge");
  ok("bun", "--bun", "drizzle-kit", "check");
  generate("nothing");
  expect(git("status", "--porcelain", ".")).toBe("");
});

test("moves a change to a table that main also changed", () => {
  git("switch", "main");
  writeTable("origin", "theirs: text()");
  generate("theirs");
  commitAll("theirs");
  git("switch", "feature");
  writeTable("origin", "ours: text()");
  generate("ours");
  commitAll("ours");
  mergeMain();
  writeTable("origin", "theirs: text(), ours: text()");
  git("add", "schema");

  const { status, output } = rebase("main");
  expect(status, output).toBe(0);
  expect(tags().at(-1)).toBe("0003_ours");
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

  const { status, output } = rebase("main");
  expect(status, output).toBe(0);
  expect(entries()[2].when).toBe(future + 1);
});

test("has nothing to move if only one side added migrations", () => {
  write("notes.txt", "");
  commitAll("notes");
  mergeMain();
  const { status, output } = rebase("main");
  expect(status, output).toBe(0);
  expect(output).toContain("Nothing to move");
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
  expectRefusal("0001_beta has other SQL than Drizzle generates", "main");
});

test("refuses a data migration among generated ones", () => {
  ok("bun", "--bun", "drizzle-kit", "generate", "--custom", "--name", "data");
  commitAll("data");
  addTable("beta");
  mergeMain();
  expectRefusal("0001_data has other SQL than Drizzle generates", "main");
});

test("refuses a possible rename without a terminal", () => {
  git("switch", "main");
  writeTable("origin", "before: text()");
  generate("before");
  commitAll("before");
  git("switch", "--create", "rename");
  // The files of an answered rename question.
  ok("bun", "--bun", "drizzle-kit", "generate", "--custom", "--name", "after");
  writeTable("origin", "after: text()");
  write(
    "migrations/0003_after.sql",
    `ALTER TABLE "origin" RENAME COLUMN "before" TO "after";`,
  );
  commitAll("after");
  git("switch", "main");
  addTable("gamma");
  git("switch", "rename");
  mergeMain();
  expectRefusal("If 0003_after renames one, run this in a terminal", "main");
});

test("refuses edits to a migration, staged or not", () => {
  addTable("beta");
  mergeMain();
  for (const name of ["0001_alpha.sql", "0001_beta.sql"]) {
    const sql = read(`migrations/${name}`);
    write(`migrations/${name}`, `${sql}\nSELECT 1;`);
    expectRefusal(name, "main");

    // Only in the index, where staging the result would replace it.
    git("add", `migrations/${name}`);
    write(`migrations/${name}`, sql);
    expectRefusal(name, "main");
    git("add", `migrations/${name}`);
  }
});

test.each(["0002_beta.sql", "meta/0009_snapshot.json"])(
  "refuses a stray %s, also one that is only staged",
  (name) => {
    addTable("beta");
    mergeMain();
    write(`migrations/${name}`, "SELECT 1;");
    expectRefusal(name, "main");
    git("add", `migrations/${name}`);
    rmSync(join(db, "migrations", name));
    expectRefusal(name, "main");
  },
);

test("refuses a file name that both sides used, even with the same SQL", () => {
  addTable("alpha");
  mergeMain();
  expectRefusal("Both sides added 0001_alpha.sql", "main");
});

test("refuses a schema that is unresolved, not staged or lost a change", () => {
  addTable("beta");
  run("git", "merge", "--no-commit", "main");
  expectRefusal("schema/index.ts", "main");

  write(
    "schema/index.ts",
    `export * from "./origin";\nexport * from "./beta";`,
  );
  git("add", "schema");
  expectRefusal("one was lost: check how you resolved", "main");

  write(
    "schema/index.ts",
    `export * from "./origin";\nexport * from "./alpha";`,
  );
  git("add", "schema");
  expectRefusal("(nothing)", "main");

  appendFileSync(join(db, "schema/index.ts"), `\nexport * from "./beta";`);
  expectRefusal("schema/index.ts", "main");
});

test("refuses when both sides changed the same definition", () => {
  writeTable("origin", "plan: text()");
  generate("plan");
  addTable("beta");
  git("switch", "main");
  writeTable("origin", "plan: text().notNull()");
  generate("plan-required");
  commitAll("plan");
  git("switch", "feature");
  mergeMain();
  git("checkout", "--theirs", "schema/origin.ts");
  git("add", "schema");
  expectRefusal("both sides changed", "main");
});

test("refuses a side that renumbered a shared migration", () => {
  git("switch", "main");
  const journal = read("migrations/meta/_journal.json");
  write("migrations/meta/_journal.json", journal.replace("0000_", "0000_new_"));
  git("mv", "migrations/0000_origin.sql", "migrations/0000_new_origin.sql");
  commitAll("rename");
  git("switch", "feature");
  addTable("beta");
  mergeMain();
  expectRefusal("MERGE_HEAD edited, renumbered or removed", "main");
});

test("refuses without a merge, or with one that keeps the other history", () => {
  addTable("beta");
  expectRefusal("No merge is in progress", "main");

  // A branch cut from `main` that others merge into.
  git("switch", "--create", "integration", "main");
  run("git", "merge", "--no-commit", "feature");
  expectRefusal("not of main", "main");
});

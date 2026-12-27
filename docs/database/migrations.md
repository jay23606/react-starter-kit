# Migrations

Drizzle Kit generates SQL migrations by diffing your TypeScript schema against the latest snapshot. Migration files live in `packages/db/migrations/` alongside a journal that lists them in order. Each database records which ones it has applied.

## Workflow

**1. Edit the schema** in `packages/db/schema/`.

**2. Generate a migration:**

```bash
bun db:generate
```

This produces a numbered SQL file (e.g., `0001_add_product_table.sql`) in `packages/db/migrations/`.

**3. Review the generated SQL.** Drizzle Kit's output is generally correct, but always check for destructive operations – column drops, type changes, or data loss.

**4. Apply the migration:**

```bash
bun db:migrate
```

**5. Verify in Drizzle Studio:**

```bash
bun db:studio
```

## Push vs Migrate

| Command | What it does | Use when |
| --- | --- | --- |
| `bun db:migrate` | Applies pending migrations to the development DB | Local and shared development |
| `bun db:migrate:<env>` | Applies pending migrations to named DB | Staging and production |
| `bun db:push` | Syncs schema directly, no migration files | Local development, rapid prototyping |

Use `push` only for a disposable prototyping database. It is faster because it skips migration file generation, but it records nothing in the migration history.

> [!WARNING]
> Running `bun db:migrate` on a database created with `push` fails, because it starts from the first migration and the tables already exist. Drop the local database first; `db:migrate` creates it again.

## Targeting Environments

To migrate another database, run `bun db:migrate:staging` or `bun db:migrate:production`. Each reads only its own `.env.<environment>.local` file and fails if that file is missing. See [Environment Targeting](./index.md#environment-targeting).

## Merging Schema Changes

After a merge, Drizzle can skip a migration without an error. It runs only those whose `when` in `meta/_journal.json` is later than the newest one the database ran, so it misses a file that changed after it ran or that is older. `bun db:migrate` refuses to run in both cases.

Git does not always report a conflict here, so act whenever a merge changes files in `migrations/`. The rule is to keep the history that shared databases have run, and put the other side's changes on top of it.

### Merge `main` into a Branch

Resolve the conflicts in `packages/db/schema/` and leave those in `migrations/` as they are. Then run `db:rebase` before you commit the merge:

```bash
git fetch origin
git merge --no-commit origin/main
# Resolve packages/db/schema, then:
git add packages/db/schema
bun db:rebase
bun db:check
bun run test --run
git commit
```

It keeps the migrations of `main` and moves the branch's own after them: new numbers, the same SQL. If you merged another ref, name it, such as `bun db:rebase main`.

If your local database already ran the branch's migrations, `bun db:migrate` can fail on it. In a worktree, `bun db:drop && bun db:migrate` creates it again, without its data.

The command moves a migration only if Drizzle generates the same SQL for it after the merge. Otherwise it changes nothing and says why:

- **You can fix it and run the command again** if a schema file is unresolved, not staged or lost a change, or if a migration has uncommitted edits.
- **Run it in a terminal** if a migration renames a table or column, and give the same answer as when you generated it.
- **[Merge by hand](#merge-by-hand)** if a migration has SQL written by hand, both sides changed the same definition or used the same file name, or the merge is already committed.

### Merge by Hand

Follow these steps for a React Starter Kit update, or when `db:rebase` points here. In a merge that is still in progress, start with step 2, after setting the variables from step 1.

**1. Merge without committing**, and resolve the conflicts in `packages/db/schema/`. `BASE` is the commit that both sides started from.

For `main` into a branch, keep the history of `main`:

```bash
git fetch origin
KEEP=origin/main OTHER=HEAD BASE=$(git merge-base origin/main HEAD)
git merge --no-ff --no-commit origin/main
```

For a merge that you already committed, take its two sides, then go on with step 2:

```bash
MERGE='paste the merge commit here'
KEEP="$MERGE^2" OTHER="$MERGE^1" BASE=$(git merge-base "$MERGE^1" "$MERGE^2")
```

For React Starter Kit into your project, keep your own. Merge with the "Merge" commands in `.agents/skills/merge-seed/SKILL.md`, which also cover a project that shares no Git history with it. They set `MB`:

```bash
KEEP=HEAD OTHER=seed/main BASE=$MB
```

**2. Read the changes you are about to discard**, and note the renames and the statements that move or change data, which the next steps need:

```bash
git diff "$BASE" "$OTHER" -- '*/migrations/*.sql'
git log "$BASE..$OTHER" -- '*/migrations/*.sql'
```

React Starter Kit rewrites its only migration, `0000_init.sql`, for each schema change. The SQL then shows neither renames nor data changes, but the commit messages name them.

**3. Restore the history you keep, then generate the rest.** The first command also undoes edits that Git merged without a conflict and removes the other side's files:

```bash
git restore --source="$KEEP" --staged --worktree packages/db/migrations
bun db:generate --name <change>
```

Run `db:generate` in a terminal, because it asks whether a new table or column is a renamed one. Choose the rename when it holds the same data: the other answer drops the old one with its rows.

Unless it prints `No schema changes`, check that it wrote a file: it exits with 0 even when it fails, for example without a terminal.

**4. Add the data changes from step 2.** `db:generate` compares schemas, so it cannot know about them. Put them in the generated file where the order matters, such as a backfill before `SET NOT NULL`, or in a migration of their own with `bun db:generate --custom --name <change>`.

**5. Check the result**, then stage `packages/db/migrations` and commit:

```bash
bun db:check
bun run test --run
bun db:migrate
```

If your local database already ran a migration that you discarded, drop it first, because `db:migrate` fails on it. Before you release a React Starter Kit update, also migrate a copy of your production database, such as a Neon branch.

None of these commands compares a database's tables with the schema, so they miss changes made to it by hand.

## When `db:migrate` Refuses

The command names each migration that Drizzle would skip, and why. If the database is disposable, drop it and migrate again. Otherwise put back the history it ran and generate the rest. Never edit the database's records to silence this.

- **On a feature branch:** follow [Merging Schema Changes](#merging-schema-changes). Without the latest `main`, `db:generate` would drop what `main` added.
- **On `main`:** find the commit that changed or added the file with `git log -- packages/db/migrations`. Then follow [Merge by Hand](#merge-by-hand) from step 2, with the history from before that commit:

  ```bash
  COMMIT='paste the commit here'
  KEEP="$COMMIT^" BASE="$COMMIT^" OTHER=HEAD
  ```

  If production already ran migrations added after that commit, keep them. Restore only the changed file, or remove the older one with its journal entry and snapshot, and add the SQL that production still lacks with `bun db:generate --custom --name catch-up`. Check first: a later migration may already contain it.

For a changed file, the message shows the SHA-256 of the version that the database ran. Compare it with `git show "$KEEP:packages/db/migrations/0000_init.sql" | shasum -a 256`. Databases that ran different versions can't share one history: keep the one that production ran, and recreate the others.

## Tips

- **Name your migrations** – `bun db:generate --name add-product-table` produces clearer filenames than auto-numbered defaults.
- **One concern per migration** – avoid bundling unrelated schema changes. Smaller migrations are easier to review and roll back.
- **Never edit applied migrations** – if a migration has already run in staging or production, create a new migration to correct issues. `bun db:migrate` refuses an edited one.
- **Review before applying** – `db:generate` writes SQL to disk. Read the file before running `db:migrate`.

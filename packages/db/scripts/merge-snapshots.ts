import { isDeepStrictEqual } from "node:util";

type Value = unknown;
type Fields = Record<string, Value>;

const isFields = (value: Value): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Three-way merge of Drizzle snapshots: applies to `onto` what changed between
 * `base` and `changed`. Pushes to `conflicts` each path that both sides changed
 * differently.
 */
export function mergeSnapshots(
  base: Value,
  changed: Value,
  onto: Value,
  conflicts: string[],
  path: string[] = [],
): Value {
  if (isDeepStrictEqual(changed, base)) return onto;
  if (isDeepStrictEqual(onto, base) || isDeepStrictEqual(onto, changed))
    return changed;
  if (!isFields(base) || !isFields(changed) || !isFields(onto)) {
    conflicts.push(path.join(" > "));
    return onto;
  }

  // The order of `onto`, then new keys in the order of `changed`, because
  // Drizzle writes its statements in this order.
  const merged: Fields = {};
  for (const key of new Set([...Object.keys(onto), ...Object.keys(changed)])) {
    const value = mergeSnapshots(
      base[key],
      changed[key],
      onto[key],
      conflicts,
      [...path, key],
    );
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** Lists the paths at which two snapshots differ. */
export function diffSnapshots(
  a: Value,
  b: Value,
  path: string[] = [],
): string[] {
  if (isDeepStrictEqual(a, b)) return [];
  if (!isFields(a) || !isFields(b)) return [path.join(" > ")];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
    diffSnapshots(a[key], b[key], [...path, key]),
  );
}

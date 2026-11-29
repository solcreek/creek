import { describe, test, expect } from "vitest";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * D1 applies drizzle/*.sql in file-name order and records each by its full
 * name. Two migrations written in parallel can take the same number: both
 * still apply, but the order between them is then alphabetical, not intended.
 * An applied migration must never be renamed to fix it (D1 would run it
 * again under the new name), so the next number is the only fix: this test
 * makes the collision visible before merge.
 */

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../../drizzle");

/** Collisions already applied in production; leave them be. */
const KNOWN_DUPLICATES: Record<string, string[]> = {
  "0018": ["0018_deployment_scheduled_entry.sql", "0018_drop_cloudflare_connection.sql"],
};

const migrations = readdirSync(DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();

describe("drizzle migrations", () => {
  test("every file is NNNN_name.sql", () => {
    expect(migrations.filter((f) => !/^\d{4}_[a-z0-9_]+\.sql$/.test(f))).toEqual([]);
  });

  test("no two migrations share a number (take the next free one)", () => {
    const byNumber = new Map<string, string[]>();
    for (const f of migrations) {
      const n = f.slice(0, 4);
      byNumber.set(n, [...(byNumber.get(n) ?? []), f]);
    }
    const collisions = [...byNumber]
      .filter(([n, files]) => files.length > 1 && files.join() !== KNOWN_DUPLICATES[n]?.join())
      .map(([, files]) => files);
    expect(collisions).toEqual([]);
  });

  test("numbers have no gaps", () => {
    const numbers = [...new Set(migrations.map((f) => Number(f.slice(0, 4))))];
    expect(numbers).toEqual(numbers.map((_, i) => i));
  });
});

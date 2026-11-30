// The gate in front of production: these run against the local schema only,
// and never reach Cloudflare.
import { describe, expect, test } from "vitest";
import { redact, refusal } from "./prod.ts";

describe("refusal: only one read-only query is sent", () => {
  test.each([
    "SELECT slug FROM project",
    "select count(*) from deployment where status = 'active'",
    "WITH t AS (SELECT id FROM project) SELECT count(*) FROM t",
    "EXPLAIN QUERY PLAN SELECT id FROM deployment WHERE projectId = 'x' ORDER BY version DESC",
    "PRAGMA table_info(project)",
    "SELECT name FROM sqlite_master WHERE type = 'index'",
    "SELECT 1;", // one statement with its semicolon
  ])("sends %s", (sql) => {
    expect(refusal(sql)).toBeNull();
  });

  test.each([
    ["DELETE FROM project", /write/],
    ["UPDATE project SET slug = 'x'", /write/],
    ["INSERT INTO organization (id) VALUES ('x')", /write/],
    ["WITH t AS (SELECT 1) DELETE FROM project", /write/],
    ["DROP TABLE project", /write/],
    ["CREATE INDEX i ON project (slug)", /write/],
    ["PRAGMA foreign_keys = OFF", /rows|write/],
    ["ATTACH DATABASE 'x.db' AS x", /rows|write/],
    ["BEGIN", /rows|write/],
    ["SELECT 1; DELETE FROM project", /one statement/],
    ["SELECT * FROM no_such_table", /SQLite/],
  ])("refuses %s", (sql, why) => {
    expect(refusal(sql)).toMatch(why);
  });
});

describe("redact", () => {
  test("credential columns are blanked and named; the rest pass through", () => {
    const { rows, redacted } = redact([
      { id: "a1", accessToken: "t", refreshToken: null, password: "p", email: "x@example.test" },
      { id: "k1", key: "hash", encryptedValue: "c", value: "otp", slug: "site" },
    ]);
    expect(rows).toEqual([
      {
        id: "a1",
        accessToken: "[redacted]",
        refreshToken: null,
        password: "[redacted]",
        email: "x@example.test",
      },
      {
        id: "k1",
        key: "[redacted]",
        encryptedValue: "[redacted]",
        value: "[redacted]",
        slug: "site",
      },
    ]);
    expect(redacted).toEqual(["accessToken", "encryptedValue", "key", "password", "value"]);
  });
});

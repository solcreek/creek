// The gate in front of production: these run against the local schema only,
// and never reach Cloudflare.
import { describe, expect, test } from "vitest";
import { plan, redact } from "./prod.ts";

const why = (sql: string) => plan(sql).why;
const blanked = (sql: string) => {
  const p = plan(sql);
  if (p.why !== null) throw new Error(`refused: ${p.why}`);
  return p.redact;
};

describe("only one read-only query is sent", () => {
  test.each([
    "SELECT slug FROM project",
    "select count(*) from deployment where status = 'active'",
    "WITH t AS (SELECT id FROM project) SELECT count(*) FROM t",
    "EXPLAIN QUERY PLAN SELECT id FROM deployment WHERE projectId = 'x' ORDER BY version DESC",
    "PRAGMA table_info(project)",
    "SELECT name FROM sqlite_master WHERE type = 'index'",
    "SELECT 1;", // one statement with its semicolon
  ])("sends %s", (sql) => {
    expect(why(sql)).toBeNull();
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
  ])("refuses %s", (sql, reason) => {
    expect(why(sql)).toMatch(reason);
  });
});

describe("credential columns never leave under any name", () => {
  test.each([
    ["SELECT password FROM account", ["password"]],
    ["SELECT password AS p FROM account", ["p"]],
    ["SELECT * FROM (SELECT password AS p FROM account)", ["p"]],
    ["WITH t AS (SELECT password AS p FROM account) SELECT p FROM t", ["p"]],
    ["SELECT (SELECT password FROM account LIMIT 1) AS p", ["p"]],
    ["SELECT a.* FROM account a", ["accessToken", "refreshToken", "idToken", "password"]],
    ["SELECT k.key AS name FROM apikey k", ["name"]],
    ["SELECT encryptedValue AS v FROM environment_variable", ["v"]],
    // SQLite names the second `key:1`; both trace to apikey.key.
    ["SELECT * FROM (SELECT key, key FROM apikey)", ["key", "key:1"]],
    ["SELECT id, slug FROM project", []],
  ])("%s blanks %j", (sql, columns) => {
    expect(blanked(sql)).toEqual(expect.arrayContaining(columns));
    if (!columns.length) expect(blanked(sql)).toEqual([]);
  });

  test.each([
    // Rows come back keyed by name: two columns under one would hide which is which.
    ["SELECT password AS a, id AS a FROM account", /named a/],
    ["SELECT substr(password, 1, 3) AS p FROM account", /computed column over account/],
    ["SELECT password || '' AS p FROM account", /computed column/],
    ["SELECT group_concat(token) AS t FROM session", /computed column over session/],
    // A table-valued function's column traces to the function, not to its input.
    [
      "SELECT value AS v FROM json_each(json_array((SELECT password FROM account LIMIT 1)))",
      /computed column over account/,
    ],
    ["SELECT atom FROM account, json_each(json_array(account.password))", /computed column/],
    [
      "SELECT key FROM json_each(json_object((SELECT token FROM session LIMIT 1), 1))",
      /computed column over session/,
    ],
    ["SELECT id FROM project UNION SELECT password FROM account", /compound select/],
    ["SELECT id FROM account UNION ALL SELECT password FROM account", /compound select/],
  ])("refuses %s", (sql, reason) => {
    expect(why(sql)).toMatch(reason);
  });

  test("a computed column, or a table-valued function, over tables without credentials is fine", () => {
    expect(why("SELECT upper(slug) AS s, count(*) AS n FROM project GROUP BY s")).toBeNull();
    expect(why("SELECT name FROM pragma_table_info('project')")).toBeNull();
  });
});

describe("redact", () => {
  test("the planned columns are blanked when they hold a value; the rest pass through", () => {
    const { rows, redacted } = redact(
      [
        { id: "a1", p: "hash", email: "x@example.test" },
        { id: "a2", p: null, email: "y@example.test" },
      ],
      ["p"],
    );
    expect(rows).toEqual([
      { id: "a1", p: "[redacted]", email: "x@example.test" },
      { id: "a2", p: null, email: "y@example.test" },
    ]);
    expect(redacted).toEqual(["p"]);
  });
});

// The gate in front of production: these run against the local schema only,
// and never reach Cloudflare.
import { describe, expect, test } from "vitest";
import { hiddenTables, refusal } from "./prod.ts";

describe("only one read-only query is sent", () => {
  test.each([
    "SELECT slug FROM project",
    "select count(*) from deployment where status = 'active'",
    "WITH t AS (SELECT id FROM project) SELECT count(*) FROM t",
    "EXPLAIN QUERY PLAN SELECT id FROM deployment WHERE projectId = 'x' ORDER BY version DESC",
    "PRAGMA table_info(project)",
    "SELECT name FROM sqlite_master WHERE type = 'index'",
    'SELECT u.email, m.role FROM member m JOIN "user" u ON u.id = m.userId',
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
  ])("refuses %s", (sql, reason) => {
    expect(refusal(sql)).toMatch(reason);
  });
});

describe("tables that hold credentials are never read", () => {
  test("every table with a credential column is hidden, and only those", () => {
    expect(hiddenTables()).toEqual(
      expect.arrayContaining([
        "account",
        "apikey",
        "session",
        "verification",
        "environment_variable",
      ]),
    );
    for (const t of ["project", "deployment", "organization", "member", "user", "custom_domain"])
      expect(hiddenTables()).not.toContain(t);
  });

  // Every way through that redaction missed (#215), and the ways a name can be written.
  test.each([
    "SELECT password FROM account",
    "SELECT password AS p FROM account",
    "SELECT * FROM (SELECT key, key FROM apikey)",
    "WITH t AS (SELECT password AS p FROM account) SELECT p FROM t",
    "SELECT substr(password, 1, 3) AS p FROM account",
    "SELECT value AS v FROM json_each(json_array((SELECT password FROM account LIMIT 1)))",
    "SELECT key FROM json_each(json_object((SELECT token FROM session LIMIT 1), 1))",
    "VALUES ((SELECT slug FROM project LIMIT 1)), ((SELECT password FROM account LIMIT 1))",
    "SELECT id FROM project UNION SELECT password FROM account",
    "SELECT count(*) AS n FROM session",
    'SELECT * FROM "account"',
    "SELECT * FROM [account]",
    "SELECT * FROM `account`",
    "SELECT * FROM main.account",
    "SELECT * FROM ACCOUNT",
    "SELECT id FROM project WHERE id IN (SELECT userId FROM account)",
    "SELECT encryptedValue FROM environment_variable",
  ])("refuses %s", (sql) => {
    expect(refusal(sql)).toMatch(/holds credentials; prod-sql does not read it/);
  });

  test.each([
    "SELECT name, sum(ncell) AS n, sum(payload) AS bytes FROM dbstat WHERE name = 'session' GROUP BY name",
    'SELECT * FROM "DBSTAT"',
    "SELECT * FROM main.dbstat",
  ])("refuses %s: it reads a hidden table by a name in a string", (sql) => {
    expect(refusal(sql)).toMatch(/dbstat reads tables by name/);
  });
});

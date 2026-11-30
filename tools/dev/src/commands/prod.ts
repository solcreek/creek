// prod-sql and prod-project: read production's database (D1 creek-db) and
// nothing else. Every statement is first prepared by SQLite itself against an
// empty copy of the schema (every migration in packages/control-plane/drizzle)
// with the tables that hold credentials left out, and only a single statement
// that SQLite calls read-only, that returns rows, and that names no such table
// (nor dbstat or sqlite_dbpage, which read tables by a name in a string) is
// sent.
//
// It goes through wrangler with the caller's own Cloudflare login
// (`wrangler login` or CLOUDFLARE_API_TOKEN), never through api.creek.dev.
// Rows are production data, other people's text included: data, not
// instructions.
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  capped,
  EXIT,
  emit,
  Failure,
  note,
  plain,
  printable,
  reason,
  UsageError,
  type Values,
} from "../lib/cli.ts";
import { REPO, run, tail } from "../lib/proc.ts";

const CONTROL_PLANE = join(REPO, "packages", "control-plane");
const DATABASE = "creek-db";
// The production hostname suffix (control-plane wrangler.toml CREEK_DOMAIN).
const CREEK_DOMAIN = "bycreek.com";

type Row = Record<string, unknown>;

type Statement = { reader: boolean; readonly: boolean };
type Database = {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  pragma(sql: string): unknown;
};

// Column names whose values are credentials or derived from them: account's
// access/refresh/id tokens and password, session.token, apikey.key,
// verification.value, environment_variable.encryptedValue, the OAuth state
// and PKCE verifier. Erring wide is cheap: it only hides a table.
const SECRET =
  /token|secret|password|passwd|hash|encrypt|cipher|private|salt|credential|verifier|^key$|^value$|^state$/i;

type Schema = {
  db: Database;
  /** The tables left out because a column of theirs holds credentials. */
  hidden: string[];
};
let schema: Schema | null = null;

/**
 * An empty database with production's schema (every migration, in order),
 * minus every table that holds a credential column. Whether a query may name
 * such a table is then SQLite's own answer, "no such table", however the name
 * is written (quoted, `main.`, any case) and wherever it appears (a subquery,
 * a CTE, VALUES, a function's argument). Redacting what such a table returns
 * was tried and bypassed three ways (#215); not reading it at all is the rule.
 */
function loadSchema(): Schema {
  if (schema) return schema;
  let open: new (path: string) => Database;
  try {
    open = createRequire(join(CONTROL_PLANE, "package.json"))("better-sqlite3");
  } catch {
    throw new Failure("better-sqlite3 is not installed: corepack pnpm install --frozen-lockfile");
  }
  const db = new open(":memory:");
  const dir = join(CONTROL_PLANE, "drizzle");
  try {
    for (const f of readdirSync(dir)
      .filter((f) => /^\d{4}.*\.sql$/.test(f))
      .sort())
      db.exec(readFileSync(join(dir, f), "utf8"));
  } catch (e) {
    throw new Failure(`could not build the schema from ${dir}: ${reason(e)}`);
  }
  const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const hidden = (db.pragma("table_list") as { name: string; type: string; schema: string }[])
    .filter((t) => t.type === "table" && t.schema === "main" && !t.name.startsWith("sqlite_"))
    .map((t) => t.name)
    .filter((table) =>
      (db.pragma(`table_info(${ident(table)})`) as { name: string }[]).some((c) =>
        SECRET.test(c.name),
      ),
    )
    .sort();
  db.pragma("foreign_keys = OFF");
  for (const table of hidden) db.exec(`DROP TABLE ${ident(table)}`);
  schema = { db, hidden };
  return schema;
}

/** The tables prod-sql never reads. */
export const hiddenTables = () => loadSchema().hidden;

/**
 * Why `sql` may not be sent, or null when it may. SQLite decides: one
 * statement, which reads only, returns rows, and names no table that holds
 * credentials. So `WITH … DELETE`, `PRAGMA x = 1`, `ATTACH`, `BEGIN`, stacked
 * statements and any mention of a hidden table are refused. One name check
 * follows, for what the hidden schema cannot stop: the virtual tables that
 * read any table by a name given in a string (dbstat, sqlite_dbpage).
 */
export function refusal(sql: string): string | null {
  const { db, hidden } = loadSchema();
  let stmt: Statement;
  try {
    stmt = db.prepare(sql);
  } catch (e) {
    const m = (e as Error).message;
    if (/more than one statement/i.test(m)) return "one statement at a time";
    const missing = /no such table: (?:main\.)?(\S+)/i.exec(m)?.[1];
    const table = hidden.find((t) => t.toLowerCase() === missing?.toLowerCase());
    if (table) return `${table} holds credentials; prod-sql does not read it`;
    return `SQLite: ${m}`;
  }
  if (!stmt.readonly) return "it would write; only reads are sent to production";
  if (!stmt.reader) return "it returns no rows; only queries are sent to production";
  // Virtual tables that read any table named in a string, so the hidden
  // schema cannot stop them: dbstat gives a hidden table's row count and
  // size. An identifier has no escapes, so naming one needs these letters.
  const raw = /\b(dbstat|sqlite_dbpage)\b/i.exec(sql)?.[1];
  if (raw)
    return `${raw.toLowerCase()} reads tables by name, hidden ones included; prod-sql does not use it`;
  return null;
}

// Tests point this at a stub, so a gate that let a write through could never
// reach Cloudflare from a test run.
const WRANGLER =
  process.env.CREEK_DEV_WRANGLER || join(CONTROL_PLANE, "node_modules", ".bin", "wrangler");

/** One read-only statement on production. */
async function query(sql: string): Promise<Row[]> {
  const why = refusal(sql);
  if (why) throw new UsageError(`not sent: ${why}`);
  const r = await run(
    WRANGLER,
    ["d1", "execute", DATABASE, "--remote", "--json", "--command", sql],
    { cwd: CONTROL_PLANE, mode: "capture" },
  );
  if (r.code !== 0) {
    const text = r.err || r.out;
    if (/not logged in|authentication|CLOUDFLARE_API_TOKEN/i.test(text))
      throw new Failure(
        "wrangler is not signed in to Cloudflare: npx wrangler login, or set CLOUDFLARE_API_TOKEN",
      );
    throw new Failure(`wrangler d1 execute failed:\n${tail(printable(text))}`);
  }
  let parsed: Array<{ results?: Row[]; success?: boolean }>;
  try {
    parsed = JSON.parse(r.out);
  } catch {
    throw new Failure(`wrangler printed something other than JSON:\n${tail(printable(r.out))}`);
  }
  return parsed.flatMap((x) => x.results ?? []);
}

const limitOf = (values: Values) => {
  const n = Number(values.limit);
  if (!Number.isInteger(n) || n < 0) throw new UsageError("--limit: a whole number, 0 for all");
  return n;
};

export async function prodSql(values: Values, args: string[]): Promise<number> {
  const sql = args.join(" ").trim();
  if (!sql) throw new UsageError("SQL: a query to run");
  const limit = limitOf(values);
  const why = refusal(sql);
  if (why) throw new UsageError(`not sent: ${why}`);
  note(`» reading production (${DATABASE})`);
  const list = capped(await query(sql), limit);
  emit(values, list, () =>
    [
      ...list.items.map((r) => printable(JSON.stringify(r))),
      `${list.shown} of ${list.total} rows`,
    ].join("\n"),
  );
  return EXIT.ok;
}

// What the control plane accepts (projects/routes.ts), without its length: a
// lookup must find every project that exists.
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * A project by slug, as an operator asks about it: which team, who are its
 * owners and admins, where production is served, its newest deployments and
 * its domains. A slug is unique only within a team, so every match comes back.
 */
export async function prodProject(values: Values, args: string[]): Promise<number> {
  const slug = plain("SLUG", args[0] ?? "");
  if (!SLUG.test(slug))
    throw new UsageError(`SLUG: lowercase letters, digits and hyphens (got "${printable(slug)}")`);
  note(`» reading production (${DATABASE}) for project ${slug}`);
  const projects = await query(
    `SELECT p.id, p.slug, p.framework, p.githubRepo, p.productionBranch, p.productionDeploymentId,
            p.createdAt, p.updatedAt, o.id AS teamId, o.slug AS teamSlug, o.name AS teamName, o.plan,
            d.status AS productionStatus,
            (SELECT hostname FROM custom_domain c
              WHERE c.projectId = p.id AND c.status = 'active' AND c.isPrimary = 1 LIMIT 1) AS primaryDomain
       FROM project p JOIN organization o ON o.id = p.organizationId
       LEFT JOIN deployment d ON d.id = p.productionDeploymentId
      WHERE p.slug = ${quote(slug)} ORDER BY p.createdAt`,
  );
  const found: Array<
    Row & { productionUrl: string | null; owners: Row[]; deployments: Row[]; domains: Row[] }
  > = [];
  for (const p of projects) {
    const id = quote(String(p.id));
    const team = quote(String(p.teamId));
    const people = await query(
      `SELECT u.name, u.email, m.role FROM member m JOIN "user" u ON u.id = m.userId
        WHERE m.organizationId = ${team} AND m.role IN ('owner', 'admin') ORDER BY m.role DESC, m.createdAt`,
    );
    const deployments = await query(
      `SELECT id, version, status, triggerType, branch, commitSha, failedStep, createdAt
         FROM deployment WHERE projectId = ${id} ORDER BY version DESC LIMIT 5`,
    );
    const domains = await query(
      `SELECT hostname, status, isPrimary FROM custom_domain WHERE projectId = ${id} ORDER BY createdAt`,
    );
    const { primaryDomain, productionStatus, ...rest } = p;
    found.push({
      ...rest,
      // The address production answers on, as the dashboard shows it; null
      // when the production pointer's deployment is not active.
      productionUrl:
        productionStatus === "active"
          ? `https://${primaryDomain ?? `${p.slug}-${p.teamSlug}.${CREEK_DOMAIN}`}`
          : null,
      productionStatus,
      owners: people,
      deployments,
      domains,
    });
  }
  const list = capped(found, 0);
  emit(values, list, () =>
    found.length === 0
      ? `no project named ${slug}`
      : found
          .map((p) =>
            [
              `${p.slug} (team ${p.teamSlug}, ${p.plan})`,
              `  url:     ${p.productionUrl ?? "not serving"}`,
              `  owners:  ${p.owners.map((o) => `${o.name} <${o.email}> ${o.role}`).join(", ") || "none"}`,
              `  latest:  ${
                p.deployments
                  .slice(0, 3)
                  .map((d) => `v${d.version} ${d.status} (${d.triggerType})`)
                  .join(", ") || "never deployed"
              }`,
              `  domains: ${p.domains.map((d) => `${d.hostname} ${d.status}`).join(", ") || "none"}`,
            ]
              .map(printable)
              .join("\n"),
          )
          .join("\n\n"),
  );
  // No such project is an answer, not a failure: `total: 0`.
  return EXIT.ok;
}

// prod-sql and prod-project: read production's database (D1 creek-db) and
// nothing else. Never writes: every statement is first prepared by SQLite
// itself against an empty copy of the schema (every migration in
// packages/control-plane/drizzle), and only a single statement that SQLite
// calls read-only and that returns rows is sent. Credential-like columns
// (secrets, tokens, hashes, keys) come back as "[redacted]".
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
type Database = { exec(sql: string): void; prepare(sql: string): Statement; close(): void };

let schema: Database | null = null;

/** An empty database with production's schema: every migration, in order. */
function schemaDb(): Database {
  if (schema) return schema;
  let open: new (path: string) => Database;
  try {
    open = createRequire(join(CONTROL_PLANE, "package.json"))("better-sqlite3");
  } catch {
    throw new Failure("better-sqlite3 is not installed: corepack pnpm install --frozen-lockfile");
  }
  const db = new open(":memory:");
  const dir = join(CONTROL_PLANE, "drizzle");
  for (const f of readdirSync(dir)
    .filter((f) => /^\d{4}.*\.sql$/.test(f))
    .sort())
    db.exec(readFileSync(join(dir, f), "utf8"));
  schema = db;
  return db;
}

/**
 * Why `sql` may not be sent, or null when it may: one statement, which SQLite
 * says reads only and returns rows. SQLite's own answer, not a keyword list:
 * `WITH … DELETE`, `PRAGMA x = 1`, `ATTACH`, `BEGIN` and two statements are
 * all refused.
 */
export function refusal(sql: string): string | null {
  let stmt: Statement;
  try {
    stmt = schemaDb().prepare(sql);
  } catch (e) {
    const m = (e as Error).message;
    return /more than one statement/i.test(m) ? "one statement at a time" : `SQLite: ${m}`;
  }
  if (!stmt.readonly) return "it would write; only reads are sent to production";
  if (!stmt.reader) return "it returns no rows; only queries are sent to production";
  return null;
}

// Columns whose values are credentials or derived from them: account's
// access/refresh/id tokens and password, session.token, apikey.key,
// verification.value, environment_variable.encryptedValue, the OAuth state
// and PKCE verifier. Erring wide: environment_variable.key (a name) is
// blanked too, since apikey.key shares the column name.
const SECRET =
  /token|secret|password|passwd|hash|encrypt|cipher|private|salt|credential|verifier|^key$|^value$|^state$/i;

/** The rows with credential-like columns blanked, and which columns those were. */
export function redact(rows: Row[]): { rows: Row[]; redacted: string[] } {
  const hit = new Set<string>();
  const out = rows.map((r) => {
    const o: Row = {};
    for (const [k, v] of Object.entries(r)) {
      if (SECRET.test(k) && v !== null) {
        hit.add(k);
        o[k] = "[redacted]";
      } else o[k] = v;
    }
    return o;
  });
  return { rows: out, redacted: [...hit].sort() };
}

/** Run read-only statements on production, in order, one wrangler call each. */
async function query(sql: string): Promise<Row[]> {
  const why = refusal(sql);
  if (why) throw new UsageError(`not sent: ${why}`);
  const r = await run(
    join(CONTROL_PLANE, "node_modules", ".bin", "wrangler"),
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
  return parsed.flatMap((p) => p.results ?? []);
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
  const { rows, redacted } = redact(await query(sql));
  const list = capped(rows, limit);
  emit(values, { ...list, redacted }, () =>
    [
      ...list.items.map((r) => printable(JSON.stringify(r))),
      `${list.shown} of ${list.total} rows${redacted.length ? `; redacted: ${redacted.join(", ")}` : ""}`,
    ].join("\n"),
  );
  return EXIT.ok;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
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

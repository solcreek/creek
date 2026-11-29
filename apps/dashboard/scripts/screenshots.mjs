#!/usr/bin/env node
// Screenshot every dashboard page against a disposable local Creek.
//
//   corepack pnpm --filter dashboard screenshots [-- --out <dir>] [--viewports desktop,mobile] [--keep]
//
// One run:
//   1. builds the CLI (turbo, cached) and starts the control plane from this
//      checkout (packages/control-plane/src/local/serve.ts, under Bun) on an
//      empty SQLite data dir in a temp folder, with no Cloudflare token;
//   2. signs up a throwaway account and seeds data through the CLI, the way a
//      user would: two projects, deployments, env vars, custom domains;
//   3. starts this dashboard (Vite) against it on a port the control plane
//      trusts (3000, 3001 or 5173);
//   4. signs in with Playwright and captures each page per viewport, reporting
//      horizontal overflow and console errors;
//   5. stops both servers and deletes the temp folder (--keep leaves them up
//      for manual browsing until Ctrl-C).
//
// Expected locally: the analytics page logs a 503 (no Cloudflare analytics
// API), and no page shows resources Creek would create in Cloudflare.
//
// Nothing here can reach production: the control plane has no Cloudflare
// credentials and the CLI runs with its own HOME and CREEK_API_URL.
//
// Needs bun and Playwright's Chromium (`corepack pnpm --filter dashboard exec
// playwright install chromium`, once), or CHROME_PATH pointing at a Chrome.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DASHBOARD = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(DASHBOARD, "../..");
const CLI = join(REPO, "packages/creek/bin.js");

const EMAIL = "screenshots@example.test";
const PASSWORD = "screenshots-password";

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};
// The origins the control plane's auth trusts for a local dashboard
// (packages/control-plane/src/modules/tenant/auth.ts, trustedOrigins).
const DASHBOARD_PORTS = [3000, 3001, 5173];

const { values: opts } = parseArgs({
  options: {
    out: { type: "string" },
    viewports: { type: "string", default: "desktop,mobile" },
    keep: { type: "boolean", default: false },
  },
});
const viewports = opts.viewports.split(",").map((v) => {
  if (!VIEWPORTS[v]) fail(`unknown viewport "${v}" (known: ${Object.keys(VIEWPORTS).join(", ")})`);
  return v;
});
const OUT = resolve(opts.out ?? join(tmpdir(), `creek-dashboard-shots-${stamp()}`));
const RUN = mkdtempSync(join(tmpdir(), "creek-dashboard-run-"));
const children = [];
const closers = [];

process.on("SIGINT", () => cleanup(130));
process.on("SIGTERM", () => cleanup(143));

try {
  const problems = await main();
  if (opts.keep) {
    console.log("\n--keep: servers stay up. Ctrl-C to stop and clean up.");
    await new Promise(() => {});
  }
  await cleanup(problems === 0 ? 0 : 1);
} catch (err) {
  console.error(`\nscreenshots: ${err instanceof Error ? err.message : err}`);
  console.error(`logs kept in ${RUN}`);
  await cleanup(1, { keepRun: true });
}

async function main() {
  const { chromium } = await import("playwright").catch(() =>
    fail("playwright is not installed: run `corepack pnpm install`"),
  );
  if (spawnSync("bun", ["--version"]).status !== 0)
    fail("bun is required to run the local control plane");
  // Before the slow setup, so a missing browser fails fast.
  const browser = await chromium
    .launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {})
    .catch((err) =>
      fail(
        `could not start Chromium (${err.message.split("\n")[0]}). Run \`corepack pnpm --filter dashboard exec playwright install chromium\` or set CHROME_PATH.`,
      ),
    );
  closers.push(() => browser.close());

  step("building the CLI (turbo, cached when unchanged)");
  run("corepack", ["pnpm", "exec", "turbo", "build", "--filter=creek"], {
    cwd: REPO,
    log: "build.log",
  });

  const api = await startControlPlane();
  const token = await signUp(api);
  await seed(api, token);
  const dashboard = await startDashboard(api);

  mkdirSync(OUT, { recursive: true });
  let problems = 0;
  for (const name of viewports) problems += await tour(browser, dashboard, name);
  console.log(`\n${problems === 0 ? "ok" : `${problems} problem(s)`}: screenshots in ${OUT}`);
  return problems;
}

// ---------------------------------------------------------------------------
// Local Creek

async function startControlPlane() {
  const port = await freePort();
  const api = `http://localhost:${port}`;
  const envFile = join(RUN, "server.env");
  // The server reads its settings from this file only, never from the shell.
  writeFileSync(
    envFile,
    [
      `BETTER_AUTH_SECRET=${randomBytes(32).toString("hex")}`,
      `BETTER_AUTH_URL=${api}`,
      "CREEK_DOMAIN=localhost",
      `ENCRYPTION_KEY=${randomBytes(32).toString("hex")}`,
      "IP_HASH_SALT=dashboard-screenshots",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  step(`starting the control plane on ${api}`);
  background("bun", ["src/local/serve.ts"], {
    cwd: join(REPO, "packages/control-plane"),
    env: {
      ...process.env,
      CREEK_DATA_DIR: join(RUN, "data"),
      PORT: String(port),
      CREEK_LOCAL_HOSTNAME: "127.0.0.1",
      CREEK_LOCAL_ENV_FILE: envFile,
    },
    log: "server.log",
  });
  await waitFor(`${api}/health`, "the control plane", "server.log");
  return api;
}

async function signUp(api) {
  step(`signing up ${EMAIL}`);
  const headers = { "content-type": "application/json", origin: api };
  const signup = await fetch(`${api}/api/auth/sign-up/email`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Screenshots", email: EMAIL, password: PASSWORD }),
  });
  if (!signup.ok) fail(`sign-up answered ${signup.status}: ${await signup.text()}`);
  const cookie = signup.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const key = await fetch(`${api}/api/auth/api-key/create`, {
    method: "POST",
    headers: { ...headers, cookie },
    body: JSON.stringify({ name: "screenshots" }),
  });
  const body = await key.json().catch(() => ({}));
  if (!key.ok || !body.key) fail(`api-key/create answered ${key.status}: ${JSON.stringify(body)}`);
  return body.key;
}

async function seed(api, token) {
  step("seeding projects through the CLI");
  const home = join(RUN, "home");
  mkdirSync(home, { recursive: true });
  const site = (name, html) => {
    const dir = join(RUN, "sites", name);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(
      join(dir, "creek.toml"),
      `[project]\nname = "${name}"\n\n[build]\noutput = "dist"\n`,
    );
    writeFileSync(join(dir, "dist/index.html"), html);
    return dir;
  };
  const creek = (cwd, args, { ok = [0] } = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args, "--json"], {
      cwd,
      env: { ...process.env, HOME: home, CREEK_API_URL: api, CREEK_TOKEN: token, NO_COLOR: "1" },
      encoding: "utf8",
    });
    writeFileSync(join(RUN, "seed.log"), `$ creek ${args.join(" ")}\n${r.stdout}${r.stderr}\n`, {
      flag: "a",
    });
    if (!ok.includes(r.status))
      fail(`creek ${args.join(" ")} exited ${r.status}, see ${join(RUN, "seed.log")}`);
  };
  // A local deploy ends with verify_failed (exit 1): nothing serves the
  // project's *.localhost URL here, but the deployment itself is active.
  const deploy = (cwd) => creek(cwd, ["deploy", "--yes"], { ok: [0, 1] });

  const main = site("verify-site", "<!doctype html><title>verify-site</title><h1>first</h1>\n");
  deploy(main);
  writeFileSync(
    join(main, "dist/index.html"),
    "<!doctype html><title>verify-site</title><h1>second</h1>\n",
  );
  deploy(main);
  creek(main, ["env", "set", "API_BASE_URL", "https://api.example.test"]);
  creek(main, ["env", "set", "FEATURE_FLAGS", "beta"]);
  creek(main, ["domains", "add", "app.verify.test"]);
  creek(main, ["domains", "add", "www.verify.test"]);
  creek(main, ["domains", "activate", "app.verify.test"]);

  deploy(site("docs-site", "<!doctype html><title>docs</title><h1>docs</h1>\n"));
}

async function startDashboard(api) {
  const port = await firstFree(DASHBOARD_PORTS);
  if (!port)
    fail(`ports ${DASHBOARD_PORTS.join(", ")} are all taken; the control plane trusts only these`);
  const url = `http://localhost:${port}`;
  step(`starting the dashboard on ${url}`);
  background(
    "corepack",
    ["pnpm", "exec", "vite", "--port", String(port), "--strictPort", "--force"],
    {
      cwd: DASHBOARD,
      env: { ...process.env, VITE_API_MODE: "hosted", VITE_API_URL: api },
      log: "vite.log",
    },
  );
  await waitFor(`${url}/login`, "the dashboard", "vite.log");
  return url;
}

// ---------------------------------------------------------------------------
// The tour

async function tour(browser, base, viewportName) {
  step(
    `capturing at ${viewportName} (${VIEWPORTS[viewportName].width}x${VIEWPORTS[viewportName].height})`,
  );
  const dir = join(OUT, viewportName);
  mkdirSync(dir, { recursive: true });
  const context = await browser.newContext({
    viewport: VIEWPORTS[viewportName],
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(`${path(page)} ${m.text()}`));
  page.on("pageerror", (e) => errors.push(`${path(page)} ${e.message}`));
  let problems = 0;

  const shot = async (name) => {
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(400);
    // Measure before the full-page capture: it resizes the viewport.
    const overflow = await page.evaluate(measureOverflow);
    if (overflow) {
      problems += 1;
      console.log(`  OVERFLOW ${name}: ${overflow}`);
    }
    await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
    console.log(`  ${name}  ${path(page)}`);
  };
  const visit = async (route, name) => {
    await page.goto(`${base}${route}`);
    await shot(name);
  };

  await visit("/login", "01-login");
  await page.fill('input[type="email"]', EMAIL);
  await page.fill('input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });

  await visit("/projects", "02-projects");
  if (viewportName === "mobile") {
    const trigger = page.locator('[data-sidebar="trigger"]');
    if (await trigger.isVisible().catch(() => false)) {
      await trigger.click();
      await page
        .locator('[data-mobile="true"][data-sidebar="sidebar"]')
        .waitFor({ state: "visible" });
      await shot("02b-sidebar-open");
      await page.keyboard.press("Escape");
    } else {
      problems += 1;
      console.log("  MISSING the mobile sidebar trigger");
    }
  }

  const href = await page.locator('a[href^="/projects/verify-site"]').first().getAttribute("href");
  const project = href ? href.split("/")[2] : null;
  if (!project) {
    problems += 1;
    console.log("  MISSING the verify-site project link on /projects");
  } else {
    await visit(`/projects/${project}`, "03-project-overview");
    await visit(`/projects/${project}/env`, "04-project-env");
    await visit(`/projects/${project}/domains`, "05-project-domains");
    await visit(`/projects/${project}/logs`, "06-project-logs");
    await visit(`/projects/${project}/analytics`, "07-project-analytics");
    await visit(`/projects/${project}/settings`, "08-project-settings");
  }
  // /resources only redirects to /resources/database.
  await visit("/resources/database", "09-resources-database");
  await visit("/resources/storage", "10-resources-storage");
  await visit("/resources/ai", "11-resources-ai");
  await visit("/settings", "12-settings");
  await visit("/api-keys", "13-api-keys");
  await visit("/new", "14-new");

  const unique = [...new Set(errors)];
  if (unique.length) {
    console.log(`  console errors (${unique.length}):`);
    for (const e of unique.slice(0, 20)) console.log(`    ${e.slice(0, 240)}`);
  }
  await context.close();
  return problems;
}

// Runs in the page. The app scrolls inside the innermost <main> (coss
// SidebarInset is itself a <main>), so sideways scroll there is page overflow.
// Returns a description of the overflow, or null.
function measureOverflow() {
  const vw = document.documentElement.clientWidth;
  const main = [...document.querySelectorAll("main")].pop() ?? null;
  const scrolls =
    document.documentElement.scrollWidth > vw + 1 ||
    (main ? main.scrollWidth > main.clientWidth + 1 : false);
  const insideScroller = (el) => {
    for (let p = el.parentElement; p && p !== main && p !== document.body; p = p.parentElement) {
      if (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(p).overflowX)) return true;
    }
    return false;
  };
  const offenders = [];
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.right <= vw + 1 || insideScroller(el)) continue;
    if ([...el.children].some((c) => c.getBoundingClientRect().right > vw + 1)) continue;
    offenders.push(`<${el.tagName.toLowerCase()}> "${(el.textContent || "").trim().slice(0, 30)}"`);
  }
  if (!scrolls && offenders.length === 0) return null;
  return `scrolls sideways=${scrolls}; sticks out: ${offenders.slice(0, 4).join(", ") || "none"}`;
}

// ---------------------------------------------------------------------------
// Process helpers

function background(cmd, args, { cwd, env, log }) {
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const sink = join(RUN, log);
  child.stdout.on("data", (d) => writeFileSync(sink, d, { flag: "a" }));
  child.stderr.on("data", (d) => writeFileSync(sink, d, { flag: "a" }));
  children.push(child);
  return child;
}

function run(cmd, args, { cwd, log }) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  writeFileSync(join(RUN, log), `${r.stdout}${r.stderr}`);
  if (r.status !== 0) fail(`${cmd} ${args.join(" ")} failed, see ${join(RUN, log)}`);
}

async function waitFor(url, what, log) {
  for (let i = 0; i < 120; i++) {
    if (children.some((c) => c.exitCode !== null)) break;
    const status = await fetch(url, { signal: AbortSignal.timeout(2000) }).then(
      (r) => r.status,
      () => 0,
    );
    if (status === 200) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  fail(`${what} did not come up at ${url}, see ${join(RUN, log)}`);
}

function freePort() {
  return new Promise((ok, ko) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
    s.on("error", ko);
  });
}

async function firstFree(ports) {
  for (const port of ports) {
    const free = await new Promise((ok) => {
      const s = createServer().once("error", () => ok(false));
      s.listen(port, "localhost", () => s.close(() => ok(true)));
    });
    if (free) return port;
  }
  return null;
}

async function cleanup(code, { keepRun = false } = {}) {
  for (const close of closers) await close().catch(() => {});
  for (const child of children) {
    // Each server runs in its own process group (detached), so this also
    // stops what it spawned (Vite's esbuild, for one).
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
  }
  if (!keepRun) rmSync(RUN, { recursive: true, force: true });
  process.exit(code);
}

function fail(message) {
  throw new Error(message);
}

function step(message) {
  console.log(`\n» ${message}`);
}

function path(page) {
  try {
    return new URL(page.url()).pathname;
  } catch {
    return page.url();
  }
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

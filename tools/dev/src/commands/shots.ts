// shots: every dashboard page, per viewport, against a local Creek with
// sample data that exists only for this run. Screenshots land in this
// tool's cache (cache/shots/STAMP); the local Creek is stopped and its data
// deleted afterwards, whatever happens.
//
// Expected locally: the analytics page logs a 503 (no Cloudflare analytics
// API), and no page lists resources Creek would create in Cloudflare.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  capped,
  EXIT,
  emit,
  Failure,
  note,
  oneOf,
  ownDir,
  printable,
  THEMES,
  type Values,
  VIEWPORTS,
} from "../lib/cli.ts";
import { atStop, REPO } from "../lib/proc.ts";
import { type Proc, type Stack, startStack, stop } from "../lib/stack.ts";

type Viewport = (typeof VIEWPORTS)[number];
type Theme = (typeof THEMES)[number];
const SIZES: Record<Viewport, { width: number; height: number }> = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};

type Shot = {
  viewport: Viewport;
  theme: Theme;
  name: string;
  path: string;
  url: string;
  overflow: string | null;
};
type ConsoleError = { viewport: Viewport; page: string; message: string };
type Missing = { viewport: Viewport; what: string };

// Only the parts of Playwright used here.
type Page = {
  goto(url: string): Promise<unknown>;
  url(): string;
  waitForLoadState(state: string): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  waitForURL(test: (u: URL) => boolean, opts: { timeout: number }): Promise<void>;
  evaluate<T>(fn: () => T): Promise<T>;
  screenshot(opts: { path: string; fullPage: boolean }): Promise<unknown>;
  fill(selector: string, value: string): Promise<void>;
  click(selector: string): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  locator(selector: string): {
    isVisible(): Promise<boolean>;
    click(): Promise<void>;
    first(): { getAttribute(name: string): Promise<string | null> };
    waitFor(opts: { state: string; timeout?: number }): Promise<void>;
  };
  on(event: "console", fn: (m: { type(): string; text(): string }) => void): void;
  on(event: "pageerror", fn: (e: Error) => void): void;
};
type Browser = {
  newContext(opts: object): Promise<{ newPage(): Promise<Page>; close(): Promise<void> }>;
  close(): Promise<void>;
};

export async function shots(values: Values): Promise<number> {
  const viewports = oneOf("viewports", String(values.viewports), VIEWPORTS) as Viewport[];
  const themes = oneOf("themes", String(values.themes), THEMES) as Theme[];
  // Before the slow setup, so a missing browser fails at once.
  const browser = await launchBrowser();
  const closeBrowser = atStop(() => browser.close());
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const out = ownDir("cache", "shots", stamp);
  const runDir = mkdtempSync(join(ownDir("cache", "shots-runs"), `${stamp}-`));

  let procs: Proc[] = [];
  const stopStack = async () => {
    for (const p of procs) await stop(p);
    rmSync(runDir, { recursive: true, force: true });
  };
  const unregister = atStop(stopStack);
  let stack: Stack;
  try {
    stack = await startStack(runDir, {
      dashboard: true,
      seed: true,
      onProc: (s) => (procs = [...(s.procs ?? [])]),
    });
  } catch (e) {
    await browser.close();
    closeBrowser();
    if (e instanceof Failure) note(`logs kept in ${runDir}`);
    else await stopStack();
    unregister();
    throw e;
  }

  const shotsTaken: Shot[] = [];
  const errors: ConsoleError[] = [];
  const missing: Missing[] = [];
  try {
    for (const t of themes)
      for (const v of viewports)
        await tour(
          browser,
          stack,
          v,
          t,
          join(out, t === "dark" ? v : `${v}-${t}`),
          shotsTaken,
          errors,
          missing,
        );
  } finally {
    await browser.close();
    closeBrowser();
    await stopStack();
    unregister();
  }

  const overflowing = shotsTaken.filter((s) => s.overflow);
  const passed = overflowing.length === 0 && missing.length === 0;
  const list = capped(shotsTaken, 0);
  emit(values, { passed, dir: out, ...list, missing, consoleErrors: errors }, () =>
    [
      ...overflowing.map(
        (s) => `OVERFLOW  ${s.viewport}/${s.name}: ${printable(s.overflow ?? "")}`,
      ),
      ...missing.map((m) => `MISSING   ${m.viewport}: ${m.what}`),
      ...errors.map(
        (e) => `console   ${e.viewport} ${e.page}: ${printable(e.message.slice(0, 200))}`,
      ),
      `${shotsTaken.length} screenshots in ${out}${passed ? "" : " (with problems above)"}`,
    ].join("\n"),
  );
  return passed ? EXIT.ok : EXIT.failing;
}

async function launchBrowser(): Promise<Browser> {
  let playwright: { chromium: { launch(opts: object): Promise<Browser> } };
  try {
    playwright = createRequire(join(REPO, "apps", "dashboard", "package.json"))("playwright");
  } catch {
    throw new Failure("playwright is not installed: corepack pnpm install --frozen-lockfile");
  }
  try {
    return await playwright.chromium.launch(
      process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
    );
  } catch (e) {
    throw new Failure(
      `could not start Chromium (${(e as Error).message.split("\n")[0]}). Run: corepack pnpm --filter dashboard exec playwright install chromium, or set CHROME_PATH`,
    );
  }
}

async function tour(
  browser: Browser,
  stack: Stack,
  viewport: Viewport,
  theme: Theme,
  dir: string,
  shots: Shot[],
  errors: ConsoleError[],
  missing: Missing[],
) {
  note(`» capturing at ${viewport} (${SIZES[viewport].width}x${SIZES[viewport].height}), ${theme}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = stack.dashboard as string;
  // The browser's colour scheme, not a stored choice: what a first visit sees.
  const context = await browser.newContext({
    viewport: SIZES[viewport],
    deviceScaleFactor: 2,
    colorScheme: theme,
  });
  const page = await context.newPage();
  const where = () => {
    try {
      return new URL(page.url()).pathname;
    } catch {
      return page.url();
    }
  };
  page.on("console", (m) => {
    if (m.type() === "error") errors.push({ viewport, page: where(), message: m.text() });
  });
  page.on("pageerror", (e) => errors.push({ viewport, page: where(), message: e.message }));

  const shot = async (name: string) => {
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(400);
    // Measure before the full-page capture: it resizes the viewport.
    const overflow = await page.evaluate(measureOverflow);
    const path = join(dir, `${name}.png`);
    await page.screenshot({ path, fullPage: true });
    shots.push({ viewport, theme, name, path, url: where(), overflow });
    note(`  ${name}  ${where()}${overflow ? "  OVERFLOW" : ""}`);
  };
  const visit = async (route: string, name: string) => {
    await page.goto(`${base}${route}`);
    await shot(name);
  };

  await visit("/login", "01-login");
  await page.fill('input[type="email"]', stack.account?.email ?? "");
  await page.fill('input[type="password"]', stack.account?.password ?? "");
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
  // Leaving /login is not yet being signed in: the app is still redirecting
  // (/ to /projects) and settling its session, and a goto now can collide
  // with that redirect or land back on /login. The header's breadcrumb renders
  // only on a signed-in page: wait for it.
  await page.locator('nav[aria-label="breadcrumb"]').waitFor({ state: "visible", timeout: 15_000 });

  await visit("/projects", "02-projects");
  if (viewport === "mobile") {
    const trigger = page.locator('[data-sidebar="trigger"]');
    if (await trigger.isVisible().catch(() => false)) {
      await trigger.click();
      await page
        .locator('[data-mobile="true"][data-sidebar="sidebar"]')
        .waitFor({ state: "visible" });
      await shot("02b-sidebar-open");
      await page.keyboard.press("Escape");
    } else missing.push({ viewport, what: "the sidebar trigger on /projects" });
  }

  const href = await page.locator('a[href^="/projects/verify-site"]').first().getAttribute("href");
  const project = href?.split("/")[2];
  if (!project) missing.push({ viewport, what: "the verify-site project link on /projects" });
  else {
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
  await visit("/resources/cache", "11-resources-cache");
  await visit("/resources/ai", "12-resources-ai");
  // Not /resources/$resourceId: a resource needs Cloudflare to create, so
  // there is none locally to open.
  await visit("/settings", "13-settings");
  await visit("/api-keys", "14-api-keys");
  await visit("/new", "15-new");
  await context.close();
}

// Runs in the page. The app scrolls inside the innermost <main> (coss
// SidebarInset is itself a <main>), so sideways scroll there is page overflow.
// Returns a description of the overflow, or null.
function measureOverflow(): string | null {
  const vw = document.documentElement.clientWidth;
  const main = [...document.querySelectorAll("main")].pop() ?? null;
  const scrolls =
    document.documentElement.scrollWidth > vw + 1 ||
    (main ? main.scrollWidth > main.clientWidth + 1 : false);
  const insideScroller = (el: Element) => {
    for (let p = el.parentElement; p && p !== main && p !== document.body; p = p.parentElement) {
      if (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(p).overflowX)) return true;
    }
    return false;
  };
  const offenders: string[] = [];
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.right <= vw + 1 || insideScroller(el)) continue;
    if ([...el.children].some((c) => c.getBoundingClientRect().right > vw + 1)) continue;
    offenders.push(`<${el.tagName.toLowerCase()}> "${(el.textContent || "").trim().slice(0, 30)}"`);
  }
  if (!scrolls && offenders.length === 0) return null;
  return `scrolls sideways=${scrolls}; sticks out: ${offenders.slice(0, 4).join(", ") || "none"}`;
}

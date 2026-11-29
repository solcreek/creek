// A local Creek: the control plane from this checkout (under Bun, on SQLite
// and local files, no Cloudflare credentials), an account, sample data
// through the real CLI, and optionally the dashboard (Vite) against it.
// Nothing here can reach production: the server reads its settings only
// from the env file written below, and the CLI runs with its own HOME and
// CREEK_API_URL.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { Failure, note, startedAt } from "./cli.ts";
import { atStop, pnpm, REPO, run, tail } from "./proc.ts";

export const ACCOUNT = { email: "dev@example.test", password: "dev-local-password" } as const;
// The origins the control plane's auth trusts for a local dashboard
// (packages/control-plane/src/modules/tenant/auth.ts, trustedOrigins).
const DASHBOARD_PORTS = [3000, 3001, 5173];
const CLI = join(REPO, "packages", "creek", "bin.js");

// The environment the creek CLI runs with against a local run. Every CREEK*
// variable the caller has (CREEK_TOKEN, CREEKD_URL, CREEKD_TOKEN,
// CREEKCTL_SERVER, CREEK_HOSTS_PATH, …) is dropped, so neither a real key nor
// another server's address leaks in; then the run's own are set. CREEK_TOKEN
// is always set, empty when the run has no account: the CLI prefers it over
// anything saved, even when empty. HOME is the run's, so ~/.creek (its config
// and hosts registry) is the run's too.
export function cliEnv(home: string, api: string, token: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("CREEK")),
  ) as NodeJS.ProcessEnv;
  return {
    ...env,
    HOME: home,
    CREEK_API_URL: api,
    CREEK_SANDBOX_API_URL: api,
    CREEK_TOKEN: token,
  };
}

// A process this tool started: its pid and the start time ps reports, so a
// pid the OS has since reused is never mistaken for it.
export type Proc = {
  role: "control-plane" | "dashboard";
  pid: number;
  started: string;
  log: string;
};

export type Stack = {
  dir: string;
  api: string;
  dashboard: string | null;
  procs: Proc[];
  account: typeof ACCOUNT | null;
  tokenFile: string | null;
  projects: string[];
};

export function alive(p: Proc): boolean {
  try {
    process.kill(p.pid, 0);
  } catch {
    return false;
  }
  return startedAt(p.pid) === p.started;
}

// Stop a process and its group, only if it is still the one we started.
export async function stop(p: Proc): Promise<boolean> {
  if (!alive(p)) return false;
  try {
    process.kill(-p.pid, "SIGTERM");
  } catch {}
  for (let i = 0; i < 50 && alive(p); i++) await new Promise((r) => setTimeout(r, 100));
  if (alive(p)) {
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {}
  }
  return true;
}

// The CLI the seed uses, built from this checkout (turbo caches it).
export async function buildCli(dir: string) {
  note("» building the CLI (turbo, cached when unchanged)");
  const r = await pnpm(["exec", "turbo", "build", "--filter=creek"], { mode: "capture" });
  writeFileSync(join(dir, "build.log"), r.out + r.err);
  if (r.code !== 0) throw new Failure(`building the CLI failed, see ${join(dir, "build.log")}`);
}

// Start a long-lived process in its own group, its output in dir/log. It
// outlives this command unless stopped: `up` leaves it running.
function launch(
  role: Proc["role"],
  dir: string,
  log: string,
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
) {
  const path = join(dir, log);
  const fd = openSync(path, "a", 0o600);
  let child: ChildProcess;
  try {
    child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", fd, fd],
      detached: true,
    });
  } finally {
    closeSync(fd);
  }
  child.unref();
  if (!child.pid) throw new Failure(`could not start ${cmd}`);
  const exited = { code: null as number | null };
  child.on("exit", (code) => (exited.code = code ?? 1));
  const proc: Proc = { role, pid: child.pid, started: startedAt(child.pid), log: path };
  // Ctrl-C from here on stops it, even before it is ready or recorded.
  owned.push(atStop(() => stop(proc)));
  return { proc, exited };
}

// Stop hooks for the servers this command launched (see launch).
const owned: (() => void)[] = [];

// Hand the servers launched so far over to the caller's record: Ctrl-C no
// longer stops them. `up` calls this once its run.json names them all.
export function keepRunning() {
  for (const release of owned.splice(0)) release();
}

async function waitFor(url: string, what: string, log: string, exited: { code: number | null }) {
  for (let i = 0; i < 120; i++) {
    if (exited.code !== null) break;
    const status = await fetch(url, { signal: AbortSignal.timeout(2000) }).then(
      (r) => r.status,
      () => 0,
    );
    if (status === 200) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Failure(
    `${what} did not come up at ${url}${exited.code !== null ? ` (it exited ${exited.code})` : ""}:\n${tail(readLog(log), 10)}\nfull log: ${log}`,
  );
}

function readLog(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function freePort(): Promise<number> {
  return new Promise((ok, ko) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
    s.on("error", ko);
  });
}

async function firstFree(ports: number[]): Promise<number | null> {
  for (const port of ports) {
    const free = await new Promise<boolean>((ok) => {
      const s = createServer().once("error", () => ok(false));
      s.listen(port, "localhost", () => s.close(() => ok(true)));
    });
    if (free) return port;
  }
  return null;
}

export async function startControlPlane(dir: string) {
  const port = await freePort();
  const api = `http://localhost:${port}`;
  const envFile = join(dir, "server.env");
  writeFileSync(
    envFile,
    [
      `BETTER_AUTH_SECRET=${randomBytes(32).toString("hex")}`,
      `BETTER_AUTH_URL=${api}`,
      "CREEK_DOMAIN=localhost",
      `ENCRYPTION_KEY=${randomBytes(32).toString("hex")}`,
      "IP_HASH_SALT=creek-dev",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  note(`» starting the control plane on ${api}`);
  const { proc, exited } = launch(
    "control-plane",
    dir,
    "control-plane.log",
    "bun",
    ["src/local/serve.ts"],
    {
      cwd: join(REPO, "packages", "control-plane"),
      env: {
        ...process.env,
        CREEK_DATA_DIR: join(dir, "data"),
        PORT: String(port),
        CREEK_LOCAL_HOSTNAME: "127.0.0.1",
        CREEK_LOCAL_ENV_FILE: envFile,
      },
    },
  );
  try {
    await waitFor(`${api}/health`, "the control plane", proc.log, exited);
  } catch (e) {
    await stop(proc);
    throw e;
  }
  return { api, proc };
}

// The account and an API key, through the same routes a user's sign-up and
// `creek login` use. The key goes to a 0600 file, never to output.
export async function signUp(api: string, dir: string): Promise<string> {
  note(`» signing up ${ACCOUNT.email}`);
  const headers = { "content-type": "application/json", origin: api };
  const signup = await fetch(`${api}/api/auth/sign-up/email`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Dev", ...ACCOUNT }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!signup.ok)
    throw new Failure(`sign-up answered ${signup.status}: ${(await signup.text()).slice(0, 300)}`);
  const cookie = signup.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const key = await fetch(`${api}/api/auth/api-key/create`, {
    method: "POST",
    headers: { ...headers, cookie },
    body: JSON.stringify({ name: "creek-dev" }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await key.json().catch(() => ({}))) as { key?: string };
  if (!key.ok || !body.key) throw new Failure(`creating an API key answered ${key.status}`);
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, body.key, { mode: 0o600 });
  return body.key;
}

// Sample data through the CLI, the way a user makes it: two projects,
// deployments, env vars and custom domains.
export async function seed(api: string, token: string, dir: string): Promise<string[]> {
  note("» adding sample projects through the CLI");
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = join(dir, "seed.log");
  const site = (name: string, html: string) => {
    const at = join(dir, "sites", name);
    mkdirSync(join(at, "dist"), { recursive: true });
    writeFileSync(
      join(at, "creek.toml"),
      `[project]\nname = "${name}"\n\n[build]\noutput = "dist"\n`,
    );
    writeFileSync(join(at, "dist", "index.html"), html);
    return at;
  };
  // `expected`: an error code that is this command's normal outcome here.
  const creek = async (cwd: string, args: string[], expected?: string) => {
    const r = await run(process.execPath, [CLI, ...args, "--json"], {
      cwd,
      env: { ...cliEnv(home, api, token), NO_COLOR: "1" },
      mode: "capture",
    });
    writeFileSync(log, `$ creek ${args.join(" ")}\n${r.out}${r.err}\n`, { flag: "a" });
    if (r.code === 0) return;
    let error: unknown;
    try {
      error = (JSON.parse(r.out) as { error?: unknown }).error;
    } catch {}
    if (expected && r.code === 1 && error === expected) return;
    throw new Failure(
      `creek ${args.join(" ")} exited ${r.code}${typeof error === "string" ? ` (${error})` : ""}, see ${log}`,
    );
  };
  // A local deploy ends with verify_failed (exit 1), which the CLI reports
  // only after the deploy went through ("Deployed, but …"): nothing serves
  // the project's *.localhost URL here. Any other error is a failed seed.
  const deploy = (cwd: string) => creek(cwd, ["deploy", "--yes"], "verify_failed");

  const main = site("verify-site", "<!doctype html><title>verify-site</title><h1>first</h1>\n");
  await deploy(main);
  writeFileSync(
    join(main, "dist", "index.html"),
    "<!doctype html><title>verify-site</title><h1>second</h1>\n",
  );
  await deploy(main);
  await creek(main, ["env", "set", "API_BASE_URL", "https://api.example.test"]);
  await creek(main, ["env", "set", "FEATURE_FLAGS", "beta"]);
  await creek(main, ["domains", "add", "app.verify.test"]);
  await creek(main, ["domains", "add", "www.verify.test"]);
  await creek(main, ["domains", "activate", "app.verify.test"]);
  await deploy(site("docs-site", "<!doctype html><title>docs</title><h1>docs</h1>\n"));
  return ["verify-site", "docs-site"];
}

export async function startDashboard(api: string, dir: string) {
  const port = await firstFree(DASHBOARD_PORTS);
  if (!port)
    throw new Failure(
      `ports ${DASHBOARD_PORTS.join(", ")} are all taken; the control plane trusts only these for a dashboard`,
    );
  const url = `http://localhost:${port}`;
  note(`» starting the dashboard on ${url}`);
  const { proc, exited } = launch(
    "dashboard",
    dir,
    "dashboard.log",
    "corepack",
    ["pnpm", "exec", "vite", "--port", String(port), "--strictPort", "--force"],
    {
      cwd: join(REPO, "apps", "dashboard"),
      // The process env wins over apps/dashboard/.env*: whatever those say,
      // this dashboard talks to this run, and asks for no Turnstile token
      // (a site key there keeps the login button disabled until Turnstile
      // passes; this control plane has no Turnstile secret to check one).
      env: {
        ...process.env,
        VITE_API_MODE: "hosted",
        VITE_API_URL: api,
        VITE_TURNSTILE_SITEKEY: "",
      },
    },
  );
  try {
    await waitFor(`${url}/login`, "the dashboard", proc.log, exited);
  } catch (e) {
    await stop(proc);
    throw e;
  }
  return { url, proc };
}

// Everything, in order. onProc is told of each process as soon as it runs,
// so a caller can record it before a later step fails.
export async function startStack(
  dir: string,
  opts: { dashboard: boolean; seed: boolean; onProc?: (s: Partial<Stack>) => void },
): Promise<Stack> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const procs: Proc[] = [];
  const stack: Stack = {
    dir,
    api: "",
    dashboard: null,
    procs,
    account: null,
    tokenFile: null,
    projects: [],
  };
  try {
    if (opts.seed) await buildCli(dir);
    const cp = await startControlPlane(dir);
    procs.push(cp.proc);
    stack.api = cp.api;
    opts.onProc?.(stack);
    if (opts.seed) {
      const token = await signUp(cp.api, dir);
      stack.account = ACCOUNT;
      stack.tokenFile = join(dir, "token");
      stack.projects = await seed(cp.api, token, dir);
    }
    if (opts.dashboard) {
      const d = await startDashboard(cp.api, dir);
      procs.push(d.proc);
      stack.dashboard = d.url;
      opts.onProc?.(stack);
    }
    return stack;
  } catch (e) {
    for (const p of procs) await stop(p);
    throw e;
  }
}

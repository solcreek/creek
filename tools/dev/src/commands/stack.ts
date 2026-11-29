// up, down, status: a local Creek that outlives the command, one per NAME,
// recorded in state/runs/NAME/run.json.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  capped,
  EXIT,
  emit,
  Failure,
  home,
  HOME_VAR,
  NAME,
  note,
  ownDir,
  printable,
  replaceFile,
  UsageError,
  type Values,
  withLock,
} from "../lib/cli.ts";
import { alive, type Stack, startStack, stop } from "../lib/stack.ts";

type Run = Stack & { name: string; startedAt: string };

function runName(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name))
    throw new UsageError(
      `NAME must be lower-case letters, digits and dashes (at most 32), got "${printable(name)}"`,
    );
  return name;
}

const runsDir = () => {
  const state = home("state");
  if (!state) throw new Failure(`no home directory; set ${HOME_VAR} or XDG_STATE_HOME`);
  return join(state, "runs");
};

function readRun(dir: string): Run | null {
  let text: string;
  try {
    text = readFileSync(join(dir, "run.json"), "utf8");
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return null;
    throw e;
  }
  return JSON.parse(text) as Run;
}

const running = (r: Run) => r.procs.length > 0 && r.procs.every(alive);

// What a caller needs to use a run: where it is, how to sign in, how to point
// the CLI at it. The API key stays in its file.
function view(r: Run) {
  return {
    name: r.name,
    running: running(r),
    api: r.api || null,
    dashboard: r.dashboard,
    dir: r.dir,
    account: r.account,
    tokenFile: r.tokenFile,
    projects: r.projects,
    cli: `${NAME} cli${r.name === "default" ? "" : ` --run ${r.name}`} -- whoami --json`,
    logs: r.procs.map((p) => p.log),
    startedAt: r.startedAt,
  };
}

function text(r: ReturnType<typeof view>, verb: string): string {
  return [
    `${verb} ${r.name}`,
    `  api        ${r.api ?? "-"}`,
    `  dashboard  ${r.dashboard ?? "-"}`,
    ...(r.account ? [`  sign in    ${r.account.email} / ${r.account.password}`] : []),
    ...(r.tokenFile ? [`  the CLI    ${r.cli}`] : []),
    `  data       ${r.dir}`,
    `  stop with  ${NAME} down ${r.name === "default" ? "" : `${r.name} `}--yes`,
  ].join("\n");
}

export async function up(values: Values, [given = "default"]: string[]): Promise<number> {
  const name = runName(given);
  const dryRun = Boolean(values["dry-run"]);
  const opts = { dashboard: Boolean(values.dashboard), seed: Boolean(values.seed) };
  const dir = join(runsDir(), name);

  const decide = async () => {
    const existing = existsSync(dir) ? readRun(dir) : null;
    if (existing && running(existing)) {
      if (opts.dashboard && !existing.dashboard)
        note(
          `${name} is up without the dashboard; to add it: ${NAME} down${name === "default" ? "" : ` ${name}`} --yes, then up --dashboard`,
        );
      if (opts.seed && !existing.account)
        note(`${name} is up without sample data; down it, then up --seed`);
      emit(values, { ...view(existing), changed: false, dryRun }, () =>
        text(view(existing), "already up:"),
      );
      return EXIT.ok;
    }
    if (dryRun) {
      const would = [
        ...(existing ? [`remove the stopped run in ${dir}`] : []),
        ...(opts.seed ? ["build the CLI"] : []),
        "start the control plane on a free port",
        ...(opts.seed ? ["sign up an account and add sample projects through the CLI"] : []),
        ...(opts.dashboard
          ? ["start the dashboard on the first free port of 3000, 3001, 5173"]
          : []),
      ];
      emit(values, { name, changed: true, dryRun, dir, would }, () =>
        [`would, for ${name}:`, ...would.map((w) => `  ${w}`)].join("\n"),
      );
      return EXIT.ok;
    }
    // A run that is not whole (a process gone): stop what is left of it, and
    // its data goes with it.
    if (existing) for (const p of existing.procs ?? []) await stop(p);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    const record = (s: Partial<Stack>) => {
      replaceFile(
        dir,
        "run.json",
        JSON.stringify({ ...s, name, startedAt: new Date().toISOString() }, null, 2),
      );
    };
    const stack = await startStack(dir, { ...opts, onProc: record });
    const run: Run = { ...stack, name, startedAt: new Date().toISOString() };
    replaceFile(dir, "run.json", JSON.stringify(run, null, 2));
    emit(values, { ...view(run), changed: true, dryRun }, () => text(view(run), "up:"));
    return EXIT.ok;
  };
  // Dry runs take no lock: they write nothing, not even the runs directory.
  return dryRun ? decide() : withLock(ownDir("state", "runs"), name, decide);
}

export async function down(values: Values, [given = "default"]: string[]): Promise<number> {
  const name = runName(given);
  const dryRun = Boolean(values["dry-run"]);
  const dir = join(runsDir(), name);

  const decide = async () => {
    const existing = existsSync(dir) ? readRun(dir) : null;
    if (!existing && !existsSync(dir)) {
      emit(
        values,
        { name, changed: false, dryRun, stopped: [], removed: null },
        () => `${name} is not up`,
      );
      return EXIT.ok;
    }
    const procs = existing?.procs ?? [];
    const live = procs.filter(alive).map((p) => p.role);
    if (!dryRun) {
      for (const p of procs) await stop(p);
      rmSync(dir, { recursive: true, force: true });
    }
    emit(
      values,
      { name, changed: true, dryRun, stopped: live, removed: dir },
      () =>
        `${dryRun ? "would stop" : "stopped"} ${live.join(" and ") || "nothing (already stopped)"}; ${dryRun ? "would remove" : "removed"} ${dir}`,
    );
    return EXIT.ok;
  };
  return dryRun || !existsSync(dir) ? decide() : withLock(ownDir("state", "runs"), name, decide);
}

// The creek CLI from this checkout, against a run: its API, its signed-up
// account's key (through the environment, never argv or output), and a HOME
// of its own so the user's ~/.creek is never read or written. The CLI's
// stdout, stderr and exit code are passed through as they are.
export async function cli(values: Values, args: string[]): Promise<number> {
  const name = runName(String(values.run));
  const dir = join(runsDir(), name);
  const r = existsSync(dir) ? readRun(dir) : null;
  if (!r || !running(r))
    throw new Failure(
      `${name} is not up; start it: ${NAME} up${name === "default" ? "" : ` ${name}`} --seed --yes`,
    );
  for (const a of args)
    // oxlint-disable-next-line no-control-regex -- refusing control characters is the point
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(a))
      throw new UsageError("an argument contains a control character");
  let token = "";
  if (r.tokenFile) {
    try {
      token = readFileSync(r.tokenFile, "utf8").trim();
    } catch (e) {
      throw new Failure(`cannot read the run's API key: ${(e as Error).message}`);
    }
  }
  const { spawn } = await import("node:child_process");
  const { REPO } = await import("../lib/proc.ts");
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(REPO, "packages", "creek", "bin.js"), ...args], {
      stdio: ["inherit", "inherit", "inherit"],
      env: {
        ...process.env,
        HOME: join(r.dir, "home"),
        CREEK_API_URL: r.api,
        CREEK_SANDBOX_API_URL: r.api,
        ...(token ? { CREEK_TOKEN: token } : {}),
      },
    });
    child.on("error", fail);
    child.on("close", (code) => done(code ?? 1));
  });
}

export function status(values: Values): number {
  const dir = runsDir();
  let names: string[] = [];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT")
      throw new Failure(`cannot read ${dir}: ${(e as Error).message}`);
  }
  const items: ReturnType<typeof view>[] = [];
  const problems: { input: string; error: string }[] = [];
  for (const n of names) {
    try {
      const r = readRun(join(dir, n));
      if (r) items.push(view(r));
      else
        problems.push({
          input: join(dir, n),
          error: "no run.json (an up that never got going): remove it with down",
        });
    } catch (e) {
      problems.push({ input: join(dir, n, "run.json"), error: (e as Error).message });
    }
  }
  const list = capped(items, Number(values.limit));
  emit(values, { ...list, ...(problems.length ? { problems } : {}) }, () =>
    items.length
      ? list.items
          .map(
            (r) =>
              `${r.running ? "up  " : "DOWN"}  ${r.name.padEnd(12)}  ${r.api ?? "-"}  ${r.dashboard ?? ""}`,
          )
          .join("\n")
      : `no local Creek is up (start one: ${NAME} up --yes)`,
  );
  for (const p of problems) console.error(`dev: ${printable(p.input)}: ${p.error}`);
  return problems.length ? EXIT.partial : EXIT.ok;
}

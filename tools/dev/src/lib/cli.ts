// What every command shares: exit codes, errors, output, and this tool's own
// directories. Commands import this, never main.ts (main.ts awaits the
// command it loads, so importing it back would deadlock).
//
// Conventions: the cli plugin's audit/references/conventions.md.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// How it is invoked, in help and messages.
export const NAME = "./dev";
// Its directories under XDG, and the variable that moves them all.
const DIR_NAME = "creek-dev";
export const HOME_VAR = "CREEK_DEV_HOME";

// Every exit code, in help and in `describe`. Add to it; never reuse one.
export const EXIT = { ok: 0, failed: 1, usage: 2, partial: 3, busy: 4, failing: 5 } as const;
export const EXIT_NOTES = {
  failing:
    "the run finished and what it checks did not pass (a test, a CI step, a model scenario, a doctor check, a page that overflows)",
};

export class UsageError extends Error {}
export class Failure extends Error {}
// Another run holds a lock this one needs: nothing changed, retry (exit 4).
export class Busy extends Error {}

export type Option = {
  type: "boolean" | "string";
  short?: string;
  // The placeholder in help. N means a whole number: main checks it, and
  // describe reports the flag's type as "integer".
  value?: string;
  default?: string;
  description: string;
};
export type Values = Record<string, string | boolean | undefined>;
// variadic: the last positional takes any number of values (0 or more, or 1
// or more when required).
export type Arg = { name: string; required: boolean; default?: string; variadic?: boolean };
export type Command = {
  name: string;
  summary: string;
  args: Arg[];
  examples: string[];
  // Changes anything besides its own output. Gets --dry-run and --yes, and
  // main refuses to run it without exactly one of them.
  mutates: boolean;
  options: Record<string, Option>;
  run(values: Values, args: string[]): number | Promise<number>;
};

export function emit(values: Values, json: unknown, text: () => string) {
  console.log(values.json ? JSON.stringify(json) : text());
}

// Progress for a person or an agent's log: stderr, never stdout (rubric E2).
export const note = (s: string) => console.error(s);

// An empty argument or a control character in one is a usage error (rubric A9).
export function plain(what: string, s: string): string {
  if (s === "") throw new UsageError(`${what} is empty`);
  // oxlint-disable-next-line no-control-regex -- refusing control characters is the point
  if (/[\u0000-\u001f\u007f-\u009f]/.test(s))
    throw new UsageError(`${what} contains a control character`);
  return s;
}

// A comma-separated list of known words: --viewports desktop,mobile.
export function oneOf(flag: string, value: string, known: readonly string[]): string[] {
  const picked = plain(`--${flag}`, value)
    .split(",")
    .map((s) => s.trim());
  for (const p of picked)
    if (!known.includes(p))
      throw new UsageError(`--${flag}: unknown "${p}" (known: ${known.join(", ")})`);
  return [...new Set(picked)];
}

// Text from files or programs, made safe for a terminal (control characters
// but tab become "?"), so it cannot forge a row or start an escape sequence.
export const printable = (s: string) =>
  // oxlint-disable-next-line no-control-regex -- replacing control characters is the point
  s.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, "?");

// The file an output path names, refused unless it is plainly inside root
// (rubric A9): no `..` part, no trailing slash, not root itself, a parent
// that resolves inside root, and a last part that is not a symlink.
export function inside(root: string, path: string): string {
  const refuse = (why: string) => new Failure(`${path}: ${why}`);
  if (path.split(/[\\/]/).includes("..")) throw refuse("'..' is not allowed in an output path");
  if (/[\\/]$/.test(path)) throw refuse("names a directory, not a file");
  const realRoot = realpathSync(root);
  const parent = dirname(isAbsolute(path) ? path : join(root, path));
  if (!existsSync(parent)) throw refuse(`no such directory: ${parent}`);
  const target = join(realpathSync(parent), basename(path));
  const rel = relative(realRoot, target);
  if (rel === "" || rel === ".") throw refuse(`is ${realRoot} itself`);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw refuse(`outside ${realRoot}`);
  let link = false;
  try {
    link = lstatSync(target).isSymbolicLink();
  } catch {} // absent: fine
  if (link) throw refuse("is a symlink; refusing to write through it");
  return target;
}

// Where cache and state live (conventions: State). CREEK_DEV_HOME moves them
// under one directory; tests set it. "" when there is no home: never the
// current directory.
export function home(kind: "config" | "cache" | "state"): string {
  const override = process.env[HOME_VAR];
  if (override) return join(resolve(override), kind);
  const xdg = { config: "XDG_CONFIG_HOME", cache: "XDG_CACHE_HOME", state: "XDG_STATE_HOME" }[kind];
  const fallback = { config: ".config", cache: ".cache", state: join(".local", "state") }[kind];
  const base = process.env[xdg];
  if (base && isAbsolute(base)) return join(base, DIR_NAME);
  const user = homedir();
  return isAbsolute(user) ? join(user, fallback, DIR_NAME) : "";
}

// A directory of ours, created 0700; a Failure naming the variable to set
// when there is no home.
export function ownDir(kind: "cache" | "state", ...parts: string[]): string {
  const base = home(kind);
  if (!base)
    throw new Failure(`no home directory; set ${HOME_VAR} or XDG_${kind.toUpperCase()}_HOME`);
  const dir = join(base, ...parts);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const STALE_MS = 10_000;

// When a process started, as ps reports it: with the pid, it names one
// process, even after the OS reuses the pid. "" when there is no such process.
// LC_ALL=C: lstart follows the locale, and the value is compared across runs
// that may have different ones (a lock's owner, a server's record).
export function startedAt(pid: number): string {
  return (
    spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    }).stdout?.trim() ?? ""
  );
}

// Whether the run that made a lock is still running. Its owner file is named
// PID.RANDOM and holds that process's start time. `up --seed` holds a lock for
// minutes (a build, a server start, deploys), far past STALE_MS, so age alone
// must never let another run take it over; and a pid alone must not keep it
// forever once a crashed owner's pid is reused (after a reboot, say). An owner
// file with no start time falls back to age.
function ownerAlive(lock: string): boolean {
  let names: string[];
  try {
    names = readdirSync(lock);
  } catch {
    return false;
  }
  return names.some((n) => {
    const pid = Number(/^(\d+)\./.exec(n)?.[1]);
    if (!pid) return false;
    let started = "";
    try {
      started = readFileSync(join(lock, n), "utf8").trim();
    } catch {}
    return started !== "" && startedAt(pid) === started;
  });
}

// Run fn holding dir/name.lock (conventions: State): a directory made with
// mkdir, taken over once older than STALE_MS and its owner is gone; 2 s of
// waiting ends in Busy.
export async function withLock<T>(dir: string, name: string, fn: () => T | Promise<T>): Promise<T> {
  const lock = inside(dir, `${name}.lock`);
  const token = `${process.pid}.${randomBytes(4).toString("hex")}`;
  for (const deadline = Date.now() + 2000; ; pause(20)) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(join(lock, token), startedAt(process.pid));
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST")
        throw new Failure(`cannot lock ${lock}: ${reason(e)}`);
    }
    let judged;
    try {
      judged = statSync(lock);
    } catch {
      continue; // released meanwhile
    }
    if (Date.now() - judged.mtimeMs > STALE_MS && !ownerAlive(lock)) {
      const away = `${lock}.stale.${token}`;
      try {
        renameSync(lock, away);
      } catch {
        continue; // another run took it over first
      }
      if (statSync(away).ino !== judged.ino) {
        try {
          renameSync(away, lock);
        } catch {
          rmSync(away, { recursive: true, force: true });
          throw new Busy(`${join(dir, name)} changed hands while being taken over; retry`);
        }
        continue;
      }
      rmSync(away, { recursive: true, force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Busy(`${join(dir, name)} is locked by another run; retry`);
  }
  try {
    return await fn();
  } finally {
    try {
      rmSync(join(lock, token));
      rmSync(lock, { recursive: true });
    } catch {}
  }
}

// Replace dir/name with data: a uniquely named temp file beside it, renamed
// over it (conventions: State).
export function replaceFile(dir: string, name: string, data: string) {
  const target = inside(dir, name);
  const temp = inside(dir, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  let mode = 0o600;
  try {
    mode = statSync(target).mode & 0o777;
  } catch {} // new file
  try {
    writeFileSync(temp, data, { flag: "wx", mode });
  } catch (e) {
    throw new Failure(`cannot write ${target}: ${reason(e)}`);
  }
  try {
    chmodSync(temp, mode);
    renameSync(temp, target);
  } catch (e) {
    rmSync(temp, { force: true });
    throw new Failure(`cannot write ${target}: ${reason(e)}`);
  }
}

// An error's reason without the path it repeats: "permission denied".
export function reason(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return (/^[A-Z]+: ([^,]+)/.exec(m)?.[1] ?? m).trim();
}

// A list, capped (conventions: JSON output). The note goes to stderr.
export function capped<T>(all: T[], limit: number) {
  const items = limit === 0 ? all : all.slice(0, limit);
  if (items.length < all.length) note(`${items.length} of ${all.length} shown; --limit 0 for all`);
  return { items, total: all.length, shown: items.length, truncated: items.length < all.length };
}

export const LIMIT: Option = {
  type: "string",
  value: "N",
  default: "20",
  description: "show at most N items; 0 for all",
};

// The steps of the CI gate (.github/workflows/test.yml, nix/verify.sh), in
// order. Keep in step with both.
export const STEPS = ["format", "build", "test", "typecheck"] as const;
export const VIEWPORTS = ["desktop", "mobile"] as const;
/** The colour scheme the browser reports; the dashboard follows it unless a viewer chose. */
export const THEMES = ["dark", "light"] as const;

export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

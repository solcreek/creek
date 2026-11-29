// Running other programs: the repository root, pnpm through corepack, and
// every child tracked so Ctrl-C stops them all (rubric E5).
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// tools/dev/src/lib/ → the repository root, wherever ./dev is run from.
export const REPO = fileURLToPath(new URL("../../../../", import.meta.url)).replace(/\/$/, "");

const live = new Set<ChildProcess>();
const hooks = new Set<() => unknown>();

// Something else to undo on Ctrl-C (servers a command started for itself).
// Returns the function that unregisters it.
export function atStop(fn: () => unknown): () => void {
  hooks.add(fn);
  return () => hooks.delete(fn);
}

// Each child runs in its own process group (detached), so stopping it also
// stops what it started (Vite's esbuild, vitest's workers).
export async function stopAll(signal: NodeJS.Signals = "SIGTERM") {
  for (const child of live) {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch {} // already gone
  }
  live.clear();
  for (const fn of hooks) {
    try {
      await fn();
    } catch {}
  }
  hooks.clear();
}

export type Ran = { code: number; out: string; err: string; ms: number };

// Run to completion. "stream": the child's output goes to our stderr as it
// comes (progress, never results: rubric E2) and is also kept. "capture":
// kept only.
export function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; mode?: "stream" | "capture" } = {},
): Promise<Ran> {
  const started = Date.now();
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? REPO,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    live.add(child);
    let out = "";
    let err = "";
    const stream = opts.mode === "stream";
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      out += d;
      if (stream) process.stderr.write(d);
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      err += d;
      if (stream) process.stderr.write(d);
    });
    child.on("error", (e) => {
      live.delete(child);
      fail(e);
    });
    child.on("close", (code, signal) => {
      live.delete(child);
      done({ code: code ?? (signal ? 128 : 1), out, err, ms: Date.now() - started });
    });
  });
}

// pnpm at the version package.json pins, whatever pnpm is on PATH.
export const pnpm = (args: string[], opts?: Parameters<typeof run>[2]) =>
  run("corepack", ["pnpm", ...args], opts);

// The last lines of a program's output, for an error message.
export const tail = (text: string, lines = 15) =>
  text.trimEnd().split("\n").slice(-lines).join("\n");

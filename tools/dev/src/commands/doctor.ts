// doctor: what this checkout needs before the other commands can work, each
// check with the command that fixes it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { EXIT, emit, printable, type Values } from "../lib/cli.ts";
import { REPO, run } from "../lib/proc.ts";

type Check = { name: string; ok: boolean; detail: string; fix: string | null; needs: string };

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
const versionOf = (pkgDir: string) => {
  const text = read(join(pkgDir, "package.json"));
  return text ? (JSON.parse(text) as { version: string }).version : null;
};
const atLeast = (have: string, want: string) => {
  const a = have.split(".").map(Number);
  const b = want.split(".").map(Number);
  for (let i = 0; i < b.length; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
  return true;
};
const found = async (cmd: string, args: string[]) => {
  try {
    const r = await run(cmd, args, { mode: "capture" });
    return r.code === 0 ? (r.out || r.err).trim().split("\n")[0] : null;
  } catch {
    return null; // not on PATH
  }
};

export async function doctor(values: Values): Promise<number> {
  const pinned = /^pnpm@(.+)$/.exec(
    (JSON.parse(read(join(REPO, "package.json")) ?? "{}") as { packageManager?: string })
      .packageManager ?? "",
  )?.[1];

  const [pnpm, bun, java] = await Promise.all([
    found("corepack", ["pnpm", "--version"]),
    found("bun", ["--version"]),
    javaVersion(),
  ]);

  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  const node = process.versions.node;
  add({
    name: "node",
    ok: atLeast(node, "22.18"),
    detail: `node ${node}`,
    fix: "install Node 24 (mise, or the Nix dev shell: nix develop)",
    needs: "everything",
  });
  add({
    name: "pnpm",
    ok: pnpm !== null && pnpm === pinned,
    detail: pnpm
      ? `corepack pnpm ${pnpm}, package.json pins ${pinned}`
      : "corepack pnpm did not run",
    fix: "corepack enable (pnpm comes from package.json's packageManager)",
    needs: "test, check, format, shots, up",
  });
  const lock = read(join(REPO, "pnpm-lock.yaml"));
  const installed = read(join(REPO, "node_modules", ".pnpm", "lock.yaml"));
  add({
    name: "install",
    ok: installed !== null && installed === lock,
    detail:
      installed === null
        ? "node_modules is missing"
        : installed === lock
          ? "node_modules matches pnpm-lock.yaml"
          : "node_modules was installed from a different pnpm-lock.yaml",
    fix: "corepack pnpm install --frozen-lockfile",
    needs: "test, check, format, shots, up",
  });
  // A package that kept its own older vitest runs it instead of the
  // workspace's (seen in apps/dashboard after `pnpm add`): its tests then
  // fail for no reason in the code.
  const vitest = versionOf(join(REPO, "node_modules", "vitest"));
  const stale = ["apps/dashboard", ...["packages"].flatMap(listDirs)]
    .map((dir) => ({ dir, version: versionOf(join(REPO, dir, "node_modules", "vitest")) }))
    .filter((p) => p.version !== null && p.version !== vitest);
  add({
    name: "vitest",
    ok: vitest !== null && stale.length === 0,
    detail:
      vitest === null
        ? "vitest is not installed"
        : stale.length
          ? `vitest ${vitest} at the root, but ${stale.map((s) => `${s.dir} has ${s.version}`).join(", ")}`
          : `vitest ${vitest} everywhere`,
    fix: stale.length
      ? `rm -rf ${stale.map((s) => `${s.dir}/node_modules`).join(" ")}, then corepack pnpm install --frozen-lockfile`
      : "corepack pnpm install --frozen-lockfile",
    needs: "test, check",
  });
  add({
    name: "bun",
    ok: bun !== null,
    detail: bun ? `bun ${bun}` : "bun is not on PATH",
    fix: "install bun (https://bun.sh, or the Nix dev shell)",
    needs: "shots, up (the local control plane runs under Bun)",
  });
  const chromium = playwrightChromium();
  add({
    name: "chromium",
    ok: chromium.ok,
    detail: chromium.detail,
    fix: "corepack pnpm --filter dashboard exec playwright install chromium",
    needs: "shots",
  });
  add({
    name: "java",
    ok: java !== null,
    detail: java ?? "no Java runtime (JAVA_HOME, ~/.local/opt/jdk-*, or PATH)",
    fix: "install a JDK 11+ (e.g. Eclipse Temurin 21) or set JAVA_HOME",
    needs: "model",
  });

  const failing = checks.filter((c) => !c.ok);
  const result = {
    ok: failing.length === 0,
    checks: checks.map((c) => ({ ...c, fix: c.ok ? null : c.fix })),
  };
  emit(values, result, () =>
    checks
      .map(
        (c) =>
          `${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(8)}  ${printable(c.detail)}${c.ok ? "" : `\n          fix: ${c.fix}  (needed by ${c.needs})`}`,
      )
      .join("\n"),
  );
  return failing.length ? EXIT.failing : EXIT.ok;
}

function listDirs(parent: string): string[] {
  try {
    return readdirSync(join(REPO, parent), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => `${parent}/${e.name}`);
  } catch {
    return [];
  }
}

// As formal/production-serving/run.sh looks for it.
async function javaVersion(): Promise<string | null> {
  const candidates: string[] = [];
  if (process.env.JAVA_HOME) candidates.push(join(process.env.JAVA_HOME, "bin", "java"));
  const opt = join(homedir(), ".local", "opt");
  for (const d of listAbs(opt).filter((d) => /\/jdk-[^/]*$/.test(d)))
    candidates.push(join(d, "Contents", "Home", "bin", "java"), join(d, "bin", "java"));
  candidates.push("java");
  for (const java of candidates) {
    if (java !== "java" && !existsSync(java)) continue;
    const v = await found(java, ["-version"]);
    if (v) return v;
  }
  return null;
}

function listAbs(dir: string): string[] {
  try {
    return readdirSync(dir).map((n) => join(dir, n));
  } catch {
    return [];
  }
}

// The Chromium the dashboard's Playwright drives, installed or not.
function playwrightChromium(): { ok: boolean; detail: string } {
  let playwright: { chromium: { executablePath(): string } };
  try {
    playwright = createRequire(join(REPO, "apps", "dashboard", "package.json"))("playwright");
  } catch {
    return { ok: false, detail: "playwright is not installed in apps/dashboard" };
  }
  if (process.env.CHROME_PATH) {
    const ok = existsSync(process.env.CHROME_PATH);
    return { ok, detail: `CHROME_PATH=${process.env.CHROME_PATH}${ok ? "" : " does not exist"}` };
  }
  const path = playwright.chromium.executablePath();
  return existsSync(path)
    ? { ok: true, detail: `Playwright's Chromium at ${path}` }
    : { ok: false, detail: `Playwright's Chromium is not downloaded (${path})` };
}

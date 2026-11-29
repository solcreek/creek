// model: formal/production-serving, both halves: whether the code it models
// changed since it was last confirmed (check-sync.sh), and whether every
// scenario still has its expected outcome (run.sh). Out of step counts as
// failing: run.sh's verdict is not to be trusted until the changed files
// are reread against the model (the verify-production-serving skill).
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { EXIT, emit, Failure, note, ownDir, printable, type Values } from "../lib/cli.ts";
import { REPO, run, tail } from "../lib/proc.ts";

const DIR = "formal/production-serving";

export async function model(values: Values): Promise<number> {
  const sync = await run("bash", [`${DIR}/check-sync.sh`], { mode: "capture" });
  if (sync.code !== 0 && sync.code !== 1)
    throw new Failure(`${DIR}/check-sync.sh failed:\n${tail(sync.err || sync.out)}`);
  const inSync = sync.code === 0;
  const changedFiles = inSync
    ? []
    : sync.out
        .split("\n")
        .filter((l) => l.startsWith("  "))
        .map((l) => l.trim());

  note(`» model-checking every scenario in ${DIR}/cfg (TLC)`);
  // Its traces in a directory of this run's own, under this tool's cache (so
  // CREEK_DEV_HOME moves them, and two runs in one second never share one).
  // The tla2tools.jar download stays in run.sh's shared, checksum-pinned cache.
  const out = mkdtempSync(
    join(
      ownDir("cache", "model"),
      `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-`,
    ),
  );
  const r = await run("bash", [`${DIR}/run.sh`], {
    mode: "stream",
    cwd: REPO,
    env: { ...process.env, OUT: out },
  });
  // run.sh: 0 every outcome matches, 1 one differs, 2 could not run.
  if (r.code !== 0 && r.code !== 1)
    throw new Failure(`${DIR}/run.sh could not run (exit ${r.code}):\n${tail(r.err || r.out)}`);
  const lines = r.out.split("\n");
  const header = lines.findIndex((l) => l.startsWith("scenario"));
  if (header < 0)
    throw new Failure(`${DIR}/run.sh printed no results table:\n${tail(r.out + r.err)}`);
  // Columns by the header's positions: a long scenario name leaves a single
  // space before the next column, and the outcomes themselves contain spaces.
  const head = lines[header];
  const at = ["expected", "actual", "verdict"].map((c) => head.indexOf(c));
  if (at.some((i) => i < 0)) throw new Failure(`${DIR}/run.sh changed its table header: ${head}`);
  const cut = (l: string, from: number, to?: number) => l.slice(from, to).trim();
  const scenarios = lines
    .slice(header + 1)
    .filter((l) => l.trim() && !l.startsWith("TLC output:"))
    .map((l) => ({
      name: cut(l, 0, at[0]),
      expected: cut(l, at[0], at[1]),
      actual: cut(l, at[1], at[2]),
      ok: cut(l, at[2]) === "ok",
    }));
  const tlcOutput = /^TLC output: (.+)$/m.exec(r.out)?.[1]?.trim() ?? null;
  const mismatched = scenarios.filter((s) => !s.ok);
  const passed = inSync && mismatched.length === 0 && r.code === 0;

  emit(values, { passed, inSync, changedFiles, scenarios, tlcOutput }, () =>
    [
      ...scenarios.map(
        (s) =>
          `${s.ok ? "ok  " : "FAIL"}  ${s.name.padEnd(18)}  ${s.actual}${s.ok ? "" : ` (expected ${s.expected})`}`,
      ),
      "",
      inSync
        ? "the model is in step with the code it covers"
        : `OUT OF STEP: these covered files changed since the model was last confirmed; reread them against\n${DIR}/ProductionServing.tla before trusting the results above:\n${changedFiles.map((f) => `  ${printable(f)}`).join("\n")}`,
      ...(tlcOutput ? [`TLC output: ${tlcOutput}`] : []),
    ].join("\n"),
  );
  return passed ? EXIT.ok : EXIT.failing;
}

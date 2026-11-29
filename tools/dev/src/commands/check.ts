// check: the CI gate, step by step as .github/workflows/test.yml runs it
// (nix/verify.sh runs the same). Stops at the first failing step and names
// the command that reruns it. Installing is left to `doctor`: it is setup,
// not a check, and it rewrites node_modules.
import { EXIT, emit, NAME, note, seconds, STEPS, UsageError, type Values } from "../lib/cli.ts";
import { pnpm } from "../lib/proc.ts";

type Step = (typeof STEPS)[number];

const PUBLISHABLE = [
  "@solcreek/sdk",
  "@solcreek/cli",
  "@solcreek/runtime",
  "create-creek-app",
].flatMap((p) => ["--filter", p]);
const COMMANDS: Record<Step, string[]> = {
  format: ["format:check"],
  build: [...PUBLISHABLE, "--filter", "@solcreek/build-container", "build"],
  test: ["test"],
  typecheck: [...PUBLISHABLE, "typecheck"],
};

export async function check(values: Values, names: string[]): Promise<number> {
  for (const n of names)
    if (!(STEPS as readonly string[]).includes(n))
      throw new UsageError(`unknown step "${n}" (steps: ${STEPS.join(", ")})`);
  // Always in CI order, whatever order they were named in.
  const steps = names.length ? STEPS.filter((s) => names.includes(s)) : [...STEPS];

  const results: {
    name: Step;
    command: string;
    ok: boolean | null;
    exitCode: number | null;
    durationMs: number | null;
  }[] = steps.map((name) => ({
    name,
    command: `pnpm ${COMMANDS[name].join(" ")}`,
    ok: null,
    exitCode: null,
    durationMs: null,
  }));
  let failed: Step | null = null;
  for (const [i, step] of results.entries()) {
    note(`\n» check [${i + 1}/${results.length}] ${step.name}: ${step.command}`);
    const r = await pnpm(COMMANDS[step.name], { mode: "stream" });
    Object.assign(step, { ok: r.code === 0, exitCode: r.code, durationMs: r.ms });
    note(
      `» check ${step.name} ${r.code === 0 ? "ok" : `FAILED (exit ${r.code})`} in ${seconds(r.ms)}`,
    );
    if (r.code !== 0) {
      failed = step.name;
      break;
    }
  }

  const rerun = failed ? `${NAME} check ${failed}` : null;
  emit(values, { passed: failed === null, failed, rerun, steps: results }, () =>
    [
      ...results.map(
        (s) =>
          `${s.ok === null ? "skip" : s.ok ? "ok  " : "FAIL"}  ${s.name.padEnd(9)}  ${s.durationMs === null ? "" : seconds(s.durationMs)}`,
      ),
      failed ? `\nfailed at ${failed}; rerun it with: ${rerun}` : "\npassed",
    ].join("\n"),
  );
  return failed ? EXIT.failing : EXIT.ok;
}

// test: the root vitest run (every package and the dashboard), once or
// --repeat times, reduced to which tests failed and in how many runs.
import { readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import {
  capped,
  EXIT,
  emit,
  Failure,
  note,
  ownDir,
  plain,
  printable,
  seconds,
  UsageError,
  type Values,
} from "../lib/cli.ts";
import { pnpm, REPO } from "../lib/proc.ts";

type Report = {
  numTotalTests: number;
  testResults: {
    name: string;
    status: string;
    message?: string;
    assertionResults: { fullName: string; status: string; failureMessages?: string[] }[];
  }[];
};
type Failed = { file: string; test: string; failedRuns: number; message: string };

const firstLine = (s = "") => s.trim().split("\n")[0].slice(0, 300);

export async function test(values: Values, filters: string[]): Promise<number> {
  for (const f of filters) plain("FILTER", f);
  const repeat = Number(values.repeat);
  if (repeat < 1) throw new UsageError("--repeat takes 1 or more");
  const dir = ownDir("cache", "test");

  const failures = new Map<string, Failed>();
  let tests = 0;
  let ms = 0;
  for (let i = 1; i <= repeat; i++) {
    if (repeat > 1) note(`\n» run ${i} of ${repeat}`);
    const file = join(dir, `report-${process.pid}-${i}.json`);
    const r = await pnpm(
      [
        "vitest",
        "run",
        ...filters,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${file}`,
      ],
      { mode: "stream" },
    );
    ms += r.ms;
    let report: Report;
    try {
      report = JSON.parse(readFileSync(file, "utf8")) as Report;
    } catch {
      throw new Failure(
        `vitest exited ${r.code} without a report (it failed before running tests: see its output above)`,
      );
    } finally {
      rmSync(file, { force: true });
    }
    if (report.numTotalTests === 0)
      throw new Failure(
        filters.length ? `no tests match ${filters.join(" ")}` : "vitest found no tests",
      );
    tests = report.numTotalTests;
    let found = 0;
    for (const suite of report.testResults) {
      const path = relative(REPO, suite.name);
      const failed = suite.assertionResults.filter((a) => a.status === "failed");
      // A file that failed to load, or an error outside any test.
      const entries = failed.length
        ? failed.map((a) => ({ test: a.fullName, message: firstLine(a.failureMessages?.[0]) }))
        : suite.status === "failed"
          ? [{ test: "(the file itself)", message: firstLine(suite.message) }]
          : [];
      for (const e of entries) {
        found += 1;
        const key = `${path}\u0000${e.test}`;
        const prev = failures.get(key);
        failures.set(key, {
          file: path,
          test: e.test,
          failedRuns: (prev?.failedRuns ?? 0) + 1,
          message: prev?.message || e.message,
        });
      }
    }
    // vitest also fails a run on an unhandled error that belongs to no test.
    if (r.code !== 0 && found === 0) {
      const key = "\u0000(unhandled error)";
      const prev = failures.get(key);
      failures.set(key, {
        file: "",
        test: "(an error outside any test: see the output above)",
        failedRuns: (prev?.failedRuns ?? 0) + 1,
        message: "",
      });
    }
  }

  const all = [...failures.values()].sort(
    (a, b) =>
      b.failedRuns - a.failedRuns || a.file.localeCompare(b.file) || a.test.localeCompare(b.test),
  );
  const list = capped(all, Number(values.limit));
  const flaky = all.some((f) => f.failedRuns < repeat);
  emit(
    values,
    { passed: all.length === 0, runs: repeat, tests, flaky, durationMs: ms, failures: list },
    () => {
      if (all.length === 0)
        return `passed: ${tests} tests${repeat > 1 ? `, ${repeat} runs` : ""} (${seconds(ms)})`;
      return [
        `failed: ${all.length} test${all.length === 1 ? "" : "s"}${repeat > 1 ? ` across ${repeat} runs` : ""}`,
        ...list.items.map(
          (f) =>
            `  ${repeat > 1 ? `${f.failedRuns}/${repeat}  ` : ""}${printable(f.file)}  ${printable(f.test)}${f.message ? `\n      ${printable(f.message)}` : ""}`,
        ),
      ].join("\n");
    },
  );
  return all.length ? EXIT.failing : EXIT.ok;
}

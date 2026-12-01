// The CLI rubric's rules, as tests of ./dev. Every case spawns the tool with
// stdin at EOF, a timeout and its own CREEK_DEV_HOME. None starts the heavy
// work (vitest, TLC, servers): they stop at help, argument checks, dry runs
// and the commands' own state.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, test } from "vitest";

const bin = fileURLToPath(new URL("../bin/dev", import.meta.url));
type Result = { out: string; err: string; code: number | null };
type Opts = { cwd?: string; env?: Record<string, string> };

const sandboxes: string[] = [];
const sandbox = () => {
  const d = mkdtempSync(join(tmpdir(), "creek-dev-test-"));
  sandboxes.push(d);
  return d;
};
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

// Every case's wrangler: a stub that reaches nothing and says so, so a prod-*
// case the gate failed to stop fails here instead of running on production.
const stubDir = sandbox();
const WRANGLER_STUB = join(stubDir, "wrangler");
writeFileSync(
  WRANGLER_STUB,
  '#!/bin/sh\necho "stub wrangler: a test reached Cloudflare" >&2\nexit 97\n',
  {
    mode: 0o755,
  },
);

function run(args: string[], opts: Opts = {}): Promise<Result> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--no-warnings", bin, ...args], {
      cwd: opts.cwd ?? sandbox(),
      env: {
        ...process.env,
        NO_COLOR: "1",
        CREEK_DEV_HOME: sandbox(),
        CREEK_DEV_WRANGLER: WRANGLER_STUB,
        CLOUDFLARE_API_TOKEN: "",
        CLOUDFLARE_ACCOUNT_ID: "",
        ...opts.env,
      },
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ out, err, code });
    });
  });
}
const runAll = (cases: string[][], opts?: Opts) => Promise.all(cases.map((a) => run(a, opts)));
const json = (r: Result) => JSON.parse(r.out);

const COMMANDS = [
  "doctor",
  "test",
  "check",
  "format",
  "shots",
  "model",
  "up",
  "down",
  "cli",
  "status",
  "prod-project",
  "prod-sql",
  "describe",
];
const MUTATING = ["format", "up", "down"];

describe("./dev launches as ./dev", () => {
  const repo = fileURLToPath(new URL("../../..", import.meta.url));

  // Every other case spawns `node bin/dev`, which runs whatever the file's
  // mode. A checkout gets its mode from git, and this repository is often used
  // with core.fileMode=false, under which git never notices a missing +x: so
  // read the mode git stores, not the one on this disk.
  test("git stores the entry point as executable", () => {
    const r = spawnSync("git", ["ls-files", "--stage", "--", "tools/dev/bin/dev"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^100755 /, `tools/dev/bin/dev is stored as ${r.stdout.trim()}`);
  });

  test("./dev runs from the repository root, without node in front", () => {
    const r = spawnSync(join(repo, "dev"), ["describe", "--json"], {
      cwd: repo,
      encoding: "utf8",
      input: "",
      timeout: 20_000,
      env: { ...process.env, NO_COLOR: "1", CREEK_DEV_HOME: sandbox() },
    });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Array.isArray(JSON.parse(r.stdout).commands));
  });
});

describe("./dev contract", { timeout: 60_000 }, () => {
  test.concurrent("help goes to stdout and exits 0, before any action", async () => {
    const cases = [
      ["--help"],
      ["-h"],
      ["help"],
      ["help", "up"],
      ...COMMANDS.map((c) => [c, "--help"]),
      ["up", "-h"],
    ];
    for (const [i, r] of (await runAll(cases)).entries()) {
      const what = cases[i].join(" ");
      assert.equal(r.code, 0, what);
      assert.match(r.out, /Usage:/, what);
      assert.equal(r.err, "", what);
      for (const line of r.out.split("\n")) assert.ok(line.length <= 100, `${what}: ${line}`);
    }
  });

  test.concurrent("help on a mutating command needs no --yes and changes nothing", async () => {
    const home = sandbox();
    for (const c of MUTATING)
      assert.equal((await run([c, "--help"], { env: { CREEK_DEV_HOME: home } })).code, 0);
    assert.equal(existsSync(join(home, "state")), false); // cache: Node's compile cache only
  });

  test.concurrent("usage errors exit 2 with a short message on stderr", async () => {
    const cases = [
      ["--zz"],
      ["nope"],
      ["help", "zz"],
      ["help", "a", "b"],
      ["--version", "zz"],
      ["describe", "zz"],
      ["doctor", "x"],
      ["doctor", "--zz"],
      ["model", "x"],
      ["status", "x"],
      ["status", "--limit", "x"],
      ["test", "--repeat", "x"],
      ["test", "--repeat", "0"],
      ["test", "A\u0007"],
      ["check", "nope"],
      ["check", "--zz"],
      ["shots", "--viewports", "tablet"],
      ["shots", "--themes", "sepia"],
      // Refused before anything reaches Cloudflare.
      ["prod-sql", "DELETE FROM project"],
      ["prod-sql", "SELECT 1; DROP TABLE project"],
      ["prod-sql", "--limit", "x", "SELECT 1"],
      ["prod-project", "Bad_Slug"],
      ["prod-project", "a", "b"],
      ["shots", "x"],
      ["cli"],
      ["cli", "--run", "Bad_Name", "--", "whoami"],
      // A mutating command gets --dry-run, or the missing-flag check would answer first.
      ["up", "Bad_Name", "--dry-run"],
      ["up", "a", "b", "--dry-run"],
      ["up", "--dry-run", "--zz"],
      ["down", "a", "b", "--dry-run"],
      ["format", "--dry-run", "--zz"],
      ["format", "", "--dry-run"],
    ];
    for (const [i, r] of (await runAll(cases)).entries()) {
      const what = cases[i].join(" ");
      assert.equal(r.code, 2, `${what}: ${r.err}`);
      assert.equal(r.out, "", what);
      assert.match(r.err, /--help/, what);
      assert.ok(r.err.trim().split("\n").length <= 2, `${what}: ${r.err}`);
    }
  });

  test.concurrent("--version prints a version", async () => {
    assert.match((await run(["--version"])).out, /^dev \d+\.\d+\.\d+\n$/);
  });

  test.concurrent("--json is one document, before or after the command, failures included", async () => {
    const home = sandbox();
    const env = { CREEK_DEV_HOME: home };
    const [after, before] = await runAll(
      [
        ["status", "--json"],
        ["--json", "status"],
      ],
      { env },
    );
    assert.deepEqual(json(after), json(before));
    for (const args of [
      ["doctor", "x", "--json"],
      ["up", "--json"],
      ["cli", "--json", "--", "whoami"],
    ]) {
      const r = await run(args, { env });
      assert.notEqual(r.code, 0, args.join(" "));
      assert.deepEqual(Object.keys(json(r)).sort(), ["error", "usage"], args.join(" "));
    }
  });

  test.concurrent("a mutating command neither acts nor prompts without exactly one of --dry-run and --yes", async () => {
    for (const c of MUTATING)
      for (const flags of [[], ["--dry-run", "--yes"]]) {
        const home = sandbox();
        const r = await run([c, ...flags], { env: { CREEK_DEV_HOME: home } });
        assert.equal(r.code, 2, `${c} ${flags.join(" ")}`);
        assert.match(r.err, /--dry-run/);
        assert.equal(existsSync(join(home, "state")), false); // cache: Node's compile cache only
      }
  });

  test.concurrent("up --dry-run says what it would start and writes nothing", async () => {
    const home = sandbox();
    const r = await run(["up", "demo", "--dashboard", "--seed", "--dry-run", "--json"], {
      env: { CREEK_DEV_HOME: home },
    });
    assert.equal(r.code, 0, r.err);
    const d = json(r);
    assert.deepEqual([d.name, d.changed, d.dryRun], ["demo", true, true]);
    assert.equal(d.dir, join(home, "state", "runs", "demo"));
    assert.ok(d.would.some((w: string) => /dashboard/.test(w)));
    assert.equal(existsSync(join(home, "state")), false); // cache: Node's compile cache only
  });

  test.concurrent("down of nothing is a success that changed nothing, and so is a rerun", async () => {
    const env = { CREEK_DEV_HOME: sandbox() };
    for (const flags of [["--dry-run"], ["--yes"], ["--yes"]]) {
      const r = await run(["down", ...flags, "--json"], { env });
      assert.equal(r.code, 0, r.err);
      assert.deepEqual([json(r).changed, json(r).stopped], [false, []]);
    }
  });

  test.concurrent("down removes a run left without processes", async () => {
    const home = sandbox();
    const dir = join(home, "state", "runs", "left");
    mkdirSync(dir, { recursive: true });
    const dry = json(
      await run(["down", "left", "--dry-run", "--json"], { env: { CREEK_DEV_HOME: home } }),
    );
    assert.deepEqual([dry.changed, dry.stopped, existsSync(dir)], [true, [], true]);
    const yes = json(
      await run(["down", "left", "--yes", "--json"], { env: { CREEK_DEV_HOME: home } }),
    );
    assert.deepEqual([yes.changed, existsSync(dir)], [true, false]);
  });

  test.concurrent("status lists nothing as an empty list; an unreadable run is partial", async () => {
    const home = sandbox();
    const env = { CREEK_DEV_HOME: home };
    const empty = await run(["status", "--json"], { env });
    assert.equal(empty.code, 0);
    assert.deepEqual(json(empty), { items: [], total: 0, shown: 0, truncated: false });
    mkdirSync(join(home, "state", "runs", "broken"), { recursive: true });
    const partial = await run(["status", "--json"], { env });
    assert.equal(partial.code, 3);
    assert.equal(json(partial).problems.length, 1);
    assert.match(json(partial).problems[0].input, /broken$/);
  });

  test.concurrent("cli against a run that is not up fails and says how to start one", async () => {
    const r = await run(["cli", "--json", "--", "whoami"]);
    assert.equal(r.code, 1);
    assert.match(json(r).error, /not up; start it: \.\/dev up/);
  });

  test.concurrent("a held lock is busy (exit 4) and starts nothing", async () => {
    const home = sandbox();
    mkdirSync(join(home, "state", "runs", "default.lock"), { recursive: true });
    const r = await run(["up", "--yes", "--json"], { env: { CREEK_DEV_HOME: home } });
    assert.equal(r.code, 4, r.err);
    assert.match(json(r).error, /locked by another run/);
    assert.equal(existsSync(join(home, "state", "runs", "default")), false);
  });

  test.concurrent("an old lock is taken over only when the run that made it is gone", async () => {
    // `up --seed` holds its lock for minutes: age alone must not free it. And
    // a live pid with another start time is a crashed owner's pid reused: gone.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const startOf = (pid: number) =>
      spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
      }).stdout.trim();
    for (const [owner, started, code, label] of [
      [process.pid, startOf(process.pid), 4, "alive"],
      [dead, "Thu Jan  1 00:00:00 1970", 0, "gone"],
      [process.pid, "Thu Jan  1 00:00:00 1970", 0, "pid reused"],
    ] as const) {
      const home = sandbox();
      const runs = join(home, "state", "runs");
      mkdirSync(join(runs, "x"), { recursive: true });
      mkdirSync(join(runs, "x.lock"));
      writeFileSync(join(runs, "x.lock", `${owner}.abcd1234`), started);
      const old = new Date(Date.now() - 60_000);
      utimesSync(join(runs, "x.lock"), old, old);
      const r = await run(["down", "x", "--yes", "--json"], { env: { CREEK_DEV_HOME: home } });
      assert.equal(r.code, code, `owner ${label}: ${r.err}`);
      assert.equal(existsSync(join(runs, "x")), code !== 0);
    }
  });

  test.concurrent("a prod-* query the gate lets through reaches the stub, never Cloudflare", async () => {
    const r = await run(["prod-sql", "SELECT slug FROM project", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.match(json(r).error, /stub wrangler: a test reached Cloudflare/);
    // A slug longer than 63 characters exists when the control plane made one: it is looked up.
    const long = await run(["prod-project", `a${"-b".repeat(40)}`, "--json"]);
    assert.equal(long.code, 1, long.err);
    assert.match(json(long).error, /stub wrangler/);
  });

  test.concurrent("format refuses a path that is missing or outside the repository before running", async () => {
    const outside = sandbox();
    const [missing, away] = await runAll([
      ["format", "no/such/path", "--dry-run", "--json"],
      ["format", outside, "--dry-run", "--json"],
    ]);
    assert.equal(missing.code, 1);
    assert.match(json(missing).error, /no such file or directory/);
    assert.equal(away.code, 1);
    assert.match(json(away).error, /outside the repository/);
  });

  test.concurrent("describe lists every command, its args and flags as --help shows them", async () => {
    type Flag = { name: string };
    const d = json(await run(["describe"]));
    const names = (flags: Flag[]) => flags.map((f) => f.name).sort();
    assert.deepEqual(Object.keys(d).sort(), [
      "commands",
      "exitCodes",
      "flags",
      "name",
      "summary",
      "version",
    ]);
    assert.deepEqual(d.exitCodes, { ok: 0, failed: 1, usage: 2, partial: 3, busy: 4, failing: 5 });
    assert.deepEqual(names(d.flags), ["help", "json", "version"]);
    assert.deepEqual(
      d.commands.map((c: { name: string }) => c.name),
      COMMANDS,
    );
    for (const c of d.commands) {
      assert.deepEqual(Object.keys(c).sort(), [
        "args",
        "commands",
        "examples",
        "flags",
        "mutates",
        "name",
        "summary",
        "usage",
      ]);
      assert.equal(c.mutates, MUTATING.includes(c.name), c.name);
      assert.ok(c.examples.length > 0, c.name);
      const flags = names(c.flags);
      assert.ok(flags.includes("json") && flags.includes("help"), c.name);
      assert.equal(flags.includes("dry-run") && flags.includes("yes"), c.mutates, c.name);
    }
    const test = d.commands.find((c: { name: string }) => c.name === "test");
    assert.deepEqual(
      test.flags.find((f: Flag) => f.name === "repeat"),
      {
        name: "repeat",
        short: null,
        type: "integer",
        default: "1",
        description: "run it N times and count each test's failures (finds flaky tests)",
      },
    );
  });
});

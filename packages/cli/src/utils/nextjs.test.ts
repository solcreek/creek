import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  adapterOutputBuiltAt,
  dropCreekNext,
  describeBuildAge,
  NEXT_ADAPTER_BUILD,
  ADAPTER_MIN_VERSION,
  ADAPTER_PKG,
  ADAPTER_VERSION,
  adapterVersionAt,
  ensurePrismaD1,
  hasAdapterOutput,
  readAdapterCompat,
  readAdapterEntrypoint,
  resolveAdapterPath,
  semverGte,
  upsertCreekDep,
} from "./nextjs";

describe("ensurePrismaD1", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "creek-prisma-d1-"));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("is a no-op for a project that doesn't use the better-sqlite3 Prisma adapter", () => {
    // No node_modules at all → @prisma/adapter-better-sqlite3 is unresolvable,
    // so it must NOT attempt an install (no .creek created). This is the
    // safety guard: non-Prisma projects never pay for the on-demand dep.
    expect(() => ensurePrismaD1(cwd)).not.toThrow();
    expect(existsSync(join(cwd, ".creek", "package.json"))).toBe(false);
  });
});

describe("dropCreekNext (the adapter uses the project's Next)", () => {
  let cwd: string;

  /** A package dir with a package.json and an index.js. */
  const pkgAt = (dir: string, name: string, version: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
    writeFileSync(join(dir, "index.js"), "");
  };
  /**
   * The Next.js version the adapter in .creek resolves, as the worker bundle
   * does: the nearest node_modules/next walking up from the adapter. (Walked
   * here rather than through require.resolve, whose path cache would keep
   * answering with a copy this test has just removed.)
   */
  const nextSeenByAdapter = () => {
    let dir = join(cwd, ".creek", "node_modules", "@solcreek", "adapter-creek");
    for (;;) {
      const pkg = join(dir, "node_modules", "next", "package.json");
      if (existsSync(pkg)) return JSON.parse(readFileSync(pkg, "utf8")).version;
      const up = dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
  };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "creek-next-peer-"));
    pkgAt(join(cwd, "node_modules", "next"), "next", "16.2.3");
    pkgAt(join(cwd, ".creek", "node_modules", "@solcreek", "adapter-creek"), ADAPTER_PKG, "0.2.24");
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("removes the peer copy an earlier install left, so the project's Next is resolved", () => {
    pkgAt(join(cwd, ".creek", "node_modules", "next"), "next", "16.4.6");
    expect(nextSeenByAdapter()).toBe("16.4.6"); // shadowed: the bug

    expect(dropCreekNext(cwd)).toBe(true);
    expect(nextSeenByAdapter()).toBe("16.2.3");
    // The adapter itself stays.
    expect(existsSync(join(cwd, ".creek", "node_modules", "@solcreek", "adapter-creek"))).toBe(
      true,
    );
  });

  it("is a no-op when .creek holds no Next", () => {
    expect(dropCreekNext(cwd)).toBe(false);
    expect(nextSeenByAdapter()).toBe("16.2.3");
  });
});

describe("upsertCreekDep", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "creek-upsert-"));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("creates .creek on a project that has never had one", () => {
    const creekDir = join(cwd, ".creek");
    upsertCreekDep(creekDir, "wrangler", "^4.148.0");
    const manifest = JSON.parse(readFileSync(join(creekDir, "package.json"), "utf8"));
    expect(manifest.dependencies).toEqual({ wrangler: "^4.148.0" });
  });

  it("keeps the dependencies already declared", () => {
    const creekDir = join(cwd, ".creek");
    upsertCreekDep(creekDir, "wrangler", "^4.148.0");
    upsertCreekDep(creekDir, "@opennextjs/cloudflare", "^1.18.0");
    const manifest = JSON.parse(readFileSync(join(creekDir, "package.json"), "utf8"));
    expect(manifest.dependencies).toEqual({
      wrangler: "^4.148.0",
      "@opennextjs/cloudflare": "^1.18.0",
    });
  });
});

describe("readAdapterCompat", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "creek-adapter-compat-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeManifest(obj: unknown): void {
    mkdirSync(join(cwd, ".creek/adapter-output"), { recursive: true });
    writeFileSync(join(cwd, ".creek/adapter-output/manifest.json"), JSON.stringify(obj));
  }

  it("returns null when no adapter output exists", () => {
    expect(readAdapterCompat(cwd)).toBeNull();
    expect(hasAdapterOutput(cwd)).toBe(false);
  });

  it("reads the compat date and flags the adapter recorded", () => {
    writeManifest({ compatibilityDate: "2026-03-28", compatibilityFlags: ["nodejs_compat"] });
    expect(readAdapterCompat(cwd)).toEqual({
      compatibilityDate: "2026-03-28",
      compatibilityFlags: ["nodejs_compat"],
    });
  });

  it("returns null on unparseable manifest (caller falls back)", () => {
    mkdirSync(join(cwd, ".creek/adapter-output"), { recursive: true });
    writeFileSync(join(cwd, ".creek/adapter-output/manifest.json"), "not-json");
    expect(readAdapterCompat(cwd)).toBeNull();
  });

  it("omits fields that are missing or the wrong type", () => {
    writeManifest({ compatibilityFlags: "nodejs_compat" }); // wrong type
    expect(readAdapterCompat(cwd)).toEqual({});
  });
});

describe("semverGte", () => {
  it("compares major, then minor, then patch", () => {
    expect(semverGte("0.2.17", "0.2.17")).toBe(true); // equal
    expect(semverGte("0.2.18", "0.2.17")).toBe(true); // patch newer
    expect(semverGte("0.2.16", "0.2.17")).toBe(false); // patch older
    expect(semverGte("0.3.0", "0.2.17")).toBe(true); // minor newer
    expect(semverGte("0.2.0", "0.2.17")).toBe(false); // minor older
    expect(semverGte("1.0.0", "0.2.17")).toBe(true); // major newer
    expect(semverGte("0.2.14", "0.2.17")).toBe(false); // the customer's pinned devDep
  });

  it("compares on the release core, ignoring prerelease/build metadata", () => {
    // A Next canary of a qualifying release must not fall to the legacy path:
    // without stripping, Number("4-canary") is NaN and NaN >= 3 is false.
    expect(semverGte("16.2.4-canary.1", "16.2.3")).toBe(true); // canary of a newer patch
    expect(semverGte("16.2.3-rc.0", "16.2.3")).toBe(true); // prerelease of the threshold counts
    expect(semverGte("16.1.0-canary.2", "16.2.3")).toBe(false); // older minor, suffix or not
    expect(semverGte("0.2.17+build.5", "0.2.17")).toBe(true); // build metadata ignored
    expect(semverGte("16", "16.2.3")).toBe(false); // missing components default to 0 → 16.0.0
  });
});

/**
 * Build a minimal but resolvable @solcreek/adapter-creek install under a given
 * node_modules dir, at a given version. `createRequire(...).resolve()` needs a
 * package.json with a `main` that points at an existing file; `adapterVersionAt`
 * then reads the version from that same package.json.
 */
function fakeAdapter(nodeModulesDir: string, version: string): string {
  const dir = join(nodeModulesDir, "@solcreek", "adapter-creek");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: ADAPTER_PKG, version, main: "index.js" }),
  );
  writeFileSync(join(dir, "index.js"), "module.exports = {};");
  return join(dir, "index.js");
}

describe("adapterVersionAt", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "creek-adapter-ver-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("reads the version from the package.json above the entry", () => {
    const entry = fakeAdapter(join(cwd, "node_modules"), "0.2.16");
    expect(adapterVersionAt(entry)).toBe("0.2.16");
  });

  it("returns null when the enclosing package is not the adapter", () => {
    const dir = join(cwd, "node_modules", "other-pkg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "other-pkg", version: "1.0.0" }),
    );
    writeFileSync(join(dir, "index.js"), "");
    expect(adapterVersionAt(join(dir, "index.js"))).toBeNull();
  });
});

describe("resolveAdapterPath (adapter cache floor)", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "creek-adapter-resolve-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("reuses a cached copy at or above the floor", () => {
    fakeAdapter(join(cwd, ".creek", "node_modules"), ADAPTER_MIN_VERSION);
    const resolved = resolveAdapterPath(cwd, ADAPTER_MIN_VERSION);
    expect(resolved).not.toBeNull();
    expect(resolved).toContain(join(".creek", "node_modules", "@solcreek", "adapter-creek"));
  });

  it("rejects a cached .creek copy below the floor so the deploy reinstalls", () => {
    // 0.2.16 has the "PrismaD1 is not a constructor" externalization bug.
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.16");
    // Below the floor → not reused (caller then force-reinstalls the fixed build).
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    // Without a floor the same stale copy IS found (proves the floor is doing the work).
    expect(resolveAdapterPath(cwd)).not.toBeNull();
  });

  it("rejects a pinned project devDep below the floor (the customer's exact case)", () => {
    // Customer pinned @solcreek/adapter-creek: 0.2.14 as a direct devDep, which
    // resolveAdapterPath tries BEFORE .creek. Under the old 0.2.14 floor this
    // resolved and shadowed the fix; the 0.2.17 floor must reject it.
    fakeAdapter(join(cwd, "node_modules"), "0.2.14");
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    // The old floor would have (wrongly) reused it — regression guard.
    expect(resolveAdapterPath(cwd, "0.2.14")).not.toBeNull();
  });

  it("rejects a cached 0.2.18, whose size guard still enforces the retired gzipped limits", () => {
    // 0.2.18 fails any build past 10 MB gzipped, which Cloudflare now accepts
    // (the limit is 64 MiB uncompressed). It must not be reused.
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.18");
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    expect(resolveAdapterPath(cwd, "0.2.17")).not.toBeNull(); // the previous floor reused it
  });

  it("rejects a cached 0.2.19, which leaves non-Latin-1 source two bytes per character", () => {
    // A CJK character in a regex literal doubled the isolate memory the worker
    // source takes; 0.2.20 escapes it. A cached 0.2.19 must not be reused.
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.19");
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    expect(resolveAdapterPath(cwd, "0.2.19")).not.toBeNull(); // the previous floor reused it
  });

  it("rejects a cached 0.2.20, whose D1 shims read only env.DB", () => {
    // A project bound only under DATABASE got a 500 on every query; 0.2.21
    // reads env.DATABASE first. A cached 0.2.20 must not be reused.
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.20");
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    expect(resolveAdapterPath(cwd, "0.2.20")).not.toBeNull(); // the previous floor reused it
  });

  it("rejects a cached 0.2.21, whose webpack builds 500 on every Edge-runtime route", () => {
    // creek deploy builds with webpack; 0.2.22 bundles the shared edge chunks
    // and calls webpack edge entries correctly. A cached 0.2.21 must not be reused.
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.21");
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    expect(resolveAdapterPath(cwd, "0.2.21")).not.toBeNull(); // the previous floor reused it
  });

  it("rejects a cached 0.2.23, whose webpack builds fail edge server actions, wasm and Web Workers", () => {
    // 0.2.24 fixes these webpack-only failures. A cached 0.2.23 must not be reused.
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.23");
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    expect(resolveAdapterPath(cwd, "0.2.22")).not.toBeNull(); // the previous floor reused it
  });

  it("rejects a cached 0.2.24, whose on-demand renders and 404s 500 on Next 16.4", () => {
    // 0.2.25 builds the IncrementalCache in Next 16.4's shape too.
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.24");
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    expect(resolveAdapterPath(cwd, "0.2.24")).not.toBeNull(); // the previous floor reused it
  });

  it("rejects a cached 0.2.25, whose on-demand renders log a premature close", () => {
    // 0.2.26 drops workerd's own 'close' listeners on the ServerResponse.
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.25");
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
    expect(resolveAdapterPath(cwd, "0.2.25")).not.toBeNull(); // the previous floor reused it
  });

  it("prefers the project node_modules copy over .creek when both pass the floor", () => {
    fakeAdapter(join(cwd, "node_modules"), "0.2.26");
    fakeAdapter(join(cwd, ".creek", "node_modules"), "0.2.27");
    const resolved = resolveAdapterPath(cwd, ADAPTER_MIN_VERSION);
    // node_modules is tried before .creek in the base order.
    expect(resolved).toContain(join("node_modules", "@solcreek", "adapter-creek"));
    expect(resolved).not.toContain(".creek");
  });

  it("returns null when nothing is installed", () => {
    expect(resolveAdapterPath(cwd, ADAPTER_MIN_VERSION)).toBeNull();
  });
});

describe("adapter version constants stay in lockstep", () => {
  it("the install range's floor equals ADAPTER_MIN_VERSION", () => {
    // The reject-then-reinstall only upgrades if the install range EXCLUDES the
    // rejected copy. If ADAPTER_VERSION's floor drifts below ADAPTER_MIN_VERSION,
    // a rejected cache could be reinstalled at the SAME stale version, looping
    // into the legacy fallback. Keep them pinned to the same version.
    expect(ADAPTER_VERSION).toBe(`^${ADAPTER_MIN_VERSION}`);
  });

  it("a fresh install of ADAPTER_VERSION would satisfy the floor", () => {
    // The lowest version ADAPTER_VERSION can resolve to is its own floor.
    const rangeFloor = ADAPTER_VERSION.replace(/^[\^~]/, "");
    expect(semverGte(rangeFloor, ADAPTER_MIN_VERSION)).toBe(true);
  });
});

describe("readAdapterEntrypoint", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "creek-adapter-entry-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function writeManifest(raw: string): void {
    mkdirSync(join(cwd, ".creek/adapter-output"), { recursive: true });
    writeFileSync(join(cwd, ".creek/adapter-output/manifest.json"), raw);
  }

  it("reads the entry the adapter recorded (adapter 0.2.19 writes worker.js)", () => {
    writeManifest(JSON.stringify({ entrypoint: "worker.js", serverFiles: ["worker.js"] }));
    expect(readAdapterEntrypoint(cwd)).toBe("worker.js");
  });

  it("returns null without a manifest, when it is unreadable, or names no entry", () => {
    expect(readAdapterEntrypoint(cwd)).toBeNull();
    writeManifest("{not json");
    expect(readAdapterEntrypoint(cwd)).toBeNull();
    writeManifest(JSON.stringify({ entrypoint: "" }));
    expect(readAdapterEntrypoint(cwd)).toBeNull();
    writeManifest(JSON.stringify({ entrypoint: 7 }));
    expect(readAdapterEntrypoint(cwd)).toBeNull();
  });
});

describe("Next.js adapter build", () => {
  it("builds with webpack, which the adapter requires", () => {
    // Turbopack is the Next.js 16 default; the adapter's D1 driver swap is a
    // webpack alias and the adapter refuses a Turbopack build.
    expect(NEXT_ADAPTER_BUILD).toBe("next build --webpack");
  });
});

describe("describeBuildAge", () => {
  const now = new Date("2026-10-07T15:00:30Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const MIN = 60_000;

  it.each([
    [0, "less than a minute ago"],
    [59_000, "less than a minute ago"],
    [MIN, "1 minute ago"],
    [59 * MIN, "59 minutes ago"],
    [60 * MIN, "1 hour ago"],
    [47 * 60 * MIN, "47 hours ago"],
    [48 * 60 * MIN, "2 days ago"],
    [30 * 24 * 60 * MIN, "30 days ago"],
  ])("%d ms → %s", (ms, text) => {
    expect(describeBuildAge(ago(ms), now)).toBe(
      `built ${text} (${ago(ms).toISOString().slice(0, 16)}Z)`,
    );
  });
});

describe("adapterOutputBuiltAt", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "creek-adapter-built-at-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("is the time the adapter wrote its manifest", () => {
    const dir = join(cwd, ".creek", "adapter-output");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), "{}");
    const at = new Date("2026-10-01T08:00:00Z");
    utimesSync(join(dir, "manifest.json"), at, at);
    expect(adapterOutputBuiltAt(cwd)?.toISOString()).toBe(at.toISOString());
  });

  it("is null without adapter output", () => {
    expect(adapterOutputBuiltAt(cwd)).toBeNull();
  });
});

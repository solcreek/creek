import { describe, expect, test } from "vitest";
import {
  deploymentStatusText,
  formatBytes,
  formatCount,
  formatDateTime,
  formatDuration,
  formatTimeAgo,
  formatTrigger,
  formatUptime,
} from "./format";
import { statusBadge, statusDot, statusTone } from "./status";

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const ago = (ms: number) => NOW - ms;

describe("formatTimeAgo", () => {
  test.each([
    [0, "just now"],
    [-5_000, "just now"], // a clock slightly ahead
    [12_000, "12s ago"],
    [5 * 60_000, "5m ago"],
    [3 * 3_600_000, "3h ago"],
    [4 * 86_400_000, "4d ago"],
  ])("%d ms ago reads %s", (ms, text) => {
    expect(formatTimeAgo(ago(ms), NOW)).toBe(text);
  });

  test("past 30 days it is a date, and an unreadable input is empty", () => {
    const old = ago(40 * 86_400_000);
    expect(formatTimeAgo(old, NOW)).toBe(new Date(old).toLocaleDateString());
    expect(formatTimeAgo("not a date", NOW)).toBe("");
  });

  test("takes a Date, an ISO string or epoch ms alike", () => {
    const t = ago(90_000);
    for (const input of [new Date(t), new Date(t).toISOString(), t])
      expect(formatTimeAgo(input, NOW)).toBe("1m ago");
  });
});

describe("formatBytes", () => {
  test.each([
    [512, "512B"],
    [1536, "1.5KB"],
    [2.3 * 1024 ** 2, "2.3MB"],
    [1.2 * 1024 ** 3, "1.2GB"],
  ])("%d bytes reads %s", (n, text) => {
    expect(formatBytes(n)).toBe(text);
  });
});

describe("formatDuration and formatUptime", () => {
  test.each([
    [850, "850ms"],
    [1_500, "1.5s"],
    [45_000, "45s"],
    [123_000, "2m 3s"],
    [(3 * 60 + 4) * 60_000, "3h 4m"],
    [(2 * 24 + 3) * 3_600_000, "2d 3h"],
  ])("%d ms reads %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  test("an uptime under a second is a dash: the process is not up", () => {
    expect(formatUptime(0)).toBe("—");
    expect(formatUptime(45_000)).toBe("45s");
  });
});

describe("deployment rows", () => {
  test("triggers read as words; an unknown one as it is", () => {
    expect(formatTrigger("cli")).toBe("CLI");
    expect(formatTrigger("github")).toBe("GitHub push");
    expect(formatTrigger("rollback")).toBe("Rollback");
    expect(formatTrigger("webhook-x")).toBe("webhook-x");
  });

  test.each(["__proto__", "constructor", "toString", "hasOwnProperty"])(
    "an inherited name (%s) is shown as itself, never a prototype member",
    (name) => {
      // The API stores any trigger string a client sends.
      expect(formatTrigger(name)).toBe(name);
    },
  );

  test("active says ready unless production's badge or a rollback record says it", () => {
    const row = (status: string, triggerType = "cli", isProduction = false) => ({
      status,
      triggerType,
      isProduction,
    });
    expect(deploymentStatusText(row("active"))).toBe("ready");
    expect(deploymentStatusText(row("active", "cli", true))).toBeNull();
    expect(deploymentStatusText(row("active", "rollback"))).toBeNull();
    expect(deploymentStatusText(row("failed"))).toBe("failed");
    expect(deploymentStatusText(row("deploying"))).toBe("deploying");
  });

  test("a full time for the tooltip, empty when unreadable", () => {
    expect(formatDateTime(NOW)).toBe(
      new Date(NOW).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" }),
    );
    expect(formatDateTime("nope")).toBe("");
  });
});

describe("formatCount", () => {
  test.each([
    [950, "950"],
    [1_500, "1.5K"],
    [2_300_000, "2.3M"],
  ])("%d reads %s", (n, text) => {
    expect(formatCount(n)).toBe(text);
  });
});

describe("status colours", () => {
  test("every status has one tone across deployments, apps and projects", () => {
    expect(statusTone("active")).toBe("success");
    expect(statusTone("running")).toBe("success");
    expect(statusTone("deploying")).toBe("info");
    expect(statusTone("cancelled")).toBe("neutral");
  });

  test("a failing creekd app is danger, never the neutral of a stopped one", () => {
    // The statuses creekd reports (lib/adapter.ts, generated/creekd.d.ts).
    for (const s of ["crashed", "crash-looping", "unhealthy"]) {
      expect(statusTone(s), s).toBe("danger");
      expect(statusDot(s), s).not.toBe(statusDot("stopped"));
    }
    expect(statusTone("cancelled")).toBe("neutral");
  });

  test.each(["__proto__", "constructor", "toString"])(
    "a status named like a prototype member (%s) is neutral",
    (name) => {
      expect(statusTone(name)).toBe("neutral");
      expect(statusDot(name)).toBe(statusDot("stopped"));
    },
  );

  test("an unknown status is neutral, never uncoloured", () => {
    expect(statusTone("something-new")).toBe("neutral");
    expect(statusDot("something-new")).toBe(statusDot("stopped"));
  });

  test("only semantic tokens, no raw palette colours", () => {
    for (const s of ["active", "queued", "deploying", "failed", "stopped", "x"]) {
      expect(`${statusDot(s)} ${statusBadge(s)}`).not.toMatch(
        /\b(bg|text|border)-(gray|red|green|blue|amber|emerald)-\d/,
      );
    }
  });
});

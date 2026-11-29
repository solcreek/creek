import { describe, expect, it } from "vitest";
import { cronMatches, parseCron, unsupportedCrons } from "./cron.js";

function fires(expression: string, iso: string): boolean {
  const schedule = parseCron(expression);
  if (!schedule) throw new Error(`unparsed: ${expression}`);
  return cronMatches(schedule, new Date(iso));
}

describe("parseCron", () => {
  it("accepts the schedules production projects declare", () => {
    expect(
      unsupportedCrons([
        "45 0 * * 1-5",
        "15 */6 * * *",
        "10 9 * * 1-5",
        "5 3 * * 6,0",
        "*/3 * * * *",
        "7 * * * *",
        "* * * * *",
      ]),
    ).toEqual([]);
  });

  it.each([
    ["Quartz last-day", "59 23 L * *"],
    ["Quartz last weekday of month", "0 18 * * 6L"],
    ["Quartz nth weekday", "0 0 * * 2#1"],
    ["Quartz no-specific-value", "0 0 ? * *"],
    ["six fields", "0 0 0 * * *"],
    ["four fields", "0 0 * *"],
    ["minute out of range", "60 * * * *"],
    ["day-of-month zero", "0 0 0 * *"],
    ["day-of-week eight", "0 0 * * 8"],
    ["reversed range", "0 0 * * 5-1"],
    ["zero step", "*/0 * * * *"],
    ["empty list item", "1,,2 * * * *"],
    ["unknown name", "0 0 * * FUN"],
  ])("rejects %s (%s)", (_label, expression) => {
    expect(parseCron(expression)).toBeNull();
  });
});

describe("cronMatches", () => {
  // 2026-11-30 is a Monday; 2026-11-29 a Sunday.
  it("matches every minute", () => {
    expect(fires("* * * * *", "2026-11-30T12:34:56Z")).toBe(true);
  });

  it("steps from the start of the range", () => {
    expect(fires("*/45 * * * *", "2026-11-30T12:00:00Z")).toBe(true);
    expect(fires("*/45 * * * *", "2026-11-30T12:45:00Z")).toBe(true);
    expect(fires("*/45 * * * *", "2026-11-30T12:30:00Z")).toBe(false);
    expect(fires("5/20 * * * *", "2026-11-30T12:45:00Z")).toBe(true);
    expect(fires("5/20 * * * *", "2026-11-30T12:40:00Z")).toBe(false);
  });

  it("numbers days of the week from Sunday = 0, and 7 is Sunday too", () => {
    expect(fires("0 9 * * 1-5", "2026-11-30T09:00:00Z")).toBe(true); // Monday
    expect(fires("0 9 * * 1-5", "2026-11-29T09:00:00Z")).toBe(false); // Sunday
    expect(fires("0 9 * * 0", "2026-11-29T09:00:00Z")).toBe(true);
    expect(fires("0 9 * * 7", "2026-11-29T09:00:00Z")).toBe(true);
    expect(fires("0 9 * * sun", "2026-11-29T09:00:00Z")).toBe(true);
    expect(fires("0 9 * * MON-fri", "2026-11-30T09:00:00Z")).toBe(true);
  });

  it("evaluates in UTC", () => {
    expect(fires("0 0 * * *", "2026-11-30T00:00:00Z")).toBe(true);
    expect(fires("0 0 * * *", "2026-11-30T08:00:00+08:00")).toBe(true);
    expect(fires("0 0 * * *", "2026-11-30T00:00:00+08:00")).toBe(false);
  });

  it("accepts month names", () => {
    expect(fires("0 0 1 dec *", "2026-12-01T00:00:00Z")).toBe(true);
    expect(fires("0 0 1 DEC *", "2026-11-01T00:00:00Z")).toBe(false);
  });

  it("matches either day field when both are restricted", () => {
    // The 1st, or any Monday.
    expect(fires("0 0 1 * 1", "2026-12-01T00:00:00Z")).toBe(true); // Tuesday the 1st
    expect(fires("0 0 1 * 1", "2026-11-30T00:00:00Z")).toBe(true); // Monday the 30th
    expect(fires("0 0 1 * 1", "2026-12-02T00:00:00Z")).toBe(false);
  });

  it("matches both day fields when one starts with *", () => {
    expect(fires("0 0 */2 * 1", "2026-11-30T00:00:00Z")).toBe(false); // Monday, even day
    expect(fires("0 0 1 * *", "2026-11-30T00:00:00Z")).toBe(false);
  });
});

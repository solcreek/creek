import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { formatTimeAgo } from "./format";
import { NOW_TICK_MS, useNow } from "./use-now";

function Ago({ at }: { at: number }) {
  return <span>{formatTimeAgo(at, useNow())}</span>;
}

const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);

describe("useNow", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  test("a relative label keeps up with the clock, with nothing else re-rendering", () => {
    render(<Ago at={T0 - 60_000} />);
    expect(screen.getByText("1m ago")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(10 * 60_000));
    expect(screen.getByText("11m ago")).toBeInTheDocument();
  });

  test("every reader shares one interval, gone with the last", () => {
    const { unmount: a } = render(<Ago at={T0} />);
    const { unmount: b } = render(<Ago at={T0} />);
    expect(vi.getTimerCount()).toBe(1);
    a();
    expect(vi.getTimerCount()).toBe(1);
    b();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("changes once per tick", () => {
    render(<Ago at={T0 - 120_000} />);
    act(() => vi.advanceTimersByTime(NOW_TICK_MS - 1));
    expect(screen.getByText("2m ago")).toBeInTheDocument();
  });
});

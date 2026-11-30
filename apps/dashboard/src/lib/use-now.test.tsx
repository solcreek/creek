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

  test("changes once per tick, even across a re-render between ticks", () => {
    // 1m 59s ago at T0; T0 is a tick boundary.
    const { rerender } = render(<Ago at={T0 - 119_000} />);
    expect(screen.getByText("1m ago")).toBeInTheDocument();
    // 14 s later, before the next tick: the unrounded clock would read 2m 13s.
    act(() => vi.advanceTimersByTime(NOW_TICK_MS - 1_000));
    rerender(<Ago at={T0 - 119_000} />);
    expect(screen.getByText("1m ago")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByText("2m ago")).toBeInTheDocument();
  });
});

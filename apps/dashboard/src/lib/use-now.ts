/**
 * The time now, for relative labels ("5m ago") that must keep up while
 * nothing else re-renders the page: a list that stopped polling would
 * otherwise say "just now" for hours.
 *
 * Every component reading it shares one interval, started by the first and
 * stopped with the last. The value is the current time rounded down to the
 * tick, so it changes once per tick (useSyncExternalStore needs the same
 * value between ticks).
 */
import { useSyncExternalStore } from "react";

export const NOW_TICK_MS = 15_000;

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  timer ??= setInterval(() => {
    for (const l of listeners) l();
  }, NOW_TICK_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

const snapshot = () => Math.floor(Date.now() / NOW_TICK_MS) * NOW_TICK_MS;

export function useNow(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

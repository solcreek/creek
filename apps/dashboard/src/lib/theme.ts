/**
 * Light or dark: the viewer's choice, or their system's when they have not
 * chosen. The choice is a per-browser convenience in localStorage; when
 * storage is unavailable the dashboard follows the system.
 *
 * index.html applies the same rule in an inline script before the first
 * paint, so a light page never flashes dark: keep THEME_KEY and the rule in
 * step with it.
 */
import { useEffect, useSyncExternalStore } from "react";

export type ThemePreference = "light" | "dark" | "system";
export type Theme = "light" | "dark";

export const THEME_KEY = "creek-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

function readPreference(): ThemePreference {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

function systemTheme(): Theme {
  return typeof matchMedia === "function" && matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

export function resolveTheme(pref: ThemePreference): Theme {
  return pref === "system" ? systemTheme() : pref;
}

export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
}

const listeners = new Set<() => void>();
let preference: ThemePreference | null = null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getPreference = () => (preference ??= readPreference());

export function setThemePreference(pref: ThemePreference) {
  preference = pref;
  try {
    if (pref === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, pref);
  } catch {
    // Not remembered across visits; still applies now.
  }
  applyTheme(resolveTheme(pref));
  for (const l of listeners) l();
}

/** The viewer's preference, for a control that shows or changes it. */
export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, getPreference, getPreference);
}

/**
 * Keeps the preference applied: on "system" it follows changes to the OS
 * setting. Mounted once, at the root, so it runs on every page.
 */
export function useThemeSync() {
  const pref = useThemePreference();
  useEffect(() => {
    applyTheme(resolveTheme(pref));
    if (pref !== "system" || typeof matchMedia !== "function") return;
    const query = matchMedia(DARK_QUERY);
    const onChange = () => applyTheme(systemTheme());
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [pref]);
}

/** For tests: forget the in-memory preference so the next read comes from storage. */
export function resetThemeForTests() {
  preference = null;
}

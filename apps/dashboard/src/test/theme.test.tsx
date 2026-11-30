import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderDashboardApp } from "./render.js";
import { resetThemeForTests, THEME_KEY } from "@/lib/theme";

const root = () => document.documentElement;

/** A system that prefers dark or light, with a way to flip it while the page is open. */
function systemPrefers(dark: boolean) {
  const listeners = new Set<() => void>();
  const state = { dark };
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        get matches() {
          return query.includes("dark") && state.dark;
        },
        media: query,
        addEventListener: (_: string, l: () => void) => listeners.add(l),
        removeEventListener: (_: string, l: () => void) => listeners.delete(l),
      }) as unknown as MediaQueryList,
  );
  return (next: boolean) => {
    state.dark = next;
    for (const l of listeners) l();
  };
}

async function openThemeMenu() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Test User/i }));
  return { user, menu: await screen.findByRole("menu") };
}

describe("theme", () => {
  beforeEach(() => {
    localStorage.clear();
    resetThemeForTests();
    root().classList.add("dark"); // as index.html ships
  });
  afterEach(() => vi.restoreAllMocks());

  test("with no choice it follows the system, live", async () => {
    const flip = systemPrefers(false);
    renderDashboardApp("/projects");
    const { menu } = await openThemeMenu();

    expect(within(menu).getByRole("menuitemradio", { name: "System" })).toBeChecked();
    expect(root()).not.toHaveClass("dark");
    flip(true);
    expect(root()).toHaveClass("dark");
    expect(root().style.colorScheme).toBe("dark");
  });

  test("a page without the user menu (sign-in) still follows the system", async () => {
    const flip = systemPrefers(true);
    renderDashboardApp("/login");
    await screen.findByRole("button", { name: /sign in/i });

    expect(root()).toHaveClass("dark");
    flip(false);
    expect(root()).not.toHaveClass("dark");
  });

  test("a choice applies at once, is remembered, and no longer follows the system", async () => {
    const flip = systemPrefers(true);
    renderDashboardApp("/projects");
    const { user, menu } = await openThemeMenu();

    await user.click(within(menu).getByRole("menuitemradio", { name: "Light" }));
    expect(root()).not.toHaveClass("dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
    flip(true);
    expect(root()).not.toHaveClass("dark");
  });

  test("back to System forgets the choice", async () => {
    localStorage.setItem(THEME_KEY, "light");
    systemPrefers(true);
    renderDashboardApp("/projects");
    const { user, menu } = await openThemeMenu();

    expect(within(menu).getByRole("menuitemradio", { name: "Light" })).toBeChecked();
    await user.click(within(menu).getByRole("menuitemradio", { name: "System" }));
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
    expect(root()).toHaveClass("dark");
  });

  test("storage that throws still themes the page, from the system", async () => {
    systemPrefers(false);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    renderDashboardApp("/projects");
    const { user, menu } = await openThemeMenu();

    expect(root()).not.toHaveClass("dark");
    await user.click(within(menu).getByRole("menuitemradio", { name: "Dark" }));
    expect(root()).toHaveClass("dark");
  });
});

import { describe, expect, test } from "vitest";
import { revealScrollLeft } from "./nav-tabs";

// A row of tabs 600 px wide in all, the current one (Settings) at 520-600.
const settings = { offsetLeft: 520, offsetWidth: 80 };

describe("revealScrollLeft", () => {
  test("a navigation centres the current tab, even one already in view", () => {
    const wide = { scrollLeft: 0, clientWidth: 1000, scrollWidth: 1000 };
    expect(revealScrollLeft(wide, settings, true)).toBe(0); // clamped: nothing to scroll
    const narrow = { scrollLeft: 0, clientWidth: 300, scrollWidth: 608 };
    expect(revealScrollLeft(narrow, settings, true)).toBe(308); // clamped to the end
  });

  test("a row that narrows brings back a current tab it pushed out of view", () => {
    // Was wide (scrollLeft 0); now 300 px wide: Settings sits past the right edge.
    const narrowed = { scrollLeft: 0, clientWidth: 300, scrollWidth: 608 };
    expect(revealScrollLeft(narrowed, settings, false)).toBe(308);
  });

  test("a resize leaves the row alone while the current tab is in view, clear of the fades", () => {
    const scrolled = { scrollLeft: 308, clientWidth: 300, scrollWidth: 608 };
    expect(revealScrollLeft(scrolled, settings, false)).toBeNull();
    // Under the right fade counts as out of view.
    const underFade = { scrollLeft: 280, clientWidth: 300, scrollWidth: 608 };
    expect(revealScrollLeft(underFade, settings, false)).toBe(308);
  });
});

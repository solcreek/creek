/**
 * Tabs that navigate: each is a link to its own page, so this is a <nav> of
 * links, not an ARIA tablist (role="tab" promises panels on the same page).
 * The router marks the current page's link aria-current="page" and
 * data-status="active"; the underline follows that, coss's underline-tabs
 * look.
 *
 * On a narrow screen the row scrolls sideways: the current tab is scrolled
 * into view, and a fade at either edge says there is more that way.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "@tanstack/react-router";
import { cn } from "@solcreek/ui/lib/utils";

/** The look of one tab: pass it to each Link. */
export const navTabClass = cn(
  "relative shrink-0 whitespace-nowrap rounded-md px-2 pt-1 pb-2.5 text-sm text-muted-foreground outline-none",
  "transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
  "after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full",
  "data-[status=active]:font-medium data-[status=active]:text-foreground data-[status=active]:after:bg-foreground",
);

export function NavTabs({ label, children }: { label: string; children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  const [edges, setEdges] = useState({ start: false, end: false });

  const measure = () => {
    const el = row.current;
    if (!el) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  };

  // The current tab in view whenever the page changes: centred, so neither
  // edge's fade covers it.
  useLayoutEffect(() => {
    const el = row.current;
    const current = el?.querySelector<HTMLElement>('[aria-current="page"]');
    if (el && current) {
      const target = current.offsetLeft - (el.clientWidth - current.offsetWidth) / 2;
      el.scrollLeft = Math.max(0, Math.min(target, el.scrollWidth - el.clientWidth));
    }
    measure();
  }, [pathname]);

  useEffect(() => {
    const el = row.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <nav aria-label={label} className="relative mb-6 border-b border-border">
      <div
        ref={row}
        onScroll={measure}
        className="relative -mx-4 flex gap-1 overflow-x-auto px-2 [scrollbar-width:none] md:mx-0 md:-ml-2 md:px-0 [&::-webkit-scrollbar]:hidden"
      >
        {children}
        {/* A scroller's end padding does not count toward what it can scroll
            to (Chrome), so the last tab would end under the edge: room here. */}
        <span aria-hidden className="w-2 shrink-0 md:hidden" />
      </div>
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 -left-4 w-8 bg-gradient-to-r from-background to-transparent transition-opacity md:left-0",
          edges.start ? "opacity-100" : "opacity-0",
        )}
      />
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 -right-4 w-8 bg-gradient-to-l from-background to-transparent transition-opacity md:right-0",
          edges.end ? "opacity-100" : "opacity-0",
        )}
      />
    </nav>
  );
}

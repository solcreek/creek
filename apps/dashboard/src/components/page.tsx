/**
 * The frame every signed-in page shares, so pages differ in content, not in
 * padding, width or heading styles.
 *
 * - `Page` sets the padding and one of two widths: `narrow` for forms and
 *   settings (a readable line length), `wide` for lists and tables.
 * - `PageHeader` is the page's one h1, with an optional back link above it,
 *   a description under it, and actions on the right.
 * - `PageSection` is a titled group inside a page (an h2), with an optional
 *   description and actions; `tone="danger"` for destructive settings.
 */
import type { ReactNode } from "react";
import { cn } from "@solcreek/ui/lib/utils";

const WIDTHS = {
  narrow: "max-w-3xl",
  wide: "max-w-6xl",
} as const;

export function Page({
  width = "wide",
  className,
  children,
}: {
  width?: keyof typeof WIDTHS;
  className?: string;
  children: ReactNode;
}) {
  return <div className={cn("w-full p-4 md:p-6", WIDTHS[width], className)}>{children}</div>;
}

export function PageHeader({
  title,
  description,
  back,
  badges,
  actions,
  titleClassName,
}: {
  title: ReactNode;
  description?: ReactNode;
  /** A link back to the parent page, rendered above the title. */
  back?: ReactNode;
  /** Status badges beside the title, outside the heading (its name stays the title). */
  badges?: ReactNode;
  /** Buttons or links for the page as a whole, on the right. */
  actions?: ReactNode;
  titleClassName?: string;
}) {
  return (
    <header className="mb-6">
      {back && <div className="mb-2 text-sm text-muted-foreground">{back}</div>}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className={cn("text-xl font-semibold [overflow-wrap:anywhere]", titleClassName)}>
              {title}
            </h1>
            {badges}
          </div>
          {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}

export function PageSection({
  title,
  description,
  actions,
  tone = "default",
  className,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  tone?: "default" | "danger";
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={className}>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h2
            className={cn(
              "text-sm font-semibold uppercase tracking-wider",
              tone === "danger" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {title}
          </h2>
          {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** The back link's look, for PageHeader's `back`. */
export const backLinkClass = "hover:text-foreground";

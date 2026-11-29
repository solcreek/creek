/**
 * The states a page shows before or instead of its data, one look each:
 *
 * - `LoadingState`: a spinner and a word, for a panel or a small section.
 * - `LoadingRows`: placeholder rows the height of a list's rows, for a list
 *   page, so the page does not jump when the data arrives.
 * - `EmptyFrame`: coss Empty with the standard dashed frame and padding; the
 *   content inside (title, description, actions) stays the page's own.
 *
 * Errors use `ConnectionError` (components/connection-error.tsx).
 */
import type { ComponentProps, ReactNode } from "react";
import { Empty } from "@solcreek/ui/components/empty";
import { Skeleton } from "@solcreek/ui/components/skeleton";
import { Spinner } from "@solcreek/ui/components/spinner";
import { cn } from "@solcreek/ui/lib/utils";

export function LoadingState({
  label = "Loading…",
  className,
}: {
  label?: string;
  className?: string;
}) {
  return (
    // A status takes its name only from its author, never from its contents:
    // aria-label names it; the words stay for sighted users.
    <p
      role="status"
      aria-label={label}
      className={cn("flex items-center gap-2 text-sm text-muted-foreground", className)}
    >
      {/* The words are the status; the spinner is decoration. */}
      <Spinner className="size-4" role="presentation" aria-hidden aria-label={undefined} />
      {label}
    </p>
  );
}

export function LoadingRows({
  rows = 3,
  label = "Loading…",
  className,
}: {
  rows?: number;
  label?: string;
  className?: string;
}) {
  return (
    <div role="status" aria-label={label} className={cn("space-y-2", className)}>
      {Array.from({ length: rows }, (_, i) => (
        // Still, not shimmering, for anyone who asks for reduced motion.
        <Skeleton key={i} className="h-16 rounded-xl motion-reduce:animate-none" />
      ))}
    </div>
  );
}

export function EmptyFrame({
  bordered = true,
  className,
  children,
  ...props
}: ComponentProps<typeof Empty> & { bordered?: boolean; children: ReactNode }) {
  return (
    <Empty
      className={cn(
        "gap-4 py-8 md:py-10",
        bordered && "rounded-xl border border-dashed",
        className,
      )}
      {...props}
    >
      {children}
    </Empty>
  );
}

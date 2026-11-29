/**
 * A native <select> in coss's select-trigger look.
 *
 * Native on purpose: a phone opens its own picker, keyboards and screen
 * readers get the platform control, and forms and tests drive it like any
 * select. coss Select (a Base UI listbox) is for choices a native select
 * cannot show (icons, descriptions, search).
 *
 * `className` sizes the wrapper (w-full, w-40 …); the select fills it.
 * Name it: a <label htmlFor> on its id, or aria-label.
 */
import type { ComponentProps } from "react";
import { ChevronDownIcon } from "lucide-react";
import { selectTriggerVariants } from "@solcreek/ui/components/select";
import { cn } from "@solcreek/ui/lib/utils";

export function NativeSelect({
  className,
  size,
  ...props
}: Omit<ComponentProps<"select">, "size"> & { size?: "sm" | "default" | "lg" }) {
  return (
    <span className={cn("relative inline-flex", className)}>
      <select
        className={cn(
          selectTriggerVariants({ size }),
          "min-w-0 cursor-pointer appearance-none pe-8 disabled:cursor-default disabled:opacity-64",
        )}
        {...props}
      />
      <ChevronDownIcon
        aria-hidden
        className="pointer-events-none absolute end-2.5 top-1/2 size-4 -translate-y-1/2 opacity-72"
      />
    </span>
  );
}

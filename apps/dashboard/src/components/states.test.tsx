import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { EmptyFrame, LoadingRows, LoadingState } from "./states";

describe("shared states", () => {
  test("a loading state is one status, named by its words, not also by the spinner", () => {
    render(<LoadingState label="Loading domains…" />);
    const statuses = screen.getAllByRole("status");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toHaveTextContent("Loading domains…");
    // Its accessible name too: a status is named by its author, not its contents.
    expect(statuses[0]).toHaveAccessibleName("Loading domains…");
  });

  test("placeholder rows are one status with a name and the number of rows asked for", () => {
    const { container } = render(<LoadingRows rows={4} />);
    expect(screen.getByRole("status", { name: "Loading…" })).toBeInTheDocument();
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(4);
  });

  test("an empty frame is dashed by default and plain inside a card", () => {
    const { container, rerender } = render(<EmptyFrame>nothing</EmptyFrame>);
    expect(container.firstElementChild).toHaveClass("border-dashed");
    rerender(<EmptyFrame bordered={false}>nothing</EmptyFrame>);
    expect(container.firstElementChild).not.toHaveClass("border-dashed");
  });
});

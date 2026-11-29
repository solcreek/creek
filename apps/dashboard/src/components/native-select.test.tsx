import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NativeSelect } from "./native-select";
import { NewProjectDialog } from "./new-project-dialog";
import { renderWithProviders } from "../test/render.js";

vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}));

describe("NativeSelect", () => {
  test("is a native select: named, changed like one, the chevron hidden", async () => {
    const onChange = vi.fn();
    render(
      <NativeSelect aria-label="Target" defaultValue="all" onChange={onChange}>
        <option value="all">All deploys</option>
        <option value="production">Production only</option>
      </NativeSelect>,
    );
    const select = screen.getByRole("combobox", { name: "Target" });
    expect(select.tagName).toBe("SELECT");
    await userEvent.selectOptions(select, "production");
    expect(select).toHaveValue("production");
    expect(onChange).toHaveBeenCalledOnce();
    expect(document.querySelector("svg")).toHaveAttribute("aria-hidden");
  });

  test("the new project dialog's framework select is named by its label", async () => {
    renderWithProviders(<NewProjectDialog />);
    await userEvent.click(screen.getByRole("button", { name: /new project/i }));
    // Before, the label had no htmlFor: the select had no name.
    expect(await screen.findByLabelText("Framework")).toHaveRole("combobox");
  });
});

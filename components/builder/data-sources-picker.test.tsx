// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DataSourcesPicker } from "./data-sources-picker";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("previews the saved fields without attaching a source or showing a preview for a blank guide", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
    canManage: false,
    allowPrivate: false,
    sources: [
      {
        id: "reporting", name: "Production reporting", engine: "postgres",
        guide: { whenToUse: "Daily well volumes", importantTables: "", definitionsAndCaveats: "Today is provisional." },
      },
      { id: "warehouse", name: "Raw warehouse", engine: "snowflake" },
    ],
  })));
  const onChange = vi.fn();
  const { rerender } = render(<DataSourcesPicker selected={[]} onChange={onChange} canManage={false} />);
  const count = screen.getByText("0 selected");
  const picker = count.closest("details")!;
  picker.open = true;
  fireEvent(picker, new Event("toggle"));

  const preview = await screen.findByLabelText("Preview guide for Production reporting");
  const checkbox = screen.getByRole("checkbox", { name: /production reporting/i });
  fireEvent.click(preview);
  expect(preview.closest("details")?.open).toBe(true);
  expect(screen.getByText("When to use it")).toBeTruthy();
  expect(screen.getByText("Daily well volumes")).toBeTruthy();
  expect(screen.getByText("Definitions and caveats")).toBeTruthy();
  expect(screen.getByText("Today is provisional.")).toBeTruthy();
  expect(screen.queryByText("Important tables and views")).toBeNull();
  expect(screen.queryByLabelText("Preview guide for Raw warehouse")).toBeNull();
  expect(checkbox).toHaveProperty("checked", false);
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(checkbox);
  expect(onChange).toHaveBeenCalledWith(["reporting"]);
  rerender(<DataSourcesPicker selected={["reporting"]} onChange={onChange} canManage={false} />);
  expect(count.textContent).toBe("1 selected");
});

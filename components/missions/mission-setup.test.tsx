// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_MISSION_SETUP, MissionSetupFields, type MissionSetupDraft } from "./mission-setup";

const tool = (toolkit: string, name: string) => ({
  toolkit, name, label: name, requiresKey: null, platformFallback: false, credentials: [],
});

function renderPicker(tools = [tool("orders", "Lookup"), tool("orders", "Update"), tool("files", "Archive"), tool("files", "Find")],
  initial = EMPTY_MISSION_SETUP) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(
    path === "/api/tools" ? { tools } :
      path === "/api/missions/connectors" ? { connectors: [] } :
        path === "/api/models" ? { models: [] } : { credentials: [], catalog: {} },
  )));
  const onChange = vi.fn();
  function Picker() {
    const [value, setValue] = useState<MissionSetupDraft>(initial);
    return <MissionSetupFields value={value} onChange={(next) => { onChange(next); setValue(next); }} />;
  }
  render(<Picker />);
  return onChange;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("changes one tool, one toolkit and the full selection without adding unselected tools", async () => {
  const changed = renderPicker();
  fireEvent.click(await screen.findByRole("button", { name: "Expand Orders" }));
  fireEvent.click(screen.getByRole("button", { name: "Expand Files" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Lookup" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Archive" }));

  fireEvent.change(screen.getByLabelText("Permission for Lookup"), { target: { value: "allow" } });
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [
    { kind: "toolkit", source: "orders", name: "Lookup", permission: "allow" },
    { kind: "toolkit", source: "files", name: "Archive", permission: "ask" },
  ] }));

  fireEvent.change(screen.getByLabelText("Selected Files tools"), { target: { value: "allow" } });
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [
    { kind: "toolkit", source: "orders", name: "Lookup", permission: "allow" },
    { kind: "toolkit", source: "files", name: "Archive", permission: "allow" },
  ] }));

  const search = screen.getByRole("searchbox", { name: "Search tools" });
  fireEvent.change(search, { target: { value: "Lookup" } });
  expect(screen.queryByRole("checkbox", { name: "Archive" })).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Change permissions for all 2 selected tools" }), { target: { value: "ask" } });
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [
    { kind: "toolkit", source: "orders", name: "Lookup", permission: "ask" },
    { kind: "toolkit", source: "files", name: "Archive", permission: "ask" },
  ] }));
  fireEvent.change(search, { target: { value: "" } });
  expect((screen.getByRole<HTMLInputElement>("checkbox", { name: "Update" })).checked).toBe(false);
  expect((screen.getByRole<HTMLInputElement>("checkbox", { name: "Find" })).checked).toBe(false);
});

it("selects the current toolkit and keeps newly discovered functions unchecked on reopen", async () => {
  const original = [tool("orders", "Lookup"), tool("orders", "Update")];
  const changed = renderPicker(original);
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select all Orders tools" }));
  const saved = changed.mock.lastCall?.[0] as MissionSetupDraft;
  expect(saved.tools.map(({ name, permission }) => [name, permission])).toEqual([["Lookup", "ask"], ["Update", "ask"]]);
  cleanup();

  renderPicker([original[0], tool("orders", "New tool")], saved);
  fireEvent.click(await screen.findByRole("button", { name: "Expand Orders" }));
  expect((screen.getByRole<HTMLInputElement>("checkbox", { name: "Lookup" })).checked).toBe(true);
  expect((screen.getByRole<HTMLInputElement>("checkbox", { name: "New tool" })).checked).toBe(false);
  expect(screen.getByText(/Update · Unavailable/)).toBeTruthy();
});

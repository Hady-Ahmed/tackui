// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_MISSION_SETUP, MissionSetupFields, type MissionSetupDraft } from "./mission-setup";

const tool = (toolkit: string, name: string) => ({
  toolkit, name, label: name, requiresKey: null, platformFallback: false, credentials: [],
});

function renderPicker(tools = [tool("orders", "Lookup"), tool("orders", "Update"), tool("files", "Archive"), tool("files", "Find")],
  initial = EMPTY_MISSION_SETUP, connectors: { id: string; name: string; tools: { name: string }[] }[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(
    path === "/api/tools" ? { tools } :
      path === "/api/apps?view=builder" ? { enabled: true, apps: [
        { slug: "notion", name: "Notion", description: "Workspace pages", status: "connected" },
        { slug: "slack", name: "Slack", description: "Team messages", status: "available" },
      ] } :
      path === "/api/missions/apps/slack/actions" ? { actions: Array.from({ length: 167 }, (_, n) => ({
        slug: `SLACK_ACTION_${n}`, version: "20261211_01", name: `Slack action ${n}`, description: "",
      })) } :
      path.startsWith("/api/missions/apps/notion/actions") ? { actions: [
        { slug: "NOTION_FETCH_BLOCK_CONTENTS", version: "20261211_00", name: "Fetch Notion blocks", description: "Read page blocks" },
        { slug: "NOTION_CREATE_NOTION_PAGE", version: "20261211_00", name: "Create Notion page", description: "Create a page" },
      ] } :
      path === "/api/missions/connectors" ? { connectors } :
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

function openApps() {
  const details = screen.getByText("Apps", { selector: "summary span" }).closest("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
}

it("browses without selecting an app and lets users individually select and approve actions", async () => {
  const changed = renderPicker();
  openApps();
  fireEvent.click(await screen.findByRole("button", { name: "Browse Notion actions" }));
  fireEvent.change(await screen.findByRole("searchbox", { name: "Search app actions" }), { target: { value: "read" } });
  expect(changed).not.toHaveBeenCalled();
  expect(screen.queryByRole("checkbox", { name: "Create Notion page" })).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Fetch Notion blocks" }));
  const selection = { kind: "app", source: "notion", name: "NOTION_FETCH_BLOCK_CONTENTS", version: "20261211_00", permission: "allow" };
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [selection] }));
  fireEvent.change(screen.getByRole("combobox", { name: "Permission for Fetch Notion blocks" }), { target: { value: "ask" } });
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [{ ...selection, permission: "ask" }] }));
  fireEvent.click(screen.getByRole("button", { name: "Select all 2 actions" }));
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [{
    kind: "app_bundle", source: "notion", name: "all_actions", version: "20261211_00", permission: "allow",
    overrides: { NOTION_FETCH_BLOCK_CONTENTS: "ask" },
  }] }));
});

it("adds multiple whole apps, preserves exclusions across bulk permission changes, and offers independent sign-in", async () => {
  const changed = renderPicker();
  openApps();
  fireEvent.click(await screen.findByRole("button", { name: "Add Notion" }));
  await screen.findByRole("button", { name: "Review Notion actions" });
  fireEvent.click(screen.getByRole("button", { name: "Add Slack" }));
  await screen.findByRole("button", { name: "Review Slack actions" });
  const notion = { kind: "app_bundle", source: "notion", name: "all_actions", version: "20261211_00", permission: "allow", overrides: {} };
  const slack = { ...notion, source: "slack", version: "20261211_01" };
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [notion, slack] }));
  expect(screen.getByRole("link", { name: "Connect Slack" }).getAttribute("href")).toContain("/api/apps/slack/authorize");

  fireEvent.click(screen.getByRole("button", { name: "Review Notion actions" }));
  const excluded = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Create Notion page" });
  expect(excluded.checked).toBe(true);
  fireEvent.click(excluded);
  fireEvent.click(screen.getByRole("button", { name: "Browse apps" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Change permissions for all app actions" }), { target: { value: "ask" } });
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [
    { ...notion, permission: "ask", overrides: { NOTION_CREATE_NOTION_PAGE: "off" } },
    { ...slack, permission: "ask" },
  ] }));
  fireEvent.click(screen.getByRole("button", { name: "Review Slack actions" }));
  const slackBulk = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Change permissions for all included Slack actions" });
  expect(slackBulk.value).toBe("ask");
  fireEvent.change(slackBulk, { target: { value: "allow" } });
  expect(slackBulk.value).toBe("allow");
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [
    { ...notion, permission: "ask", overrides: { NOTION_CREATE_NOTION_PAGE: "off" } }, slack,
  ] }));
  fireEvent.change(screen.getByRole("combobox", { name: "Change permissions for all tools and app actions" }), { target: { value: "allow" } });
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [
    { ...notion, overrides: { NOTION_CREATE_NOTION_PAGE: "off" } }, slack,
  ] }));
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

  fireEvent.change(screen.getByLabelText("Change permissions for all included Files tools"), { target: { value: "allow" } });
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

it("shows mixed app permissions and updates only included actions", async () => {
  const changed = renderPicker();
  openApps();
  fireEvent.click(await screen.findByRole("button", { name: "Add Notion" }));
  fireEvent.click(await screen.findByRole("button", { name: "Review Notion actions" }));
  const bulk = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Change permissions for all included Notion actions" });
  expect(bulk.value).toBe("allow");
  fireEvent.change(screen.getByRole("combobox", { name: "Permission for Create Notion page" }), { target: { value: "ask" } });
  expect(bulk.selectedOptions[0].textContent).toBe("Mixed permissions");
  fireEvent.click(screen.getByRole("checkbox", { name: "Create Notion page" }));
  fireEvent.change(bulk, { target: { value: "ask" } });
  expect(bulk.value).toBe("ask");
  expect(changed.mock.lastCall?.[0].tools).toEqual([
    expect.objectContaining({ permission: "ask", overrides: { NOTION_CREATE_NOTION_PAGE: "off" } }),
  ]);
});

it("changes selected MCP tools in bulk, including those hidden by search", async () => {
  const changed = renderPicker(undefined, EMPTY_MISSION_SETUP, [{
    id: "workspace-docs", name: "Workspace docs",
    tools: [{ name: "Search docs" }, { name: "Publish docs" }, { name: "Delete docs" }],
  }]);
  fireEvent.click(await screen.findByRole("button", { name: "Expand Workspace docs" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Search docs" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Publish docs" }));
  fireEvent.change(screen.getByLabelText("Permission for Search docs"), { target: { value: "allow" } });
  const bulk = screen.getByRole<HTMLSelectElement>("combobox", { name: "Change permissions for all included Workspace docs tools" });
  expect(bulk.selectedOptions[0].textContent).toBe("Mixed permissions");
  fireEvent.change(screen.getByRole("searchbox", { name: "Search tools" }), { target: { value: "Search docs" } });
  expect(screen.queryByRole("checkbox", { name: "Publish docs" })).toBeNull();
  expect(bulk.selectedOptions[0].textContent).toBe("Mixed permissions");
  fireEvent.change(bulk, { target: { value: "allow" } });
  expect(bulk.value).toBe("allow");
  expect(changed.mock.lastCall?.[0].tools).toEqual([
    { kind: "connector", source: "workspace-docs", name: "Search docs", permission: "allow" },
    { kind: "connector", source: "workspace-docs", name: "Publish docs", permission: "allow" },
  ]);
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

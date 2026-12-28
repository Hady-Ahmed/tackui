// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appSlugForTool } from "@/lib/integrations/composio/contract";
import { BuilderAppsPicker } from "./apps-picker";

const notion = { slug: "notion", name: "Notion", description: "Manage shared pages", status: "connected",
  logoUrl: "https://logos.composio.dev/api/notion" };
const github = { slug: "github", name: "GitHub", description: "Create and update issues", status: "available" };
const apps = [github, notion];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Builder apps picker", () => {
  it("puts connected apps first and lets authors choose an unconnected app from search", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabled: true, apps })));
    const toggle = vi.fn();
    render(<BuilderAppsPicker selected={[notion]} toggle={toggle} />);
    await screen.findByText("Connected");
    expect(screen.getAllByRole("checkbox").map((checkbox) => checkbox.getAttribute("aria-label")))
      .toEqual(["Notion", "GitHub"]);
    expect(screen.getByRole("checkbox", { name: "Notion" }).closest("li")?.querySelector("img")?.getAttribute("src"))
      .toBe(notion.logoUrl);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "issues" } });
    expect(screen.queryByRole("checkbox", { name: "Notion" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "GitHub" }));
    expect(toggle).toHaveBeenCalledWith("composio:github");
  });

  it("keeps the selection independent of connection status and shows it with Selected only", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabled: true, apps })));
    function Picker() {
      const [selected, setSelected] = useState([github]);
      return <BuilderAppsPicker selected={selected} toggle={(tool) => {
        if (appSlugForTool(tool) === github.slug) setSelected([]);
      }} />;
    }
    render(<Picker />);
    await screen.findByText("Connected");
    const filter = screen.getByRole("button", { name: "Selected only" });
    fireEvent.click(filter);
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("checkbox", { name: "Notion" })).toBeNull();
    const selected = screen.getByRole<HTMLInputElement>("checkbox", { name: "GitHub" });
    expect(selected.checked).toBe(true);
    fireEvent.click(selected);
    expect(screen.getByText("No apps selected for this agent.")).toBeTruthy();
    expect(document.activeElement).toBe(filter);
  });

  it("uses one bulk control in Actions and supports individual permissions and exclusions", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(
      url.endsWith("/actions") ? { actions: [
        { slug: "NOTION_GET_PAGE", name: "Get page" },
        { slug: "NOTION_CREATE_PAGE", name: "Create page" },
        { slug: "NOTION_UPDATE_PAGE", name: "Update page" },
      ] } : { enabled: true, apps },
    )));
    const change = vi.fn();
    const setPermission = vi.fn();
    render(<BuilderAppsPicker selected={[notion]} toggle={vi.fn()} setActionPermission={change} setPermission={setPermission}
      actionOverrides={{ "composio:notion": { NOTION_CREATE_PAGE: "ask", NOTION_UPDATE_PAGE: "off" } }} />);
    await screen.findByText("Connected");
    expect(screen.queryByRole("combobox")).toBeNull();
    const disclosure = screen.getByLabelText("Review Notion actions").closest("details")!;
    await act(async () => { disclosure.open = true; });
    const bulk = screen.getByRole<HTMLSelectElement>("combobox", { name: "Change permissions for all included Notion actions" });
    const read = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Permission for Get page" });
    expect(bulk.selectedOptions[0].textContent).toBe("Mixed permissions");
    const search = screen.getByRole("searchbox", { name: "Search Notion actions" });
    fireEvent.change(search, { target: { value: "Get page" } });
    expect(bulk.selectedOptions[0].textContent).toBe("Mixed permissions");
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.change(bulk, { target: { value: "ask" } });
    expect(setPermission).toHaveBeenCalledWith("composio:notion", "ask");
    expect(read.value).toBe("allow");
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Update page" }).checked).toBe(false);
    fireEvent.change(read, { target: { value: "ask" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Create page" }));
    expect(change.mock.calls).toEqual([
      ["composio:notion", "NOTION_GET_PAGE", "ask"],
      ["composio:notion", "NOTION_CREATE_PAGE", "off"],
    ]);
  });
});

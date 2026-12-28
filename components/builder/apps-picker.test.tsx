// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
});

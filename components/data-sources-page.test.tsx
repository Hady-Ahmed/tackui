// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DataSourcesPage } from "./data-sources-page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("workspace data source setup", () => {
  it("guides an admin through testing and saving a Postgres source", async () => {
    const fetcher = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/test")) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ settings: { engine: "postgres", port: 5432 } });
        return Response.json({ connected: true, objects: ["reporting.production"] });
      }
      if (init?.method === "POST") {
        return Response.json({ id: "saved", name: "Production reporting", engine: "postgres", hasReadableObjects: true }, { status: 201 });
      }
      return Response.json({ sources: [], canManage: true, allowPrivate: false });
    });
    vi.stubGlobal("fetch", fetcher);
    render(<DataSourcesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Add data source" }));
    fireEvent.change(screen.getByLabelText(/source name/i), { target: { value: "Production reporting" } });
    fireEvent.change(screen.getByLabelText(/host/i), { target: { value: "db.example.com" } });
    fireEvent.change(screen.getByLabelText("Database name"), { target: { value: "production" } });
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "reader" } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: "synthetic-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Connection successful")).toBeTruthy();
    expect(screen.getByText(/reporting.production/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save data source" }));
    await waitFor(() => expect(screen.getByText(/ready to attach in the agent builder/)).toBeTruthy());
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add data source" }));
  });

  it("keeps editing on one source and carries an empty database warning through save", async () => {
    const settings = { engine: "postgres", host: "db.example.com", port: 5432, database: "reporting", username: "reader", tls: true };
    const source = { id: "5e6f58d6-35a6-4abc-aa43-ee3cff57216b", name: "Reporting", engine: "postgres", settings };
    const second = { ...source, id: "4a88bb14-3e83-449b-af3a-d7c618b8d81f", name: "Warehouse" };
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "PATCH"
        ? Response.json({ ...source, hasReadableObjects: false })
        : Response.json({ sources: [source, second], canManage: true, allowPrivate: false })));
    render(<DataSourcesPage />);
    const edit = await screen.findByRole("button", { name: "Edit Reporting" });
    fireEvent.click(edit);
    expect((screen.getByRole("button", { name: "Edit Warehouse" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save data source" }));
    expect(await screen.findByText(/check the login’s grants before attaching it/)).toBeTruthy();
    expect(document.activeElement).toBe(edit);
  });

  it("displays workspace sources without exposing management controls to members", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      canManage: false, allowPrivate: false, sources: [{ id: "snow", name: "Company warehouse", engine: "snowflake" }],
    })));
    render(<DataSourcesPage openCreate />);
    expect(await screen.findByText("Company warehouse")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /edit company warehouse|add data source|add guide/i })).toBeNull();
    expect(screen.getByText(/ask a workspace admin/i)).toBeTruthy();
  });

  it("lets an admin add, edit, and clear a guide without opening the connection form", async () => {
    const source = { id: "reporting", name: "Production reporting", engine: "postgres" };
    const fetcher = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        expect(url).toBe("/api/data-sources/reporting/guide");
        const guide = JSON.parse(String(init.body));
        expect(guide).toEqual({ whenToUse: guide.whenToUse, importantTables: "", definitionsAndCaveats: "" });
        return Response.json(guide.whenToUse ? { ...source, guide } : source);
      }
      return Response.json({ sources: [source], canManage: true, allowPrivate: false });
    });
    vi.stubGlobal("fetch", fetcher);
    render(<DataSourcesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Add guide for Production reporting" }));
    const field = screen.getByRole("textbox", { name: "When to use it" });
    expect(document.activeElement).toBe(field);
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    fireEvent.change(field, { target: { value: "  Daily well volumes  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save guide" }));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Guide saved for Production reporting.");
    const edit = screen.getByRole("button", { name: "Edit guide for Production reporting" });
    expect(document.activeElement).toBe(edit);
    fireEvent.click(edit);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(edit);
    fireEvent.click(edit);
    const savedField = screen.getByRole("textbox", { name: "When to use it" });
    expect(savedField).toHaveProperty("value", "Daily well volumes");
    fireEvent.change(savedField, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save guide" }));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Guide cleared for Production reporting.");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add guide for Production reporting" }));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

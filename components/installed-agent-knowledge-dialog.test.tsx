// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { InstalledAgentKnowledgeDialog } from "./installed-agent-knowledge-dialog";
import type { PublicAgent } from "@/lib/agents/agents.config";

const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const agent: PublicAgent = {
  id: "installed",
  name: "Research helper",
  description: "",
  origin: "builder",
  sourceTemplateId: "listing",
  authorUserId: "installer",
  orgId: "workspace",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
};
const attachmentUrl = "/api/agents/installed/knowledge/attachment";
const initial = { id: "first", name: "Starter documents" };
const replacement = { id: "second", name: "Research notes" };

describe("InstalledAgentKnowledgeDialog", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function stubFetch(status = 200) {
    return vi.fn(async (url: string, options?: RequestInit) => {
      if (url === "/api/kb") return Response.json([initial, replacement]);
      if (options?.method === "PUT") return Response.json(status === 200 ? agent : {
        error: "The knowledge base changed.",
      }, { status });
      return Response.json({ kb: initial, canCurate: true });
    });
  }

  it("shows the current base and switches using the reviewed attachment", async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal("fetch", fetchMock);
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<InstalledAgentKnowledgeDialog agent={agent} onSaved={onSaved} onClose={onClose} />);
    const picker = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Knowledge base" });
    expect(picker.value).toBe("first");
    expect(screen.getByRole("link", { name: "Manage documents" }).getAttribute("href")).toBe("/knowledge?kb=first");
    fireEvent.change(picker, { target: { value: "second" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(onClose).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(attachmentUrl, expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ kbId: "second", expectedKbId: "first" }),
    }));
  });

  it("asks the installer to reload when the reviewed attachment changed", async () => {
    const fetchMock = stubFetch(409);
    vi.stubGlobal("fetch", fetchMock);
    const onSaved = vi.fn();
    render(<InstalledAgentKnowledgeDialog agent={agent} onSaved={onSaved} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByRole("combobox", { name: "Knowledge base" }), { target: { value: "second" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect((await screen.findByRole("alert")).textContent).toBe("The knowledge base changed.");
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect((await screen.findByRole<HTMLSelectElement>("combobox", { name: "Knowledge base" })).value).toBe("first");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("detaches the reviewed base when choosing no knowledge base", async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal("fetch", fetchMock);
    const onSaved = vi.fn();
    render(<InstalledAgentKnowledgeDialog agent={agent} onSaved={onSaved} onClose={vi.fn()} />);
    fireEvent.change(await screen.findByRole("combobox", { name: "Knowledge base" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith(attachmentUrl, expect.objectContaining({
      method: "DELETE",
      body: JSON.stringify({ expectedKbId: "first" }),
    }));
  });
});

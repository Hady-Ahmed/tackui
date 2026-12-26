// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { PublicArtifact } from "@/lib/storage/public";
import { MissionArtifactsTab, formatArtifactSize } from "./mission-artifacts-tab";

const MISSION = { id: "m1", status: "running" as const };

function artifact(overrides: Partial<PublicArtifact> = {}): PublicArtifact {
  return {
    id: "artifact-1",
    name: "draft.png",
    mime: "image/png",
    size: 2048,
    cycleId: "cycle-1",
    metadata: {},
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("formatArtifactSize", () => {
  it("formats bytes, kilobytes, and megabytes", () => {
    expect(formatArtifactSize(512)).toBe("512 B");
    expect(formatArtifactSize(2048)).toBe("2.0 KB");
    expect(formatArtifactSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatArtifactSize(Number.NaN)).toBe("—");
  });
});

describe("MissionArtifactsTab", () => {
  it("shows the empty state after loading", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse([])),
    );
    render(<MissionArtifactsTab mission={MISSION} />);

    expect(await screen.findByText(/No artifacts yet/)).toBeTruthy();
  });

  it("renders non-image files as downloads without a preview", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse([artifact({ mime: "application/pdf", name: "report.pdf" })])),
    );
    render(<MissionArtifactsTab mission={MISSION} />);

    expect(await screen.findByText("report.pdf")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText("application/pdf")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download report.pdf" }).getAttribute("href")).toBe(
      "/api/artifacts/artifact-1",
    );
  });

  it("opens an image preview with its own download action", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse([artifact()])));
    render(<MissionArtifactsTab mission={MISSION} />);

    const thumbnail = await screen.findByRole("button", { name: "Preview draft.png" });
    const dialog = screen.getByRole<HTMLDialogElement>("dialog", { hidden: true });
    // jsdom exposes <dialog> but doesn't implement the native modal controls.
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };

    fireEvent.click(thumbnail);
    const preview = within(screen.getByRole("dialog", { name: "Preview draft.png" }));
    expect(preview.getByRole("img", { name: "draft.png" }).getAttribute("src")).toBe(
      "/api/artifacts/artifact-1",
    );
    expect(preview.getByRole("link", { name: "Download image" }).getAttribute("href")).toBe(
      "/api/artifacts/artifact-1?download=1",
    );
    fireEvent.click(preview.getByRole("button", { name: "Close preview" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows a load error and retries on demand", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: "boom" }, 500))
      .mockResolvedValueOnce(jsonResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    render(<MissionArtifactsTab mission={MISSION} />);

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Couldn't load artifacts.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/No artifacts yet/)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not poll a terminal mission", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async () => jsonResponse([]));
      vi.stubGlobal("fetch", fetchMock);
      render(
        <MissionArtifactsTab mission={{ id: "m1", status: "completed" }} />,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

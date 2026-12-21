// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDemoLocation } from "@/lib/demo/demo-location";
import type { QueryResult } from "@/lib/tools/query-result";
import { SampleShopDemo } from "./sample-shop-demo";

const sessionState = vi.hoisted(() => ({
  data: null as { user: { id: string } } | null,
  isPending: false,
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { useSession: () => sessionState },
}));
vi.mock("@/components/tools/query-chart-result", () => ({
  QueryChartResult: ({ result }: { result: QueryResult }) => <p>{result.chart?.title}</p>,
}));
vi.mock("@/components/image-preview", () => ({
  ImagePreview: ({ name }: { name: string }) => <button type="button">Preview {name}</button>,
}));

beforeEach(() => {
  sessionState.data = null;
  sessionState.isPending = false;
  vi.useFakeTimers();
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function sendQuestion() {
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  act(() => vi.advanceTimersByTime(500));
}

describe("Sample shop demo", () => {
  it("offers signup from the demo header and Builder to signed-out visitors", () => {
    render(<SampleShopDemo location={getDemoLocation({ view: "builder" })} />);
    expect(screen.getByRole("link", { name: "Start my workspace" }).getAttribute("href")).toBe("/signup");
    expect(screen.getByRole("link", { name: "Build your own agent" }).getAttribute("href")).toBe("/signup");
  });

  it("waits for the session and sends signed-in visitors back to the workspace and agent form", () => {
    const location = getDemoLocation({ view: "builder" });
    sessionState.isPending = true;
    const { rerender } = render(<SampleShopDemo location={location} />);
    expect(screen.queryByRole("link", { name: "Start my workspace" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Build your own agent" })).toBeNull();

    sessionState.data = { user: { id: "preview-user" } };
    sessionState.isPending = false;
    rerender(<SampleShopDemo location={location} />);
    expect(screen.getByRole("link", { name: "Back to workspace" }).getAttribute("href")).toBe("/app");
    expect(screen.getByRole("link", { name: "Build your own agent" }).getAttribute("href")).toBe("/agents?add=1");
    expect(screen.queryByRole("link", { name: "Start my workspace" })).toBeNull();
  });

  it("offers a ready-to-send question and opens a fresh chart example", () => {
    const { rerender } = render(<SampleShopDemo location={getDemoLocation({})} />);
    const question = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Sample question" });
    expect(question.readOnly).toBe(true);
    expect(question.value).toContain("most revenue");
    expect(screen.getByRole("link", { name: "Store insights" }).getAttribute("aria-describedby")).toBe("recipe-products");
    sendQuestion();
    expect(screen.getByText("December revenue by product")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Moss glaze mug");

    fireEvent.click(screen.getByText("Choose another example"));
    expect(screen.getByRole("link", { name: "Weekly trends" }).getAttribute("href")).toBe("/demo?example=weekly");
    rerender(<SampleShopDemo location={getDemoLocation({ example: "weekly" })} />);
    expect(screen.queryByText("December revenue by product")).toBeNull();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Sample question" }).value).toBe("Show weekly revenue by collection.");
    sendQuestion();
    expect(screen.getByText("Weekly revenue by collection in USD")).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("shows a policy answer with the sample source", () => {
    render(<SampleShopDemo location={getDemoLocation({ example: "returns" })} />);
    sendQuestion();
    expect(screen.getByRole("article", { name: "Shop analyst reply" }).textContent).toContain("Personalized orders are final sale");
    expect(screen.getByText("View source · Shop returns policy")).toBeTruthy();
  });

  it("cancels a running example when the visitor opens a different chat", () => {
    const { rerender } = render(<SampleShopDemo location={getDemoLocation({ example: "research" })} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    rerender(<SampleShopDemo location={getDemoLocation({ example: "returns" })} />);
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.queryByText("View 2 sample web sources")).toBeNull();
    expect(screen.getByRole("heading", { name: "Search your documents" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("runs research, source review, and drafting in order and simulates sending only after approval", () => {
    const { rerender } = render(<SampleShopDemo location={getDemoLocation({ example: "research" })} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByText("Search the web · Running…")).toBeTruthy();
    expect(screen.getByText("Draft an email · Queued")).toBeTruthy();
    act(() => vi.advanceTimersByTime(650));
    expect(screen.getByText("Read both sources · Running…")).toBeTruthy();
    act(() => vi.advanceTimersByTime(650));
    expect(screen.getByText("Draft an email · Running…")).toBeTruthy();
    act(() => vi.advanceTimersByTime(650));
    expect(screen.getByText("View 2 sample web sources")).toBeTruthy();
    const email = screen.getByRole("region", { name: "Sample email" });
    expect(email.textContent).toContain("12 oz");
    fireEvent.click(screen.getByRole("button", { name: "Review send" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Approve sample send" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review send" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve sample send" }));
    expect(screen.getByText("Sample email sent in this demo.")).toBeTruthy();
    rerender(<SampleShopDemo location={getDemoLocation({ view: "catalog" })} />);
    rerender(<SampleShopDemo location={getDemoLocation({ example: "research" })} />);
    expect(screen.queryByText("Sample email sent in this demo.")).toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  });

  it("filters shared agents and links to dedicated Chat and Mission examples", () => {
    const { rerender } = render(<SampleShopDemo location={getDemoLocation({ view: "catalog" })} />);
    expect(screen.getAllByRole("article")).toHaveLength(6);
    expect(screen.getByRole("link", { name: "Try Store Manager" }).getAttribute("href")).toBe("/demo?view=mission");
    fireEvent.click(screen.getByRole("button", { name: "Creative" }));
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Try Listing Studio" }).getAttribute("href")).toBe("/demo?example=image");
    rerender(<SampleShopDemo location={getDemoLocation({ example: "image" })} />);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Sample question" }).value).toContain("Create a square product photo");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    act(() => vi.advanceTimersByTime(1300));
    expect(screen.getByRole("button", { name: "Preview Moss glaze mug · Generated sample image" })).toBeTruthy();
  });

  it("keeps the sample builder configuration while visitors explore other panels", () => {
    const { rerender } = render(<SampleShopDemo location={getDemoLocation({ view: "builder" })} />);
    expect(screen.getByText(/much larger catalog of app integrations/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Agent name" }), { target: { value: "Weekly shop brief" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Model" }), { target: { value: "gemini" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Gmail" }));
    expect(screen.getByText(/Gemini Flash · Google · 3 resources selected/)).toBeTruthy();
    rerender(<SampleShopDemo location={getDemoLocation({})} />);
    rerender(<SampleShopDemo location={getDemoLocation({ view: "builder" })} />);
    expect(screen.getByRole("heading", { name: "Weekly shop brief" })).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Gmail" }).checked).toBe(true);
  });

  it("lets visitors try both Mission outcomes", () => {
    render(<SampleShopDemo location={getDemoLocation({ view: "mission" })} />);
    const timeline = screen.getByRole("list", { name: "Mission timeline" });
    expect(timeline.textContent).toContain("$684 in sales yesterday");
    expect(timeline.textContent).toContain("Low stock · 6 mugs left");
    expect(timeline.textContent).toContain("Mug and coaster gift set");
    expect(screen.getByText("Next scheduled check-in")).toBeTruthy();
    expect(screen.getByText("Waiting for approval")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Preview Moss glaze mug product photo" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByRole("status").textContent).toContain("Sample restock request sent");
    fireEvent.click(screen.getByRole("button", { name: "Review again" }));
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(screen.getByRole("status").textContent).toContain("Restock request skipped");
  });
});

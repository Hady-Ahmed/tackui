// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReportListingDialog } from "./report-listing-dialog";

/**
 * Component-level wiring of the report dialog (#415): the required
 * reason preset (no default — submit disabled until picked), the capped
 * optional note (maxLength + live counter), the POST body shape, the
 * success pane, the 401 redirect hook, the retryable rate-limit/error
 * surface, and the network-failure copy. Fetch is stubbed per route;
 * RTL cleanup runs in afterEach (vitest's `globals: false` disables
 * auto-cleanup). Follows the repo's component-test template
 * (components/publish-dialog.test.tsx).
 */

function stubFetch(handler: (url: string, init: RequestInit | undefined) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    return handler(url, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderDialog(overrides: { onUnauthorized?: () => void; onClose?: () => void } = {}) {
  return render(
    <ReportListingDialog
      listingId="tpl-1"
      listingName="Weather Bot"
      onClose={overrides.onClose ?? (() => {})}
      onUnauthorized={overrides.onUnauthorized}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ReportListingDialog", () => {
  it("renders the four reason presets and disables submit until one is picked", async () => {
    const fetchMock = stubFetch(async () => ({ ok: true, status: 201, json: async () => ({}) }));
    renderDialog();

    const submit = await screen.findByRole("button", { name: "Submit report" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    for (const label of ["Spam", "Inappropriate content", "Misleading", "Other"]) {
      expect(screen.getByRole("radio", { name: label })).toBeTruthy();
    }
    // No preset defaults — nothing is checked.
    for (const radio of screen.getAllByRole("radio")) {
      expect((radio as HTMLInputElement).checked).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("radio", { name: "Spam" }));
    expect((submit as HTMLButtonElement).disabled).toBe(false);
  });

  it("caps the note client-side (maxLength 500) with a live counter", async () => {
    stubFetch(async () => ({ ok: true, status: 201, json: async () => ({}) }));
    renderDialog();

    const note = await screen.findByRole("textbox");
    expect((note as HTMLTextAreaElement).maxLength).toBe(500);
    fireEvent.change(note, { target: { value: "suspicious" } });
    expect(screen.getByText("10/500")).toBeTruthy();
  });

  it("submits {reason, note} to the listing's report route and lands on the success pane", async () => {
    const fetchMock = stubFetch(async (url, init) => {
      expect(url).toBe("/api/catalog/tpl-1/report");
      expect(init?.method).toBe("POST");
      return { ok: true, status: 201, json: async () => ({}) };
    });
    const onClose = vi.fn();
    renderDialog({ onClose });

    fireEvent.click(await screen.findByRole("radio", { name: "Misleading" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  overstates  " } });
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));

    await screen.findByText("Report filed");
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body).toEqual({ reason: "misleading", note: "overstates" });
    // The success pane closes via its own button (explicit ack, not auto).
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("omits the note entirely when empty (stores NULL, not an empty string)", async () => {
    const fetchMock = stubFetch(async () => ({ ok: true, status: 201, json: async () => ({}) }));
    renderDialog();

    fireEvent.click(await screen.findByRole("radio", { name: "Spam" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));

    await screen.findByText("Report filed");
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body).toEqual({ reason: "spam" });
  });

  it("fires the 401 hook (the page redirects to /login)", async () => {
    stubFetch(async () => ({ ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) }));
    const onUnauthorized = vi.fn();
    renderDialog({ onUnauthorized });

    fireEvent.click(await screen.findByRole("radio", { name: "Spam" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));

    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });

  it("surfaces a 429 body as-is — retryable, the submit re-arms", async () => {
    stubFetch(async () => ({
      ok: false,
      status: 429,
      json: async () => ({ error: "Rate limit exceeded. Try again in 30 seconds." }),
    }));
    renderDialog();

    fireEvent.click(await screen.findByRole("radio", { name: "Spam" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));

    await screen.findByText(/rate limit exceeded\. try again in 30 seconds\./i);
    // Retryable: the submit button is armed again, not gone.
    expect(
      (screen.getByRole("button", { name: "Submit report" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("surfaces a validation failure and a network failure with the form conventions", async () => {
    stubFetch(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "Validation failed", details: { fieldErrors: { reason: ["Invalid"] } } }),
    }));
    renderDialog();

    fireEvent.click(await screen.findByRole("radio", { name: "Spam" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));
    await screen.findByText("reason: Invalid");

    // Network failure next: the same submit, transport-level error.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Submit report" }));
    await screen.findByText("Couldn't reach the server — please try again.");
  });
});

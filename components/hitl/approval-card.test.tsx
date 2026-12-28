// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useInterrupt } from "@copilotkit/react-core/v2";
import { afterEach, expect, it, vi } from "vitest";
import { HitlHandlers } from "./approval-card";

vi.mock("@copilotkit/react-core/v2", () => ({ useInterrupt: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("lets the user answer each pending approval independently", () => {
  render(<HitlHandlers agentId="builder-agent" />);
  const { render: renderInterrupt } = vi.mocked(useInterrupt).mock.calls[0][0];
  const interrupts = [
    { id: "read", reason: "Read Notion?" },
    { id: "send", reason: "Send an update?" },
  ];
  const resolve = vi.fn().mockResolvedValue(undefined);
  render(renderInterrupt({
    event: { name: "on_interrupt", value: interrupts[0] },
    interrupt: interrupts[0],
    interrupts,
    result: null,
    resolve,
    cancel: vi.fn(),
  }));
  expect(screen.getByText("Read Notion?")).toBeTruthy();
  expect(screen.getByText("Send an update?")).toBeTruthy();
  const approvals = screen.getAllByRole<HTMLButtonElement>("button", { name: "Approve" });
  const denials = screen.getAllByRole<HTMLButtonElement>("button", { name: "Deny" });
  fireEvent.click(approvals[0]);
  expect(approvals[0].disabled).toBe(true);
  expect(denials[1].disabled).toBe(false);
  fireEvent.click(denials[1]);
  expect(resolve.mock.calls).toEqual([
    [{ approved: true }, "read"],
    [{ approved: false }, "send"],
  ]);
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { ChatShell } from "./chat-shell";
import { MobileAwareTextArea } from "./mobile-aware-textarea";

/**
 * Class-level pin for the mobile-viewport contract (#617/#618). jsdom has
 * no layout engine and cannot simulate Android Chromium's large-viewport
 * 100vh, so the regression signal is the shell's own height unit:
 * `h-dvh` tracks the visible viewport while `h-screen` (100vh) hides the
 * bottom of the composer behind the browser chrome.
 *
 * The chat root must also stay shrinkable (`min-h-0`): without it a flex
 * column refuses to go below its content height when the keyboard
 * shrinks the viewport.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const { chatProps } = vi.hoisted(() => ({
  chatProps: [] as Array<{
    className?: string;
    input?: { textArea?: unknown };
  }>,
}));

vi.mock("@copilotkit/react-core/v2", () => ({
  CopilotChat: (props: {
    className?: string;
    input?: { textArea?: unknown };
  }) => {
    chatProps.push(props);
    return <div data-testid="copilot-chat" className={props.className} />;
  },
  CopilotChatInput: { TextArea: () => null },
  useCopilotKit: () => ({
    copilotkit: { getAgent: () => null },
  }),
}));

vi.mock("./agent-sidebar", () => ({
  AgentSidebar: () => <aside />,
}));

vi.mock("./hitl/approval-card", () => ({
  HitlHandlers: () => null,
}));

vi.mock("./tools/tool-renders", () => ({
  ToolRenders: () => null,
}));

vi.mock("./upgrade-dialog", () => ({
  UpgradeDialog: () => null,
}));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null }),
}));

describe("ChatShell — mobile viewport contract", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    chatProps.length = 0;
  });

  it("locks the shell to the dynamic viewport and keeps the chat root shrinkable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => [
          {
            id: "agent-1",
            name: "Test Agent",
            description: "Probe",
            endpoint: "https://example.com/agent",
            orgId: "org-1",
            authMode: "none",
            hasJwtSecret: false,
            jwtSecretStatus: "none",
            origin: "manual",
          },
        ],
      }),
    );

    const { container } = render(<ChatShell />);
    await waitFor(() => expect(screen.getByText("Test Agent")).toBeTruthy());

    const shell = container.firstElementChild as HTMLElement;
    expect(shell.className).toContain("h-dvh");
    expect(shell.className).not.toContain("h-screen");

    expect(screen.getByTestId("copilot-chat").className).toContain("min-h-0");
    // #621: the composer's Enter handling is customized through the input
    // slot; losing this prop silently restores Enter-to-send on phones.
    expect(chatProps.at(-1)?.input?.textArea).toBe(MobileAwareTextArea);
  });
});

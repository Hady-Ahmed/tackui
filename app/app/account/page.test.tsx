// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AccountSettingsPage from "./page";

const { authConfig, session, updateUser, router } = vi.hoisted(() => ({
  authConfig: { config: { authDisabled: false }, loading: false },
  session: { data: { user: { id: "u1", name: "Ada", email: "ada@example.com" } } as { user: { id: string; name: string; email: string } } | null, isPending: false },
  updateUser: vi.fn(),
  router: { replace: vi.fn() },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({ useAuthConfig: () => authConfig }));
vi.mock("@/lib/auth/auth-client", () => ({ authClient: { useSession: () => session, updateUser } }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

beforeEach(() => {
  authConfig.config.authDisabled = false;
  authConfig.loading = false;
  session.data = { user: { id: "u1", name: "Ada", email: "ada@example.com" } };
  session.isPending = false;
  updateUser.mockReset().mockResolvedValue({ error: null });
  router.replace.mockClear();
});

afterEach(cleanup);

describe("Account settings", () => {
  it("shows the sign-in email and links to the user's keys and connections", () => {
    render(<AccountSettingsPage />);
    expect(screen.getByText("Sign-in email")).toBeTruthy();
    expect(screen.getByText("ada@example.com")).toBeTruthy();
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.getByRole("link", { name: /^API keys & tokens.*Manage/ }).getAttribute("href")).toBe("/app/credentials?from=account");
    expect(screen.getByRole("link", { name: /^Connections.*Manage/ }).getAttribute("href")).toBe("/app/connections?from=account");
  });

  it("saves only the trimmed display name and leaves the email intact", async () => {
    render(<AccountSettingsPage />);
    const input = screen.getByRole("textbox", { name: "Display name" }) as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "   " } });
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "  Ada Lovelace  " } });
    fireEvent.click(save);
    expect(await screen.findByText("Name saved.")).toBeTruthy();
    expect(updateUser).toHaveBeenCalledExactlyOnceWith({ name: "Ada Lovelace" });
    expect(input.value).toBe("Ada Lovelace");
    expect(save.disabled).toBe(true);
    expect(screen.getByText("ada@example.com")).toBeTruthy();
  });

  it("keeps the unsaved name on an error and allows retry", async () => {
    updateUser.mockRejectedValueOnce(new TypeError("Network error"));
    render(<AccountSettingsPage />);
    const input = screen.getByRole("textbox", { name: "Display name" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Ada Lovelace" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't reach the server. Try again.");
    expect(input.value).toBe("Ada Lovelace");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Name saved.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("returns solo-mode users to chat and signed-out users to sign in", async () => {
    session.data = null;
    authConfig.config.authDisabled = true;
    const page = render(<AccountSettingsPage />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/app"));
    expect(screen.queryByRole("textbox")).toBeNull();

    authConfig.config.authDisabled = false;
    page.rerender(<AccountSettingsPage />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/login"));
  });
});

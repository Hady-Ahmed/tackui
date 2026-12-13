"use client";

/**
 * The Connections page — third-party accounts an agent uses on the user's
 * behalf. Etsy is the first provider: every seller registers their own
 * Seller App (BYO), and the OAuth grant is personal. Nothing on this page
 * ever renders a stored secret.
 */

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { BackToChat } from "@/components/back-to-chat";
import { ConfirmDialog } from "@/components/confirm-dialog";

interface PublicConnection {
  provider: string;
  appConfigured: boolean;
  appName: string | null;
  status: "disconnected" | "connected" | "needs_reauth" | "error";
  connected: boolean;
  shopId: string | null;
  shopName: string | null;
  scopes: string[];
  requiredScopes: string[];
  accessExpiresAt: string | null;
  lastError: string | null;
}

interface ConnectionResponse {
  provider: string;
  label: string;
  /** Server-built callback URI (BETTER_AUTH_URL origin), not window.origin. */
  callbackUrl?: string;
  connection: PublicConnection;
  error?: string;
}

const STATUS_COPY: Record<PublicConnection["status"], string> = {
  disconnected: "Not connected",
  connected: "Connected",
  needs_reauth: "Needs reconnect",
  error: "Connection error",
};

function statusTone(status: PublicConnection["status"]): string {
  if (status === "connected") {
    return "bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300";
  }
  if (status === "needs_reauth" || status === "error") {
    return "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300";
  }
  return "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300";
}

function callbackUrlFor(provider: string, serverUrl?: string): string {
  if (serverUrl) return serverUrl;
  if (typeof window === "undefined") {
    return `/api/connections/${provider}/callback`;
  }
  return `${window.location.origin}/api/connections/${provider}/callback`;
}

function safeReason(value: string | null): string | null {
  if (!value) return null;
  switch (value) {
    case "app_credentials":
      return "Save your Seller App keystring and shared secret, then connect again.";
    case "denied":
      return "The Etsy authorization was cancelled.";
    case "oauth":
    case "transport":
      return "Etsy didn't complete the connection — try again.";
    default:
      return "The connection didn't complete — try again.";
  }
}

function initialResult(): { notice: string | null; error: string | null } {
  if (typeof window === "undefined") return { notice: null, error: null };
  const params = new URLSearchParams(window.location.search);
  const result = params.get("connection");
  if (result === "connected") {
    return {
      notice: "Etsy connected. Your agents can use the shop now.",
      error: null,
    };
  }
  if (result === "error") {
    return { notice: null, error: safeReason(params.get("reason")) };
  }
  return { notice: null, error: null };
}

export function ConnectionsPage() {
  const [data, setData] = useState<ConnectionResponse | null>(null);
  const [loading, setLoading] = useState(true);
  // Parse the callback query AFTER mount: a lazy initializer reads
  // window.location on the server too, so the server and client would
  // render different notices (a hydration mismatch).
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [keystring, setKeystring] = useState("");
  const [sharedSecret, setSharedSecret] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | "disconnect" | null>(null);
  const [confirmingSave, setConfirmingSave] = useState(false);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/connections/etsy", { cache: "no-store" });
      const body = (await res.json().catch(() => ({}))) as ConnectionResponse;
      if (!res.ok) {
        setError(body.error ?? `Couldn't load the connection (${res.status}).`);
        return;
      }
      setData(body);
      setError(null);
    } catch {
      setError("Couldn't reach the server — try again shortly.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Parse after mount (no window access during render = no hydration
    // mismatch); apply the callback result after the status fetch settles so
    // the state writes are asynchronous.
    const initial = initialResult();
    const wrapper = async () => {
      await load();
      if (initial.error) setError(initial.error);
      if (initial.notice) setNotice(initial.notice);
    };
    void wrapper();
    // The OAuth callback lands back here with a status query. The route
    // already consumed the state row and stored the grant; the lazy state
    // initializers above turned the query into a notice/error. Strip it so
    // a reload doesn't replay stale copy.
    if (
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).has("connection")
    ) {
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${window.location.hash}`,
      );
    }
  }, [load]);

  const saveApp = useCallback(async () => {
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/connections/etsy/app", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keystring, sharedSecret }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        connection?: PublicConnection;
        error?: string;
      };
      if (!res.ok) {
        setError(body.error ?? `Couldn't save the app credentials (${res.status}).`);
        return;
      }
      setKeystring("");
      setSharedSecret("");
      setNotice(
        "Seller App saved. Connect your shop to finish — the app's keys are never shown again.",
      );
      await load();
    } catch {
      setError("Couldn't reach the server — try again shortly.");
    } finally {
      setBusy(null);
      setConfirmingSave(false);
    }
  }, [keystring, sharedSecret, load]);

  function onSubmitApp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!keystring.trim() || !sharedSecret.trim()) return;
    if (data?.connection.appConfigured) {
      // Replacing the app drops the old grant (its refresh token belongs to
      // the old app); ask before the destructive write.
      setConfirmingSave(true);
      return;
    }
    void saveApp();
  }

  async function testConnection() {
    setBusy("test");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/connections/etsy/test", { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as {
        shop?: { name: string | null };
        connection?: PublicConnection;
        error?: string;
      };
      if (!res.ok) {
        setError(body.error ?? `Couldn't verify the connection (${res.status}).`);
        return;
      }
      setNotice(
        body.shop?.name
          ? `Shop verified: ${body.shop.name}.`
          : "Shop verified.",
      );
      await load();
    } catch {
      setError("Couldn't reach the server — try again shortly.");
    } finally {
      setBusy(null);
    }
  }

  async function disconnect() {
    setBusy("disconnect");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/connections/etsy", { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? `Couldn't remove the connection (${res.status}).`);
        return;
      }
      setNotice("Etsy connection removed.");
      await load();
    } catch {
      setError("Couldn't reach the server — try again shortly.");
    } finally {
      setBusy(null);
      setConfirmingDisconnect(false);
    }
  }

  async function copyCallback() {
    try {
      await navigator.clipboard.writeText(
        callbackUrlFor("etsy", data?.callbackUrl),
      );
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const connection = data?.connection;
  const status = connection?.status ?? "disconnected";

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-2xl px-4 py-6 md:px-6 md:py-10 text-zinc-900 dark:text-zinc-100">
        <header className="mb-8 flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50">
              Connections
            </h1>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
              Accounts your agents use for you. Each account is yours alone —
              credentials are encrypted and never shown again.
            </p>
          </div>
          <BackToChat />
        </header>

        {error && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="mb-4 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-300"
          >
            {notice}
          </div>
        )}

        {loading ? (
          <p className="text-sm text-zinc-500">Loading…</p>
        ) : (
          <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold">Etsy</h2>
                <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                  Create draft listings for your own shop. You register your own
                  Etsy Seller App — this app never uses a platform-wide shop
                  connection.
                </p>
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${statusTone(status)}`}
              >
                {STATUS_COPY[status]}
              </span>
            </div>

            {connection?.status === "needs_reauth" && (
              <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                Etsy rejected the saved grant. Connect the shop again below.
              </p>
            )}
            {connection?.lastError && connection.status !== "connected" && (
              <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                {connection.lastError}
              </p>
            )}

            <div className="mt-4 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
              <h3 className="text-sm font-medium">1. Seller App</h3>
              <ol className="mt-1 list-inside list-decimal space-y-1 text-xs text-zinc-500 dark:text-zinc-400">
                <li>
                  Create an app in the{" "}
                  <a
                    href="https://www.etsy.com/developers/your-apps"
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-blue-600 hover:underline dark:text-blue-400"
                  >
                    Etsy Developer Portal
                  </a>
                  .
                </li>
                <li>
                  Register this exact callback URL (it must be https):
                  <span className="mt-1 flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded bg-zinc-100 px-2 py-1 font-mono text-[11px] text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
                      {callbackUrlFor("etsy", data?.callbackUrl)}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copyCallback()}
                      className="shrink-0 rounded-md border border-zinc-300 px-2 py-1 text-[11px] font-medium transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
                    >
                      {copied ? "Copied" : "Copy"}
                    </button>
                  </span>
                </li>
              </ol>

              <form onSubmit={onSubmitApp} className="mt-3 space-y-2">
                <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  Keystring
                  <input
                    type="text"
                    autoComplete="off"
                    value={keystring}
                    onChange={(event) => setKeystring(event.target.value)}
                    placeholder={
                      connection?.appConfigured
                        ? "Saved — enter a new keystring to replace"
                        : "Your Seller App keystring"
                    }
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </label>
                <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  Shared secret
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={sharedSecret}
                    onChange={(event) => setSharedSecret(event.target.value)}
                    placeholder={
                      connection?.appConfigured
                        ? "Saved — enter a new secret to replace"
                        : "Your Seller App shared secret"
                    }
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={
                      busy !== null || !keystring.trim() || !sharedSecret.trim()
                    }
                    className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    {busy === "save" ? "Saving…" : "Save app"}
                  </button>
                  {connection?.appConfigured && (
                    <span className="text-[11px] text-green-700 dark:text-green-400">
                      App saved
                    </span>
                  )}
                </div>
              </form>
            </div>

            <div className="mt-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
              <h3 className="text-sm font-medium">2. Connect your shop</h3>
              {connection?.connected ? (
                <div className="mt-1 space-y-2 text-xs text-zinc-500 dark:text-zinc-400">
                  <p>
                    {connection.shopName ?? "Your Etsy shop"}
                    {connection.shopId ? ` (${connection.shopId})` : ""}
                  </p>
                  <p>
                    Scopes: {connection.scopes.join(", ") || "none reported"}
                  </p>
                  {connection.accessExpiresAt && (
                    <p>
                      Access token expires{" "}
                      {new Date(connection.accessExpiresAt).toLocaleString()}.
                      It refreshes automatically.
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void testConnection()}
                      disabled={busy !== null}
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-medium disabled:opacity-50 dark:border-zinc-700"
                    >
                      {busy === "test" ? "Checking…" : "Check again"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingDisconnect(true)}
                      disabled={busy !== null}
                      className="rounded-lg border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 disabled:opacity-50 dark:border-red-800 dark:text-red-300"
                    >
                      Disconnect
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-1 space-y-2 text-xs text-zinc-500 dark:text-zinc-400">
                  <p>
                    Connect your Etsy shop to let agents create drafts for it.
                    Approve the draft/read permissions when Etsy asks.
                  </p>
                  {connection?.appConfigured ? (
                    <a
                      href={`/api/connections/etsy/authorize?return_to=${encodeURIComponent(
                        "/app/connections",
                      )}`}
                      className="inline-block rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      Connect Etsy shop
                    </a>
                  ) : (
                    <p className="text-[11px]">
                      Save your Seller App credentials first.
                    </p>
                  )}
                </div>
              )}
            </div>
          </section>
        )}
      </div>

      {confirmingSave && (
        <ConfirmDialog
          label="Replace the Etsy Seller App"
          message="Saving new app credentials disconnects the current Etsy shop, because the OAuth grant belongs to the old app. The shop's drafts are not affected. Replace the app?"
          confirmLabel="Replace app"
          confirmingLabel="Saving…"
          busy={busy === "save"}
          onConfirm={() => void saveApp()}
          onCancel={() => setConfirmingSave(false)}
        />
      )}
      {confirmingDisconnect && (
        <ConfirmDialog
          label="Disconnect Etsy"
          message="Disconnect this Etsy shop? The saved Seller App and OAuth grant are deleted; drafts already on Etsy are untouched. Agents that use Etsy will stop until you connect again."
          confirmLabel="Disconnect"
          confirmingLabel="Disconnecting…"
          busy={busy === "disconnect"}
          onConfirm={() => void disconnect()}
          onCancel={() => setConfirmingDisconnect(false)}
        />
      )}
    </div>
  );
}

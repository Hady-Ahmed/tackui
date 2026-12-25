"use client";

/**
 * The Connections page — third-party accounts an agent uses on the user's
 * behalf. Every card is rendered from server-provided provider metadata
 * (label, setup steps, form fields, copy), so adding a provider never
 * requires a page change. Nothing here ever renders a stored secret.
 */

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { BackToChat } from "@/components/back-to-chat";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useFocusFragment } from "@/components/use-focus-fragment";
import { chatSetupHref, setupChatReturn } from "@/lib/agents/chat-setup";
import type {
  ConnectionStatus,
  PublicConnection,
  PublicConnectionProvider,
} from "@/lib/integrations/providers/types";

type ProviderCard = PublicConnectionProvider;

interface ConnectionsResponse {
  providers?: ProviderCard[];
  error?: string;
}

type BusyAction = "save" | "test" | "disconnect";

interface BusyState {
  provider: string;
  action: BusyAction;
}

interface ConfirmState {
  provider: string;
  action: "save" | "disconnect";
}

interface CallbackResult {
  result: "connected" | "error";
  provider: string | null;
  reason: string | null;
}

const STATUS_COPY: Record<ConnectionStatus, string> = {
  disconnected: "Not connected",
  connected: "Connected",
  needs_reauth: "Needs reconnect",
  error: "Connection error",
};

function statusTone(status: ConnectionStatus): string {
  if (status === "connected") {
    return "bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300";
  }
  if (status === "needs_reauth" || status === "error") {
    return "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300";
  }
  return "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300";
}

/** The server builds the URL from BETTER_AUTH_URL; window.origin is only a
 *  fallback if an older server response omits it. */
function callbackUrlFor(card: ProviderCard): string {
  if (card.callbackUrl) return card.callbackUrl;
  if (typeof window === "undefined") {
    return `/api/connections/${card.provider}/callback`;
  }
  return `${window.location.origin}/api/connections/${card.provider}/callback`;
}

function readCallbackResult(): CallbackResult | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const result = params.get("connection");
  if (result !== "connected" && result !== "error") return null;
  return {
    result,
    provider: params.get("provider"),
    reason: params.get("reason"),
  };
}

function cardForResult(
  cards: ProviderCard[],
  result: CallbackResult,
): ProviderCard | null {
  if (result.provider) {
    return cards.find((card) => card.provider === result.provider) ?? null;
  }
  return cards.length === 1 ? cards[0] : null;
}

function connectedNotice(card: ProviderCard | null): string {
  if (!card) return "The account is connected. Your agents can use it now.";
  return `${card.label} connected. Your agents can use the ${card.accountNoun} now.`;
}

function failureReason(card: ProviderCard | null, reason: string | null): string {
  if (!card) return "The connection didn't complete — try again.";
  switch (reason) {
    case "app_credentials":
      return `Save your ${card.label} ${card.appLabel} ${card.appFieldsSummary}, then connect again.`;
    case "denied":
      return `The ${card.label} authorization was cancelled.`;
    case "oauth":
    case "transport":
      return `${card.label} didn't complete the connection — try again.`;
    default:
      return "The connection didn't complete — try again.";
  }
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function ConnectionsPage() {
  const [providers, setProviders] = useState<ProviderCard[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [returnTo, setReturnTo] = useState<string>();
  useFocusFragment(!loading);
  // Parse the callback query AFTER mount: a lazy initializer reads
  // window.location on the server too, so the server and client would
  // render different notices (a hydration mismatch).
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [forms, setForms] = useState<
    Record<string, Record<string, string>>
  >({});
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [confirming, setConfirming] = useState<ConfirmState | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async (): Promise<ProviderCard[] | null> => {
    try {
      const res = await fetch("/api/connections", { cache: "no-store" });
      const body = (await res.json().catch(() => ({}))) as ConnectionsResponse;
      if (!res.ok) {
        setError(body.error ?? `Couldn't load the connections (${res.status}).`);
        return null;
      }
      const cards = body.providers ?? [];
      setProviders(cards);
      setError(null);
      return cards;
    } catch {
      setError("Couldn't reach the server — try again shortly.");
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Parse after mount (no window access during render = no hydration
    // mismatch); apply the callback result after the status fetch settles so
    // the state writes are asynchronous.
    const initial = readCallbackResult();
    const wrapper = async () => {
      const cards = await load();
      setReturnTo(setupChatReturn(window.location.search));
      if (!initial || !cards) return;
      const card = cardForResult(cards, initial);
      if (initial.result === "connected") {
        setNotice(connectedNotice(card));
      } else {
        setError(failureReason(card, initial.reason));
      }
    };
    void wrapper();
    // The OAuth callback lands back here with a status query. The route
    // already consumed the state row and stored the grant. Strip the query
    // so a reload doesn't replay stale copy.
    if (initial) {
      const url = new URL(window.location.href);
      url.searchParams.delete("connection");
      url.searchParams.delete("reason");
      url.searchParams.delete("provider");
      window.history.replaceState(
        null,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );
    }
  }, [load]);

  function formValues(provider: string): Record<string, string> {
    return forms[provider] ?? {};
  }

  function setField(provider: string, key: string, value: string) {
    setForms((previous) => ({
      ...previous,
      [provider]: { ...(previous[provider] ?? {}), [key]: value },
    }));
  }

  function clearForm(provider: string) {
    setForms((previous) => ({ ...previous, [provider]: {} }));
  }

  function isMissing(card: ProviderCard): boolean {
    // The contract requires at least one app field, but a malformed or
    // future provider payload must not enable a PUT of `{}`.
    if (card.ui.fields.length === 0) return true;
    const values = formValues(card.provider);
    return card.ui.fields.some((field) => !(values[field.key] ?? "").trim());
  }

  async function saveApp(card: ProviderCard) {
    setBusy({ provider: card.provider, action: "save" });
    setError(null);
    setNotice(null);
    try {
      const values = formValues(card.provider);
      const body = Object.fromEntries(
        card.ui.fields.map((field) => [field.key, values[field.key] ?? ""]),
      );
      const res = await fetch(
        `/api/connections/${encodeURIComponent(card.provider)}/app`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as {
        connection?: PublicConnection;
        error?: string;
      };
      if (!res.ok) {
        setError(
          payload.error ??
            `Couldn't save the app credentials (${res.status}).`,
        );
        return;
      }
      clearForm(card.provider);
      setNotice(
        `${card.label} ${card.appLabel} saved. Connect your ${card.accountNoun} to finish — the app's keys are never shown again.`,
      );
      await load();
    } catch {
      setError("Couldn't reach the server — try again shortly.");
    } finally {
      setBusy(null);
      setConfirming(null);
    }
  }

  function onSubmitApp(event: FormEvent<HTMLFormElement>, card: ProviderCard) {
    event.preventDefault();
    if (isMissing(card)) return;
    if (card.connection.appConfigured) {
      // Replacing the app drops the old grant (its refresh token belongs to
      // the old app); ask before the destructive write.
      setConfirming({ provider: card.provider, action: "save" });
      return;
    }
    void saveApp(card);
  }

  async function testConnection(card: ProviderCard) {
    setBusy({ provider: card.provider, action: "test" });
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/connections/${encodeURIComponent(card.provider)}/test`,
        { method: "POST" },
      );
      const body = (await res.json().catch(() => ({}))) as {
        account?: { name: string | null };
        connection?: PublicConnection;
        error?: string;
      };
      if (!res.ok) {
        setError(body.error ?? `Couldn't verify the connection (${res.status}).`);
        return;
      }
      const noun = capitalize(card.accountNoun);
      setNotice(
        body.account?.name
          ? `${noun} verified: ${body.account.name}.`
          : `${noun} verified.`,
      );
      await load();
    } catch {
      setError("Couldn't reach the server — try again shortly.");
    } finally {
      setBusy(null);
    }
  }

  async function disconnect(card: ProviderCard) {
    setBusy({ provider: card.provider, action: "disconnect" });
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/connections/${encodeURIComponent(card.provider)}`,
        { method: "DELETE" },
      );
      if (!res.ok && res.status !== 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? `Couldn't remove the connection (${res.status}).`);
        return;
      }
      setNotice(`${card.label} connection removed.`);
      await load();
    } catch {
      setError("Couldn't reach the server — try again shortly.");
    } finally {
      setBusy(null);
      setConfirming(null);
    }
  }

  async function copyCallback(card: ProviderCard) {
    try {
      await navigator.clipboard.writeText(callbackUrlFor(card));
      setCopied(card.provider);
    } catch {
      setCopied(null);
    }
  }

  const confirmingCard = confirming
    ? providers?.find((card) => card.provider === confirming.provider) ?? null
    : null;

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
          <BackToChat href={returnTo} label={returnTo ? "Back to conversation" : undefined} />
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
        ) : providers && providers.length > 0 ? (
          <div className="space-y-4">
            {providers.map((card) => {
              const connection = card.connection;
              const status = connection.status;
              const values = formValues(card.provider);
              const cardBusy =
                busy?.provider === card.provider ? busy.action : null;
              const anyBusy = busy !== null;
              const afterConsent = returnTo
                ? chatSetupHref({ page: "/app/connections", provider: card.provider }, returnTo)
                : "/app/connections";
              return (
                <section
                  key={card.provider}
                  id={`connection-${card.provider}`}
                  tabIndex={-1}
                  className="scroll-mt-6 rounded-xl border border-zinc-200 bg-white p-4 target:outline-2 target:outline-blue-500 dark:border-zinc-800 dark:bg-zinc-950"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h2 className="text-base font-semibold">{card.label}</h2>
                      <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                        {card.ui.description}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${statusTone(status)}`}
                    >
                      {STATUS_COPY[status]}
                    </span>
                  </div>

                  {status === "needs_reauth" && (
                    <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                      {card.label} rejected the saved grant. Connect the{" "}
                      {card.accountNoun} again below.
                    </p>
                  )}
                  {connection.lastError && status !== "connected" && (
                    <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                      {connection.lastError}
                    </p>
                  )}

                  <div className="mt-4 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                    <h3 className="text-sm font-medium">1. {card.appLabel}</h3>
                    <ol className="mt-1 list-inside list-decimal space-y-1 text-xs text-zinc-500 dark:text-zinc-400">
                      {card.ui.instructions.map((instruction, index) => (
                        <li key={`${card.provider}-step-${index}`}>
                          {instruction.before}
                          {instruction.link && (
                            <>
                              {" "}
                              <a
                                href={instruction.link.href}
                                target="_blank"
                                rel="noreferrer"
                                className="font-medium text-blue-600 hover:underline dark:text-blue-400"
                              >
                                {instruction.link.label}
                              </a>
                            </>
                          )}
                          {instruction.after}
                          {instruction.showCallback && (
                            <span className="mt-1 flex items-center gap-2">
                              <code className="min-w-0 flex-1 truncate rounded bg-zinc-100 px-2 py-1 font-mono text-[11px] text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
                                {callbackUrlFor(card)}
                              </code>
                              <button
                                type="button"
                                onClick={() => void copyCallback(card)}
                                className="shrink-0 rounded-md border border-zinc-300 px-2 py-1 text-[11px] font-medium transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
                              >
                                {copied === card.provider ? "Copied" : "Copy"}
                              </button>
                            </span>
                          )}
                        </li>
                      ))}
                    </ol>

                    <form
                      onSubmit={(event) => onSubmitApp(event, card)}
                      className="mt-3 space-y-2"
                    >
                      {card.ui.fields.map((field) => (
                        <label
                          key={field.key}
                          className="block text-xs font-medium text-zinc-700 dark:text-zinc-300"
                        >
                          {field.label}
                          <input
                            type={field.kind === "secret" ? "password" : "text"}
                            autoComplete={
                              field.kind === "secret" ? "new-password" : "off"
                            }
                            value={values[field.key] ?? ""}
                            onChange={(event) =>
                              setField(
                                card.provider,
                                field.key,
                                event.target.value,
                              )
                            }
                            placeholder={
                              connection.appConfigured
                                ? field.replacePlaceholder
                                : field.placeholder
                            }
                            className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                          />
                        </label>
                      ))}
                      <div className="flex items-center gap-2">
                        <button
                          type="submit"
                          disabled={anyBusy || isMissing(card)}
                          className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
                        >
                          {cardBusy === "save" ? "Saving…" : "Save app"}
                        </button>
                        {connection.appConfigured && (
                          <span className="text-[11px] text-green-700 dark:text-green-400">
                            App saved
                            {connection.appName
                              ? ` (${connection.appName})`
                              : ""}
                          </span>
                        )}
                      </div>
                    </form>
                  </div>

                  <div className="mt-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                    <h3 className="text-sm font-medium">
                      2. Connect your {card.accountNoun}
                    </h3>
                    {connection.connected ? (
                      <div className="mt-1 space-y-2 text-xs text-zinc-500 dark:text-zinc-400">
                        <p>
                          {connection.accountName ??
                            card.ui.accountFallbackName}
                          {connection.accountId
                            ? ` (${connection.accountId})`
                            : ""}
                        </p>
                        <p>
                          Scopes:{" "}
                          {connection.scopes.join(", ") || "none reported"}
                        </p>
                        {connection.accessExpiresAt && (
                          <p>
                            Access token expires{" "}
                            {new Date(
                              connection.accessExpiresAt,
                            ).toLocaleString()}
                            . It refreshes automatically.
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => void testConnection(card)}
                            disabled={anyBusy}
                            className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-medium disabled:opacity-50 dark:border-zinc-700"
                          >
                            {cardBusy === "test" ? "Checking…" : "Check again"}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setConfirming({
                                provider: card.provider,
                                action: "disconnect",
                              })
                            }
                            disabled={anyBusy}
                            className="rounded-lg border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 disabled:opacity-50 dark:border-red-800 dark:text-red-300"
                          >
                            Disconnect
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-1 space-y-2 text-xs text-zinc-500 dark:text-zinc-400">
                        <p>{card.ui.connectCopy}</p>
                        {connection.appConfigured ? (
                          <a
                            href={`${card.authorizePath}?return_to=${encodeURIComponent(afterConsent)}`}
                            className="inline-block rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
                          >
                            {card.ui.connectLabel}
                          </a>
                        ) : (
                          <p className="text-[11px]">
                            {card.ui.appRequiredHint}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            No connection providers are configured.
          </p>
        )}
      </div>

      {confirming && confirmingCard && confirming.action === "save" && (
        <ConfirmDialog
          label={confirmingCard.ui.replaceTitle}
          message={confirmingCard.ui.replaceMessage}
          confirmLabel="Replace app"
          confirmingLabel="Saving…"
          busy={busy?.action === "save"}
          onConfirm={() => void saveApp(confirmingCard)}
          onCancel={() => setConfirming(null)}
        />
      )}
      {confirming && confirmingCard && confirming.action === "disconnect" && (
        <ConfirmDialog
          label={confirmingCard.ui.disconnectTitle}
          message={confirmingCard.ui.disconnectMessage}
          confirmLabel="Disconnect"
          confirmingLabel="Disconnecting…"
          busy={busy?.action === "disconnect"}
          onConfirm={() => void disconnect(confirmingCard)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </div>
  );
}

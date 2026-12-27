"use client";

/**
 * The Connections page — third-party accounts an agent uses on the user's
 * behalf. Every card is rendered from server-provided provider metadata
 * (label, setup steps, form fields, copy), so adding a provider never
 * requires a page change. Nothing here ever renders a stored secret.
 */

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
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

function hasAppFields(card: ProviderCard, values: Record<string, string>): boolean {
  return card.ui.fields.length > 0 && card.ui.fields.every((field) => values[field.key]?.trim());
}

function CallbackHttpsHint({ card }: { card: ProviderCard }) {
  if (!card.ui.callbackRequiresHttps || callbackUrlFor(card).startsWith("https://")) return null;
  return (
    <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
      {card.label} requires an HTTPS callback. This address uses HTTP. Ask your administrator to configure the app’s public HTTPS URL, then register the updated callback in your {card.appLabel}. If you self-host, set <code>BETTER_AUTH_URL</code> to that HTTPS origin.
    </p>
  );
}

function ConnectionAppForm({ card, values, busy, saving, copied, onFieldChange, onSubmit, onCopy }: {
  card: ProviderCard;
  values: Record<string, string>;
  busy: boolean;
  saving: boolean;
  copied: boolean;
  onFieldChange: (key: string, value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCopy: () => void;
}) {
  const configured = card.connection.appConfigured;
  const callback = callbackUrlFor(card);

  return (
    <div className="space-y-4">
      <div className="space-y-2 text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
        {card.ui.instructions.map((instruction, index) => (
          <div key={index} className="space-y-2">
            <p>
              {instruction.before}
              {instruction.link && (
                <>{" "}<a href={instruction.link.href} target="_blank" rel="noreferrer"
                  className="font-medium text-blue-700 underline underline-offset-2 dark:text-blue-400">
                  {instruction.link.label}
                </a></>
              )}
              {instruction.after}
            </p>
            {instruction.showCallback && (
              <>
                <div className="flex items-start gap-2">
                  <code className="min-w-0 flex-1 rounded-lg bg-zinc-100 px-2.5 py-2 text-xs wrap-anywhere text-zinc-800 dark:bg-zinc-900 dark:text-zinc-200">
                    {callback}
                  </code>
                  <button type="button" onClick={onCopy} aria-label={copied ? "Callback URL copied" : "Copy callback URL"}
                    className="shrink-0 rounded-lg border border-zinc-300 px-2.5 py-2 text-xs font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900">
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>
                {(!configured || card.connection.connected) && <CallbackHttpsHint card={card} />}
              </>
            )}
          </div>
        ))}
      </div>
      <form onSubmit={onSubmit} className="space-y-3">
        {card.ui.fields.map((field) => (
          <label key={field.key} className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            {field.label}
            <input
              type={field.kind === "secret" ? "password" : "text"}
              autoComplete={field.kind === "secret" ? "new-password" : "off"}
              value={values[field.key] ?? ""}
              onChange={(event) => onFieldChange(field.key, event.target.value)}
              placeholder={configured ? field.replacePlaceholder : field.placeholder}
              className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
          </label>
        ))}
        <button type="submit" disabled={busy || !hasAppFields(card, values)}
          className="rounded-lg bg-zinc-900 px-3 py-2 text-xs font-medium text-white disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900">
          {saving ? "Saving…" : configured ? "Replace app" : "Save app"}
        </button>
      </form>
    </div>
  );
}

export function ConnectionsPage({ fromAccount = false }: { fromAccount?: boolean }) {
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
  const focusConnect = useRef<string | null>(null);

  const load = useCallback(async (): Promise<ProviderCard[] | null> => {
    try {
      const res = await fetch("/api/connections", { cache: "no-store" });
      const body = (await res.json().catch(() => null)) as ConnectionsResponse | null;
      if (!res.ok) {
        setError(body?.error ?? "Couldn’t load your connections. Try again.");
        return null;
      }
      if (!Array.isArray(body?.providers)) {
        setError("Couldn’t load your connections. Try again.");
        return null;
      }
      const cards = body.providers;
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
      if (!initial) return;
      const card = cardForResult(cards ?? [], initial);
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
        `${card.label} ${card.appLabel} saved. Connect your ${card.accountNoun} to finish.`,
      );
      focusConnect.current = card.provider;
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
    const values = formValues(card.provider);
    if (busy || !hasAppFields(card, values)) return;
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
        if (res.status === 409) await load();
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
          {fromAccount ? (
            <BackToChat href="/app/account" label="Back to settings" showLabelOnMobile />
          ) : (
            <BackToChat href={returnTo} label={returnTo ? "Back to conversation" : undefined} />
          )}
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
              let afterConsent = "/app/connections";
              if (fromAccount) {
                afterConsent = `/app/connections?from=account#connection-${card.provider}`;
              } else if (returnTo) {
                afterConsent = chatSetupHref({ page: "/app/connections", provider: card.provider }, returnTo);
              }
              const appSaved = connection.appConfigured;
              const showAccount = connection.connected || Boolean(connection.accountName);
              const appForm = (
                <ConnectionAppForm
                  card={card}
                  values={values}
                  busy={anyBusy}
                  saving={cardBusy === "save"}
                  copied={copied === card.provider}
                  onFieldChange={(key, value) => setField(card.provider, key, value)}
                  onSubmit={(event) => onSubmitApp(event, card)}
                  onCopy={() => void copyCallback(card)}
                />
              );
              return (
                <section
                  key={card.provider}
                  id={`connection-${card.provider}`}
                  tabIndex={-1}
                  className="scroll-mt-6 space-y-4 rounded-xl border border-zinc-200 bg-white p-4 target:outline-2 target:outline-blue-500 sm:p-5 dark:border-zinc-800 dark:bg-zinc-950"
                >
                  <header className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      {showAccount && (
                        <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">{card.label}</p>
                      )}
                      <h2 className="text-lg font-semibold wrap-anywhere">
                        {showAccount ? connection.accountName ?? card.ui.accountFallbackName : card.label}
                      </h2>
                      {!showAccount && (
                        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{card.ui.description}</p>
                      )}
                    </div>
                    <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${statusTone(status)}`}>
                      {STATUS_COPY[status]}
                    </span>
                  </header>

                  {status === "needs_reauth" && (
                    <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
                      Reconnect your {card.accountNoun} to give your agents access again.
                    </p>
                  )}
                  {connection.lastError && status !== "connected" && (
                    <p className="text-sm text-zinc-600 dark:text-zinc-400">{connection.lastError}</p>
                  )}

                  {connection.connected ? (
                    <button type="button" onClick={() => void testConnection(card)} disabled={anyBusy}
                      className="rounded-lg border border-zinc-300 px-3 py-2 text-xs font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-900">
                      {cardBusy === "test" ? "Checking…" : "Check connection"}
                    </button>
                  ) : (
                    <ol className="space-y-3">
                      <li className="space-y-3 rounded-xl border border-zinc-200 p-3.5 dark:border-zinc-800">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <h3 className="text-sm font-semibold">1. Register and save your {card.appLabel}</h3>
                          {appSaved && (
                            <span className="text-xs font-medium text-green-700 dark:text-green-400">App saved</span>
                          )}
                        </div>
                        {!appSaved && appForm}
                      </li>
                      <li className={`space-y-2 rounded-xl border p-3.5 ${appSaved
                        ? "border-blue-200 bg-blue-50/50 dark:border-blue-900 dark:bg-blue-950/20"
                        : "border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900/50"}`}>
                        <h3 className="text-sm font-semibold">2. Authorize your {card.accountNoun}</h3>
                        <p className="text-sm text-zinc-600 dark:text-zinc-400">
                          {card.ui.connectCopy}
                        </p>
                        {appSaved && <CallbackHttpsHint card={card} />}
                        {appSaved ? (
                          <a href={`${card.authorizePath}?return_to=${encodeURIComponent(afterConsent)}`}
                            ref={(link) => {
                              if (link && focusConnect.current === card.provider) {
                                focusConnect.current = null;
                                link.focus();
                              }
                            }}
                            className="inline-flex items-center rounded-lg bg-zinc-900 px-3 py-2 text-xs font-medium text-white dark:bg-zinc-100 dark:text-zinc-900">
                            {status === "needs_reauth" ? `Reconnect ${card.label} ${card.accountNoun}` : card.ui.connectLabel}
                          </a>
                        ) : <p className="text-xs text-zinc-500 dark:text-zinc-400">{card.ui.appRequiredHint}</p>}
                      </li>
                    </ol>
                  )}

                  {appSaved && (
                    <details className="rounded-xl border border-zinc-200 dark:border-zinc-800">
                      <summary className="cursor-pointer px-3.5 py-2.5 text-sm font-medium">
                        Manage
                      </summary>
                      <div className="space-y-4 border-t border-zinc-100 p-3.5 dark:border-zinc-800">
                        <div className="space-y-3">
                          <h3 className="text-sm font-semibold">{card.appLabel} credentials</h3>
                          {connection.appName && <p className="text-sm text-zinc-600 dark:text-zinc-400">{connection.appName}</p>}
                          {appForm}
                        </div>
                        {(connection.accountId || connection.accessExpiresAt || connection.scopes.length > 0) && (
                          <div className="space-y-2 border-t border-zinc-100 pt-3 dark:border-zinc-800">
                            <h3 className="text-sm font-semibold">OAuth details</h3>
                            <dl className="space-y-1.5 text-xs text-zinc-600 dark:text-zinc-400">
                              {connection.accountId && (
                                <div><dt className="inline font-medium">{capitalize(card.accountNoun)} ID</dt>{" "}
                                  <dd className="inline wrap-anywhere">{connection.accountId}</dd></div>
                              )}
                              <div><dt className="inline font-medium">Scopes</dt>{" "}
                                <dd className="inline wrap-anywhere">{connection.scopes.join(", ") || "None reported"}</dd></div>
                              {connection.accessExpiresAt && (
                                <div><dt className="inline font-medium">Access token expires</dt>{" "}
                                  <dd className="inline">{new Date(connection.accessExpiresAt).toLocaleString()}. It refreshes automatically.</dd></div>
                              )}
                            </dl>
                          </div>
                        )}
                        <button type="button" onClick={() => setConfirming({ provider: card.provider, action: "disconnect" })}
                          disabled={anyBusy}
                          className="rounded-lg border border-red-300 px-3 py-2 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-950">
                          Disconnect
                        </button>
                      </div>
                    </details>
                  )}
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

"use client";

import { useEffect, useState, type FormEvent } from "react";
import type {
  PublicMission,
  PublicMissionBlocker,
} from "@/lib/missions/public";
import {
  normalizeMissionBlocker,
  type MissionBlockerQuestion,
  type ToolBlockerOutcome,
  type ToolBlockerResolutionKind,
} from "@/lib/missions/blockers";

const KIND_LABELS: Record<PublicMissionBlocker["kind"], string> = {
  input: "Input needed",
  secret: "Credential needed",
  connection: "Connection needed",
  tool: "Tool needed",
  approval: "Approval needed",
};

const ACTION_LABELS: Record<ToolBlockerResolutionKind, string> = {
  add_to_agent: "Attach it to the agent",
  enable_toolkit: "Enable it on the platform",
  add_connector: "Add the connector",
  build_integration: "Build the integration",
};

const CONNECTION_STAGE_LABELS: Record<string, string> = {
  app_credentials: "App credentials needed",
  oauth: "Account not connected",
  scopes: "Missing permissions",
};

const ACTION_LINKS: Partial<
  Record<ToolBlockerResolutionKind, { href: string; label: string }>
> = {
  add_to_agent: { href: "/agents", label: "Open agents" },
  enable_toolkit: { href: "/admin/platform", label: "Open platform tools" },
  add_connector: { href: "/agents", label: "Open agents" },
};

interface ConnectionAppField {
  key: string;
  label: string;
  kind: "text" | "secret";
}

/** The provider metadata the blocker card needs, read from the same public
 *  connection payload the Connections page renders. */
interface ConnectionProviderSetup {
  label: string;
  appLabel: string;
  accountNoun: string;
  appFieldsSummary: string;
  fields: ConnectionAppField[];
  authorizePath: string;
  appRequiredHint: string;
  connectCopy: string;
}

function readConnectionAppFields(value: unknown): ConnectionAppField[] {
  if (!Array.isArray(value)) return [];
  const fields: ConnectionAppField[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (
      typeof record.key !== "string" ||
      typeof record.label !== "string" ||
      (record.kind !== "text" && record.kind !== "secret")
    ) {
      continue;
    }
    fields.push({ key: record.key, label: record.label, kind: record.kind });
  }
  return fields;
}

function readConnectionProviderSetup(
  body: unknown,
): ConnectionProviderSetup | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const ui = record.ui;
  if (!ui || typeof ui !== "object") return null;
  const uiRecord = ui as Record<string, unknown>;
  const fields = readConnectionAppFields(uiRecord.fields);
  if (
    fields.length === 0 ||
    typeof record.label !== "string" ||
    typeof record.appLabel !== "string" ||
    typeof record.accountNoun !== "string" ||
    typeof record.appFieldsSummary !== "string" ||
    typeof record.authorizePath !== "string" ||
    typeof uiRecord.appRequiredHint !== "string" ||
    typeof uiRecord.connectCopy !== "string"
  ) {
    return null;
  }
  return {
    label: record.label,
    appLabel: record.appLabel,
    accountNoun: record.accountNoun,
    appFieldsSummary: record.appFieldsSummary,
    fields,
    authorizePath: record.authorizePath,
    appRequiredHint: uiRecord.appRequiredHint,
    connectCopy: uiRecord.connectCopy,
  };
}

function providerLabel(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

class BlockerRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** A stalled request must not leave the card spinning forever. The server's
 *  worst case (resolver catalog fetch + credential keyed-lock wait) is ~30 s,
 *  so the cap sits above it rather than cutting a slow success short. */
const REQUEST_TIMEOUT_MS = 30_000;

function requestSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    : undefined;
}

function serverError(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const message = String((body as { error: unknown }).error);
    if (message) return message;
  }
  return fallback;
}

function actorLine(outcome: ToolBlockerOutcome | null): string | null {
  if (!outcome) return null;
  const role = (() => {
    switch (outcome.actor.kind) {
      case "author":
        return outcome.actor.name
          ? `${outcome.actor.name} (the agent's author)`
          : "The agent's author";
      case "org_admin":
        return outcome.actor.name
          ? `${outcome.actor.name} (org admin)`
          : "An org admin";
      case "platform_admin":
        return outcome.actor.name
          ? `The platform operator (${outcome.actor.name})`
          : "The platform admin";
      case "developer":
        return "A developer";
    }
  })();
  return `${role} can fix this.`;
}


function QuestionField({
  question,
  value,
  onChange,
}: {
  question: MissionBlockerQuestion;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
      {question.label}
      {question.type === "select" ? (
        <select
          aria-label={question.label}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
        >
          <option value="">Choose…</option>
          {question.options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : (
        <input
          aria-label={question.label}
          type="text"
          value={value}
          placeholder={question.placeholder ?? undefined}
          onChange={(event) => onChange(event.target.value)}
          className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
        />
      )}
    </label>
  );
}

/**
 * The mission's single open blocker, rendered as a typed card above the chat.
 *
 * `input` opens a form; `secret` writes credentials through the dedicated
 * write-only route and never echoes them; `tool` shows the resolver's
 * actor/resolution and a Check again action; `connection` shows the setup
 * stage and either the app form or the OAuth authorize action; `approval`
 * shows the risky action/arguments and records accept/deny through the
 * approvals route.
 */
export function MissionBlockerCard({
  missionId,
  blocker,
  onResolved,
  onRefresh,
}: {
  missionId: string;
  blocker: PublicMissionBlocker;
  onResolved: (
    mission: PublicMission,
    blocker: PublicMissionBlocker | null,
  ) => void;
  /** Re-read the mission when this card is stale (another tab resolved or
   *  paused it), so the header and Chat tab leave the dead card behind. */
  onRefresh?: () => void;
}) {
  const view = normalizeMissionBlocker(blocker);
  const [busy, setBusy] = useState<
    "resolve" | "secret" | "connection" | "approval" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [approvalNote, setApprovalNote] = useState("");
  const [connectionKeys, setConnectionKeys] = useState<
    Record<string, string>
  >({});
  const [providerSetup, setProviderSetup] =
    useState<ConnectionProviderSetup | null>(null);
  const [appSaved, setAppSaved] = useState(false);
  // A blocker payload is a snapshot. Saving app credentials clears the
  // grant, so the card must not trust a stale `hasAppCredentials: false` and
  // offer to overwrite a live app+grant. `null` = still checking the server.
  const [appConfigured, setAppConfigured] = useState<boolean | null>(
    view.hasAppCredentials === true ? true : null,
  );
  // The metadata endpoint can fail while the mission API is healthy. Keep
  // the connect step available from the blocker payload and offer a retry
  // instead of dead-ending on the app-credentials copy.
  const [metadataFailed, setMetadataFailed] = useState(false);
  const [metadataAttempt, setMetadataAttempt] = useState(0);

  useEffect(() => {
    if (blocker.kind !== "connection") return;
    const provider = view.provider;
    let cancelled = false;
    const check = async () => {
      if (!provider) {
        if (!cancelled) {
          setAppConfigured(view.hasAppCredentials === true);
          setProviderSetup(null);
          setMetadataFailed(false);
        }
        return;
      }
      try {
        const res = await fetch(
          `/api/connections/${encodeURIComponent(provider)}`,
          { cache: "no-store", signal: requestSignal() },
        );
        if (!res.ok) {
          if (!cancelled) {
            setAppConfigured(view.hasAppCredentials === true);
            setProviderSetup(null);
            setMetadataFailed(true);
          }
          return;
        }
        const body: unknown = await res.json().catch(() => null);
        const configured =
          body &&
          typeof body === "object" &&
          "connection" in body &&
          body.connection &&
          typeof body.connection === "object" &&
          "appConfigured" in body.connection
            ? body.connection.appConfigured === true
            : false;
        if (!cancelled) {
          setAppConfigured(configured);
          setProviderSetup(readConnectionProviderSetup(body));
          setMetadataFailed(false);
        }
      } catch {
        // The blocker snapshot is the fallback when status is unreachable;
        // unknown app state must still expose the connect action, not spin.
        if (!cancelled) {
          setAppConfigured(view.hasAppCredentials === true);
          setProviderSetup(null);
          setMetadataFailed(true);
        }
      }
    };
    void check();
    return () => {
      cancelled = true;
    };
  }, [blocker.kind, metadataAttempt, view.hasAppCredentials, view.provider]);

  function retryProviderMetadata() {
    setMetadataFailed(false);
    setMetadataAttempt((previous) => previous + 1);
  }

  async function send(path: string, body: unknown) {
    const res = await fetch(`/api/missions/${missionId}/blockers/${blocker.id}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: requestSignal(),
    });
    const payload: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const code =
        payload && typeof payload === "object" && "code" in payload
          ? String((payload as { code: unknown }).code)
          : null;
      throw new BlockerRequestError(
        serverError(payload, "Couldn't update the mission — try again."),
        res.status,
        code,
      );
    }
    return payload as {
      mission: PublicMission;
      blocker?: PublicMissionBlocker | null;
      resolved?: boolean;
      warning?: string;
    };
  }

  function reportError(err: unknown) {
    if (
      err instanceof BlockerRequestError &&
      (err.status === 404 ||
        (err.status === 409 && err.code === "MISSION_INVALID_STATE"))
    ) {
      onRefresh?.();
    }
    if (
      err instanceof Error &&
      (err.name === "AbortError" || err.name === "TimeoutError")
    ) {
      setError("The request timed out — try again.");
      return;
    }
    setError(err instanceof Error ? err.message : String(err));
  }

  async function checkAgain() {
    if (busy) return;
    setBusy("resolve");
    setError(null);
    setWarning(null);
    try {
      const payload = await send("resolve", { resolution: {} });
      onResolved(payload.mission, payload.blocker ?? null);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  }

  async function submitInput(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const missing = view.questions.filter(
      (question) => !(answers[question.key] ?? "").trim(),
    );
    if (missing.length > 0) {
      setError(`Answer every question: ${missing.map((q) => q.label).join(", ")}`);
      return;
    }
    setBusy("resolve");
    setError(null);
    setWarning(null);
    try {
      const payload = await send("resolve", {
        resolution: { values: answers },
      });
      onResolved(payload.mission, payload.blocker ?? null);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  }

  async function submitSecret(event: FormEvent) {
    event.preventDefault();
    if (busy || !view.provider) return;
    // The server merges over the fields already stored, so a blank field is
    // a keep-what-is-saved instruction, not an error. At least one value is
    // required; the server names any field still missing from the merge.
    if (!view.fields.some((field) => (secrets[field.key] ?? "").trim())) {
      setError("Enter at least one credential field.");
      return;
    }
    setBusy("secret");
    setError(null);
    setWarning(null);
    try {
      // A touched-then-cleared field must mean "keep what is saved", not an
      // empty value the schema rejects. Omit every blank entry.
      const values = Object.fromEntries(
        Object.entries(secrets).filter(([, value]) => value.trim() !== ""),
      );
      const payload = await send("secret", {
        provider: view.provider,
        values,
      });
      if (payload.warning) setWarning(payload.warning);
      // Only clear the typed credentials once the server accepted them — a
      // validation/network failure must not wipe what the user entered.
      setSecrets({});
      onResolved(payload.mission, payload.blocker ?? null);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  }

  async function submitConnectionApp(event: FormEvent) {
    event.preventDefault();
    if (busy || !view.provider || !providerSetup) return;
    const missing = providerSetup.fields.some(
      (field) => !(connectionKeys[field.key] ?? "").trim(),
    );
    if (missing) {
      setError(
        `Enter your ${providerSetup.label} ${providerSetup.appLabel} ${providerSetup.appFieldsSummary}.`,
      );
      return;
    }
    setBusy("connection");
    setError(null);
    setWarning(null);
    try {
      const res = await fetch(
        `/api/connections/${encodeURIComponent(view.provider)}/app`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(connectionKeys),
          signal: requestSignal(),
        },
      );
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        throw new BlockerRequestError(
          serverError(payload, "Couldn't save the app credentials — try again."),
          res.status,
          null,
        );
      }
      setAppSaved(true);
      setConnectionKeys({});
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  }

  async function submitApproval(accepted: boolean) {
    if (busy) return;
    setBusy("approval");
    setError(null);
    setWarning(null);
    try {
      const note = approvalNote.trim();
      const res = await fetch(
        `/api/missions/${missionId}/approvals/${blocker.id}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            accepted,
            ...(note ? { note } : {}),
          }),
          signal: requestSignal(),
        },
      );
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const code =
          payload && typeof payload === "object" && "code" in payload
            ? String((payload as { code: unknown }).code)
            : null;
        throw new BlockerRequestError(
          serverError(payload, "Couldn't record the approval — try again."),
          res.status,
          code,
        );
      }
      const body = payload as {
        mission: PublicMission;
        blocker?: PublicMissionBlocker | null;
      };
      setApprovalNote("");
      onResolved(body.mission, body.blocker ?? null);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  }

  const gap = view.toolGap;
  const gapLink = gap ? ACTION_LINKS[gap.resolution] : undefined;

  const payloadSaysAppSaved = appSaved || view.hasAppCredentials === true;
  const connectionAppMissing =
    !payloadSaysAppSaved && appConfigured === false;
  const connectionAppFormVisible =
    connectionAppMissing && providerSetup !== null;
  const connectionChecking = !payloadSaysAppSaved && appConfigured === null;
  const canConnect = Boolean(view.authUrl || providerSetup?.authorizePath);

  const approvalAction =
    typeof blocker.payload.action === "string" && blocker.payload.action.trim()
      ? blocker.payload.action.trim()
      : blocker.title;
  const approvalRisk =
    typeof blocker.payload.risk === "string" && blocker.payload.risk.trim()
      ? blocker.payload.risk.trim()
      : null;
  const approvalArgs = blocker.payload.args;

  return (
    <section
      aria-label={`Mission blocker: ${blocker.title}`}
      className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-amber-200 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-900 dark:bg-amber-900 dark:text-amber-100">
          {KIND_LABELS[blocker.kind]}
        </span>
        <h3 className="text-sm font-semibold">{blocker.title}</h3>
      </div>
      <p className="mt-1 whitespace-pre-wrap text-xs text-amber-900/80 dark:text-amber-100/80">
        {blocker.detail}
      </p>

      {blocker.kind === "input" &&
        (view.questions.length > 0 ? (
          <form onSubmit={submitInput} noValidate className="mt-3 space-y-2">
            {view.questions.map((question) => (
              <QuestionField
                key={question.key}
                question={question}
                value={answers[question.key] ?? ""}
                onChange={(value) =>
                  setAnswers((previous) => ({ ...previous, [question.key]: value }))
                }
              />
            ))}
            <p className="text-[11px] text-amber-900/70 dark:text-amber-100/70">
              Answers are kept in the mission&apos;s history. Don&apos;t enter
              passwords or API keys here — the agent must ask for those with a
              credential card.
            </p>
            <button
              type="submit"
              disabled={busy !== null}
              className="rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 dark:bg-amber-200 dark:text-amber-950"
            >
              {busy === "resolve" ? "Sending…" : "Send answers"}
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => void checkAgain()}
            disabled={busy !== null}
            className="mt-3 rounded-lg border border-amber-400 px-3 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            {busy === "resolve" ? "Checking…" : "Check again"}
          </button>
        ))}

      {blocker.kind === "secret" && (
        <form onSubmit={submitSecret} noValidate className="mt-3 space-y-2">
          {view.fields.map((field) => (
            <label
              key={field.key}
              className="block text-xs font-medium text-zinc-700 dark:text-zinc-300"
            >
              {field.label}
              <input
                aria-label={field.label}
                type="password"
                autoComplete="off"
                value={secrets[field.key] ?? ""}
                onChange={(event) =>
                  setSecrets((previous) => ({
                    ...previous,
                    [field.key]: event.target.value,
                  }))
                }
                className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              />
            </label>
          ))}
          <p className="text-[11px] text-amber-900/70 dark:text-amber-100/70">
            Stored encrypted. The value is never shown again; leave a field
            blank to keep what is already saved.{" "}
            <a href="/app/credentials" className="underline">
              Manage credentials
            </a>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={busy !== null}
              className="rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 dark:bg-amber-200 dark:text-amber-950"
            >
              {busy === "secret" ? "Saving…" : "Save and continue"}
            </button>
            <button
              type="button"
              onClick={() => void checkAgain()}
              disabled={busy !== null}
              className="rounded-lg border border-amber-400 px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {busy === "resolve" ? "Checking…" : "Check again"}
            </button>
          </div>
        </form>
      )}

      {blocker.kind === "connection" && (
        <div className="mt-3 space-y-2 text-xs">
          <p>
            {providerSetup?.label ??
              (view.provider ? providerLabel(view.provider) : "This provider")}
            {view.stage
              ? ` — ${CONNECTION_STAGE_LABELS[view.stage] ?? view.stage.replaceAll("_", " ")}`
              : ""}
          </p>
          {view.scopes.length > 0 && (
            <p>
              Permissions needed:{" "}
              <span className="font-mono">{view.scopes.join(", ")}</span>
            </p>
          )}
          {connectionAppFormVisible ? (
            <form onSubmit={submitConnectionApp} noValidate className="space-y-2">
              <p>
                Create your own {providerSetup.appLabel}, then paste its
                credentials here. The callback URL is on the{" "}
                <a href="/app/connections" className="underline">
                  Connections page
                </a>
                .
              </p>
              {providerSetup.fields.map((field) => (
                <label
                  key={field.key}
                  className="block text-xs font-medium text-zinc-700 dark:text-zinc-300"
                >
                  {field.label}
                  <input
                    aria-label={field.label}
                    type={field.kind === "secret" ? "password" : "text"}
                    autoComplete={
                      field.kind === "secret" ? "new-password" : "off"
                    }
                    value={connectionKeys[field.key] ?? ""}
                    onChange={(event) =>
                      setConnectionKeys((previous) => ({
                        ...previous,
                        [field.key]: event.target.value,
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </label>
              ))}
              <button
                type="submit"
                disabled={
                  busy !== null ||
                  providerSetup.fields.some(
                    (field) => !(connectionKeys[field.key] ?? "").trim(),
                  )
                }
                className="rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 dark:bg-amber-200 dark:text-amber-950"
              >
                {busy === "connection" ? "Saving…" : "Save app credentials"}
              </button>
            </form>
          ) : connectionChecking ? (
            <p>Checking the saved connection…</p>
          ) : connectionAppMissing ? (
            <div className="space-y-2">
              <p>
                {metadataFailed
                  ? "Couldn't load the provider setup details. "
                  : null}
                Open the{" "}
                <a href="/app/connections" className="underline">
                  Connections page
                </a>{" "}
                to save your app credentials, then come back.
              </p>
              {metadataFailed && (
                <button
                  type="button"
                  onClick={retryProviderMetadata}
                  className="rounded-lg border border-amber-400 px-3 py-1.5 text-xs font-medium"
                >
                  Retry setup details
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <p>
                {providerSetup?.connectCopy ??
                  "The app is saved. Connect the account to approve the scopes this agent needs."}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {canConnect && (
                  <button
                    type="button"
                    onClick={() => {
                      const path =
                        view.authUrl || providerSetup?.authorizePath;
                      if (!path) return;
                      const returnTo = `${window.location.pathname}${window.location.search}`;
                      // An API route, not an app page: a full navigation
                      // avoids the Next router and follows the OAuth
                      // redirect the route sends back. Absolute so the
                      // internal-navigation lint rule sees a non-page target.
                      const destination = new URL(path, window.location.origin);
                      destination.searchParams.set("return_to", returnTo);
                      window.location.assign(destination.toString());
                    }}
                    className="rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white dark:bg-amber-200 dark:text-amber-950"
                  >
                    Connect account
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void checkAgain()}
                  disabled={busy !== null}
                  className="rounded-lg border border-amber-400 px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                >
                  {busy === "resolve" ? "Checking…" : "Check again"}
                </button>
                {metadataFailed && (
                  <button
                    type="button"
                    onClick={retryProviderMetadata}
                    className="rounded-lg border border-amber-400 px-3 py-1.5 text-xs font-medium"
                  >
                    Retry setup details
                  </button>
                )}
              </div>
            </div>
          )}
          <p>
            <a href="/app/connections" className="underline">
              Manage connections
            </a>
          </p>
        </div>
      )}

      {blocker.kind === "tool" && (
        <div className="mt-3 space-y-2 text-xs">
          {gap ? (
            <>
              <p>{gap.reason}</p>
              {!gap.attached && (
                <p className="text-[11px] text-amber-900/70 dark:text-amber-100/70">
                  {actorLine(gap)} Resolution: {ACTION_LABELS[gap.resolution]}.
                </p>
              )}
              {gap.candidates.length > 1 && (
                <ul className="list-inside list-disc text-[11px]">
                  {gap.candidates.map((candidate) => (
                    <li key={`${candidate.action}:${candidate.label}`}>
                      {candidate.label} — {ACTION_LABELS[candidate.action]}
                    </li>
                  ))}
                </ul>
              )}
              {!gap.attached && gapLink && (
                <a
                  href={gapLink.href}
                  className="inline-block rounded-lg border border-amber-400 px-3 py-1.5 font-medium underline-offset-2 hover:underline"
                >
                  {gapLink.label}
                </a>
              )}
            </>
          ) : (
            <p>{view.reason ?? view.message ?? "This capability isn't available yet."}</p>
          )}
          <button
            type="button"
            onClick={() => void checkAgain()}
            disabled={busy !== null}
            className="rounded-lg border border-amber-400 px-3 py-1.5 font-medium disabled:opacity-50"
          >
            {busy === "resolve" ? "Checking…" : "Check again"}
          </button>
        </div>
      )}

      {blocker.kind === "approval" && (
        <div className="mt-3 space-y-2 text-xs">
          <p>
            The agent wants to run <strong>{approvalAction}</strong>.
          </p>
          {approvalRisk && (
            <p className="text-amber-900/80 dark:text-amber-100/80">
              {approvalRisk}
            </p>
          )}
          {approvalArgs !== undefined && approvalArgs !== null && (
            <details className="rounded border border-amber-300/70 px-2 py-1.5 dark:border-amber-800/70">
              <summary className="cursor-pointer font-medium">Arguments</summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">
                {JSON.stringify(approvalArgs, null, 2).slice(0, 4000)}
              </pre>
            </details>
          )}
          <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            Note for the agent (optional)
            <input
              aria-label="Note for the agent"
              type="text"
              value={approvalNote}
              onChange={(event) => setApprovalNote(event.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void submitApproval(true)}
              disabled={busy !== null}
              className="rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 dark:bg-amber-200 dark:text-amber-950"
            >
              {busy === "approval" ? "Recording…" : "Approve and continue"}
            </button>
            <button
              type="button"
              onClick={() => void submitApproval(false)}
              disabled={busy !== null}
              className="rounded-lg border border-amber-400 px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              Deny
            </button>
          </div>
          <p className="text-[11px] text-amber-900/70 dark:text-amber-100/70">
            A denied action is not retried; the agent must propose an
            alternative. Approving resumes the paused tool call if the
            integration paused mid-run. A note on approve is delivered to the
            agent on its next cycle.
          </p>
        </div>
      )}

      {error && (
        <p role="alert" className="mt-2 text-xs font-medium text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
      {warning && (
        <p className="mt-2 text-xs font-medium text-amber-800 dark:text-amber-200">
          {warning}
        </p>
      )}
    </section>
  );
}

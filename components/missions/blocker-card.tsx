"use client";

import { useEffect, useState, type FormEvent } from "react";
import type {
  PublicMission,
  PublicMissionBlocker,
} from "@/lib/missions/public";
import { approvalCallsSchema, missionToolDecision, type MissionToolPolicy } from "@/lib/missions/tool-policy";
import {
  normalizeMissionBlocker,
  type MissionBlockerQuestion,
  type ToolBlockerOutcome,
  type ToolBlockerResolutionKind,
} from "@/lib/missions/blockers";

const KIND_LABELS: Record<PublicMissionBlocker["kind"], string> = {
  input: "Your answer needed",
  secret: "Credential needed",
  connection: "Connection needed",
  tool: "Tool needed",
  approval: "Approval needed",
};

const KIND_GLYPHS: Record<PublicMissionBlocker["kind"], string> = {
  input: "?",
  secret: "🔒",
  connection: "🔗",
  tool: "!",
  approval: "✓",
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


function ChoiceField({
  question,
  value,
  onChange,
}: {
  question: MissionBlockerQuestion;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div role="radiogroup" aria-label={question.label}>
      <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
        {question.label}
      </p>
      <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
        {question.options.map((option) => {
          const selected = value === option;
          return (
            <label
              key={option}
              className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-sm transition-colors ${
                selected
                  ? "border-amber-400 bg-amber-50 text-amber-950 shadow-sm dark:border-amber-600 dark:bg-amber-950/50 dark:text-amber-50"
                  : "border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-zinc-600 dark:hover:bg-zinc-800"
              }`}
            >
              <input
                type="radio"
                name={`mission-blocker-${question.key}`}
                value={option}
                checked={selected}
                onChange={() => onChange(option)}
                className="h-4 w-4 shrink-0 accent-amber-600"
              />
              <span className="min-w-0 break-words">{option}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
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
  if (question.type === "select" && question.options.length > 0) {
    return <ChoiceField question={question} value={value} onChange={onChange} />;
  }
  return (
    <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
      {question.label}
      <input
        aria-label={question.label}
        type="text"
        value={value}
        placeholder={question.placeholder ?? undefined}
        onChange={(event) => onChange(event.target.value)}
        className="mt-1.5 w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
      />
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
  toolPolicy,
  onResolved,
  onRefresh,
}: {
  missionId: string;
  blocker: PublicMissionBlocker;
  toolPolicy?: MissionToolPolicy | null;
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
  const toolAttached = blocker.kind === "tool" && gap?.attached === true;
  const kindLabel =
    toolAttached ? "Tool error" : KIND_LABELS[blocker.kind];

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
  const argumentsOmitted = blocker.payload.argumentsOmitted === true;
  const approvalCalls = approvalCallsSchema.safeParse(blocker.payload.toolCalls).data;
  const actionNames = approvalCalls?.map((call) => call.action) ?? [approvalAction];
  const deniedByPolicy = !!toolPolicy && typeof blocker.payload.toolCallId === "string" &&
    actionNames.some((name) => missionToolDecision(toolPolicy, name) === "deny");

  return (
    <section
      aria-label={`Mission blocker: ${blocker.title}`}
      className="rounded-2xl border border-amber-200/80 bg-white p-4 text-zinc-900 shadow-sm ring-1 ring-amber-100/70 dark:border-amber-900/60 dark:bg-zinc-900 dark:text-zinc-100 dark:ring-amber-950/50"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-100 text-sm font-semibold text-amber-700 dark:bg-amber-900/50 dark:text-amber-300"
        >
          {KIND_GLYPHS[blocker.kind]}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-800 dark:bg-amber-900/60 dark:text-amber-200">
              {kindLabel}{typeof blocker.payload.taskId === "number" && ` · Task #${blocker.payload.taskId}`}
            </span>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
              {blocker.title}
            </h3>
          </div>
          <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
            {blocker.detail}
          </p>
        </div>
      </div>

      <div className="mt-3 sm:pl-11">
      {blocker.kind === "input" &&
        (view.questions.length > 0 ? (
          <form onSubmit={submitInput} noValidate className="space-y-3">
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
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <button
                type="submit"
                disabled={busy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-800 disabled:opacity-50 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
              >
                {busy === "resolve" ? (
                  <>
                    <Spinner />
                    Sending…
                  </>
                ) : (
                  "Send answers"
                )}
              </button>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Answers are added to the mission&apos;s history. Don&apos;t enter
                passwords or API keys here.
              </p>
            </div>
          </form>
        ) : (
          <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100">
            <p className="font-medium">
              The agent asked for your input, but its question couldn&apos;t be
              displayed.
            </p>
            <p className="mt-1 text-amber-900/75 dark:text-amber-100/75">
              Reload the mission to try again. If it persists, the agent will
              need to ask again in a new cycle.
            </p>
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                className="mt-2 rounded-lg border border-amber-300 px-3 py-1.5 text-xs font-medium transition-colors hover:bg-amber-100 dark:border-amber-800 dark:hover:bg-amber-900/40"
              >
                Reload mission
              </button>
            )}
          </div>
        ))}

      {blocker.kind === "secret" && (
        <form onSubmit={submitSecret} noValidate className="space-y-3">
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
                className="mt-1.5 w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              />
            </label>
          ))}
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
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
              className="rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-800 disabled:opacity-50 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
            >
              {busy === "secret" ? "Saving…" : "Save and continue"}
            </button>
            <button
              type="button"
              onClick={() => void checkAgain()}
              disabled={busy !== null}
              className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              {busy === "resolve" ? "Checking…" : "Check again"}
            </button>
          </div>
        </form>
      )}

      {blocker.kind === "connection" && (
        <div className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="font-medium text-zinc-800 dark:text-zinc-100">
              {providerSetup?.label ??
                (view.provider ? providerLabel(view.provider) : "This provider")}
              {view.stage
                ? ` — ${CONNECTION_STAGE_LABELS[view.stage] ?? view.stage.replaceAll("_", " ")}`
                : ""}
            </p>
            {view.scopes.length > 0 && (
              <p className="text-zinc-500 dark:text-zinc-400">
                Permissions needed:{" "}
                <span className="font-mono text-zinc-700 dark:text-zinc-300">
                  {view.scopes.join(", ")}
                </span>
              </p>
            )}
          </div>
          {connectionAppFormVisible ? (
            <form onSubmit={submitConnectionApp} noValidate className="space-y-3">
              <p className="leading-relaxed text-zinc-600 dark:text-zinc-300">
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
                    className="mt-1.5 w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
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
                className="rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-800 disabled:opacity-50 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
              >
                {busy === "connection" ? "Saving…" : "Save app credentials"}
              </button>
            </form>
          ) : connectionChecking ? (
            <p className="flex items-center gap-2 text-zinc-500 dark:text-zinc-400">
              <Spinner />
              Checking the saved connection…
            </p>
          ) : connectionAppMissing ? (
            <div className="space-y-2">
              <p className="leading-relaxed text-zinc-600 dark:text-zinc-300">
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
                  className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  Retry setup details
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <p className="leading-relaxed text-zinc-600 dark:text-zinc-300">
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
                    className="rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-800 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
                  >
                    Connect account
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void checkAgain()}
                  disabled={busy !== null}
                  className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  {busy === "resolve" ? "Checking…" : "Check again"}
                </button>
                {metadataFailed && (
                  <button
                    type="button"
                    onClick={retryProviderMetadata}
                    className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    Retry setup details
                  </button>
                )}
              </div>
            </div>
          )}
          <p>
            <a
              href="/app/connections"
              className="text-zinc-500 underline underline-offset-2 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              Manage connections
            </a>
          </p>
        </div>
      )}

      {blocker.kind === "tool" && (
        <div className="space-y-3 text-xs">
          {gap?.attached ? (
            <div className="space-y-2 rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-700/70 dark:bg-zinc-950/50">
              <p className="font-medium text-zinc-800 dark:text-zinc-100">
                The tool is already attached — the agent hit an error while
                using it
                {view.capability ? ` (${view.capability})` : ""}.
              </p>
              <p className="leading-relaxed text-zinc-600 dark:text-zinc-300">
                {gap.reason}
              </p>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Retrying starts a new cycle so the agent can try the call again.
              </p>
              <button
                type="button"
                onClick={() => void checkAgain()}
                disabled={busy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-800 disabled:opacity-50 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
              >
                {busy === "resolve" ? (
                  <>
                    <Spinner />
                    Retrying…
                  </>
                ) : (
                  "Retry mission"
                )}
              </button>
            </div>
          ) : gap ? (
            <>
              <p className="leading-relaxed text-zinc-600 dark:text-zinc-300">
                {gap.reason}
              </p>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {actorLine(gap)} Resolution: {ACTION_LABELS[gap.resolution]}.
              </p>
              {gap.candidates.length > 1 && (
                <ul className="list-inside list-disc text-[11px] text-zinc-500 dark:text-zinc-400">
                  {gap.candidates.map((candidate) => (
                    <li key={`${candidate.action}:${candidate.label}`}>
                      {candidate.label} — {ACTION_LABELS[candidate.action]}
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {gapLink && (
                  <a
                    href={gapLink.href}
                    className="inline-block rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-800 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
                  >
                    {gapLink.label}
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => void checkAgain()}
                  disabled={busy !== null}
                  className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  {busy === "resolve" ? "Checking…" : "Check again"}
                </button>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <p className="leading-relaxed text-zinc-600 dark:text-zinc-300">
                {view.reason ?? view.message ?? "This capability isn't available yet."}
              </p>
              <button
                type="button"
                onClick={() => void checkAgain()}
                disabled={busy !== null}
                className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                {busy === "resolve" ? "Checking…" : "Check again"}
              </button>
            </div>
          )}
        </div>
      )}

      {blocker.kind === "approval" && (
        <div className="space-y-3 text-xs">
          <p className="text-zinc-700 dark:text-zinc-200">
            The agent wants to run{" "}
            <strong className="font-semibold text-zinc-900 dark:text-zinc-50">
              {approvalAction}
            </strong>
            .
          </p>
          {approvalCalls && approvalCalls.length > 1 && (
            <ul className="list-disc space-y-0.5 pl-5 text-zinc-700 dark:text-zinc-200">
              {approvalCalls.map((call) => <li key={call.toolCallId}>{call.action}</li>)}
            </ul>
          )}
          {argumentsOmitted && (
            <p className="text-amber-800 dark:text-amber-300">
              The full arguments could not be displayed. Deny this request and ask for a smaller call.
            </p>
          )}
          {deniedByPolicy && (
            <p className="text-amber-800 dark:text-amber-300">
              Current permissions deny this request. Deny it to continue.
            </p>
          )}
          {approvalRisk && (
            <p className="rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 leading-relaxed text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100">
              {approvalRisk}
            </p>
          )}
          {approvalArgs !== undefined && approvalArgs !== null && (
            <details className="rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-2 dark:border-zinc-700/70 dark:bg-zinc-950/50">
              <summary className="cursor-pointer font-medium text-zinc-700 dark:text-zinc-200">
                Arguments
              </summary>
              <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-600 dark:text-zinc-300">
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
              className="mt-1.5 w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void submitApproval(true)}
              disabled={busy !== null || deniedByPolicy || argumentsOmitted}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-800 disabled:opacity-50 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
            >
              {busy === "approval" ? (
                <>
                  <Spinner />
                  Recording…
                </>
              ) : (
                "Approve and continue"
              )}
            </button>
            <button
              type="button"
              onClick={() => void submitApproval(false)}
              disabled={busy !== null}
              className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              Deny
            </button>
          </div>
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
            A denied action is not retried; the agent must propose an
            alternative. Approving resumes the paused tool call if the
            integration paused mid-run. A note on approve is delivered to the
            agent on its next cycle.
          </p>
        </div>
      )}

      {error && (
        <p
          role="alert"
          className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300"
        >
          {error}
        </p>
      )}
      {warning && (
        <p
          role="status"
          className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
        >
          {warning}
        </p>
      )}
      </div>
    </section>
  );
}

function Spinner() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="h-3 w-3 shrink-0 animate-spin"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="3"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

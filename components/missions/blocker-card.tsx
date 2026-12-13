"use client";

import { useState, type FormEvent } from "react";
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

const ACTION_LINKS: Partial<
  Record<ToolBlockerResolutionKind, { href: string; label: string }>
> = {
  add_to_agent: { href: "/agents", label: "Open agents" },
  enable_toolkit: { href: "/admin/platform", label: "Open platform tools" },
  add_connector: { href: "/agents", label: "Open agents" },
};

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

/** Only follow same-origin paths or http(s) URLs supplied by the server. */
function safeHref(value: string | null): string | null {
  if (!value) return null;
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? value
      : null;
  } catch {
    return null;
  }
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
 * actor/resolution and a Check again action; `connection` is the generic
 * scaffold until the provider integration lands. `approval` has no action yet
 * (the tool integrations that create it arrive later).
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
  const [busy, setBusy] = useState<"resolve" | "secret" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [secrets, setSecrets] = useState<Record<string, string>>({});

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
      onResolved(payload.mission, payload.blocker ?? null);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
      setSecrets({});
    }
  }

  const href = safeHref(view.authUrl);
  const gap = view.toolGap;
  const gapLink = gap ? ACTION_LINKS[gap.resolution] : undefined;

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
            {view.provider ?? "This provider"}
            {view.stage ? ` — ${view.stage.replaceAll("_", " ")}` : ""}
            {view.scopes.length > 0 ? ` (scopes: ${view.scopes.join(", ")})` : ""}
          </p>
          <p>
            Connecting this account arrives with the provider integration;
            this card can&apos;t confirm the connection yet.
          </p>
          {href && (
            <a
              href={href}
              className="inline-block rounded-lg border border-amber-400 px-3 py-1.5 font-medium underline-offset-2 hover:underline"
            >
              Open connection setup
            </a>
          )}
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
        <p className="mt-3 text-xs text-amber-900/70 dark:text-amber-100/70">
          This approval will be actionable when the tool integration that
          requested it lands.
        </p>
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

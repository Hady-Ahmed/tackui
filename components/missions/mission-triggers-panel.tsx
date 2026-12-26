"use client";

import { useEffect, useRef, useState } from "react";
import type { MissionTriggerSource, MissionTriggerUpdate, PublicMissionTrigger } from "@/lib/missions/trigger-events";

const field = "rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";
const button = "rounded-lg border border-zinc-300 px-2.5 py-1.5 text-xs font-medium disabled:opacity-50 dark:border-zinc-700";

function TriggerCard({ trigger, endpoint, token, busy, submit }: {
  trigger: PublicMissionTrigger;
  endpoint: string;
  token?: string;
  busy: boolean;
  submit: (method: "PATCH" | "DELETE", input?: MissionTriggerUpdate) => Promise<boolean>;
}) {
  const [secret, setSecret] = useState("");
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const editingName = nameDraft !== null;

  useEffect(() => {
    if (editingName) {
      nameInput.current?.focus();
      nameInput.current?.select();
    }
  }, [editingName]);

  function closeNameEditor() {
    setNameDraft(null);
    renameButton.current?.focus();
  }

  return (
    <li className="space-y-2 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium wrap-anywhere">{trigger.label}</p>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {trigger.source === "webhook" ? "Webhook" : `Etsy paid orders · shop ${trigger.etsyShopId}`}
            {trigger.lastReceivedAt && ` · Last event ${new Date(trigger.lastReceivedAt).toLocaleString()}`}
          </p>
        </div>
        <div className="flex gap-2">
          <button ref={renameButton} type="button" className={button} disabled={busy}
            aria-expanded={editingName} onClick={() => {
              if (editingName) closeNameEditor();
              else setNameDraft(trigger.label);
            }}>Rename</button>
          <button type="button" className={button} disabled={busy} onClick={() => {
            if (window.confirm("Remove this trigger and discard its queued events?")) void submit("DELETE");
          }}>Remove</button>
        </div>
      </div>
      {nameDraft !== null && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={async (event) => {
          event.preventDefault();
          const label = nameDraft.trim();
          if (!busy && label && label !== trigger.label && await submit("PATCH", { action: "rename", label })) {
            closeNameEditor();
          }
        }}>
          <label className="min-w-36 flex-1 text-xs">
            New name
            <input ref={nameInput} className={`${field} mt-1 block w-full`} value={nameDraft} maxLength={80}
              required disabled={busy} onChange={(event) => setNameDraft(event.target.value)} />
          </label>
          <button type="submit" className={button} disabled={busy || !nameDraft.trim() || nameDraft.trim() === trigger.label}>
            Save name
          </button>
          <button type="button" className={button} disabled={busy} onClick={closeNameEditor}>Cancel</button>
        </form>
      )}
      <label className="block text-xs">
        Webhook URL
        <input className={`${field} mt-1 block w-full font-mono text-xs`} value={endpoint} readOnly
          onFocus={(event) => event.currentTarget.select()} />
      </label>
      {trigger.source === "webhook" ? (
        <>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Use a unique Idempotency-Key for each event. Reuse that key when retrying the same delivery.
          </p>
          <details className="text-xs text-zinc-600 dark:text-zinc-400">
            <summary className="cursor-pointer font-medium">Example webhook request</summary>
            <pre className="mt-2 overflow-x-auto rounded-md bg-zinc-100 p-2 dark:bg-zinc-900">{[
              'curl "YOUR_WEBHOOK_URL" \\',
              '  -H "Authorization: Bearer YOUR_TOKEN" \\',
              '  -H "Idempotency-Key: review-123" \\',
              '  -H "Content-Type: application/json" \\',
              '  -d \'{"type":"review.requested","data":{"id":"123"}}\'',
            ].join("\n")}</pre>
          </details>
          {token && (
            <label className="block text-xs font-medium">
              Bearer token. Copy it now.
              <input className={`${field} mt-1 block w-full font-mono text-xs`} value={token} readOnly
                onFocus={(event) => event.currentTarget.select()} />
            </label>
          )}
          <button type="button" className={button} disabled={busy}
            onClick={() => void submit("PATCH", { action: "rotate" })}>
            Rotate token
          </button>
        </>
      ) : (
        <>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Subscribe this URL to order.paid in the{" "}
            <a href="https://developers.etsy.com/documentation/essentials/webhooks/#managing-webhook-events"
              target="_blank" rel="noreferrer" className="underline">Etsy Webhook Portal</a>.
            {" "}{trigger.configured ? "Signing secret saved." : "Save the signing secret to receive events."}
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex-1 text-xs">
              Etsy signing secret
              <input type="password" autoComplete="off" placeholder="whsec_…" maxLength={256}
                className={`${field} mt-1 block w-full`} value={secret} onChange={(event) => setSecret(event.target.value)} />
            </label>
            <button type="button" className={button} disabled={busy || !secret.trim()} onClick={async () => {
              if (await submit("PATCH", { action: "set_etsy_secret", secret })) setSecret("");
            }}>Save signing secret</button>
          </div>
        </>
      )}
    </li>
  );
}

function AddTriggerForm({ nameLabel, placeholder, actionLabel, busy, onAdd }: {
  nameLabel: string;
  placeholder: string;
  actionLabel: string;
  busy: boolean;
  onAdd: (label: string) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={async (event) => {
      event.preventDefault();
      const label = name.trim();
      if (!busy && label && await onAdd(label)) setName("");
    }}>
      <label className="min-w-36 flex-1 text-xs">
        {nameLabel}
        <input className={`${field} mt-1 block w-full`} placeholder={placeholder}
          value={name} maxLength={80} required disabled={busy} onChange={(event) => setName(event.target.value)} />
      </label>
      <button type="submit" disabled={busy || !name.trim()} className={button}>{actionLabel}</button>
    </form>
  );
}

export function MissionTriggersPanel({ missionId }: { missionId: string }) {
  const [triggers, setTriggers] = useState<PublicMissionTrigger[] | null>(null);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const route = `/api/missions/${missionId}/triggers`;

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(route, { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error();
        const result = await res.json() as { triggers: PublicMissionTrigger[] };
        if (!controller.signal.aborted) setTriggers(result.triggers);
      } catch {
        if (!controller.signal.aborted) setError("Couldn't load event triggers.");
      }
    })();
    return () => controller.abort();
  }, [route, retry]);

  async function submit(method: "POST" | "PATCH" | "DELETE", id: string | null,
    input?: { source: MissionTriggerSource; label: string } | MissionTriggerUpdate) {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(id ? `${route}/${id}` : route, {
        method,
        ...(input ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) } : {}),
      });
      const body = res.status === 204 ? {} : await res.json() as {
        trigger?: PublicMissionTrigger; token?: string; error?: string;
      };
      if (!res.ok) {
        setError(body.error ?? "Couldn't update the event trigger.");
        return false;
      }
      if (method === "DELETE") {
        setTriggers((current) => current?.filter((trigger) => trigger.id !== id) ?? []);
      } else if (body.trigger) {
        const updated = body.trigger;
        const token = body.token;
        if (token) setTokens((current) => ({ ...current, [updated.id]: token }));
        setTriggers((current) => id
          ? current?.map((trigger) => trigger.id === id ? updated : trigger) ?? [updated]
          : [...(current ?? []), updated]);
      }
      return true;
    } catch {
      setError("Couldn't reach the event trigger service.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function renderTrigger(trigger: PublicMissionTrigger) {
    return <TriggerCard key={trigger.id} trigger={trigger} token={tokens[trigger.id]} busy={busy}
      endpoint={`${window.location.origin}/api/internal/mission-triggers/${trigger.id}`}
      submit={(method, input) => submit(method, trigger.id, input)} />;
  }

  const webhooks = triggers?.filter((trigger) => trigger.source === "webhook") ?? [];
  const providerTriggers = triggers?.filter((trigger) => trigger.source !== "webhook") ?? [];

  return (
    <div className="space-y-3 border-t border-zinc-100 px-4 pt-3 pb-4 dark:border-zinc-800">
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Start an extra run when another app sends a webhook.
        Your check-in schedule stays the same.
      </p>
      {error && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{error}</p>}
      {triggers === null && (error ? (
        <button type="button" className={button} onClick={() => { setError(null); setRetry((i) => i + 1); }}>Try again</button>
      ) : <p className="text-xs text-zinc-400">Loading triggers…</p>)}
      {triggers && <>
        <AddTriggerForm nameLabel="Name" placeholder="Low inventory" actionLabel="Add webhook" busy={busy}
          onAdd={(label) => submit("POST", null, { source: "webhook", label })} />
        {webhooks.length > 0 && <ul className="space-y-2">{webhooks.map(renderTrigger)}</ul>}
        <details className="rounded-xl border border-zinc-200 dark:border-zinc-800">
          <summary className="cursor-pointer px-3 py-2 text-xs font-medium">
            Provider integrations{providerTriggers.length > 0 && ` (${providerTriggers.length})`}
          </summary>
          <div className="space-y-2 border-t border-zinc-100 px-3 pt-2 pb-3 dark:border-zinc-800">
            <p className="text-sm font-medium">Etsy paid orders</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Receive paid order events from your connected Etsy shop.
            </p>
            <AddTriggerForm nameLabel="Etsy trigger name" placeholder="Paid orders" actionLabel="Add Etsy trigger"
              busy={busy} onAdd={(label) => submit("POST", null, { source: "etsy_order_paid", label })} />
            {providerTriggers.length > 0 && <ul className="space-y-2">{providerTriggers.map(renderTrigger)}</ul>}
          </div>
        </details>
      </>}
    </div>
  );
}

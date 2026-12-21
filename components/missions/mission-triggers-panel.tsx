"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { MissionTriggerSource, PublicMissionTrigger } from "@/lib/missions/trigger-events";

const field = "rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";
const button = "rounded-lg border border-zinc-300 px-2.5 py-1.5 text-xs font-medium disabled:opacity-50 dark:border-zinc-700";

function TriggerCard({ trigger, endpoint, token, busy, submit }: {
  trigger: PublicMissionTrigger;
  endpoint: string;
  token?: string;
  busy: boolean;
  submit: (method: "PATCH" | "DELETE", input?: object) => Promise<boolean>;
}) {
  const [secret, setSecret] = useState("");
  return (
    <li className="space-y-2 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium">{trigger.label}</p>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {trigger.source === "webhook" ? "Webhook" : `Etsy paid orders · shop ${trigger.etsyShopId}`}
            {trigger.lastReceivedAt && ` · Last event ${new Date(trigger.lastReceivedAt).toLocaleString()}`}
          </p>
        </div>
        <button type="button" className={button} disabled={busy} onClick={() => {
          if (window.confirm("Remove this trigger and discard its queued events?")) void submit("DELETE");
        }}>Remove</button>
      </div>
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

export function MissionTriggersPanel({ missionId }: { missionId: string }) {
  const [triggers, setTriggers] = useState<PublicMissionTrigger[] | null>(null);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [source, setSource] = useState<MissionTriggerSource>("webhook");
  const [label, setLabel] = useState("");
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

  async function submit(method: "POST" | "PATCH" | "DELETE", id: string | null, input?: object) {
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
        if (!id) setLabel("");
      }
      return true;
    } catch {
      setError("Couldn't reach the event trigger service.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit("POST", null, { source, label: label.trim() });
  }

  return (
    <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Event triggers</h2>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Incoming events can wake this mission between check-ins. Quiet hours and mission limits still apply.
      </p>
      {error && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{error}</p>}
      {triggers === null && (error ? (
        <button type="button" className={button} onClick={() => { setError(null); setRetry((i) => i + 1); }}>Try again</button>
      ) : <p className="text-xs text-zinc-400">Loading triggers…</p>)}
      {triggers && <>
        <ul className="space-y-2">
          {triggers.map((trigger) => (
            <TriggerCard key={trigger.id} trigger={trigger} token={tokens[trigger.id]} busy={busy}
              endpoint={`${window.location.origin}/api/internal/mission-triggers/${trigger.id}`}
              submit={(method, input) => submit(method, trigger.id, input)} />
          ))}
        </ul>
        <form className="flex flex-wrap items-end gap-2" onSubmit={add}>
          <label className="text-xs">
            Event source
            <select className={`${field} mt-1 block`} value={source}
              onChange={(event) => setSource(event.target.value as MissionTriggerSource)}>
              <option value="webhook">Incoming webhook</option>
              <option value="etsy_order_paid">Etsy paid order</option>
            </select>
          </label>
          <label className="min-w-36 flex-1 text-xs">
            Trigger name
            <input className={`${field} mt-1 block w-full`} placeholder="New order"
              value={label} maxLength={80} onChange={(event) => setLabel(event.target.value)} />
          </label>
          <button type="submit" disabled={busy || !label.trim()} className={button}>Add trigger</button>
        </form>
      </>}
    </section>
  );
}

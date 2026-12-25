import { useEffect, useState } from "react";

type ModelChoice = { id: string; name: string };
type LookupResult = { models: ModelChoice[] } | { error: string };
const visibleLimit = 50;

export function PlatformModelLookup({
  provider,
  providerName,
  enteredIds,
  saving,
  onAdd,
}: {
  provider: string;
  providerName: string;
  enteredIds: ReadonlySet<string>;
  saving: boolean;
  onAdd: (id: string) => void;
}) {
  const [result, setResult] = useState<LookupResult | null>(null);
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(`/api/admin/platform/model-lookup?provider=${encodeURIComponent(provider)}`, {
          signal: controller.signal,
        });
        const data = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (response.ok && Array.isArray(data?.models)) {
          setResult({ models: data.models });
        } else {
          setResult({ error: typeof data?.error === "string" ? data.error : "Couldn’t load models. Try again shortly." });
        }
      } catch {
        if (!controller.signal.aborted) setResult({ error: "Couldn’t reach the server. Try again shortly." });
      }
    }
    void load();
    return () => controller.abort();
  }, [provider, retry]);

  const filter = query.trim().toLowerCase();
  const models = result && "models" in result ? result.models : [];
  const matches = models.filter(({ id, name }) =>
    id.toLowerCase().includes(filter) || name.toLowerCase().includes(filter),
  );

  return (
    <div id={`provider-lookup-${provider}`} className="mt-3 rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-900">
      {!result && <p role="status" className="text-xs text-zinc-600 dark:text-zinc-300">Loading models…</p>}
      {result && "error" in result && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <p role="status" className="text-red-700 dark:text-red-300">{result.error}</p>
          <button
            type="button"
            onClick={() => {
              setResult(null);
              setRetry((count) => count + 1);
            }}
            className="font-medium text-blue-700 hover:underline dark:text-blue-400"
          >
            Try again
          </button>
        </div>
      )}
      {result && "models" in result && (
        models.length === 0 ? (
          <p role="status" className="text-xs text-zinc-600 dark:text-zinc-300">The provider returned no models. You can enter a custom ID.</p>
        ) : (
          <>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={`Search ${providerName} models`}
              placeholder="Search by name or ID…"
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
            {matches.length === 0 && (
              <p role="status" className="mt-2 text-xs text-zinc-600 dark:text-zinc-300">No matching models.</p>
            )}
            <ul className="mt-2 max-h-64 divide-y divide-zinc-200 overflow-y-auto dark:divide-zinc-800">
              {matches.slice(0, visibleLimit).map(({ id, name }) => {
                const added = enteredIds.has(id);
                return (
                  <li key={id} className="flex items-center gap-4 px-1 py-2 text-xs">
                    <div className="min-w-0 flex-1 break-words">
                      <p className="font-medium text-zinc-900 dark:text-zinc-50">{name}</p>
                      {name !== id && <code className="text-zinc-600 dark:text-zinc-400">{id}</code>}
                    </div>
                    <button
                      type="button"
                      aria-label={`${added ? "Added" : "Add"} ${name} (${id})`}
                      disabled={saving || added}
                      onClick={() => onAdd(id)}
                      className="shrink-0 rounded-md border border-zinc-300 px-2.5 py-1 font-medium text-zinc-700 hover:bg-white disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                    >
                      {added ? "Added" : "Add"}
                    </button>
                  </li>
                );
              })}
            </ul>
            {matches.length > visibleLimit && (
              <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-300">Showing {visibleLimit} of {matches.length}. Search to narrow the list.</p>
            )}
          </>
        )
      )}
    </div>
  );
}

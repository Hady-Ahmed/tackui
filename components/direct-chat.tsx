"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useAgent, useCopilotKit, useRenderTool, UseAgentUpdate } from "@copilotkit/react-core/v2";
import {
  DIRECT_CHAT_FREE_MODEL, DIRECT_CHAT_FREE_MODEL_LABEL, DIRECT_CHAT_ID, DIRECT_CHAT_MODEL_CONTEXT, DIRECT_CHAT_WEB_SEARCH_CONTEXT, DIRECT_CHAT_WEB_SEARCH_TOOL,
} from "@/lib/agents/direct-chat";
import { z } from "zod";
import type { CredentialCatalogEntry } from "@/lib/credentials/catalog";
import { fieldForDepKey, providerForDepKey } from "@/lib/credentials/dep-keys";
import { prettifyProviderLabel } from "@/lib/credentials/label";
import { modelSupportsImageInput } from "@/lib/attachments/model-vision";
import { AttachmentConversationView } from "./attachment-conversation-view";
import { DirectChatModelPicker } from "./direct-chat-model-picker";
import { ModalShell } from "./modal-shell";
import { useDialogFocus } from "./use-dialog-focus";

type Model = { id: string; provider: string; depKey: string };
type Credential = { provider: string; fields: string[] };
type Provider = Pick<CredentialCatalogEntry, "kind" | "label" | "fields">;
type Catalog = {
  models: Model[];
  credentials: Credential[];
  providers: Record<string, Provider>;
  freeAvailable: boolean;
};
const Setup = createContext<{
  catalog?: Catalog;
  error: boolean;
  retry: () => void;
  keyRequired: boolean;
  clearKeyError: () => void;
  saved: (credential: Credential) => void;
} | null>(null);

const webSearchResult = z.object({ results: z.array(z.unknown()) });
const WEB_SEARCH_STORAGE = "tackui.directChat.webSearch";

function readWebSearch() {
  try {
    return localStorage.getItem(WEB_SEARCH_STORAGE) !== "false";
  } catch {
    return true;
  }
}

const controlClass = "rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100";
const composerControlClass = "max-w-[min(16rem,62vw)] truncate min-h-11 rounded-lg px-2 text-xs font-medium text-zinc-700 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-60 sm:max-w-[min(11rem,36vw)] sm:text-sm md:min-h-9 dark:text-zinc-200 dark:hover:bg-zinc-700";
const modelValue = ({ id, provider }: Pick<Model, "id" | "provider">) => JSON.stringify({ id, provider });
const keyProvider = (model: Model) => providerForDepKey(model.depKey);
const modelKey = (model: Model) => fieldForDepKey(keyProvider(model), model.depKey);

export function DirectChatSetup({ children, keyRequired, clearKeyError }: {
  children: ReactNode;
  keyRequired: boolean;
  clearKeyError: () => void;
}) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useRenderTool({
    name: DIRECT_CHAT_WEB_SEARCH_TOOL,
    parameters: z.unknown(),
    group: false,
    render: ({ status, result }) => {
      const running = status === "inProgress" || status === "executing";
      let data = result;
      if (typeof result === "string") {
        try { data = JSON.parse(result); } catch { data = undefined; }
      }
      const completed = webSearchResult.safeParse(data).success;
      return (
        <div role={running ? "status" : undefined} className="my-2 text-sm text-zinc-600 dark:text-zinc-400">
          {running ? "Searching the web…" : completed ? "Searched the web" : "Web search couldn’t complete."}
        </div>
      );
    },
  }, [DIRECT_CHAT_ID]);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    async function load() {
      try {
        const [modelsResponse, credentialsResponse] = await Promise.all([
          fetch("/api/models", options),
          fetch("/api/credentials", options),
        ]);
        if (!modelsResponse.ok || !credentialsResponse.ok) throw new Error();
        const [modelsPayload, credentialsPayload] = await Promise.all([
          modelsResponse.json(), credentialsResponse.json(),
        ]) as [
          { models: (Model & { requiresKey: boolean })[]; directChatFreeAvailable?: boolean },
          { credentials: Credential[]; catalog: Catalog["providers"] | null },
        ];
        if (!credentialsPayload.catalog) throw new Error();
        const providers = credentialsPayload.catalog;
        if (controller.signal.aborted) return;
        setCatalog({
          models: modelsPayload.models.filter((model) => model.requiresKey && model.depKey
            && providers[keyProvider(model)]?.kind === "llm"),
          credentials: credentialsPayload.credentials,
          providers,
          freeAvailable: modelsPayload.directChatFreeAvailable === true,
        });
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt]);

  return (
    <Setup.Provider value={{
      catalog, error, keyRequired, clearKeyError,
      retry: () => { setError(false); setAttempt(attempt + 1); },
      saved: (credential) => setCatalog((previous) => previous && ({
        ...previous, credentials: [...previous.credentials.filter(({ provider }) => provider !== credential.provider), credential],
      })),
    }}>
      {children}
    </Setup.Provider>
  );
}

function WebSearchHint() {
  return <p className="mx-auto max-w-3xl px-4 py-3 text-center text-xs text-zinc-600 dark:text-zinc-400">
    Direct Chat can search the web and cite its sources. Try asking ‘What’s new in the latest Next.js release?’
  </p>;
}

function WebSearchOffHint() {
  return <p className="mx-auto max-w-3xl px-4 py-3 text-center text-xs text-zinc-600 dark:text-zinc-400">
    Automatic web search is off. Use the globe button to turn it back on.
  </p>;
}

export function DirectChatView(props: ComponentProps<typeof AttachmentConversationView>) {
  const setup = useContext(Setup);
  const { copilotkit } = useCopilotKit();
  const { agent } = useAgent({ agentId: DIRECT_CHAT_ID, updates: [UseAgentUpdate.OnStateChanged] });
  const [webSearch, setWebSearch] = useState(readWebSearch);
  const [selection, setSelection] = useState<string>();
  const [dialog, setDialog] = useState<"models" | "keys" | null>(null);
  const personalModels = setup?.catalog?.models ?? [];
  const models = setup?.catalog?.freeAvailable ? [DIRECT_CHAT_FREE_MODEL, ...personalModels] : personalModels;
  const available = (model: Model) => setup?.catalog?.credentials.some(({ provider, fields }) =>
    provider === keyProvider(model) && fields.includes(modelKey(model)));
  const hasPersonalModel = personalModels.some(available);
  const restored = agent.state?.directChatModel as Pick<Model, "id" | "provider"> | undefined;
  const chosen = models.find((model) => modelValue(model) === (selection ?? (restored && modelValue(restored))))
    ?? personalModels.find(available) ?? models[0];
  const value = chosen ? modelValue(chosen) : undefined;

  useLayoutEffect(() => {
    if (!value) return;
    const id = copilotkit.addContext({ description: DIRECT_CHAT_MODEL_CONTEXT, value, agentIds: [DIRECT_CHAT_ID] });
    return () => copilotkit.removeContext(id);
  }, [copilotkit, value]);

  useLayoutEffect(() => {
    const id = copilotkit.addContext({
      description: DIRECT_CHAT_WEB_SEARCH_CONTEXT, value: String(webSearch), agentIds: [DIRECT_CHAT_ID],
    });
    return () => copilotkit.removeContext(id);
  }, [copilotkit, webSearch]);

  useEffect(() => {
    function syncSearch(event: StorageEvent) {
      if (event.key === WEB_SEARCH_STORAGE || event.key === null) setWebSearch(readWebSearch());
    }
    window.addEventListener("storage", syncSearch);
    return () => window.removeEventListener("storage", syncSearch);
  }, []);

  function toggleWebSearch() {
    const enabled = !webSearch;
    setWebSearch(enabled);
    try {
      localStorage.setItem(WEB_SEARCH_STORAGE, String(enabled));
    } catch {
      // The setting remains available for this conversation if storage is blocked.
    }
  }

  if (!setup) return null;
  const { catalog, error, retry, keyRequired, clearKeyError, saved } = setup;
  const chosenPersonalModel = chosen && "depKey" in chosen ? chosen : undefined;
  const chosenProvider = chosenPersonalModel && keyProvider(chosenPersonalModel);
  const needsKey = Boolean(chosenPersonalModel && !available(chosenPersonalModel));
  const providerOptions = Array.from(new Set(personalModels.filter((model) =>
    !available(model) || (keyRequired && keyProvider(model) === chosenProvider)).map(keyProvider)));
  const chosenLabel = chosenPersonalModel
    ? `${chosenPersonalModel.id} · ${prettifyProviderLabel(chosenPersonalModel.provider)}`
    : DIRECT_CHAT_FREE_MODEL_LABEL;
  function close() {
    setDialog(null);
    clearKeyError();
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AttachmentConversationView
        {...props}
        allowAttachments={Boolean(chosenPersonalModel)}
        allowImages={modelSupportsImageInput(chosenPersonalModel)}
        draftModel={value}
        onRestoreDraftModel={setSelection}
        disclaimer={webSearch ? WebSearchHint : WebSearchOffHint}
        showComposerHint={!props.isConnecting && !props.messages?.length}
        composerActions={
          <>
            <button
              type="button"
              aria-label="Automatic web search"
              aria-pressed={webSearch}
              title={`Automatic web search: ${webSearch ? "On" : "Off"}`}
              onClick={toggleWebSearch}
              className={`${composerControlClass} inline-flex shrink-0 cursor-pointer items-center gap-1 px-1.5 aria-pressed:text-blue-700 dark:aria-pressed:text-blue-300`}
            >
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" className="size-4 shrink-0">
                <circle cx="10" cy="10" r="7.3" />
                <ellipse cx="10" cy="10" rx="3.1" ry="7.3" />
                <path d="M2.7 10h14.6" />
              </svg>
              <span>{webSearch ? "On" : "Off"}</span>
            </button>
            {!chosen ? (
              error ? (
                <button type="button" className={composerControlClass} onClick={retry} title="Couldn’t load direct chat models">
                  Retry models
                </button>
              ) : (
                <span role="status" className={`${composerControlClass} flex items-center`}>
                  {catalog ? "No models available" : "Loading models…"}
                </span>
              )
            ) : hasPersonalModel || catalog?.freeAvailable ? (
              <>
                <button
                  type="button"
                  aria-label={`Chat model, ${chosenPersonalModel
                    ? `${chosenPersonalModel.id}, ${prettifyProviderLabel(chosenPersonalModel.provider)}`
                    : chosenLabel}`}
                  title={chosenLabel}
                  aria-haspopup="dialog"
                  className={`${composerControlClass} flex min-w-0 cursor-pointer items-center gap-1.5`}
                  disabled={props.isRunning || props.isConnecting}
                  onClick={() => setDialog("models")}
                >
                  <span className="truncate">
                    {chosenPersonalModel?.id ?? DIRECT_CHAT_FREE_MODEL_LABEL}
                  </span>
                  <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="m4 6 4 4 4-4" />
                  </svg>
                </button>
                {!hasPersonalModel && providerOptions.length > 0 && (
                  <button type="button" className={`${composerControlClass} shrink-0 whitespace-nowrap`}
                    onClick={() => setDialog("keys")}>
                    Add API key
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                aria-label="Add an API key to use models"
                className={composerControlClass}
                onClick={() => setDialog("keys")}
              >
                Add API key
              </button>
            )}
          </>
        }
        beforeSubmit={() => {
          if (!chosen) return false;
          if (!needsKey) return true;
          setDialog("keys");
          return false;
        }}
      />
      {catalog && dialog === "models" && !keyRequired && (
        <DirectChatModelPicker
          models={models.map((model) => ({
            id: model.id,
            provider: "depKey" in model ? keyProvider(model) : "openrouter",
            adapter: model.provider,
            value: modelValue(model),
            needsKey: "depKey" in model && !available(model),
            free: !("depKey" in model),
          }))}
          providers={catalog.providers}
          selected={value}
          onClose={() => setDialog(null)}
          onSelect={(model) => { setSelection(model); setDialog(null); }}
          onAddKey={providerOptions.length ? () => setDialog("keys") : undefined}
        />
      )}
      {catalog && chosen && providerOptions.length > 0 && (dialog === "keys" || keyRequired) && (
        <DirectChatKeyDialog
          providers={catalog.providers}
          options={providerOptions}
          initialProvider={chosenProvider && providerOptions.includes(chosenProvider) ? chosenProvider : providerOptions[0]}
          credentials={catalog.credentials}
          onClose={close}
          onSaved={(credential) => {
            saved(credential);
            if (credential.provider !== chosenProvider) {
              const model = personalModels.find((entry) => keyProvider(entry) === credential.provider
                && credential.fields.includes(modelKey(entry)));
              if (model) setSelection(modelValue(model));
            }
            close();
          }}
        />
      )}
    </div>
  );
}

function DirectChatKeyDialog({ providers, options, initialProvider, credentials, onClose, onSaved }: {
  providers: Catalog["providers"];
  options: string[];
  initialProvider: string;
  credentials: Credential[];
  onClose: () => void;
  onSaved: (credential: Credential) => void;
}) {
  const [provider, setProvider] = useState(initialProvider);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const providerSelect = useRef<HTMLSelectElement>(null);
  const firstInput = useRef<HTMLInputElement>(null);
  useDialogFocus(panel, { initialFocus: () => options.length > 1 ? providerSelect.current : firstInput.current });
  const contract = providers[provider];
  const existing = credentials.find((credential) => credential.provider === provider)?.fields ?? [];
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  async function save(form: HTMLFormElement) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const fields = Object.fromEntries(new FormData(form));
    try {
      const response = await fetch("/api/credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, fields }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error ?? "Couldn’t save the API key.");
        return;
      }
      onSaved(result as Credential);
    } catch {
      setError("Couldn’t save the API key. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell label="Add an API key" panelRef={panel} panelClassName="max-h-[90dvh] w-full max-w-md overflow-y-auto"
      onDismiss={busy ? undefined : onClose}>
      <h2 className="text-lg font-semibold">Add an API key</h2>
      <form className="mt-4 space-y-4" onSubmit={(event) => { event.preventDefault(); void save(event.currentTarget); }}>
        <label className="grid gap-1 text-sm font-medium">
          Provider
          <select ref={providerSelect} className={controlClass} value={provider} disabled={busy}
            onChange={(event) => { setProvider(event.target.value); setError(null); }}>
            {options.map((option) => <option key={option} value={option}>{providers[option].label}</option>)}
          </select>
        </label>
        <div key={provider} className="space-y-3">
          {contract.fields.map((field, index) => (
            <label key={field.key} className="grid gap-1 text-sm font-medium">
              {field.label}
              <input ref={index === 0 ? firstInput : undefined} name={field.key} className={controlClass}
                type="password" autoComplete="off" maxLength={500} disabled={busy}
                required={index === 0 || !existing.includes(field.key)} />
            </label>
          ))}
        </div>
        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={controlClass} disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
            disabled={busy}>{busy ? "Saving…" : "Save API key"}</button>
        </div>
      </form>
    </ModalShell>
  );
}

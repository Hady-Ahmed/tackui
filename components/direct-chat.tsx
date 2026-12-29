"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useAgent, useCopilotKit, UseAgentUpdate } from "@copilotkit/react-core/v2";
import { DIRECT_CHAT_ID, DIRECT_CHAT_MODEL_CONTEXT } from "@/lib/agents/direct-chat";
import type { CredentialCatalogEntry } from "@/lib/credentials/catalog";
import { fieldForDepKey, providerForDepKey } from "@/lib/credentials/dep-keys";
import { AttachmentConversationView } from "./attachment-conversation-view";
import { ModalShell } from "./modal-shell";
import { useDialogFocus } from "./use-dialog-focus";

type Model = { id: string; provider: string; requiresKey: boolean; depKey: string };
type Credential = { provider: string; fields: string[] };
type Provider = Pick<CredentialCatalogEntry, "kind" | "label" | "fields">;
type Catalog = { models: Model[]; credentials: Credential[]; providers: Record<string, Provider> };
const Setup = createContext<{
  catalog?: Catalog;
  error: boolean;
  retry: () => void;
  keyRequired: boolean;
  clearKeyError: () => void;
  saved: (credential: Credential) => void;
} | null>(null);

const controlClass = "rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100";
const composerControlClass = "max-w-[min(16rem,62vw)] truncate min-h-11 rounded-lg px-2 text-xs font-medium text-zinc-700 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-60 sm:max-w-[min(11rem,36vw)] sm:text-sm md:min-h-9 dark:text-zinc-200 dark:hover:bg-zinc-700";
const ADD_KEY_OPTION = "add-api-key";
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
        ]) as [{ models: Model[] }, { credentials: Credential[]; catalog: Catalog["providers"] | null }];
        if (!credentialsPayload.catalog) throw new Error();
        const providers = credentialsPayload.catalog;
        if (controller.signal.aborted) return;
        setCatalog({
          models: modelsPayload.models.filter((model) => model.requiresKey && model.depKey
            && providers[keyProvider(model)]?.kind === "llm"),
          credentials: credentialsPayload.credentials,
          providers,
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

export function DirectChatView(props: ComponentProps<typeof AttachmentConversationView>) {
  const setup = useContext(Setup);
  const { copilotkit } = useCopilotKit();
  const { agent } = useAgent({ agentId: DIRECT_CHAT_ID, updates: [UseAgentUpdate.OnStateChanged] });
  const [selection, setSelection] = useState<string>();
  const [showKeys, setShowKeys] = useState(false);
  const models = setup?.catalog?.models ?? [];
  const available = (model: Model) => setup?.catalog?.credentials.some(({ provider, fields }) =>
    provider === keyProvider(model) && fields.includes(modelKey(model)));
  const restored = agent.state?.directChatModel as Pick<Model, "id" | "provider"> | undefined;
  const chosen = models.find((model) => modelValue(model) === (selection ?? (restored && modelValue(restored))))
    ?? models.find(available) ?? models[0];
  const value = chosen ? modelValue(chosen) : undefined;

  useLayoutEffect(() => {
    if (!value) return;
    const id = copilotkit.addContext({ description: DIRECT_CHAT_MODEL_CONTEXT, value, agentIds: [DIRECT_CHAT_ID] });
    return () => copilotkit.removeContext(id);
  }, [copilotkit, value]);

  if (!setup) return null;
  const { catalog, error, retry, keyRequired, clearKeyError, saved } = setup;
  const needsKey = Boolean(chosen && !available(chosen));
  const providerOptions = Array.from(new Set(models.filter((model) =>
    !available(model) || (keyRequired && chosen && keyProvider(model) === keyProvider(chosen))).map(keyProvider)));
  function close() {
    setShowKeys(false);
    clearKeyError();
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AttachmentConversationView
        {...props}
        allowAttachments={false}
        draftModel={value}
        onRestoreDraftModel={setSelection}
        composerActions={
          !chosen ? (
            error ? (
              <button type="button" className={composerControlClass} onClick={retry} title="Couldn’t load direct chat models">
                Retry models
              </button>
            ) : (
              <span role="status" className={`${composerControlClass} flex items-center`}>
                {catalog ? "No models available" : "Loading models…"}
              </span>
            )
          ) : models.some(available) ? (
            <select
              aria-label="Chat model"
              className={`${composerControlClass} cursor-pointer bg-transparent [field-sizing:content] dark:[color-scheme:dark]`}
              value={value}
              disabled={props.isRunning || props.isConnecting}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                if (event.target.value === ADD_KEY_OPTION) setShowKeys(true);
                else setSelection(event.target.value);
              }}
            >
              {models.map((model) => (
                <option key={modelValue(model)} value={modelValue(model)}>
                  {model.id} · {model.provider}{available(model) ? "" : " (API key required)"}
                </option>
              ))}
              {providerOptions.length > 0 && <option value={ADD_KEY_OPTION}>Add an API key…</option>}
            </select>
          ) : (
            <button
              type="button"
              aria-label="Add an API key to use models"
              className={composerControlClass}
              onClick={() => setShowKeys(true)}
            >
              Add API key
            </button>
          )
        }
        beforeSubmit={() => {
          if (!chosen) return false;
          if (!needsKey) return true;
          setShowKeys(true);
          return false;
        }}
      />
      {catalog && chosen && providerOptions.length > 0 && (showKeys || keyRequired) && (
        <DirectChatKeyDialog
          providers={catalog.providers}
          options={providerOptions}
          initialProvider={providerOptions.includes(keyProvider(chosen)) ? keyProvider(chosen) : providerOptions[0]}
          credentials={catalog.credentials}
          onClose={close}
          onSaved={(credential) => {
            saved(credential);
            if (credential.provider !== keyProvider(chosen)) {
              const model = models.find((entry) => keyProvider(entry) === credential.provider);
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

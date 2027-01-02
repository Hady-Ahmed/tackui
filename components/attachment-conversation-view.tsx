"use client";

import {
  CopilotChat, CopilotChatAttachmentQueue, CopilotChatInput, useCopilotChatConfiguration, useCopilotKit,
} from "@copilotkit/react-core/v2";
import type { InputContent } from "@ag-ui/core";
import {
  createContext, forwardRef, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode,
} from "react";
import { attachmentPart } from "@/lib/attachments/parts";
import {
  ATTACHMENT_PATH, attachmentFormats, formatForName, validateAttachmentFiles,
  type AttachmentPolicy, type ChatAttachment,
} from "@/lib/attachments/policy";
import { hasCoarsePointer } from "@/lib/ui/pointer";
import { ConversationChatView } from "./conversation-chat-view";
import { MobileAwareTextArea } from "./mobile-aware-textarea";
import { ChatSetupDraftContext, clearSetupDraft, loadSetupDraft } from "./chat-setup-draft";

type DraftFile = { id: string; file: File; url: string };
type ViewProps = ComponentProps<typeof CopilotChat.View>;
type ComposerControls = {
  actions?: ReactNode;
  showHint?: boolean;
  allowAttachments: boolean;
  draft: DraftFile[];
  sending: boolean;
  progress: boolean;
  error: string | null;
  cancel: () => void;
  remove: (id: string) => void;
  submit: (value: string) => void;
};
const Controls = createContext<ComposerControls | null>(null);
const Submit = createContext<(() => void) | null>(null);

function FilePickerButton({ disabled, onAddFile }: ComponentProps<typeof CopilotChatInput.AddMenuButton>) {
  return (
    <button
      type="button"
      aria-label="Add attachments"
      title="Add attachments"
      disabled={disabled || !onAddFile}
      onClick={onAddFile}
      className="ms-1 inline-flex size-11 shrink-0 items-center justify-center rounded-full text-zinc-600 enabled:cursor-pointer enabled:hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-40 md:size-9 dark:text-zinc-300 dark:enabled:hover:bg-zinc-700 dark:focus-visible:outline-blue-400"
    >
      <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="size-5">
        <path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </button>
  );
}

function AttachmentSendButton(props: ComponentProps<typeof CopilotChatInput.SendButton>) {
  const submit = useContext(Submit);
  const actions = useContext(Controls)?.actions;
  const sendButton = <CopilotChatInput.SendButton {...props} {...(submit ? { disabled: false, onClick: submit } : {})} />;
  return actions ? <div className="flex items-center gap-1">{actions}{sendButton}</div> : sendButton;
}

const AttachmentTextArea = forwardRef<HTMLTextAreaElement, ComponentProps<typeof MobileAwareTextArea>>(
  function AttachmentTextArea({ onKeyDown, ...props }, ref) {
    const submit = useContext(Submit);
    const controls = useContext(Controls);
    return (
      <MobileAwareTextArea
        {...props}
        ref={ref}
        readOnly={controls?.sending}
        onKeyDown={(event) => {
          if (submit && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing &&
              event.keyCode !== 229 && !hasCoarsePointer()) {
            event.preventDefault();
            submit();
            return;
          }
          onKeyDown?.(event);
        }}
      />
    );
  },
);

function EmptyAttachmentButton() {
  return null;
}

function AttachmentComposer(props: ComponentProps<typeof CopilotChatInput>) {
  const controls = useContext(Controls);
  const draft = controls?.draft ?? [];
  const sendFiles = controls && draft.length && props.onSubmitMessage && !props.isRunning && !controls.sending
    ? () => controls.submit(props.value ?? "")
    : null;
  const attachments: ComponentProps<typeof CopilotChatAttachmentQueue>["attachments"] = draft.map(({ id, file, url }) => {
    const format = formatForName(file.name)!;
    const mimeType = attachmentFormats[format].mime;
    return {
      id, type: mimeType.startsWith("image/") ? "image" : "document",
      filename: file.name, size: file.size, source: { type: "url", value: url, mimeType },
      status: "ready",
    };
  });

  return (
    <Submit.Provider value={sendFiles}>
      {draft.length > 0 && (
        <div className="pointer-events-auto mx-auto max-w-3xl overflow-x-auto px-4 pb-2 [scrollbar-width:thin] sm:px-2 md:max-h-40 md:overflow-y-auto" aria-label="Draft attachments">
          <div className="flex items-center gap-2 md:flex-wrap md:items-start" inert={controls?.sending}>
            <CopilotChatAttachmentQueue
              attachments={attachments.filter((attachment) => attachment.type === "image")}
              onRemoveAttachment={(id) => controls?.remove(id)}
              className="cpk:p-0 max-md:shrink-0 max-md:flex-nowrap max-md:[&>div]:size-12"
            />
            {attachments.filter((attachment) => attachment.type === "document").map((attachment) => (
              <div key={attachment.id} className="flex max-w-full shrink-0 items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 py-0.5 pl-2 pr-1 text-sm max-md:max-w-48 md:px-2 md:py-1.5 dark:border-zinc-800 dark:bg-zinc-900">
                <span className="shrink-0 rounded bg-zinc-200 px-1.5 py-1 text-xs font-medium dark:bg-zinc-800" aria-hidden="true">
                  {attachment.source.mimeType === "application/pdf" ? "PDF" : "TXT"}
                </span>
                <span className="min-w-0 truncate" title={attachment.filename}>{attachment.filename}</span>
                <button
                  type="button"
                  aria-label={`Remove ${attachment.filename}`}
                  className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-600 hover:bg-zinc-200 focus-visible:outline-2 focus-visible:outline-blue-600 md:size-7 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  onClick={() => controls?.remove(attachment.id)}
                >
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-3.5">
                    <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
      {controls?.progress && (
        <div className="pointer-events-auto mx-auto mb-2 flex max-w-3xl items-center justify-between gap-3 px-4 text-sm sm:px-2">
          <div role="status" className="text-zinc-600 dark:text-zinc-300">
            Uploading {draft.length} {draft.length === 1 ? "file" : "files"}…
          </div>
          <button type="button" className="min-h-11 shrink-0 cursor-pointer rounded-md px-3 py-1 font-medium text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-blue-600 md:min-h-0 md:px-2 dark:text-blue-300" onClick={controls.cancel}>
            Cancel
          </button>
        </div>
      )}
      {controls?.error && (
        <p role="alert" className="mx-auto mb-2 max-w-3xl px-4 text-sm text-red-700 sm:px-2 dark:text-red-300">{controls.error}</p>
      )}
      <CopilotChatInput
        {...props}
        showDisclaimer={controls?.showHint ?? props.showDisclaimer}
        data-composer-actions={controls?.actions ? "" : undefined}
        onAddFile={controls?.sending ? undefined : props.onAddFile}
        onSubmitMessage={controls?.sending ? undefined : props.onSubmitMessage}
        textArea={AttachmentTextArea}
        addMenuButton={controls?.allowAttachments === false ? EmptyAttachmentButton : FilePickerButton}
        sendButton={AttachmentSendButton}
      />
    </Submit.Provider>
  );
}

export function AttachmentConversationView({
  allowAttachments = true,
  allowImages = true,
  beforeSubmit,
  composerActions,
  showComposerHint,
  draftModel,
  onRestoreDraftModel,
  ...props
}: ViewProps & {
  allowAttachments?: boolean;
  allowImages?: boolean;
  beforeSubmit?: () => boolean;
  composerActions?: ReactNode;
  showComposerHint?: boolean;
  draftModel?: string;
  onRestoreDraftModel?: (model: string) => void;
}) {
  const { copilotkit } = useCopilotKit();
  const { agentId, threadId } = useCopilotChatConfiguration() ?? {};
  const setup = useContext(ChatSetupDraftContext);
  const [loadedPolicy, setPolicy] = useState<AttachmentPolicy>();
  const policy = loadedPolicy && !allowImages ? {
    ...loadedPolicy,
    formats: loadedPolicy.formats.filter((format) => !attachmentFormats[format].mime.startsWith("image/")),
  } : loadedPolicy;
  const [draft, setDraft] = useState<DraftFile[]>([]);
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const urls = useRef(new Set<string>());
  const transfer = useRef<AbortController>(null);
  const submittedTextRun = useRef<{ unsubscribe(): void } | null>(null);
  const submittedText = useRef<{ value: string; previousUserId?: string } | null>(null);
  const registerComposer = setup?.registerComposer;
  const getComposerDraft = setup?.getComposerDraft;
  const setupKey = setup?.key;
  const userId = setup?.userId ?? null;
  const failed = setup?.failed;
  const updateText = props.onInputChange;

  const previewFiles = useCallback((files: File[]) => files.map((file) => {
    const url = URL.createObjectURL(file);
    urls.current.add(url);
    return { id: crypto.randomUUID(), file, url };
  }), []);

  useLayoutEffect(() => {
    return registerComposer?.(() => ({ text: props.inputValue ?? "", files: draft.map(({ file }) => file), directModel: draftModel }));
  }, [registerComposer, props.inputValue, draft, draftModel]);

  useEffect(() => {
    if (!setupKey || !updateText) return;
    let active = true;
    void loadSetupDraft(setupKey, userId).then((saved) => {
      if (!saved || !active) return;
      const current = getComposerDraft?.();
      if (!current?.text) updateText(saved.text);
      if (saved.files.length && !current?.files.length) setDraft(previewFiles(saved.files));
      if (saved.directModel) onRestoreDraftModel?.(saved.directModel);
      clearSetupDraft(setupKey);
    }).catch(() => {
      if (active) setError("Couldn't restore your setup draft. Reopen this conversation to try again.");
    });
    return () => { active = false; };
  }, [setupKey, userId, updateText, previewFiles, getComposerDraft, onRestoreDraftModel]);

  useEffect(() => () => submittedTextRun.current?.unsubscribe(), []);

  useEffect(() => {
    const pending = submittedText.current;
    if (!failed || !pending) return;
    submittedText.current = null;
    submittedTextRun.current?.unsubscribe();
    if (!props.inputValue) updateText?.(pending.value);

    // A run can fail before it starts, after CopilotKit adds its optimistic
    // message. Remove only the matching new message from this thread.
    const agent = agentId ? copilotkit.getAgent(agentId) : null;
    if (agent?.threadId !== threadId) return;
    const message = agent?.messages.findLast((entry) => entry.role === "user");
    if (message && message.id !== pending.previousUserId && message.content === pending.value) {
      agent?.setMessages(agent.messages.filter((entry) => entry.id !== message.id));
    }
  }, [failed, agentId, threadId, copilotkit, props.inputValue, updateText]);

  useEffect(() => {
    if (!agentId || !allowAttachments) return;
    const controller = new AbortController();
    fetch(`${ATTACHMENT_PATH.slice(0, -1)}?agentId=${encodeURIComponent(agentId)}`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() : undefined)
      .then((policy) => { if (!controller.signal.aborted) setPolicy(policy); })
      .catch(() => {});
    return () => controller.abort();
  }, [agentId, allowAttachments]);

  useEffect(() => {
    const allocatedUrls = urls.current;
    return () => {
      transfer.current?.abort();
      for (const url of allocatedUrls) URL.revokeObjectURL(url);
      allocatedUrls.clear();
    };
  }, []);

  const enabled = Boolean(allowAttachments && policy?.formats.length && !props.isConnecting);
  const accept = policy?.formats.flatMap((format) => attachmentFormats[format].extensions.map((ext) => "." + ext)).join(",");

  function add(files: File[]) {
    if (!enabled || !policy || transfer.current || !files.length) return;
    const invalid = validateAttachmentFiles([...draft.map((entry) => entry.file), ...files], policy);
    setError(invalid);
    if (invalid) return;
    setDraft([...draft, ...previewFiles(files)]);
  }

  function remove(id: string) {
    if (transfer.current) return;
    const file = draft.find((entry) => entry.id === id);
    if (!file) return;
    URL.revokeObjectURL(file.url);
    urls.current.delete(file.url);
    setDraft(draft.filter((entry) => entry.id !== id));
    setError(null);
  }

  async function send(value: string) {
    if (beforeSubmit && !beforeSubmit()) {
      // CopilotKit clears the controlled input after calling onSubmitMessage.
      const text = props.inputValue ?? value;
      queueMicrotask(() => updateText?.(text));
      return;
    }
    if (!draft.length) {
      if (!props.onSubmitMessage) return;
      setup?.onSubmit();
      const agent = agentId ? copilotkit.getAgent(agentId) : null;
      submittedText.current = {
        value,
        previousUserId: agent?.messages.findLast((entry) => entry.role === "user")?.id,
      };
      submittedTextRun.current?.unsubscribe();
      submittedTextRun.current = agent?.subscribe({
        onRunStartedEvent: ({ event }) => {
          if (event.threadId !== threadId) return;
          submittedText.current = null;
          submittedTextRun.current?.unsubscribe();
        },
      }) ?? null;
      props.onSubmitMessage(value);
      return;
    }
    if (transfer.current || !agentId || !threadId || props.isRunning || !props.onSubmitMessage) return;
    if (!enabled || !policy) {
      setError("Choose a model that accepts attachments, or remove the files to send your message.");
      return;
    }
    const invalid = validateAttachmentFiles(draft.map(({ file }) => file), policy);
    if (invalid) {
      setError(invalid);
      return;
    }
    const agent = copilotkit.getAgent(agentId);
    if (!agent || agent.isRunning || agent.threadId !== threadId) return;

    setup?.onSubmit();
    const controller = new AbortController();
    transfer.current = controller;
    setSending(true);
    setError(null);
    const messageId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const target = new URLSearchParams({ agentId, threadId, messageId });
    const data = new FormData();
    for (const entry of draft) data.append("files", entry.file);
    let started = false;
    let runErrorShown = false;
    let uploadFailure = "The files could not be uploaded. Try again.";
    let subscription: { unsubscribe(): void } | undefined;
    const timer = window.setTimeout(() => setProgress(true), 300);

    try {
      const response = await fetch(`${ATTACHMENT_PATH.slice(0, -1)}?${target}`, {
        method: "POST", body: data, signal: controller.signal,
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        if (response.status < 500 && typeof failure?.error === "string") uploadFailure = failure.error;
        throw new Error("Upload failed");
      }
      const { attachments }: { attachments: ChatAttachment[] } = await response.json();
      controller.signal.throwIfAborted();
      window.clearTimeout(timer);
      setProgress(false);

      const content: InputContent[] = attachments.map(attachmentPart);
      if (value.trim()) content.unshift({ type: "text", text: value.trim() });
      uploadFailure = "The message could not be sent. Your draft and files are still here. Try again.";
      subscription = agent.subscribe({
        onRunErrorEvent: () => { runErrorShown = Boolean(setup); },
        onRunFailed: () => { runErrorShown = Boolean(setup); },
        onRunStartedEvent: ({ event }) => {
          if (event.runId !== runId || controller.signal.aborted) return;
          started = true;
          transfer.current = null;
          props.onInputChange?.("");
          setDraft([]);
          setSending(false);
          for (const entry of draft) {
            URL.revokeObjectURL(entry.url);
            urls.current.delete(entry.url);
          }
        },
      });
      agent.addMessage({ id: messageId, role: "user", content });
      await copilotkit.runAgent({ agent, runId });
      if (!started && !controller.signal.aborted) throw new Error("The message could not be sent. Try again.");
    } catch {
      if (!started && agent.threadId === threadId) {
        agent.setMessages(agent.messages.filter((message) => message.id !== messageId));
        if (!controller.signal.aborted && !runErrorShown) setError(uploadFailure);
      }
    } finally {
      subscription?.unsubscribe();
      window.clearTimeout(timer);
      if (transfer.current === controller) transfer.current = null;
      if (root.current && transfer.current === null) {
        setProgress(false);
        setSending(false);
      }
    }
  }

  return (
    <div ref={root} className="flex min-h-0 flex-1" onPaste={(event) => {
      const files = [...event.clipboardData.files];
      if (enabled && files.length) {
        event.preventDefault();
        add(files);
      }
    }}>
      <input ref={picker} type="file" accept={accept} multiple hidden onChange={(event) => {
        add(Array.from(event.currentTarget.files ?? []));
        event.currentTarget.value = "";
      }} />
      <Controls.Provider value={{
        actions: composerActions, showHint: showComposerHint, allowAttachments, draft, sending, progress, error,
        cancel: () => transfer.current?.abort(), remove, submit: send,
      }}>
        <ConversationChatView
          {...props}
          input={AttachmentComposer}
          onSubmitMessage={props.onSubmitMessage ? send : undefined}
          onAddFile={enabled ? () => picker.current?.click() : undefined}
          dragOver={dragOver}
          onDragOver={(event) => {
            if (enabled && event.dataTransfer.types.includes("Files")) {
              event.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false);
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            setDragOver(false);
            add(Array.from(event.dataTransfer.files));
          }}
        />
      </Controls.Provider>
    </div>
  );
}

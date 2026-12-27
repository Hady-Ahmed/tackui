import type { ErrorEvent, EventHint, StackFrame } from "@sentry/nextjs";
import type { NodeOptions } from "@sentry/node";

type TransactionEvent = Parameters<NonNullable<NodeOptions["beforeSendTransaction"]>>[0];

const ERROR_TYPES = new Set([
  "Error", "TypeError", "ReferenceError", "SyntaxError", "RangeError",
  "AggregateError", "TimeoutError", "AgentosError", "OperationalError",
]);

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export function isExpectedFailure(error: unknown): boolean {
  try {
    if (!error || typeof error !== "object") return false;
    if ("name" in error && error.name === "AbortError") return true;
    if ("digest" in error && typeof error.digest === "string" &&
        /^(NEXT_REDIRECT;|NEXT_HTTP_ERROR_FALLBACK;|NEXT_NOT_FOUND$)/.test(error.digest)) return true;
    return false;
  } catch {
    return false;
  }
}

export function serverErrorDigest(error: unknown): string | undefined {
  try {
    return error && typeof error === "object" && "digest" in error &&
      typeof error.digest === "string" && /^\d{1,20}$/.test(error.digest)
      ? error.digest : undefined;
  } catch {
    return undefined;
  }
}

function sourceFile(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const path = value.split(/[?#]/, 1)[0];
  const file = path.match(/(?:^|\/)((?:_next\/static\/|\.next\/|app\/|components\/|lib\/|scripts\/|dist\/|node_modules\/)[\w./@()[\]-]+\.(?:[cm]?js|tsx?))$/)?.[1];
  return file ? `/${file}` : undefined;
}

function safeFrame(frame: StackFrame): StackFrame {
  return {
    filename: sourceFile(frame.filename),
    abs_path: sourceFile(frame.abs_path),
    lineno: frame.lineno,
    colno: frame.colno,
    in_app: frame.in_app,
  };
}

function traceContext(contexts: ErrorEvent["contexts"]) {
  const trace = contexts?.trace;
  return trace && /^[a-f0-9]{32}$/.test(trace.trace_id ?? "") &&
    /^[a-f0-9]{16}$/.test(trace.span_id ?? "")
    ? { trace: { trace_id: trace.trace_id, span_id: trace.span_id } }
    : undefined;
}

function safeSpan(span: NonNullable<TransactionEvent["spans"]>[number]) {
  return {
    data: {},
    op: span.op && /^[a-z._-]{1,40}$/.test(span.op) ? span.op : undefined,
    span_id: span.span_id,
    trace_id: span.trace_id,
    parent_span_id: span.parent_span_id,
    start_timestamp: span.start_timestamp,
    timestamp: span.timestamp,
  };
}

export function privacyOptions(runtime: "browser" | "server" | "edge" | "mission-worker") {
  return {
    sendDefaultPii: false,
    tracePropagationTargets: [],
    beforeBreadcrumb: () => null,
    beforeSend(event: ErrorEvent, hint: EventHint): ErrorEvent | null {
      if (isExpectedFailure(hint.originalException) || event.exception?.values?.some((value) => value.type === "AbortError")) return null;
      hint.attachments = [];
      const candidate = event.tags?.["tackui.operation"];
      const operation = typeof candidate === "string" && /^\[[\w/-]+\] [a-zA-Z /()-]{1,90}$/.test(candidate)
        ? candidate : undefined;
      const digest = event.tags?.["tackui.digest"];
      const next = event.contexts?.nextjs;
      const route = typeof next?.router_path === "string" &&
        /^\/(?:[a-z0-9_/-]|\[(?:\.\.\.)?[a-zA-Z][a-zA-Z0-9]*\])+$/i.test(next.router_path)
        ? next.router_path : undefined;
      const method = event.request?.method;
      const values = event.exception?.values?.map((value) => ({
        type: value.type && ERROR_TYPES.has(value.type) ? value.type : "Error",
        value: operation ?? "Unexpected TackUI error",
        stacktrace: value.stacktrace && { frames: value.stacktrace.frames?.map(safeFrame) },
      }));
      return {
        type: undefined,
        event_id: event.event_id,
        timestamp: event.timestamp,
        platform: event.platform,
        release: event.release,
        environment: event.environment,
        level: "error",
        exception: values?.length ? { values } : undefined,
        message: values?.length ? undefined : operation ?? "Unexpected TackUI error",
        request: method && METHODS.has(method) ? { method } : undefined,
        contexts: traceContext(event.contexts),
        tags: {
          "tackui.runtime": runtime,
          ...(operation ? { "tackui.operation": operation } : {}),
          ...(route ? { "tackui.route": route } : {}),
          ...(typeof digest === "string" && /^\d{1,20}$/.test(digest) ? { "tackui.digest": digest } : {}),
        },
        debug_meta: event.debug_meta?.images ? {
          images: event.debug_meta.images.flatMap((entry) => {
            const file = "code_file" in entry ? sourceFile(entry.code_file) : undefined;
            return entry.type === "sourcemap" && file && /^[a-f0-9-]{36}$/i.test(entry.debug_id)
              ? [{ type: "sourcemap" as const, code_file: file, debug_id: entry.debug_id }] : [];
          }),
        } : undefined,
      };
    },
    beforeSendSpan: safeSpan,
    beforeSendTransaction(event: TransactionEvent, hint: EventHint): TransactionEvent {
      hint.attachments = [];
      return {
        type: "transaction",
        event_id: event.event_id,
        timestamp: event.timestamp,
        start_timestamp: event.start_timestamp,
        platform: event.platform,
        release: event.release,
        environment: event.environment,
        transaction: `TackUI ${runtime}`,
        transaction_info: { source: "custom" },
        tags: { "tackui.runtime": runtime },
        contexts: traceContext(event.contexts),
        spans: event.spans?.map((span) => safeSpan(span)),
      };
    },
  };
}

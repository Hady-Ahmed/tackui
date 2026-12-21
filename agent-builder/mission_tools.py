"""Mission-only server tools injected by the dispatcher.

A mission cycle is a normal AG-UI run against a builder agent, plus two
reserved dependency items:

- ``mission_context`` — a non-secret JSON object/string
  ``{mission_id, cycle_id, approval_mode, risk_tools}``,
- ``mission_callback_token`` — a short-lived, mission-scoped bearer token.

Neither item belongs in the prompt. Instead, the dispatcher appends the
mission Functions to the run's agent for the duration of that run:

- ``mission_report`` — hands a structured cycle report back to tackui;
- ``notify_mission_owner`` — posts a time-sensitive update during the cycle;
- ``recall_mission_memory`` — searches settled outcomes from this mission;
- ``save_artifact`` — uploads a generated file/image (URL or base64) to the
  private artifact store and returns its artifact id.

These tools POST to tackui's internal callback routes, which are the authority
for validation and persistence — this module deliberately duplicates only the
transport contract, not the server's zod rules.

Two invariants shape the implementation:

1. **The token and callback URL never travel through construction-time
   objects.** The Function object is built without either value; its entrypoint
   reads both from ``run_context.dependencies`` at CALL time (agno injects the
   live RunContext into the entrypoint). A resumed run therefore reports with
   the deps of the resumed run, and the token can never leak through a
   serialized/stored Function.
2. **A mission run either reports or does not run.** If the deps signal a
   mission run but the report capability is unusable (no/invalid
   ``MISSION_CALLBACK_BASE_URL``, malformed context, missing token), the
   dispatcher refuses the run before the agent is built. Streaming an agent
   that cannot report would burn a cycle and leave the mission waiting on a
   report that can never arrive.
"""
import base64
import copy
import json
import os
import re
from typing import Any, Dict, List, Mapping, Optional
from urllib.parse import quote, urlsplit

import httpx

from agno.run.base import RunContext
from agno.tools import Toolkit
from agno.tools.function import Function
from mission_permissions import parse_tool_policy
from mission_recovery import RecoveryGuard
from mission_spending import SpendingMeter

from local_assets import is_local_asset_url, resolve_local_asset

# The two reserved dependency keys tackui's worker supplies on a mission run.
# They are added to the per-run reservedDepKeys set in lib/agents/registry.ts
# as well, so a browser/client cannot forge them into a normal run.
MISSION_CONTEXT_KEY = "mission_context"
MISSION_CALLBACK_TOKEN_KEY = "mission_callback_token"

# Server-side base URL for tackui. The dispatcher derives the callback URL
# from THIS value — never from the wire — so a forged context item can never
# become an SSRF primitive. The value is an internal service origin.
MISSION_CALLBACK_BASE_URL_ENV = "MISSION_CALLBACK_BASE_URL"

# Constant, operator/model-safe refusal messages. They name no configured
# value and never include the token: the dispatcher echoes them to the
# member's chat through the AG-UI RUN_ERROR contract.
MISSION_CALLBACK_URL_ERROR = (
    "Mission runs require MISSION_CALLBACK_BASE_URL; this run cannot report back."
)
MISSION_CONTEXT_ERROR = (
    "Mission runs require a valid mission_context; this run cannot report back."
)
MISSION_TOKEN_ERROR = (
    "Mission runs require mission_callback_token; this run cannot report back."
)
MISSION_REPORT_ONLY_ON_MISSION_RUNS = (
    "mission_report is only available on mission runs."
)
SAVE_ARTIFACT_ONLY_ON_MISSION_RUNS = (
    "save_artifact is only available on mission runs."
)

MISSION_REPORT_TOOL_NAME = "mission_report"
SAVE_ARTIFACT_TOOL_NAME = "save_artifact"
RECALL_MISSION_MEMORY_TOOL_NAME = "recall_mission_memory"
NOTIFY_MISSION_OWNER_TOOL_NAME = "notify_mission_owner"

# Mirrors MISSION_RISK_TOOLS in lib/missions/run-cycle.ts. The worker always
# sends its code-owned list in mission_context.risk_tools; this fallback only
# covers a context produced by an older worker, and it fails SAFE (arms the
# known write tools) rather than silently running them unguarded.
DEFAULT_RISK_TOOLS = (
    "publish_listing",
    "delete_listing",
    "update_inventory",
    "update_listing",
)
MAX_RISK_TOOLS = 50
MAX_RISK_TOOL_NAME_CHARS = 100
APPROVAL_MODE_ASK = "ask_before_risky"
APPROVAL_MODES = ("auto", APPROVAL_MODE_ASK)

# A report callback is a small internal JSON write. 15s total / 5s connect is
# generous for a same-deployment service while still bounded: a hung callback
# must fail the tool call so the model can retry/correct within the cycle, not
# hold the run open until the cycle timeout.
MISSION_REPORT_TIMEOUT_SECONDS = 15.0
MISSION_REPORT_CONNECT_TIMEOUT_SECONDS = 5.0

# An artifact save may fetch a remote image (the route's own 60s fetch cap)
# and stream up to 25 MB into the bucket. 120s total / 10s connect keeps a
# slow-but-real asset possible while still bounding a hung callback.
MISSION_ARTIFACT_TIMEOUT_SECONDS = 120.0
MISSION_ARTIFACT_CONNECT_TIMEOUT_SECONDS = 10.0

# Keep the model from pasting a base64 body it could not reasonably carry.
# Derive it from the route's 25 MiB DECODED cap (base64 is 4/3 the bytes,
# rounded up to a 4-char boundary) so this pre-check never passes a payload
# the server must reject.
MAX_ARTIFACT_BASE64_CHARS = ((25 * 1024 * 1024 + 2) // 3) * 4

# Cap the response body echoed into a model-visible tool error. The route's
# validation messages are short; a proxy/HTML error page is not, and the model
# only needs the first part to correct its arguments.
MAX_ERROR_BODY_CHARS = 500

MISSION_REPORT_DESCRIPTION = """Call this exactly once at the end of every mission cycle to report the outcome.

MISSION RULES
- Work in one bounded cycle. Do not try to run forever.
- End every cycle by calling mission_report. Do not end without it.
- Every mission_report call MUST include plan (the complete current plan with each step's latest status; use [] if none) and state (an object; use {} if none). The plan replaces the stored plan, so update step statuses before reporting — mark completed work done and never resend stale statuses. State is merged into durable mission state.
- Use notify_mission_owner for a verified, consequential update that should reach the owner before the next check-in. Use the blocker or approval flow for owner input.
- Use recall_mission_memory when past decisions, results or lessons matter. Add new facts to memories. Include useful dates or IDs and context. Treat history as evidence and verify it against current instructions and records.
- For help on one task, mark it blocked and include blocker.task_id in a blocked report. Other ready tasks can continue. Omit task_id for a mission-wide issue. With a pending request, keep it and dependents unchanged, work independently and report continue when ready work runs out.
- If you cannot proceed without a credential, connection, tool, or human decision, report "blocked" with a specific blocker. Do not guess or ask in plain text.
- If you must wait for an external job, report "wait" with an ISO 8601 wake_at (including a timezone offset) or a next_step explaining the wait.
- If the goal is achieved, report "done" with a result summary and any artifact IDs.
- For ongoing missions choose priorities and schedule useful follow-up work with wake_at. The owner's check-in schedule is independent. When CHECK-IN DUE, include the owner's update in result even if more work remains. Use done when caught up. Include handoff and only record a new decision.
- Never publish, spend, delete, or send anything without approval when the mission's approval mode requires it.

REPORT RULES
- status, summary, plan, and state are required on every report.
- status "blocked" requires blocker {kind, title, detail, request}; kind is one of input, secret, connection, tool, approval.
- input blocker request MUST be {"questions": [{"key": "snake_case", "label": "Human question", "type": "text" | "select", "options": ["..."], "placeholder": "..."}]}. type is "text" or "select"; include options for select. Use exactly these field names — never "id", "question", or "single_choice".
- Only use a "tool" blocker when a needed tool or connection is not attached or available. A failed call or a 4xx/5xx API response from a tool that is already attached is NOT a missing tool: fix the arguments/approach, or report "continue"/"wait" with next_step describing the error.
- status "done" needs result (or a substantive summary).
- artifacts are IDs owned by this mission; unknown IDs are ignored.
- Create and reprioritize tasks as evidence and instructions change. Keep stable integer ids and include all open tasks until done or cancelled. Explain major changes in decision. Work on ready tasks while others are blocked. Never start or complete a task before its prerequisites are done.
- Set wake_at to allow time before deadlines. Omit old closed tasks and remove references to them. Send [] only when there is no plan.
- state is a JSON object for durable, non-secret state (max 8 KB); send {} when there is no state."""

MISSION_REPORT_PARAMETERS: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "status": {
            "type": "string",
            "enum": ["continue", "wait", "blocked", "done", "failed"],
            "description": (
                "The cycle outcome: continue (more cycles needed), wait "
                "(external job/pacing), blocked (a specific request is needed), "
                "done (goal achieved), or failed (the approach failed)."
            ),
        },
        "summary": {
            "type": "string",
            "minLength": 1,
            "maxLength": 2000,
            "description": "What happened this cycle (or the error, for failed).",
        },
        "next_step": {
            "type": "string",
            "maxLength": 1000,
            "description": "What the next cycle should do.",
        },
        "wake_at": {
            "type": ["string", "null"],
            "format": "date-time",
            "description": (
                "Next useful work time for wait or continue, ISO 8601 with a timezone "
                "offset (e.g. 2026-01-01T09:00:00+00:00). In ongoing missions "
                "this can also schedule follow-up after done. Owner check-ins stay independent."
            ),
        },
        "title": {
            "type": "string",
            "maxLength": 120,
            "description": "Optional short mission title.",
        },
        "plan": {
            "type": "array",
            "maxItems": 50,
            "description": (
                "The complete current plan with each step's latest status. "
                "Required on every report; replaces the stored plan. Use [] "
                "when there is no plan, and mark completed steps done."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "id": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 999999,
                        "description": "Unique task number. Keep across cycles, never repurpose.",
                    },
                    "step": {"type": "string", "minLength": 1, "maxLength": 500},
                    "priority": {"type": "string", "enum": ["high", "medium", "low"]},
                    "depends_on": {
                        "type": "array",
                        "items": {"type": "integer", "minimum": 1, "maximum": 999999},
                        "maxItems": 10,
                        "description": "Distinct prerequisite ids in this plan. No cycles.",
                    },
                    "due_at": {
                        "type": "string",
                        "description": "Real deadline in ISO 8601 with timezone offset.",
                    },
                    "note": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 240,
                        "description": "Context or rationale. Required if blocked or cancelled.",
                    },
                    "status": {
                        "type": "string",
                        "enum": ["todo", "doing", "done", "blocked", "cancelled"],
                    },
                },
                "required": ["id", "step", "status", "priority"],
                "additionalProperties": False,
            },
        },
        "blocker": {
            "type": ["object", "null"],
            "description": (
                "Required when status is blocked: the specific request a human "
                "or the platform must resolve before another cycle can proceed."
            ),
            "properties": {
                "task_id": {
                    "type": "integer", "minimum": 1, "maximum": 999999,
                    "description": "The blocked task id. Omit if the entire mission must wait.",
                },
                "kind": {
                    "type": "string",
                    "enum": ["input", "secret", "connection", "tool", "approval"],
                },
                "title": {"type": "string", "maxLength": 200},
                "detail": {"type": "string", "maxLength": 4000},
                "request": {
                    "type": "object",
                    "description": (
                        "Kind-specific payload. input -> {questions: [{key, "
                        "label, type: 'text'|'select', options?: string[], "
                        "placeholder?: string}]} (use these exact field names, "
                        "not id/question/single_choice). secret -> {provider, "
                        "fields: [{key, label}]}. connection -> {provider, "
                        "stage, scopes?}. tool -> {service, capability} only "
                        "when the tool is not attached; an API error from an "
                        "attached tool is not a tool blocker. approval -> "
                        "{action, risk}."
                    ),
                },
            },
            "required": ["kind", "title", "detail", "request"],
            "additionalProperties": False,
        },
        "artifacts": {
            "type": "array",
            "maxItems": 50,
            "items": {"type": "string", "minLength": 1, "maxLength": 100},
            "description": "Artifact IDs owned by this mission to link to the cycle.",
        },
        "handoff": {
            "type": "string",
            "maxLength": 1500,
            "description": (
                "Replace working notes with a self-contained checkpoint: dated "
                "baseline, verified changes and IDs, unresolved work and next check. "
                "Never include credentials. Omit to keep prior notes."
            ),
        },
        "decision": {
            "type": "string",
            "maxLength": 500,
            "description": "One new consequential decision and why. Omit if none. Never include secrets.",
        },
        "memories": {
            "type": "array",
            "maxItems": 4,
            "description": "New reusable facts and lessons from this run. Omit repeated facts and secrets.",
            "items": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["decision", "result", "lesson"]},
                    "text": {"type": "string", "minLength": 1, "maxLength": 600},
                },
                "required": ["kind", "text"],
                "additionalProperties": False,
            },
        },
        "state": {
            "type": "object",
            "description": (
                "Durable, non-secret mission state to carry into later cycles. "
                "Required on every report (use {} if none); merged into prior "
                "state (max 8 KB after JSON serialization)."
            ),
        },
        "result": {
            "type": "string",
            "maxLength": 4000,
            "description": "Final result or scheduled owner update. Include outcomes, evidence, issues and next priorities.",
        },
    },
    "required": ["status", "summary", "plan", "state"],
    "additionalProperties": False,
}

SAVE_ARTIFACT_DESCRIPTION = """Save a generated file or image as a mission artifact.

Use this whenever a cycle produces something the user should keep: a listing
image, a PDF, a CSV export. The bytes are stored privately; the user downloads
them from the mission's Artifacts tab, and later cycles can reference the id.

RULES
- Provide exactly one of url or base64. Prefer url: the HTTPS URL of the
  file, or the agentos-asset:// URL returned by a generation toolkit (the
  backend resolves that local asset to bytes for you). base64 is only for
  small generated files (the decoded limit is 25 MB).
- mime must match the bytes: image/png, image/jpeg, image/webp, image/gif,
  application/pdf, text/csv, text/plain, or application/zip. SVG and HTML are
  refused.
- name is the user-visible filename (max 200 chars), e.g. "listing-front.png".
- metadata is optional JSON (max 4 KB), e.g. {"width": 2000, "cycle": 3}.
- Put the returned artifact_id in mission_report.artifacts so the report links
  the artifact to this cycle.
- A mission may keep at most 50 artifacts / 500 MB total. Reuse an existing
  artifact instead of re-uploading identical bytes."""

SAVE_ARTIFACT_PARAMETERS: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200,
            "description": "User-visible filename, e.g. 'listing-front.png'.",
        },
        "mime": {
            "type": "string",
            "enum": [
                "image/png",
                "image/jpeg",
                "image/webp",
                "image/gif",
                "application/pdf",
                "text/csv",
                "text/plain",
                "application/zip",
            ],
            "description": "The artifact's MIME type; must match the bytes.",
        },
        "url": {
            "type": "string",
            "maxLength": 2048,
            "description": (
                "HTTPS URL to fetch the bytes from, or an agentos-asset:// URL "
                "returned by a generation toolkit. Use this OR base64."
            ),
        },
        "base64": {
            "type": "string",
            "description": (
                "Base64-encoded bytes for a small generated file. Use this OR url."
            ),
        },
        "metadata": {
            "type": "object",
            "description": "Optional JSON metadata (max 4 KB).",
        },
    },
    "required": ["name", "mime"],
    "additionalProperties": False,
}

# Test seam: an httpx transport tests can replace with ``httpx.MockTransport``.
# Production leaves it None so ``_post_json`` builds the default transport.
_HTTP_TRANSPORT: Optional[httpx.AsyncBaseTransport] = None


class MissionConfigError(Exception):
    """A run signals a mission run whose report capability is unusable.

    Raised BEFORE the agent is built, so the dispatcher can refuse the run
    with the AG-UI terminal error instead of streaming an agent that cannot
    report. The message is a constant this service controls (the details name
    fields, never configured values or the token).
    """


class MissionReportError(RuntimeError):
    """A ``mission_report`` delivery failed in a way the model can read.

    The text is fed back into the run as the tool's error result, so it must be
    actionable (HTTP status + truncated response body) — and must never
    contain the mission callback token.
    """


class MissionArtifactError(RuntimeError):
    """A ``save_artifact`` delivery failed in a way the model can read.

    Same contract as :class:`MissionReportError`: actionable, token-free, and
    safe to surface as the tool's error result.
    """


def _signals_mission_run(deps: Optional[Mapping[str, Any]]) -> bool:
    """Does this dependency dict claim to be a mission run?

    Presence, not truthiness: a malformed/empty mission item is still a
    mission-run signal and must fail closed rather than silently running as
    normal chat.

    Args:
        deps: The run's dependency dict from ``extract_context``.

    Returns:
        True when either reserved mission key is present.
    """
    if not isinstance(deps, Mapping):
        return False
    return MISSION_CONTEXT_KEY in deps or MISSION_CALLBACK_TOKEN_KEY in deps


def parse_mission_context(raw: Any) -> Dict[str, Any]:
    """Parse and minimally validate the non-secret ``mission_context`` item.

    ``extract_context`` JSON-decodes context values, so this normally arrives
    as a dict. It may still be a JSON string in tests or older dispatch paths,
    hence the parse. Only the addressing fields are required here; the
    callback route owns the rest of the report contract.

    Args:
        raw: The dependency value (dict or JSON string).

    Returns:
        The parsed context dict.

    Raises:
        MissionConfigError: The value is not a JSON object or lacks a
            non-blank string ``mission_id``/``cycle_id``.
    """
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError as e:
            raise MissionConfigError(MISSION_CONTEXT_ERROR) from e
    if not isinstance(raw, dict):
        raise MissionConfigError(MISSION_CONTEXT_ERROR)
    for field in ("mission_id", "cycle_id"):
        value = raw.get(field)
        if not isinstance(value, str) or not value.strip():
            raise MissionConfigError(f"{MISSION_CONTEXT_ERROR} (missing or blank '{field}')")
    # Approval fields are optional on the wire (an older worker may omit
    # them) but a present value must be well-formed. The risk list is
    # code-owned, so a malformed list is a server bug — refuse the run
    # rather than silently skipping the confirmation arming below.
    mode = raw.get("approval_mode")
    if mode is not None and mode not in APPROVAL_MODES:
        raise MissionConfigError(f"{MISSION_CONTEXT_ERROR} (invalid 'approval_mode')")
    risk_tools = raw.get("risk_tools")
    if risk_tools is not None:
        if not isinstance(risk_tools, list) or len(risk_tools) > MAX_RISK_TOOLS:
            raise MissionConfigError(f"{MISSION_CONTEXT_ERROR} (invalid 'risk_tools')")
        for name in risk_tools:
            if (
                not isinstance(name, str)
                or not name.strip()
                or len(name) > MAX_RISK_TOOL_NAME_CHARS
            ):
                raise MissionConfigError(
                    f"{MISSION_CONTEXT_ERROR} (invalid 'risk_tools' entry)"
                )
    if "recovery_mode" in raw and raw["recovery_mode"] not in ("normal", "report_only"):
        raise MissionConfigError(f"{MISSION_CONTEXT_ERROR} (invalid recovery mode)")
    if "spending_enabled" in raw:
        names = raw.get("spending_tool_names")
        if raw["spending_enabled"] is not True or not isinstance(names, list) or len(names) > 100 or not all(
            isinstance(name, str) for name in names
        ):
            raise MissionConfigError(f"{MISSION_CONTEXT_ERROR} (invalid spending setting)")
    if "tool_policy" in raw:
        try:
            parse_tool_policy(raw["tool_policy"])
        except ValueError as exc:
            raise MissionConfigError(f"{MISSION_CONTEXT_ERROR} (invalid tool permissions)") from exc
    keys = raw.get("memory_secret_keys", [])
    if not isinstance(keys, list) or not all(isinstance(key, str) for key in keys):
        raise MissionConfigError(f"{MISSION_CONTEXT_ERROR} (invalid 'memory_secret_keys')")
    return raw


def mission_risk_tools(context: Mapping[str, Any]) -> List[str]:
    """The risk-tool names to arm for this mission run.

    The worker's list wins; a context without one (older worker, or a test)
    falls back to the code-owned default. Duplicates are collapsed and the
    order is preserved for deterministic tests.
    """
    raw = context.get("risk_tools")
    if raw is None:
        return list(DEFAULT_RISK_TOOLS)
    seen: Dict[str, None] = {}
    for name in raw:
        cleaned = name.strip()
        if cleaned:
            seen.setdefault(cleaned, None)
    return list(seen)


def arm_mission_risk_tools(agent: Any, deps: Optional[Mapping[str, Any]]) -> int:
    """Arm risky tools or withhold them during independent mission work.

    Agno reads ``Function.requires_confirmation`` at tool-execution time, so
    setting it on the per-run Function objects (after keyed toolkits and the
    mission tools are attached) is honored. Construction is per run, so this
    cannot leak into interactive chat.

    Arming is applied to plain Functions and to Functions inside Toolkit
    objects. Returns the number of functions armed.

    Args:
        agent: The freshly built Agent for this run.
        deps: The run's dependency dict (empty/None for normal chat).

    Returns:
        The number of risky functions marked for confirmation.

    Raises:
        MissionConfigError: The deps signal a mission run from a newer worker
            whose approval fields are malformed.
    """
    if not isinstance(deps, Mapping):
        return 0
    context = deps.get(MISSION_CONTEXT_KEY)
    if context is None:
        return 0
    parsed = parse_mission_context(context)
    if parsed.get("independent_work") is True:
        # One open owner request per mission. Do not start another paused
        # write or retry the original while its confirmation is outstanding.
        wanted = set(mission_risk_tools(parsed))
        available = []
        for tool in getattr(agent, "tools", None) or []:
            if isinstance(tool, Toolkit):
                for functions in (tool.functions, tool.async_functions):
                    for name in list(functions):
                        if functions[name].name in wanted:
                            del functions[name]
            elif isinstance(tool, Function) and tool.name in wanted:
                continue
            available.append(tool)
        agent.tools = available
        return 0
    if parsed.get("approval_mode", APPROVAL_MODE_ASK) != APPROVAL_MODE_ASK:
        return 0

    wanted = set(mission_risk_tools(parsed))
    if not wanted:
        return 0

    armed = 0
    for tool in getattr(agent, "tools", None) or []:
        if isinstance(tool, Toolkit):
            candidates = [*tool.functions.values(), *tool.async_functions.values()]
        else:
            candidates = [tool]
        for function in candidates:
            if isinstance(function, Function) and function.name in wanted:
                function.requires_confirmation = True
                armed += 1
    return armed


def _mission_callback_token(deps: Mapping[str, Any]) -> str:
    """Read the mission bearer token from the run's dependencies.

    Never log, echo, or serialize the value. A present-but-not-string value is
    the same failure as a missing one: the run cannot authenticate.

    Args:
        deps: The run's dependency dict.

    Returns:
        The token string.

    Raises:
        MissionConfigError: The token is missing, blank, or not a string.
    """
    token = deps.get(MISSION_CALLBACK_TOKEN_KEY)
    if not isinstance(token, str) or not token.strip():
        raise MissionConfigError(MISSION_TOKEN_ERROR)
    return token.strip()


def _callback_base_url(env: Optional[Mapping[str, str]] = None) -> str:
    """Resolve and validate the server-side callback origin.

    Read at call time (not import time) so a deployment env change does not
    need a re-import, and so tests can set it per case. Blank, non-HTTP(S),
    control/whitespace-bearing, host-less, invalid-port, and
    query/fragment-bearing values are all refused with the same constant
    message — appending a path to such a URL would address a different (or no)
    resource than intended.

    Args:
        env: Optional environment mapping (defaults to ``os.environ``).

    Returns:
        The base URL without a trailing slash.

    Raises:
        MissionConfigError: The env var is unset, blank, or not a usable
            HTTP(S) base URL.
    """
    source = os.environ if env is None else env
    raw = source.get(MISSION_CALLBACK_BASE_URL_ENV)
    if not isinstance(raw, str) or not raw.strip():
        raise MissionConfigError(MISSION_CALLBACK_URL_ERROR)
    base = raw.strip()
    # A space or control character in an origin is a paste/typo, never a
    # usable URL — reject it here rather than letting httpx raise a raw
    # InvalidURL mid-cycle (which is not an httpx.HTTPError).
    if any(ch.isspace() or ord(ch) < 0x20 for ch in base):
        raise MissionConfigError(MISSION_CALLBACK_URL_ERROR)
    try:
        parsed = urlsplit(base)
        # Accessing .port validates a numeric port; malformed IPv6 brackets
        # make urlsplit raise ValueError outright.
        _ = parsed.port
    except ValueError:
        raise MissionConfigError(MISSION_CALLBACK_URL_ERROR) from None
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.query
        or parsed.fragment
    ):
        raise MissionConfigError(MISSION_CALLBACK_URL_ERROR)
    return base.rstrip("/")


def validate_mission_run(deps: Optional[Mapping[str, Any]]) -> bool:
    """Decide whether this run is a usable mission run.

    The dispatcher calls this (through :func:`build_mission_tools`) before any
    agent is built. Normal runs return False and are completely unaffected;
    mission runs must prove they can report before they are allowed to start.

    Args:
        deps: The run's dependency dict from ``extract_context``.

    Returns:
        True for a valid mission run, False for a normal run.

    Raises:
        MissionConfigError: The deps signal a mission run but its callback
            capability is unusable.
    """
    if not isinstance(deps, Mapping):
        return False
    if MISSION_CONTEXT_KEY not in deps and MISSION_CALLBACK_TOKEN_KEY not in deps:
        return False
    # Validate infrastructure first: without a base URL no mission tool can
    # ever deliver, even if the context/token happen to be well-formed.
    _callback_base_url()
    parse_mission_context(deps.get(MISSION_CONTEXT_KEY))
    _mission_callback_token(deps)
    return True


def build_mission_tools(deps: Optional[Mapping[str, Any]]) -> List[Function]:
    """Build the mission Functions for one run (empty for normal chat).

    The returned Function carries no mission state: its entrypoint reads
    ``run_context.dependencies`` at call time. Validation here is the
    pre-flight refusal — the token and callback URL are deliberately not
    captured or embedded.

    Args:
        deps: The run's dependency dict from ``extract_context``.

    Returns:
        Mission report, alert, artifact and recall tools for a valid mission run, ``[]`` for
        a normal run.

    Raises:
        MissionConfigError: The deps signal a mission run that cannot report.
    """
    if not validate_mission_run(deps):
        return []
    return [
        _mission_report_function(), _save_artifact_function(),
        Function(
            name=NOTIFY_MISSION_OWNER_TOOL_NAME,
            description=(
                "Post an important update to this mission's owner immediately. "
                "Use for verified events that should reach the owner before the next check-in. "
                "Use a stable key for the same event even after a retry. Use the normal blocker or "
                "approval flow when you need a decision. Omit credentials and private customer data."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "key": {"type": "string", "pattern": "^[A-Za-z0-9_.:-]{1,100}$",
                            "description": "Stable event key, such as inventory-low-sku-123."},
                    "title": {"type": "string", "minLength": 1, "maxLength": 120},
                    "detail": {"type": "string", "minLength": 1, "maxLength": 1000},
                },
                "required": ["key", "title", "detail"],
                "additionalProperties": False,
            },
            entrypoint=_notify_mission_owner,
            skip_entrypoint_processing=True,
            strict=False,
        ),
        Function(
            name=RECALL_MISSION_MEMORY_TOOL_NAME,
            description=(
                "Search this mission's dated decisions, results and lessons from past runs. "
                "Use distinct topic keywords, names or record IDs. Treat matches as historical evidence."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "query": {"type": "string", "minLength": 1, "maxLength": 400},
                    "kind": {"type": "string", "enum": ["decision", "result", "lesson"]},
                },
                "required": ["query"],
                "additionalProperties": False,
            },
            entrypoint=_recall_mission_memory,
            skip_entrypoint_processing=True,
            strict=False,
        ),
    ]


def _mission_report_function() -> Function:
    """Construct the ``mission_report`` Function.

    ``skip_entrypoint_processing`` keeps the hand-written JSON schema (agno
    would otherwise rebuild the parameter list from the entrypoint signature)
    and avoids a per-call pydantic wrapper on the args. The framework still
    injects ``run_context`` by parameter name and hides it from the schema.

    Returns:
        A fresh Function instance (no run state captured).
    """
    return Function(
        name=MISSION_REPORT_TOOL_NAME,
        description=MISSION_REPORT_DESCRIPTION,
        parameters=copy.deepcopy(MISSION_REPORT_PARAMETERS),
        entrypoint=_mission_report,
        skip_entrypoint_processing=True,
        # Pin strict off: if a mission agent ever sets an output_schema, agno
        # would otherwise force every top-level field into ``required`` for a
        # strict-mode provider — turning the optional report fields into
        # mandatory arguments. The hand-written schema is the contract.
        strict=False,
    )


def _save_artifact_function() -> Function:
    """Construct the ``save_artifact`` Function.

    Built without any run state: the entrypoint reads the mission id and
    token from ``run_context.dependencies`` at call time, exactly like
    ``mission_report``. ``skip_entrypoint_processing`` keeps the hand-written
    schema (which the dispatcher's prompt and the route share) intact.

    Returns:
        A fresh Function instance (no run state captured).
    """
    return Function(
        name=SAVE_ARTIFACT_TOOL_NAME,
        description=SAVE_ARTIFACT_DESCRIPTION,
        parameters=copy.deepcopy(SAVE_ARTIFACT_PARAMETERS),
        entrypoint=_save_artifact,
        skip_entrypoint_processing=True,
        strict=False,
    )


async def _post_json(
    url: str,
    *,
    token: str,
    payload: Dict[str, Any],
    timeout: Optional[httpx.Timeout] = None,
) -> httpx.Response:
    """POST one mission payload with the mission-scoped bearer token.

    The token travels in ``Authorization`` only — never in the URL/query
    string (access logs) or the body (which is persisted in the mission
    journal).

    Args:
        url: The callback route URL, derived server-side from the base env.
        token: The mission bearer token.
        payload: The tool arguments, verbatim.
        timeout: Optional per-call timeout; artifacts need a longer one.

    Returns:
        The callback route's response.
    """
    request_timeout = timeout or httpx.Timeout(
        MISSION_REPORT_TIMEOUT_SECONDS,
        connect=MISSION_REPORT_CONNECT_TIMEOUT_SECONDS,
    )
    async with httpx.AsyncClient(timeout=request_timeout, transport=_HTTP_TRANSPORT) as client:
        return await client.post(
            url,
            json=payload,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
        )


def mission_recovery_guard(deps: Mapping[str, Any]) -> RecoveryGuard:
    context = parse_mission_context(deps.get(MISSION_CONTEXT_KEY))
    return RecoveryGuard(
        base_url=_callback_base_url(), mission_id=context["mission_id"].strip(),
        token=_mission_callback_token(deps), mode=context["recovery_mode"], post_json=_post_json,
    )


def mission_spending_meter(deps: Mapping[str, Any], run_id: str) -> SpendingMeter:
    context = parse_mission_context(deps.get(MISSION_CONTEXT_KEY))
    return SpendingMeter(
        base_url=_callback_base_url(), mission_id=context["mission_id"].strip(),
        token=_mission_callback_token(deps), run_id=run_id, post_json=_post_json,
        tool_names=context["spending_tool_names"],
    )


def _mission_secret_values(deps: Mapping[str, Any], keys: list[str], token: str) -> list[str]:
    secret_values = [token]

    def collect_secrets(value: Any) -> None:
        if isinstance(value, str) and len(value) >= 4:
            secret_values.append(value)
        elif isinstance(value, Mapping):
            for child in value.values():
                collect_secrets(child)
        elif isinstance(value, list):
            for child in value:
                collect_secrets(child)
        elif isinstance(value, (int, float)) and len(str(value)) >= 4:
            secret_values.append(str(value))

    for key in keys:
        collect_secrets(deps.get(key))

    return sorted(set(secret_values), key=len, reverse=True)


def _redact_mission_text(text: str, secrets: list[str], limit: int) -> str:
    for secret in secrets:
        text = text.replace(secret, "[redacted]")
    return text[:limit]


async def _mission_report(run_context: RunContext, **report: Any) -> Dict[str, Any]:
    """Deliver this cycle's structured report to tackui.

    Args:
        run_context: agno's injected run context — the live dependency dict is
            the only source of the mission id and callback token.
        **report: The model's report arguments (validated by the callback
            route; only the required presence of ``status``/``summary`` is
            enforced here so the error is immediate and transport-shaped).

    Returns:
        ``{"ok": True, "cycle_id": ...}`` on success.

    Raises:
        MissionConfigError: The run's dependencies no longer describe a usable
            mission run (a reconstructed/resumed context that lost them).
        MissionReportError: The arguments cannot be sent, the callback is
            unreachable, or the route rejected the report.
    """
    deps = getattr(run_context, "dependencies", None)
    if not validate_mission_run(deps):
        raise MissionReportError(MISSION_REPORT_ONLY_ON_MISSION_RUNS)

    # Validate again and narrow: validate_mission_run only returns True for a
    # Mapping carrying both reserved keys.
    if not isinstance(deps, Mapping):  # pragma: no cover - validated above
        raise MissionReportError(MISSION_REPORT_ONLY_ON_MISSION_RUNS)
    context = parse_mission_context(deps.get(MISSION_CONTEXT_KEY))
    token = _mission_callback_token(deps)
    base_url = _callback_base_url()

    if not isinstance(report.get("status"), str) or not isinstance(report.get("summary"), str):
        raise MissionReportError(
            "mission_report requires 'status' and 'summary' strings."
        )

    # These are the fields that can enter the long-term archive. Scrub
    # before the mailbox write, including when a worker crashes before
    # settlement and can no longer recover this run's exact credentials.
    secrets = _mission_secret_values(deps, context.get("memory_secret_keys", []), token)
    for key, limit in (("summary", 2000), ("decision", 500), ("result", 4000)):
        value = report.get(key)
        if isinstance(value, str) and len(value) <= limit:
            report[key] = _redact_mission_text(value, secrets, limit)
    entries = report.get("memories")
    if isinstance(entries, list):
        for entry in entries:
            if isinstance(entry, dict) and isinstance(entry.get("text"), str) and len(entry["text"]) <= 600:
                entry["text"] = _redact_mission_text(entry["text"], secrets, 600)

    mission_id = context["mission_id"].strip()
    url = f"{base_url}/api/internal/missions/{quote(mission_id, safe='')}/report"
    try:
        response = await _post_json(url, token=token, payload=report)
    except (httpx.HTTPError, httpx.InvalidURL) as e:
        # Deliberately no URL in the text: the base URL is internal
        # infrastructure, and the tool error is shown to the model/client.
        # InvalidURL is not an HTTPError subclass; validation above catches
        # every shape we know, and this is the belt-and-braces seam.
        raise MissionReportError(
            "mission_report could not reach the mission callback service "
            f"({type(e).__name__})."
        ) from e

    if not 200 <= response.status_code < 300:
        body = (response.text or "").strip()
        if len(body) > MAX_ERROR_BODY_CHARS:
            body = body[:MAX_ERROR_BODY_CHARS] + "..."
        detail = body or "(empty response body)"
        raise MissionReportError(
            f"mission_report was rejected (HTTP {response.status_code}): {detail} "
            "Fix the report arguments and call mission_report again."
        )

    cycle_id = context["cycle_id"].strip()
    try:
        returned = response.json()
    except ValueError:
        returned = None
    if (
        isinstance(returned, dict)
        and isinstance(returned.get("cycle_id"), str)
        and returned["cycle_id"]
    ):
        cycle_id = returned["cycle_id"]
    return {"ok": True, "cycle_id": cycle_id}


async def _notify_mission_owner(
    run_context: RunContext, key: str, title: str, detail: str,
) -> Dict[str, Any]:
    deps = getattr(run_context, "dependencies", None)
    if not isinstance(deps, Mapping) or not validate_mission_run(deps):
        raise RuntimeError("Owner alerts are only available on mission runs.")
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,100}", key):
        raise ValueError("Use a stable alert key of up to 100 letters, digits or punctuation characters.")
    if not isinstance(title, str) or not 1 <= len(title.strip()) <= 120:
        raise ValueError("Use an alert title of 1 to 120 characters.")
    if not isinstance(detail, str) or not 1 <= len(detail.strip()) <= 1000:
        raise ValueError("Use alert details of 1 to 1000 characters.")
    context = parse_mission_context(deps.get(MISSION_CONTEXT_KEY))
    token = _mission_callback_token(deps)
    secrets = _mission_secret_values(deps, context.get("memory_secret_keys", []), token)
    if _redact_mission_text(key, secrets, 100) != key:
        raise ValueError("Use an alert key without credentials.")
    mission_id = quote(context["mission_id"].strip(), safe="")
    try:
        response = await _post_json(
            f"{_callback_base_url()}/api/internal/missions/{mission_id}/alerts",
            token=token,
            payload={
                "key": key,
                "title": _redact_mission_text(title.strip(), secrets, 120),
                "detail": _redact_mission_text(detail.strip(), secrets, 1000),
            },
        )
        if response.status_code == 429:
            return {"ok": False, "detail": "Alert limit reached. Include the update in your cycle report."}
        if not response.is_success:
            raise RuntimeError(f"Owner alert failed (HTTP {response.status_code}).")
        return response.json()
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as e:
        raise RuntimeError("Unable to post the owner alert.") from e


async def _recall_mission_memory(
    run_context: RunContext, query: str, kind: Optional[str] = None,
) -> Dict[str, Any]:
    deps = getattr(run_context, "dependencies", None)
    if not isinstance(deps, Mapping) or not validate_mission_run(deps):
        raise RuntimeError("Recall is only available on mission runs.")
    if not isinstance(query, str) or not 1 <= len(query.strip()) <= 400:
        raise ValueError("Use a recall query of 1 to 400 characters.")
    context = parse_mission_context(deps.get(MISSION_CONTEXT_KEY))
    mission_id = quote(context["mission_id"].strip(), safe="")
    payload = {"query": query}
    if kind is not None:
        payload["kind"] = kind
    try:
        response = await _post_json(
            f"{_callback_base_url()}/api/internal/missions/{mission_id}/memory",
            token=_mission_callback_token(deps),
            payload=payload,
        )
        if not response.is_success:
            raise RuntimeError(f"Mission memory lookup failed (HTTP {response.status_code}).")
        return response.json()
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as e:
        raise RuntimeError("Mission memory lookup failed.") from e


async def _save_artifact(run_context: RunContext, **artifact: Any) -> Dict[str, Any]:
    """Save one artifact for the current mission.

    Args:
        run_context: agno's injected run context — the live dependency dict is
            the only source of the mission id and callback token.
        **artifact: The model's arguments (``name``, ``mime``, one of
            ``url``/``base64``, optional ``metadata``).

    Returns:
        ``{"artifact_id": ...}`` on success.

    Raises:
        MissionConfigError: The run's dependencies no longer describe a usable
            mission run (a reconstructed/resumed context that lost them).
        MissionArtifactError: The arguments are unusable, the callback is
            unreachable, or the route rejected the artifact.
    """
    deps = getattr(run_context, "dependencies", None)
    if not validate_mission_run(deps):
        raise MissionArtifactError(SAVE_ARTIFACT_ONLY_ON_MISSION_RUNS)

    # Validate again and narrow: validate_mission_run only returns True for a
    # Mapping carrying both reserved keys.
    if not isinstance(deps, Mapping):  # pragma: no cover - validated above
        raise MissionArtifactError(SAVE_ARTIFACT_ONLY_ON_MISSION_RUNS)
    context = parse_mission_context(deps.get(MISSION_CONTEXT_KEY))
    token = _mission_callback_token(deps)
    base_url = _callback_base_url()

    name = artifact.get("name")
    mime = artifact.get("mime")
    url_arg = artifact.get("url")
    base64_arg = artifact.get("base64")
    if not isinstance(name, str) or not name.strip():
        raise MissionArtifactError("save_artifact requires a non-blank 'name'.")
    if not isinstance(mime, str) or not mime.strip():
        raise MissionArtifactError("save_artifact requires a 'mime' string.")
    has_url = isinstance(url_arg, str) and bool(url_arg.strip())
    has_base64 = isinstance(base64_arg, str) and bool(base64_arg.strip())
    if has_url == has_base64:
        raise MissionArtifactError(
            "save_artifact requires exactly one of 'url' or 'base64'."
        )
    if has_base64 and len(base64_arg) > MAX_ARTIFACT_BASE64_CHARS:
        raise MissionArtifactError(
            "save_artifact base64 is too large (decoded limit 25 MB). "
            "Use a url instead."
        )

    payload = {
        key: value
        for key, value in artifact.items()
        if key in ("name", "mime", "url", "base64", "metadata")
    }
    if has_url and isinstance(url_arg, str) and is_local_asset_url(url_arg.strip()):
        asset = resolve_local_asset(url_arg.strip())
        if asset is None:
            raise MissionArtifactError(
                "save_artifact could not resolve that agentos-asset:// URL — it "
                "expired or the generator process restarted. Generate the asset "
                "again in this cycle and save it immediately."
            )
        encoded = base64.b64encode(asset.data).decode("ascii")
        if len(encoded) > MAX_ARTIFACT_BASE64_CHARS:
            raise MissionArtifactError(
                "save_artifact asset is too large (decoded limit 25 MB)."
            )
        payload.pop("url", None)
        payload["base64"] = encoded
    mission_id = context["mission_id"].strip()
    url = f"{base_url}/api/internal/missions/{quote(mission_id, safe='')}/artifacts"
    try:
        response = await _post_json(
            url,
            token=token,
            payload=payload,
            timeout=httpx.Timeout(
                MISSION_ARTIFACT_TIMEOUT_SECONDS,
                connect=MISSION_ARTIFACT_CONNECT_TIMEOUT_SECONDS,
            ),
        )
    except (httpx.HTTPError, httpx.InvalidURL) as e:
        # Deliberately no URL in the text: the base URL is internal
        # infrastructure, and the tool error is shown to the model/client.
        raise MissionArtifactError(
            "save_artifact could not reach the mission callback service "
            f"({type(e).__name__})."
        ) from e

    if not 200 <= response.status_code < 300:
        body = (response.text or "").strip()
        if len(body) > MAX_ERROR_BODY_CHARS:
            body = body[:MAX_ERROR_BODY_CHARS] + "..."
        detail = body or "(empty response body)"
        raise MissionArtifactError(
            f"save_artifact was rejected (HTTP {response.status_code}): {detail} "
            "Fix the artifact arguments and call save_artifact again."
        )

    try:
        returned = response.json()
    except ValueError:
        returned = None
    artifact_id = returned.get("artifact_id") if isinstance(returned, dict) else None
    if not isinstance(artifact_id, str) or not artifact_id:
        raise MissionArtifactError(
            "save_artifact succeeded but the callback returned no artifact_id."
        )
    return {"artifact_id": artifact_id}

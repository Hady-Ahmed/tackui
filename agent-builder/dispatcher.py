"""Dynamic AG-UI dispatch for stored (remotely-created) agent components.

The stock AGUI interface binds ONE code-defined agent at boot. Components
created at runtime via POST /components need a dispatcher instead: this module
mounts ``POST /agui/{agent_id}``, which

1. resolves the caller's identity SERVER-SIDE (JWT sub via the user-scope
   machinery — a client's forwarded ``user_id`` is ignored for authenticated
   callers, exactly like the stock router),
2. loads the component's current PUBLISHED config (drafts are invisible),
3. builds a fresh Agent per run (request isolation — Agno's own pattern),
4. attaches per-run MCP connectors from the run's dependencies — only ids
   the component's stored config declares; anything else is refused,
5. installs keyed-toolkit functions per run: toolkits with a credential
   contract are constructed fresh with the run's resolved keys (runner keys
   win, platform env keys fall back) and their referenced functions are
   appended after rehydration — the shared registry holds only keyless
   toolkits,
6. attaches the component's knowledge corpus per run when the stored config
   declares one: the reference is stripped BEFORE rehydration (agno's
   registry lookup would fail open and silently run without knowledge) and
   a fresh Knowledge instance is built with the RUNNER's embedding key —
   deliberately no platform-env fallback (BYOK-only) — and
7. streams AG-UI events with the run's credentials installed for the
   duration of the stream.

The Mission route shares the streaming machinery. It builds a fresh Agent
from the Mission's run configuration and applies explicit tool selections
after discovery, including on approval resume.

Deliberate divergence from the stock AG-UI router: dependencies are NOT
appended to the user message (``add_dependencies_to_context`` stays False).
The stock router assumes dependencies are display context for the model;
in this deployment they carry secrets (API keys) that must never enter the
prompt.
"""
import asyncio
import contextlib
import functools
import copy
import json
import os
import uuid
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

import anyio

from data_sources.toolkit import DATA_SOURCE_DEP, QueryError, toolkit_for_run

from ag_ui.core import (
    CustomEvent, EventType, RunAgentInput, RunErrorEvent, RunFinishedInterruptOutcome, RunStartedEvent, StateSnapshotEvent, ToolCallResultEvent, ToolCallStartEvent,
)
from ag_ui.encoder import EventEncoder
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy.exc import OperationalError

from models import (
    FREE_ROUTER_BINDING, FREE_ROUTER_DEP_KEY, FREE_ROUTER_LIMIT_MESSAGE, FREE_ROUTER_LIMIT_REACHED,
    FREE_ROUTER_MODEL, FREE_ROUTER_PROVIDER, MODEL_API_KEY_REJECTED, FreeOpenRouter, FreeRouterRateLimitError,
    SavedModelApiKeyRejected, build_free_router,
)
from telemetry import capture_failure, mute_run_logs, restore_run_logs

from agno.agent import Agent
from agno.knowledge.knowledge import Knowledge
from agno.models.message import Message
from agno.os.interfaces.agui.input import (
    extract_context,
    extract_media,
    extract_tool_messages,
    extract_user_input,
    parse_client_tools,
    validate_state,
)
from agno.os.interfaces.agui.resume import resume_paused_run
from agno.os.interfaces.agui.stream import async_stream_agno_response_as_agui_events
from agno.os.middleware.user_scope import assert_session_writable, caller_is_admin, resolve_run_user_id
from agno.os.app import AgentOS
from agno.run.base import RunContext
from agno.run.agent import RunPausedEvent
from agno.tools.function import Function
from agno.utils.log import log_error, log_warning

from catalog_state import CatalogState
from chat_images import ChatImages
from credentials import resolve_from_deps, reset_run_credentials, set_run_credentials
from composio_apps import (
    REQUEST_MISSION_APP_ACTION, AppSetupError, chat_app_session, is_mission_app_action, mission_app_bundle_tools,
    mission_app_functions,
)

# Imported MODULE-style, deliberately: the knowledge factory is this file's
# test seam — tests monkeypatch ``knowledge.build_knowledge_for`` and the
# call below must resolve the attribute at call time (a ``from knowledge
# import build_knowledge_for`` would pin the original past the patch).
import knowledge as knowledge_store
from chat_citations import CITATION_INSTRUCTIONS, ReplyCitations
from direct_web_search import (
    MAX_CALLS, WEB_SEARCH_CONTEXT, WEB_SEARCH_INSTRUCTIONS, build_web_search, retry_without_web_search,
)

# Same module-style import: the mission tool factory is the seam tests
# monkeypatch, and the dispatcher must see the patched version at run time.
import mission_tools
from mission_permissions import enforce_mission_tools, parse_selected_tools
from chat_approvals import (
    ChatApprovalError, ChatToolApprovals, apply_chat_tool_approvals, chat_resume_messages, make_chat_interrupt,
)
from tool_permissions import CHAT_ASK_PREFIX
from mission_recovery import RecoveryGuard, UNCERTAIN_TOOL_OUTCOME

# Cap for each MCP connector handshake during run attach. A hung endpoint
# (unreachable host, silent drop) must not hold the run start indefinitely —
# the member sees a spinner and the concurrent-run slot stays occupied.
# Overridable for slow internal networks; 20s comfortably covers a healthy
# streamable-HTTP handshake (connect + initialize + tools/list).
# Parsed defensively: a typo'd value ("20s", empty) must fall back to the
# default, not crash the service at import time.
try:
    MCP_ATTACH_TIMEOUT_SECONDS = float(os.environ.get("MCP_ATTACH_TIMEOUT_SECONDS", "20"))
except ValueError:
    MCP_ATTACH_TIMEOUT_SECONDS = 20.0


def plan_per_run_tools(
    config: Dict[str, Any],
    fn_index: Dict[str, Any],
    deps: Optional[Dict[str, Any]],
    *, require_run_credentials: bool = False,
) -> Tuple[Dict[str, Any], List[Function]]:
    """Split stored-config tools into registry-resolved and per-run-constructed.

    Keyed toolkits (those with a credential contract) are NEVER instantiated
    as shared registry members — a shared toolkit cannot serve many runners'
    different keys. Instead their function references are stripped from the
    stored config before rehydration, and fresh toolkit instances are built
    here with the run's resolved credentials passed to the stock constructor
    (runner key wins per credential, platform env key falls back). A missing
    credential skips that toolkit's functions with a warning — the client's
    pre-run gate is the real guard.

    Config tool references that match no enabled catalog function are also
    stripped (disabling a catalog entry stops existing agents from running
    it). Function-config-shaped dicts (``name`` + ``parameters`` with no
    provider-native markers) are recognized the same way agno's rehydration
    recognizes them, so provider-run tool payloads pass through untouched.

    Returns the config with keyed/unknown tool references removed, plus the
    fresh Function objects to append to the agent after rehydration.
    """
    tools_cfg = config.get("tools")
    if not isinstance(tools_cfg, list) or not tools_cfg:
        return config, []

    def _is_function_config(entry: Any) -> bool:
        # Mirrors agno's Registry._is_function_config: positive serialized
        # Function identification; provider-native dicts pass through.
        return (
            isinstance(entry, dict)
            and "name" in entry
            and "parameters" in entry
            and "type" not in entry
            and "input_schema" not in entry
        )

    keyed_names: set = set()
    unknown_names: set = set()
    for entry in tools_cfg:
        if _is_function_config(entry):
            name = entry.get("name")
            if name in fn_index and fn_index[name].keyed:
                keyed_names.add(name)
            elif name not in fn_index:
                unknown_names.add(name)

    if not keyed_names and not unknown_names:
        return config, []

    def _strip(name: str) -> bool:
        return name in keyed_names or name in unknown_names

    stripped_tools = [
        e for e in tools_cfg if not (_is_function_config(e) and _strip(e.get("name")))
    ]
    stripped_cfg = {**config, "tools": stripped_tools}
    fresh_fns: List[Function] = []
    if keyed_names:
        built: Dict[str, Any] = {}
        for name in (e.get("name") for e in tools_cfg if _is_function_config(e) and e.get("name") in keyed_names):
            entry = fn_index[name]
            toolkit = built.get(entry.module)
            if toolkit is None:
                kwargs: Dict[str, Any] = {}
                missing = False
                for cred in entry.credentials:
                    # Single funnel with credentials.resolve_credential
                    # (runner wins, platform env fallback) — but reading the
                    # deps dict directly: construction happens before the
                    # streaming generator installs the per-run credential
                    # context. A sent-but-not-a-string value (extract_context
                    # json-decodes the context) warns inside the funnel
                    # instead of being silently dropped.
                    value = resolve_from_deps(deps, cred.dep_key, None if require_run_credentials else cred.env)
                    if value:
                        kwargs[cred.arg] = value
                    else:
                        missing = True
                if missing:
                    log_warning(
                        f"dispatcher: skipping keyed toolkit '{entry.module}' — a required "
                        f"credential is missing from this run's dependencies"
                    )
                    continue
                try:
                    toolkit = entry.cls(**kwargs)
                except Exception as e:
                    log_warning(
                        f"dispatcher: per-run construction of '{entry.module}' failed "
                        f"({type(e).__name__}: {str(e)[:120]}) — skipping"
                    )
                    continue
                built[entry.module] = toolkit
            fresh = toolkit.get_functions().get(name)
            if fresh is not None:
                fresh_fns.append(fresh)
    if unknown_names:
        log_warning(
            f"dispatcher: stripping tool references absent from the enabled catalog: "
            f"{sorted(unknown_names)} (disabled entries stop existing agents from running them)"
        )
    return stripped_cfg, fresh_fns


def plan_per_run_knowledge(
    config: Dict[str, Any],
    agent_os: AgentOS,
    agent_id: str,
    deps: Optional[Dict[str, Any]],
    db_url: Optional[str] = None,
) -> Tuple[Dict[str, Any], Optional[Knowledge]]:
    """Split the stored config's knowledge reference off for per-run attach.

    Stored configs reference knowledge by NAME: ``{"knowledge": {"name":
    "<storage_key>"}}``. Left in place, agno's rehydration resolves that
    name through the registry — and this service registers NO knowledge
    instances (they are per-run, key-carrying objects, for the same reason
    keyed toolkits are), so agno would log ``Knowledge '<name>' not found in
    registry, skipping``, drop the reference, and the run would proceed
    SILENTLY WITHOUT KNOWLEDGE — fail-open. We refuse that posture: the
    reference is stripped from the config BEFORE ``Agent.from_dict`` (agno's
    registry lookup never even happens), and the fresh Knowledge instance is
    attached to the rehydrated agent by the caller.

    The instance is built FRESH PER RUN with the RUNNER's embedding key — the
    Knowledge object carries the query-time embedder, so two concurrent runs
    on one agent must never share one (the same rule as per-run keyed-toolkit
    construction above). The key resolution is deliberately DEPS-ONLY (no
    platform-env fallback): the env ``OPENAI_API_KEY`` is the PLATFORM's key,
    and spending it on member runs is exactly what the BYOK rule forbids. A
    run arriving without the key runs WITHOUT retrieval after a warning —
    the client's pre-run gate is the real guard (its issue adds the 402).

    The corpus name is the config's STORED name, attached verbatim: it is an
    opaque string tackui resolves (the knowledge base's storage key; legacy
    corpora keep their ``kb-<component_id>`` names), and this service never
    derives, rewrites, or shape-validates it — the corpus was uploaded and
    ``linked_to``-stamped under exactly this string, so addressing anything
    else would land on an empty (or foreign) corpus.

    Every degradation (missing key, misconfigured embedder, unreachable
    vector store) degrades the SAME way — strip + warn + run without
    retrieval — mirroring the keyed-toolkit and MCP-connector postures: a
    management route 503s on these conditions because it cannot do its job
    at all; a run can always do its job without retrieval.

    Args:
        config: The stored component's config dict (read-only — the strip is
            applied to a shallow copy; the caller still reads the ORIGINAL
            for the connectors allowlist).
        agent_os: The AgentOS (its ``db`` is the corpus's contents db).
        agent_id: The component id the run is addressed under — the same id
            tackui's knowledge proxy addresses uploads with. The corpus name
            comes from the config, never from this id.
        deps: The run's dependency dict (the AG-UI context), or ``None``
            (anonymous/unscoped callers — treated exactly as no key).
        db_url: The vector store's Postgres DSN — the SAME source the
            knowledge routes use (``app.state.db_url``, threaded from the
            run route). ``None`` falls back to ``DATABASE_URL`` inside
            :func:`knowledge.build_knowledge`.

    Returns:
        The config with any ``knowledge`` reference removed (a shallow copy
        when stripping; the input object itself when there was nothing to
        strip — the ``plan_per_run_tools`` passthrough shape), plus the fresh
        Knowledge instance or ``None`` when the config declares no knowledge
        or the attach degraded.
    """
    knowledge_cfg = config.get("knowledge")
    if knowledge_cfg is None:
        return config, None

    # Strip BEFORE rehydration — and never mutate the caller's dict: the run
    # route reads the ORIGINAL stored config for the connectors allowlist.
    # Anything present is stripped, whatever its shape: agno's loader only
    # understands the dict form, so a non-dict value (a corrupted write) must
    # not reach Agent.knowledge raw — it would surface as a run-time tool
    # failure instead of this module's strip+warn posture.
    stripped_cfg = {**config}
    stripped_cfg.pop("knowledge", None)
    if not isinstance(knowledge_cfg, dict):
        log_warning(
            f"dispatcher: component '{agent_id}' declares knowledge as "
            f"{type(knowledge_cfg).__name__} — running without retrieval"
        )
        return stripped_cfg, None

    stored_name = knowledge_cfg.get("name")
    if not isinstance(stored_name, str) or not stored_name:
        # A reference without a usable name cannot address a corpus — and
        # there is no name to fall back to (the config is tackui's write;
        # losing the name is an anomaly worth surfacing, not papering over).
        log_warning(
            f"dispatcher: component '{agent_id}' declares knowledge without a usable "
            f"name — running without retrieval"
        )
        return stripped_cfg, None

    # The embedding MODEL is platform infrastructure; the dep key follows the
    # credential convention ``<provider>_api_key`` (v1: openai_api_key).
    try:
        embedder_cfg = knowledge_store.parse_embedder_config()
    except knowledge_store.KnowledgeConfigError as e:
        log_warning(
            f"dispatcher: component '{agent_id}' declares knowledge but the platform "
            f"embedder is misconfigured — running without retrieval ({e})"
        )
        return stripped_cfg, None

    # BYOK, deps-only: NO fallback_env argument is the posture — the funnel's
    # env fallback would hand the embedder the PLATFORM's OPENAI_API_KEY.
    api_key = resolve_from_deps(deps, f"{embedder_cfg.provider}_api_key")
    if not api_key:
        log_warning(
            f"dispatcher: component '{agent_id}' declares knowledge but this run carries "
            f"no '{embedder_cfg.provider}_api_key' dependency — running without retrieval "
            f"(the client's pre-run gate is the real guard)"
        )
        return stripped_cfg, None

    try:
        # Fresh per run — the instance owns this run's embedder (and its
        # key); construction also probes/creates the shared vector table on
        # first use (one round-trip, the accepted per-call cost). The stored
        # name rides through untouched — opaque on purpose (#373).
        knowledge = knowledge_store.build_knowledge_for(
            agent_id,
            agent_os.db,
            api_key,
            db_url=db_url,
            name=stored_name,
        )
    except knowledge_store.KnowledgeConfigError as e:
        # Belt-and-braces: the parse above already passed, so this is an env
        # that changed mid-run. Same degraded posture as the pre-parse miss.
        log_warning(
            f"dispatcher: component '{agent_id}' knowledge embedder is misconfigured "
            f"— running without retrieval ({e})"
        )
        return stripped_cfg, None
    except OperationalError:
        # Unreachable vector store: retrieval is optional infrastructure —
        # the run answers without it, loudly warned server-side.
        log_warning(
            f"dispatcher: component '{agent_id}' knowledge storage is unreachable "
            f"— running without retrieval"
        )
        return stripped_cfg, None
    except Exception as e:
        # Sibling DBAPI failures degrade the same way (the except above is
        # not the whole surface): a reachable store whose first-use table
        # creation fails (CREATE EXTENSION permission denied, a plain
        # Postgres without pgvector, a cold-start DuplicateTable race) is
        # still retrieval-optional infrastructure. Type name only — never
        # the exception text, which can carry DSN detail.
        log_warning(
            f"dispatcher: component '{agent_id}' knowledge storage failed to initialize "
            f"({type(e).__name__}) — running without retrieval"
        )
        return stripped_cfg, None
    return stripped_cfg, knowledge


class ModelBindingError(Exception):
    """The component's model config does not resolve to a live registry
    instance. Raised BEFORE anything runs — no credentials installed, no
    MCP sessions opened — and surfaced to the client as the AG-UI contract's
    terminal RUN_ERROR with an actionable (member-safe, constant) message.

    Why refuse instead of letting agno's fallback rebuild: agno's
    ``resolve_model`` falls back to ``get_model_from_dict`` when the
    registry misses — a fresh, keyless instance with none of the catalog
    row's attrs, which then resolves its key from THIS deployment's env
    (observed live during the wrapper-cache incident: a run rode the
    platform's OPENAI_API_KEY because the registry binding missed). That
    silently converts a BYOK run into a platform-funded one and drops the
    row's attrs besides. The registry is the single source of servable
    models: the run either uses one of its live instances or does not run.
    """


def _refuse_unresolved_model_binding(agent: Agent, agent_os: AgentOS) -> None:
    """Refuse a run whose resolved model is not a live registry instance.

    Identity (``is``), not equality: a registry hit hands back the exact
    registered wrapper; agno's fallback constructs a DIFFERENT object with
    the same id. Checking identity keeps the guarantee regardless of how
    agno's resolution order evolves.
    """
    model = getattr(agent, "model", None)
    if model is None:
        return
    registry = getattr(agent_os, "registry", None)
    registered = getattr(registry, "models", None) or []
    if any(candidate is model for candidate in registered):
        return
    log_error(
        f"dispatcher: model binding for component '{getattr(agent, 'id', '?')}' "
        f"did not resolve to a registry instance — refusing the run"
    )
    raise ModelBindingError(
        "This agent's model is no longer available on the platform. "
        "Open it in the agent builder and save it again to pick a current model."
    )


def _rehydrate_run_agent(config, agent_os, deps):
    model_ref = config.get("model")
    if (isinstance(model_ref, dict) and model_ref.get("id") == FREE_ROUTER_MODEL
            and model_ref.get("name") == FREE_ROUTER_BINDING):
        key = (deps or {}).get(FREE_ROUTER_DEP_KEY)
        if not isinstance(key, str) or not key.strip():
            raise ModelBindingError("Free via OpenRouter is unavailable. Choose another model.")
        # Use the fixed router, endpoint and options. Stored config can
        # reference the binding but cannot set request parameters on it.
        agent = Agent.from_dict({k: v for k, v in config.items() if k != "model"},
                                registry=agent_os.registry, strict=False)
        agent.model = build_free_router(key.strip())
        return agent
    agent = Agent.from_dict(config, registry=agent_os.registry, strict=False)
    _refuse_unresolved_model_binding(agent, agent_os)
    return agent


def build_agent_for_run(
    agent_os: AgentOS,
    agent_id: str,
    catalog: Optional[CatalogState] = None,
    deps: Optional[Dict[str, Any]] = None,
    db_url: Optional[str] = None,
) -> Optional[Tuple[Agent, Dict[str, Any], List[Function]]]:
    """Load a stored component's published config and build a fresh Agent.

    Fresh per run = no shared mutable state between concurrent runs (the same
    request isolation ``get_agent_by_id(create_fresh=True)`` provides for
    code-defined agents). Draft configs are invisible: only the published
    (current) version runs. When a catalog state is supplied, keyed-toolkit
    references are handled by :func:`plan_per_run_tools` and the returned
    fresh Function objects must be appended to the agent's tools by the
    caller. When the config declares knowledge, :func:`plan_per_run_knowledge`
    strips the reference pre-rehydration and the fresh per-run Knowledge
    instance is attached here (``agent.knowledge`` — agno's run path reads it
    at ``arun`` time, so post-rehydration assignment is the lifecycle point).
    ``db_url`` is the knowledge vector store's DSN, threaded from the run
    route (the same ``app.state.db_url`` the knowledge routes resolve).

    Returns the raw config alongside the Agent so the run route can enforce
    config-declared MCP connectors (the config dict is what the client
    writes; agno's ``from_dict`` ignores unknown keys like ``connectors``, so
    the Agent object alone doesn't carry it).
    """
    db = agent_os.db
    if db is None:
        return None
    stored = db.get_current_config(agent_id)
    if stored is None:
        return None
    # get_current_config returns the version wrapper ({component_id, version,
    # stage, config}); the Agent config lives under "config".
    config = stored.get("config") if isinstance(stored, dict) else None
    if config is None:
        return None
    fresh_fns: List[Function] = []
    if catalog is not None:
        config, fresh_fns = plan_per_run_tools(config, catalog.fn_index, deps)
    # Knowledge planning runs regardless of the catalog: the strip must hold
    # even when the tool planning is skipped (no catalog state), and the
    # attach decision depends only on the config + this run's deps.
    config, knowledge = plan_per_run_knowledge(config, agent_os, agent_id, deps, db_url)
    agent = _rehydrate_run_agent(config, agent_os, deps)
    if agent.db is None:
        agent.db = db
    if knowledge is not None:
        # Assigned AFTER rehydration and the model-binding refusal — a refused
        # run returns nothing, so the instance must not reach the agent. (The
        # construction itself already happened inside
        # plan_per_run_knowledge, pre-``from_dict``: a refused run pays one
        # wasted vector-store round-trip, the accepted per-call cost.) agno
        # builds the knowledge search tool per run from this attribute at
        # ``arun`` time — post-rehydration assignment is the lifecycle point;
        # search_knowledge stays agno's default True (agentic retrieval) and
        # add_knowledge_to_context stays untouched.
        agent.knowledge = knowledge
    # The agent id must match the handle the component was created under.
    agent.id = agent_id
    return agent, stored.get("config"), fresh_fns


def build_mission_for_run(agent_os, mission_id, catalog, deps, component, selected):
    if not catalog or not isinstance(component, dict) or not isinstance(component.get("model"), dict):
        raise ModelBindingError("Invalid Mission model configuration.")
    config = {
        "id": f"mission-{mission_id}",
        "model": component["model"],
        "instructions": component.get("instructions", []),
        "add_history_to_context": True,
        "num_history_runs": 10,
        "connectors": [key[1] for key in selected if key[0] == "connector"],
        "tools": [
            tool for tool in component.get("tools", [])
            if (entry := catalog.fn_index.get(tool["name"])) is not None
            and ("toolkit", entry.module, tool["name"]) in selected
        ],
    }
    config, fresh_fns = plan_per_run_tools(config, catalog.fn_index, deps, require_run_credentials=True)
    agent = _rehydrate_run_agent(config, agent_os, deps)
    if agent.model is None:
        raise ModelBindingError("Missing Mission model binding.")
    model_key = getattr(agent.model, "credential_dep_key", None)
    if model_key and (not isinstance(deps.get(model_key), str) or not deps[model_key].strip()):
        raise ModelBindingError("Missing Mission model credential.")
    agent.db = agent_os.db
    return agent, config, fresh_fns


class RunStreamFailure(RuntimeError):
    pass


def _wire_run_failure(code: Optional[str] = None) -> RunErrorEvent:
    return RunErrorEvent(
        type=EventType.RUN_ERROR,
        code=code,
        message="The model provider rejected your saved API key." if code == MODEL_API_KEY_REJECTED
        else "The agent run failed. Please try again.",
    )


def _sanitize_wire_event(event: Any, provider_slug: Optional[str] = None) -> Any:
    if getattr(event, "type", None) != EventType.RUN_ERROR:
        return event
    code = getattr(event, "code", None)
    if code == MODEL_API_KEY_REJECTED:
        return _wire_run_failure(code)
    if code == FREE_ROUTER_LIMIT_REACHED and provider_slug == FREE_ROUTER_PROVIDER:
        return RunErrorEvent(type=EventType.RUN_ERROR, code=code, message=FREE_ROUTER_LIMIT_MESSAGE)
    if code not in {
        "run_cancelled_error", "context_window_exceeded_error", "model_rate_limit_error",
        "input_check_error", "output_check_error",
    }:
        # Agno serializes terminal exceptions before handing us the event.
        # Capture the conversion site without forwarding its raw event or text.
        try:
            raise RunStreamFailure("Agent stream ended in an error")
        except RunStreamFailure as error:
            capture_failure(error, "agent_stream", provider_slug=provider_slug)
    return _wire_run_failure("abort" if code == "run_cancelled_error" else None)


async def _attach_mcp_connectors(
    agent: Agent,
    connectors: Dict[str, Any],
    attached: list,
    connector_index: Optional[Dict[str, Tuple[str, Optional[str]]]] = None,
    discovered: Optional[dict] = None,
) -> None:
    """Construct MCP toolkits per run from the run's dependencies.

    Connectors arrive as ``mcp_connectors: {connector_id: {token}}`` in the
    run's dependencies — the run client resolves the org's connector config
    per run, so tokens never touch this service's storage. The attach URL
    comes ONLY from the connector registry (``connector_index``, written by
    the run client's server via the admin API): the wire carries no URL at
    all, and one arriving anyway is ignored — a URL from the wire would be
    an SSRF primitive (this service connects to attacker-chosen addresses
    from inside the deployment). A connector missing from the registry is
    skipped with a loud warning (same posture as a failed handshake: the
    client's pre-run gate is the primary guard, and skipping never aims a
    request anywhere).

    ``attached`` is CALLER-OWNED and every successfully opened toolkit is
    appended to it IMMEDIATELY after its ``__aenter__`` returns: if this
    coroutine is cancelled mid-attach (client disconnect during a handshake —
    attach happens before the first byte is streamed), the partial progress
    survives the raise inside the caller's list, so the caller's teardown
    closes every session that was actually opened. The one toolkit whose
    handshake was in flight when the cancellation landed is closed
    best-effort before the error re-raises (its connection never made it
    into ``attached``, so nobody else would close it).
    """
    from connector_network import create_connector_toolkit

    index = connector_index or {}
    for connector_id, spec in connectors.items():
        if not isinstance(spec, dict):
            log_warning(f"dispatcher: skipping malformed MCP connector '{connector_id}'")
            continue
        registered = index.get(connector_id)
        if registered is None:
            log_warning(
                f"dispatcher: MCP connector '{connector_id}' is not registered — "
                f"skipping (the run proceeds without it; the wire carries no URL)"
            )
            continue
        url = registered[0]
        headers: Dict[str, str] = {}
        token = spec.get("token")
        if token:
            headers["Authorization"] = f"Bearer {token}"
        mcp_tools = None
        try:
            mcp_tools = create_connector_toolkit(url=url, headers=headers or None)
            # Cap the handshake: a hung connector endpoint (unreachable
            # host, silent drop) would otherwise hold the run's start
            # indefinitely — the member sees an eternal spinner and the
            # concurrent-run slot stays occupied. On timeout the toolkit
            # is cleaned up like any other failed handshake and the run
            # proceeds without it (same skip-with-warning posture).
            await asyncio.wait_for(mcp_tools.__aenter__(), timeout=MCP_ATTACH_TIMEOUT_SECONDS)
            # Caller-owned list, appended first: even if anything below
            # raises, the opened session stays closable by the teardown.
            attached.append(mcp_tools)
            if discovered is None:
                agent.tools = (agent.tools or []) + [mcp_tools]
            else:
                discovered[connector_id] = mcp_tools
        except BaseException as e:
            # BaseException, not Exception: asyncio.CancelledError has been
            # a BaseException since 3.8, and an ``except Exception`` here
            # let a cancellation during the handshake escape WITHOUT closing
            # the in-flight toolkit — its session leaked (the caller's
            # teardown only sees what made it into ``attached``).
            if mcp_tools is not None and mcp_tools not in attached:
                # The cleanup runs inside a SHIELDED cancel scope: this
                # except block usually executes while the run's task is
                # being unwound by a client disconnect, and in a cancelled
                # anyio scope every subsequent await raises — the unshielded
                # cleanup would abort at its first await and leak the
                # session anyway. The shield keeps the close running to
                # completion (the same close contract as the run teardown);
                # its own wait_for timeout still bounds a hung endpoint's
                # close. BaseException is suppressed so the cleanup never
                # masks the original failure.
                with anyio.CancelScope(shield=True):
                    try:
                        await asyncio.wait_for(
                            mcp_tools.__aexit__(None, None, None),
                            timeout=MCP_ATTACH_TIMEOUT_SECONDS,
                        )
                    except BaseException:
                        pass  # best-effort: never mask the original failure
            # The run is being torn down — unwind, don't log over it.
            # GeneratorExit/SystemExit/KeyboardInterrupt are BaseExceptions
            # too: falling through to the skip-log + continue below would
            # swallow the exit request and keep the loop running (a
            # GeneratorExit that never propagates out of the generator
            # makes the caller's close raise "ignored GeneratorExit").
            if isinstance(
                e,
                (asyncio.CancelledError, GeneratorExit, SystemExit, KeyboardInterrupt),
            ):
                raise
            log_warning(f"dispatcher: MCP connector '{connector_id}' failed to connect ({e}); skipping")


async def _stream_component_run(
    agent: Agent,
    run_input: RunAgentInput,
    user_id: Optional[str],
    deps: Optional[Dict[str, Any]],
    mission_tool_names: Optional[dict[str, str]] = None,
    unavailable_tools: Optional[list[str]] = None,
    recovery: Optional[RecoveryGuard] = None,
    chat_tool_names: Optional[dict[str, str]] = None,
    app_approval_name: Optional[str] = None,
    direct_history: Optional[List[Message]] = None,
    citations: Optional[ReplyCitations] = None,
    direct_web_search: bool = False,
) -> AsyncIterator:
    """The stock AG-UI ``run_entity`` flow, with two deliberate changes:

    1. dependencies are NOT appended to the user message (they carry secrets),
    2. per-run MCP connectors are attached before the run starts.
    """
    run_id = run_input.run_id or str(uuid.uuid4())
    model = getattr(agent, "model", None)
    provider_slug = getattr(type(model), "platform_provider_slug", None)

    def free_router_retry_event() -> CustomEvent | None:
        if mission_tool_names is None or not isinstance(model, FreeOpenRouter):
            return None
        return CustomEvent(name="mission.free_router_rate_limit", value={
            "retryAt": model.retry_at_ms, "retryAllowed": model.retry_allowed,
        })

    try:
        messages = run_input.messages or []

        # 1. Extract inputs from the AG-UI message history
        if direct_history is None:
            user_input = extract_user_input(messages)
            images, audio, videos, files = extract_media(messages)
            tool_messages = extract_tool_messages(messages)
        else:
            user_input = direct_history
            images = audio = videos = files = tool_messages = None

        # 2. Frontend tool definitions -> Agno Functions
        client_tools = None if mission_tool_names is not None or direct_history is not None else [
            tool for tool in (parse_client_tools(run_input.tools) or [])
            if not tool.name.startswith(CHAT_ASK_PREFIX)
        ] or None

        yield RunStartedEvent(type=EventType.RUN_STARTED, thread_id=run_input.thread_id, run_id=run_id)

        if unavailable_tools:
            yield CustomEvent(name="mission.tools_unavailable", value=unavailable_tools[:20])

        session_state = validate_state(run_input.state, run_input.thread_id)
        if session_state is not None:
            yield StateSnapshotEvent(type=EventType.STATE_SNAPSHOT, snapshot=copy.deepcopy(session_state))

        # 3. Run context carries the dependencies for tools — but they are
        #    NOT injected into the prompt (add_dependencies_to_context stays
        #    unset/False; the stock router sets it True when deps exist).
        run_context = RunContext(
            run_id=run_id,
            session_id=run_input.thread_id,
            user_id=user_id,
            client_tools=client_tools,
            dependencies=deps,
            session_state=session_state,
        )

        # 4. Resume (frontend executed external tools) or fresh run
        if chat_tool_names is not None:
            tool_messages = await chat_resume_messages(agent, run_input, user_id, tool_messages, chat_tool_names)
        if tool_messages:
            response_stream = await resume_paused_run(
                entity=agent,
                session_id=run_input.thread_id,
                tool_messages=tool_messages,
                run_context=run_context,
                run_kwargs={},
            )
        else:
            run = functools.partial(retry_without_web_search, agent) if direct_web_search else agent.arun
            response_stream = run(
                input=user_input,
                stream=True,
                stream_events=True,
                session_id=run_input.thread_id,
                user_id=user_id,
                run_id=run_id,
                images=images or None,
                audio=audio or None,
                videos=videos or None,
                files=files or None,
                run_context=run_context,
            )

        confirmation_calls = []
        chat_interrupts = []
        chat_images = ChatImages() if mission_tool_names is None else None

        async def observe_pauses():
            async for chunk in response_stream:
                if chat_images is not None:
                    chat_images.collect(chunk)
                # A confirmation resume can emit the failed tool event and
                # continue to the model even after the tool raises StopAgentRun.
                if recovery is not None and recovery.uncertain:
                    raise RuntimeError(UNCERTAIN_TOOL_OUTCOME)
                if mission_tool_names is not None and isinstance(chunk, RunPausedEvent):
                    requirements = chunk.active_requirements
                    if not 1 <= len(requirements) <= 10:
                        raise ValueError("Invalid number of mission approval requirements")
                    for requirement in requirements:
                        call = requirement.tool_execution
                        if requirement.pause_type != "confirmation" or not call or not call.tool_name or not call.tool_call_id:
                            raise ValueError("Unsupported mission approval requirement")
                        action = mission_tool_names.get(call.tool_name, call.tool_name)
                        args = call.tool_args
                        if call.tool_name == REQUEST_MISSION_APP_ACTION and isinstance(args, dict) and is_mission_app_action(
                            args.get("app"), args.get("action"), args.get("version"),
                        ):
                            action = args["action"]
                        confirmation_calls.append({
                            "toolCallId": call.tool_call_id,
                            "action": action,
                            "args": args,
                        })
                if chat_tool_names and isinstance(chunk, RunPausedEvent):
                    for requirement in chunk.active_requirements:
                        call = requirement.tool_execution
                        if (
                            requirement.pause_type == "confirmation" and call and call.tool_call_id
                            and call.tool_name in chat_tool_names
                        ):
                            chat_interrupts.append(make_chat_interrupt(
                                chunk.run_id, call, chat_tool_names, app_approval_name,
                            ))
                yield chunk
            if recovery is not None and recovery.uncertain:
                raise RuntimeError(UNCERTAIN_TOOL_OUTCOME)

        events_iter = async_stream_agno_response_as_agui_events(
            response_stream=observe_pauses(),
            thread_id=run_input.thread_id,
            run_id=run_id,
            run_state=session_state,
        )
        knowledge_calls = set()
        try:
            async for event in events_iter:
                if citations is not None and direct_history is None:
                    if isinstance(event, ToolCallStartEvent) and event.tool_call_name == "search_knowledge_base":
                        knowledge_calls.add(event.tool_call_id)
                    if isinstance(event, ToolCallResultEvent) and event.tool_call_id in knowledge_calls:
                        # The model receives the full passage, while the browser gets only
                        # the citation payload gated on current workspace access.
                        receipt = "Knowledge search couldn't complete." if event.content.startswith(
                            "Error searching knowledge base:"
                        ) else "Knowledge search completed."
                        event = event.model_copy(update={"content": receipt})
                if chat_images is not None and event.type == EventType.RUN_FINISHED:
                    for image_event in chat_images.events():
                        yield image_event
                if mission_tool_names is not None:
                    # Only runtime-generated events carry policy decisions.
                    if isinstance(event, CustomEvent) and event.name in (
                        "mission.approval_required", "mission.tools_unavailable", "mission.free_router_rate_limit",
                    ):
                        continue
                    if event.type == EventType.RUN_FINISHED and confirmation_calls:
                        yield CustomEvent(name="mission.approval_required", value={"calls": confirmation_calls})
                if event.type == EventType.RUN_FINISHED and chat_interrupts:
                    event.outcome = RunFinishedInterruptOutcome(type="interrupt", interrupts=chat_interrupts)
                if isinstance(event, RunErrorEvent) and event.code == FREE_ROUTER_LIMIT_REACHED:
                    retry = free_router_retry_event()
                    if retry is not None:
                        yield retry
                yield _sanitize_wire_event(event, provider_slug)
                if citations is not None and (source_event := citations.after_event(event)):
                    yield source_event
        finally:
            # Cancellation hygiene: when the client disconnects, GeneratorExit
            # is thrown into THIS generator at its yield point — the async for
            # above is abandoned. Without an explicit close, the conversion
            # generator and the agno run stream beneath it are only finalized
            # by garbage collection — non-deterministic, and long-lived runs
            # keep their underlying HTTP/work resources open until then.
            # aclose() delivers GeneratorExit into each layer deterministically
            # (best-effort: a close failure during cancellation must not mask
            # the unwind, and both layers are closed even if one errors).
            # The shielded scope keeps the closes running to completion while
            # the request task unwinds from a client disconnect — in a
            # cancelled scope every await raises, which would abort the
            # closes and leave both layers to GC.
            with anyio.CancelScope(shield=True):
                await _aclose_quietly(events_iter)
                await _aclose_quietly(response_stream)

    except SavedModelApiKeyRejected:
        yield _wire_run_failure(MODEL_API_KEY_REJECTED)
    except FreeRouterRateLimitError:
        retry = free_router_retry_event()
        if retry is not None:
            yield retry
        yield RunErrorEvent(type=EventType.RUN_ERROR, code=FREE_ROUTER_LIMIT_REACHED, message=FREE_ROUTER_LIMIT_MESSAGE)
    except ChatApprovalError as error:
        yield RunErrorEvent(type=EventType.RUN_ERROR, code="APPROVAL_UNAVAILABLE", message=str(error))
    except Exception as error:
        if recovery is None or not recovery.uncertain:
            capture_failure(error, "agent_stream", provider_slug=provider_slug)
        yield _wire_run_failure()


async def _aclose_quietly(stream: Any) -> None:
    """Best-effort ``aclose()`` for an async iterator during unwind.

    Missing ``aclose`` (a plain async iterator) and close-time errors are
    both swallowed: this runs in cancellation/exception paths where the
    original outcome must not be masked.

    ``BaseException`` (not ``Exception``) is the correct breadth here: an
    aclose() racing an active cancellation raises ``CancelledError`` — a
    ``BaseException`` since Python 3.8 — which ``suppress(Exception)``
    would let escape from the finally, aborting the remaining cleanup
    steps and breaking the unwind itself. Swallowing it is safe: the
    shielded scopes around these calls keep the closes running, and any
    real task-level cancellation is re-delivered by anyio at the next
    checkpoint after the finally completes.
    """
    aclose = getattr(stream, "aclose", None)
    if aclose is None:
        return
    with contextlib.suppress(BaseException):
        await aclose()


class CancellableStreamingResponse(StreamingResponse):
    """StreamingResponse that closes its body generator deterministically.

    Starlette's StreamingResponse leaves the body iterator suspended at its
    yield when the response task is cancelled mid-stream (client disconnect)
    — the generator's ``finally``, which owns the MCP session teardown and
    credential reset, would then only run via GC's asyncgen finalizer,
    leaking open MCP sessions for an unbounded time (F8). Closing the
    iterator explicitly in a ``finally`` delivers GeneratorExit at the yield
    point, running the teardown synchronously with the cancellation unwind.
    A no-op when the generator already completed (aclose on an exhausted
    async generator returns immediately).
    """

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self.body_iterator.aclose()


DIRECT_CHAT_MODEL_CONTEXT = "tackui_direct_chat_model"
DIRECT_CHAT_FREE_UNAVAILABLE = "DIRECT_CHAT_FREE_UNAVAILABLE"
DIRECT_CHAT_FREE_ERROR = "Free chat is temporarily unavailable. Try again later or use a model with your own API key."


def attach_direct_chat_route(app: FastAPI, agent_os: AgentOS) -> None:
    encoder = EventEncoder()

    def run_error(code: str, message: str) -> StreamingResponse:
        event = RunErrorEvent(type=EventType.RUN_ERROR, code=code, message=message)
        return StreamingResponse(iter([encoder.encode(event)]), media_type="text/event-stream")

    @app.post("/direct-chat", name="run_direct_chat")
    async def run_direct_chat(request: Request, run_input: RunAgentInput):
        claims = getattr(request.state, "claims", None)
        scopes = claims.get("scopes") if isinstance(claims, dict) else None
        if not isinstance(scopes, list) or "app:direct-chat" not in scopes:
            raise HTTPException(status_code=403, detail="Not authorized to run direct chat")
        user_id = claims.get("sub")
        if not isinstance(user_id, str) or not user_id:
            raise HTTPException(status_code=403, detail="Not authorized to run direct chat")

        context = {item.description: item.value for item in (run_input.context or [])}
        try:
            selection = json.loads(context.get(DIRECT_CHAT_MODEL_CONTEXT, "null"))
            provider, model_id = selection["provider"], selection["id"]
            if not isinstance(provider, str) or not isinstance(model_id, str):
                raise TypeError
        except (KeyError, TypeError, ValueError):
            return run_error("DIRECT_CHAT_MODEL_UNAVAILABLE", "Choose a model to continue.")

        catalog: CatalogState = request.app.state.catalog

        def resolve_model():
            catalog.ensure_current(agent_os)
            entry = catalog.model_index.get((provider, model_id))
            if entry is None:
                return None, None
            definition, _, name = entry
            if not definition.has_api_key_field or not definition.dep_key:
                return None, None
            model = agent_os.registry.get_model(model_id, name=name)
            if getattr(type(model), "platform_provider_slug", None) != provider:
                return None, None
            return model, definition.dep_key

        free = provider == FREE_ROUTER_PROVIDER
        if free:
            if model_id != FREE_ROUTER_MODEL:
                return run_error("DIRECT_CHAT_MODEL_UNAVAILABLE", "That model is unavailable. Choose another model.")
            dep_key = FREE_ROUTER_DEP_KEY
            key = context.get(dep_key, "").strip()
            if not key:
                return run_error(DIRECT_CHAT_FREE_UNAVAILABLE, DIRECT_CHAT_FREE_ERROR)
            # Use a fresh client with the deployment key and OpenRouter's free router.
            # Catalog settings cannot change this endpoint or add paid fallback models.
            model = build_free_router(key)
        else:
            model, dep_key = await anyio.to_thread.run_sync(resolve_model)
            if model is None:
                return run_error("DIRECT_CHAT_MODEL_UNAVAILABLE", "That model is unavailable. Choose another model.")
            key = context.get(dep_key)
            if not key or not key.strip():
                return run_error("DIRECT_CHAT_KEY_REQUIRED", "Add an API key for this model to send your message.")

        history = []
        for message in run_input.messages:
            if message.role not in ("user", "assistant"):
                continue
            content = message.content
            if isinstance(content, list):
                content = "\n".join(part.text for part in content if part.type == "text")
            images = extract_media([message])[0] if message.role == "user" else []
            if images or (isinstance(content, str) and content.strip()):
                history.append(Message(role=message.role, content=content or None, images=images or None))
        if not history or history[-1].role != "user":
            return run_error("DIRECT_CHAT_MESSAGE_REQUIRED", "Enter a message to continue.")

        search_enabled = context.get(WEB_SEARCH_CONTEXT) != "false"
        citations = ReplyCitations() if search_enabled else None
        agent = Agent(
            model=model,
            tools=[build_web_search(citations)] if citations is not None else None,
            instructions=[WEB_SEARCH_INSTRUCTIONS, CITATION_INSTRUCTIONS] if search_enabled else None,
            tool_call_limit=MAX_CALLS if search_enabled else None,
        )
        run_input.state = {"directChatModel": {"provider": provider, "id": model_id}}
        deps = {dep_key: key}

        async def events():
            token = set_run_credentials(deps)
            log_token = mute_run_logs()
            stream = _stream_component_run(
                agent, run_input, user_id, deps, direct_history=history,
                citations=citations, direct_web_search=search_enabled,
            )
            try:
                async for event in stream:
                    if free and isinstance(event, RunErrorEvent) and event.code not in ("abort", FREE_ROUTER_LIMIT_REACHED):
                        event = RunErrorEvent(
                            type=EventType.RUN_ERROR, code=DIRECT_CHAT_FREE_UNAVAILABLE, message=DIRECT_CHAT_FREE_ERROR,
                        )
                    yield encoder.encode(event)
            finally:
                with anyio.CancelScope(shield=True):
                    await _aclose_quietly(stream)
                restore_run_logs(log_token)
                reset_run_credentials(token)

        return CancellableStreamingResponse(events(), media_type="text/event-stream")


def attach_stored_agent_routes(app: FastAPI, agent_os: AgentOS) -> None:
    """Mount ``POST /agui/{agent_id}`` for every stored (published) component.

    The app must carry the live ``CatalogState`` on ``app.state.catalog``
    (installed by ``build_app``): it is refreshed against the catalog revision
    before each run and drives the per-run keyed-toolkit delivery.
    """
    encoder = EventEncoder()

    @app.post("/mission-runs/{agent_id}", name="run_mission")
    @app.post("/agui/{agent_id}/with-data-sources", name="run_stored_component_with_data_sources")
    @app.post("/agui/{agent_id}/with-approvals", name="run_stored_component_with_approvals")
    @app.post("/agui/{agent_id}", name="run_stored_component")
    async def run_stored_component(request: Request, agent_id: str, run_input: RunAgentInput):
        # Identity is server-resolved: the JWT sub wins; forwarded user_id is
        # honored only for anonymous callers (mirrors the stock AG-UI router).
        client_user_id = run_input.forwarded_props.get("user_id") if run_input.forwarded_props else None
        user_id = resolve_run_user_id(request, client_user_id)

        # Defense-in-depth component binding: tackui mints builder run
        # tokens with an `agent_id` claim naming the component the token was
        # minted for. The claim is only readable AFTER signature
        # verification (Agno's AuthMiddleware stores the decoded JWT on
        # request.state.claims), so a legitimately-minted token only works
        # for the component it names. Fail OPEN on absence — legacy mints,
        # service tokens, and anonymous callers carry no claim and keep
        # today's behavior (identity stays server-resolved via `sub`; an
        # old frontend against a new dispatcher keeps running) — fail
        # CLOSED on a present-but-mismatched claim.
        claims = getattr(request.state, "claims", None)
        is_mission = request.scope["route"].name == "run_mission"
        if is_mission and (
            not isinstance(claims, dict)
            or claims.get("mission_id") != agent_id
            or claims.get("thread_id") != run_input.thread_id
            or not claims.get("sub")
        ):
            raise HTTPException(status_code=403, detail="Not authorized to run this Mission")
        claimed_agent_id = claims.get("agent_id") if isinstance(claims, dict) else None
        if claimed_agent_id is not None and claimed_agent_id != agent_id:
            log_warning(
                f"dispatcher: run token claims component '{claimed_agent_id}' "
                f"but was addressed to '{agent_id}' — refusing the run"
            )
            raise HTTPException(status_code=403, detail="Not authorized to run this agent")

        catalog = getattr(request.app.state, "catalog", None)
        if catalog is not None:
            # Sync DB round-trip — and under a revision bump, a FULL
            # registry rebuild under the rebuild lock. Never run it on the
            # event loop: a rebuild would stall every concurrently
            # streaming run for its whole duration. anyio.to_thread keeps
            # the loop free; the rebuild lock still serializes rebuilds.
            await anyio.to_thread.run_sync(catalog.ensure_current, agent_os)

        # Per-run credentials are resolved from the wire context once, up
        # front: keyed-toolkit construction reads them directly, and the
        # streaming generator installs the same dict for the run's duration.
        deps = extract_context(run_input.context)
        source_grant = (deps or {}).pop(DATA_SOURCE_DEP, None)
        if run_input.context:
            run_input.context = [item for item in run_input.context if item.description.casefold() != DATA_SOURCE_DEP]
        data_source_toolkit = None
        if request.scope["route"].name == "run_stored_component_with_data_sources":
            try:
                if not source_grant or claimed_agent_id != agent_id:
                    raise QueryError("Data source access changed. Try again.")
                data_source_toolkit = toolkit_for_run(
                    source_grant, agent_id, claims.get("sub"), request.app.state.data_source_results,
                    run_input.thread_id, run_input.run_id,
                )
            except QueryError as error:
                return StreamingResponse(
                    iter([encoder.encode(RunErrorEvent(
                        type=EventType.RUN_ERROR, code="DATA_SOURCES_UNAVAILABLE", message=str(error),
                    ))]),
                    media_type="text/event-stream",
                )

        mission_fns = []
        mission_context = {}
        selected = {}
        try:
            if is_mission:
                mission_fns = mission_tools.build_mission_tools(deps)
                mission_context = mission_tools.parse_mission_context(deps.get(mission_tools.MISSION_CONTEXT_KEY))
                if (
                    not mission_fns or mission_context["mission_id"] != agent_id
                    or mission_context.get("recovery_mode") not in ("normal", "report_only")
                    or not run_input.run_id
                ):
                    raise mission_tools.MissionConfigError("Invalid Mission run configuration.")
                try:
                    selected = parse_selected_tools(mission_context.get("tools"))
                except ValueError as error:
                    raise mission_tools.MissionConfigError(str(error)) from error
            elif deps:
                deps.pop(mission_tools.MISSION_CONTEXT_KEY, None)
                deps.pop(mission_tools.MISSION_CALLBACK_TOKEN_KEY, None)
        except mission_tools.MissionConfigError as e:
            # Same surfacing contract as ModelBindingError: a RUN_ERROR event
            # reaches the member's chat verbatim, while an HTTP error body
            # would be dropped by the runtime's SSE plumbing. The message is a
            # constant this service controls — safe to echo, and it never
            # contains the callback token.
            log_error(
                f"dispatcher: refusing mission run for component '{agent_id}': {e}"
            )
            return StreamingResponse(
                iter(
                    [
                        encoder.encode(
                            RunErrorEvent(type=EventType.RUN_ERROR, message=str(e))
                        )
                    ]
                ),
                media_type="text/event-stream",
            )

        try:
            # Same event-loop discipline as ensure_current above: agent
            # construction instantiates models/toolkits (network clients,
            # etc.) and reads the registry — blocking work, off-loop. The
            # per-run knowledge attach rides the same hop: a fresh Knowledge
            # instance round-trips the vector store (exists-probe / first-use
            # table create), which must never run on the loop. db_url is the
            # SAME DSN source the knowledge routes resolve
            # (app.state.db_url — installed by build_app).
            if is_mission:
                agent_and_config = await anyio.to_thread.run_sync(
                    build_mission_for_run, agent_os, agent_id, catalog, deps,
                    mission_context.get("component"), selected,
                )
            else:
                agent_and_config = await anyio.to_thread.run_sync(
                    build_agent_for_run,
                    agent_os,
                    agent_id,
                    catalog,
                    deps,
                    getattr(request.app.state, "db_url", None),
                )
        except ModelBindingError as e:
            # Refused BEFORE anything ran — no credentials installed, no MCP
            # sessions opened. Surfaced as the AG-UI contract's terminal
            # event rather than an HTTP error status: the runtime's SSE
            # plumbing would drop a JSON error body's message, while a
            # RUN_ERROR event reaches the member's chat verbatim. The
            # message is a constant this service controls — safe to echo.
            return StreamingResponse(
                iter(
                    [
                        encoder.encode(
                            RunErrorEvent(type=EventType.RUN_ERROR, message="The Mission model is unavailable. Choose a current model in Plan." if is_mission else str(e),
                                          code="MISSION_MODEL_UNAVAILABLE" if is_mission else None)
                        )
                    ]
                ),
                media_type="text/event-stream",
            )
        if agent_and_config is None:
            raise HTTPException(status_code=404, detail="Agent not found")
        agent, stored_config, fresh_fns = agent_and_config
        if data_source_toolkit is not None:
            fresh_fns += data_source_toolkit.functions()
            guide_context = data_source_toolkit.guide_context()
            if guide_context:
                agent.additional_context = "\n\n".join(filter(None, (agent.additional_context, guide_context)))
        chat_session = None
        chat_approvals = ChatToolApprovals()
        if not is_mission:
            try:
                chat_approvals = ChatToolApprovals.from_config(stored_config)
                expected_policy = claims.get("tool_approval_policy") if isinstance(claims, dict) else None
                if expected_policy is not None or request.scope["route"].name == "run_stored_component_with_approvals":
                    if claimed_agent_id != agent_id or expected_policy != chat_approvals.fingerprint():
                        raise ChatApprovalError("This agent's approval settings are updating. Try again shortly.")
                verified_user = claims.get("sub") if claimed_agent_id == agent_id else None
                chat_session = chat_app_session(
                    stored_config.get("composio_apps"), (deps or {}).get("composio_accounts"), verified_user,
                    frozenset(name.removeprefix("composio:") for name in chat_approvals.tools if name.startswith("composio:")),
                    {name.removeprefix("composio:"): overrides for name, overrides in chat_approvals.app_actions.items()},
                )
                if chat_session is not None:
                    fresh_fns += chat_session.functions()
            except (AppSetupError, ChatApprovalError) as error:
                return StreamingResponse(
                    iter([encoder.encode(RunErrorEvent(
                        type=EventType.RUN_ERROR,
                        code="APPS_UNAVAILABLE" if isinstance(error, AppSetupError) else "APPROVAL_UNAVAILABLE",
                        message=str(error),
                    ))]),
                    media_type="text/event-stream",
                )
        if fresh_fns:
            agent.tools = (agent.tools or []) + fresh_fns
        # The thread id is client-supplied and becomes the session id — refuse
        # a run into another user's session before streaming starts.
        await assert_session_writable(
            agent.db,
            run_input.thread_id,
            user_id or getattr(agent, "user_id", None),
            is_admin=caller_is_admin(request),
        )

        # Config-declared MCP connectors — the enforcement allowlist. The
        # client's server writes the agent's connector IDS into the stored
        # config at create/update time (ids, not names: connector names are
        # org-scoped and collide across orgs; ids are globally unique and
        # match the connector registry's keys); anything on the wire outside
        # that list is not a connector this component may ever reach (a
        # client-supplied `mcp_connectors` item would otherwise be an SSRF
        # primitive). Fail closed: undeclared ids are dropped with a
        # warning, the run proceeds without them (a declared-connector 402
        # was already the pre-run gate's job; this only guards the wire
        # namespace).
        declared_connectors = stored_config.get("connectors")
        if not isinstance(declared_connectors, list):
            declared_connectors = []

        async def event_generator():
            # Credentials live for exactly this stream: set before the run,
            # reset after — model clients and toolkits resolve keys from here.
            token = set_run_credentials(deps)
            log_token = mute_run_logs()
            attached_mcp: list = []
            discovered = {} if is_mission or chat_approvals.connectors or chat_approvals.mcp_tools else None
            connector_index = catalog.connector_index if catalog is not None else {}
            app_session = chat_session
            try:
                # MCP connectors connect per run (inside the stream, where the
                # credential context is live) and close when the stream ends.
                if deps and deps.get("mcp_connectors"):
                    wire_connectors = deps["mcp_connectors"]
                    if not isinstance(wire_connectors, dict):
                        log_warning(
                            f"dispatcher: malformed mcp_connectors payload for component '{agent_id}' — refusing"
                        )
                    else:
                        undeclared = [
                            name
                            for name in wire_connectors
                            if name not in declared_connectors
                        ]
                        if undeclared:
                            log_warning(
                                f"dispatcher: refusing undeclared MCP connectors {undeclared} "
                                f"for component '{agent_id}' (declared: {declared_connectors})"
                            )
                            wire_connectors = {
                                name: spec
                                for name, spec in wire_connectors.items()
                                if name in declared_connectors
                            }
                        if wire_connectors:
                            # Caller-owned list: _attach_mcp_connectors
                            # appends each opened session the moment its
                            # handshake succeeds, so a cancellation
                            # mid-attach (client disconnect during the
                            # handshake) leaves the partial progress here
                            # and the finally below closes every session
                            # that was actually opened.
                            await _attach_mcp_connectors(
                                agent,
                                wire_connectors,
                                attached_mcp,
                                **({"discovered": discovered} if discovered is not None else {}),
                                connector_index=connector_index,
                            )
                if is_mission:
                    guard = mission_tools.mission_recovery_guard(deps)
                    independent = bool(mission_context.get("independent_work"))
                    try:
                        apps = {} if guard.report_only else await mission_app_functions(
                            selected, deps.get("composio_accounts"), claims["sub"],
                        )
                        bundles, app_session = mission_app_bundle_tools(
                            selected, deps.get("composio_accounts"), claims["sub"], independent, guard,
                        )
                    except AppSetupError as error:
                        yield encoder.encode(RunErrorEvent(
                            type=EventType.RUN_ERROR, code="APPS_UNAVAILABLE", message=str(error),
                        ))
                        return
                    names, unavailable = enforce_mission_tools(
                        agent, selected, catalog.fn_index, discovered, [*mission_fns, *bundles],
                        independent, guard, apps=apps,
                    )
                    if unavailable and not guard.report_only:
                        agent.instructions = [
                            *(agent.instructions or []),
                            "Selected tools unavailable this run: " + " ".join(unavailable[:20]),
                            "If an unavailable tool is needed, report a tool blocker naming the function and source.",
                        ]
                    inner = _stream_component_run(
                        agent, run_input, user_id=user_id, deps=deps,
                        mission_tool_names=names, unavailable_tools=unavailable, recovery=guard,
                    )
                else:
                    app_approval_name = chat_session.approval_function_name if chat_session else None
                    names = apply_chat_tool_approvals(
                        agent, chat_approvals, discovered or {}, connector_index, app_approval_name,
                    )
                    citations = None
                    knowledge_config = stored_config.get("knowledge")
                    if claimed_agent_id == agent_id and agent.knowledge is not None and isinstance(knowledge_config, dict):
                        corpus = knowledge_config.get("name")
                        if isinstance(corpus, str) and corpus:
                            citations = ReplyCitations()
                            citations.attach_knowledge(agent, corpus)
                    inner = _stream_component_run(
                        agent, run_input, user_id=user_id, deps=deps,
                        chat_tool_names=names, app_approval_name=app_approval_name, citations=citations,
                    )
                try:
                    async for event in inner:
                        yield encoder.encode(event)
                finally:
                    # Deterministic close of the inner generator: the
                    # CancellableStreamingResponse only acloses THIS outer
                    # generator (GeneratorExit at the yield) — without this,
                    # the inner generator (and the agno run stream it wraps,
                    # closed in its own finally) finalizes only at GC.
                    # Shielded so the close completes even when the request
                    # task is already cancelled (client disconnect): in a
                    # cancelled scope every await raises, which would abort
                    # the close and leave the inner generator to GC.
                    with anyio.CancelScope(shield=True):
                        await _aclose_quietly(inner)
            finally:
                if app_session is not None:
                    with anyio.CancelScope(shield=True):
                        await app_session.close()
                if attached_mcp:
                    # Cancellation-safety: closing MCP sessions must not be
                    # skipped when the request task is cancelled mid-stream
                    # (client disconnect). The request runs under
                    # BaseHTTPMiddleware's anyio task group, where a
                    # cancelled scope makes EVERY subsequent await raise —
                    # a bare asyncio shield + second wait would never
                    # actually wait. An anyio shielded cancel scope is the
                    # correct pattern: awaits inside it are protected from
                    # the outer cancellation, so the closes run to
                    # completion no matter how the disconnect unwinds.
                    async def _close_mcp_sessions() -> None:
                        await asyncio.gather(
                            *(mcp_tools.__aexit__(None, None, None) for mcp_tools in attached_mcp),
                            return_exceptions=True,
                        )

                    with anyio.CancelScope(shield=True):
                        await _close_mcp_sessions()
                # The credential reset lives INSIDE the finally: an exception
                # unwinding through the finally (e.g. the cancellation above)
                # would otherwise skip it and leave the per-run key context
                # set. Harmless across tasks today (each request task runs in
                # its own context copy), but the finally is the correct home.
                reset_run_credentials(token)
                restore_run_logs(log_token)

        return CancellableStreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            # No CORS headers on purpose: CORS is browser-enforced and this
            # endpoint is server-to-server (the client's runtime attaches the
            # Bearer JWT). Serving `Access-Control-Allow-Origin: *` only
            # widened the probe surface for browser clients; every caller
            # here is a server that ignores CORS entirely.
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
            },
        )

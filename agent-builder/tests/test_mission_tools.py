"""Mission tools: injection gate, call-time callback, and dispatcher refusal.

What is pinned here:

- normal runs get NO mission tool (chat is unchanged),
- both reserved deps get the ``mission_report`` and ``save_artifact``
  Functions, whether ``mission_context`` arrives as a dict or a JSON string,
- malformed contexts, partial signals, and an unusable
  ``MISSION_CALLBACK_BASE_URL`` fail closed BEFORE anything is injected,
- the entrypoint reads mission id/token from ``run_context.dependencies`` at
  CALL time (not construction time) and posts the exact URL/header/body,
- a non-2xx callback surfaces the status and response body — never the token,
- the dispatcher injects the tool on mission runs (fresh and resume share the
  same pre-stream attach) and refuses a mission run that cannot report before
  starting the stream.

The wire tests use the real app/component fixtures and monkeypatch the stream
function: the point is the dispatcher's attach/refusal decision, not a model
call or MCP attach.
"""
import json
import logging
from types import SimpleNamespace

import httpx
import pytest
from ag_ui.core import EventType, RunAgentInput, ToolMessage
from agno.run.base import RunContext
from agno.tools.function import Function, FunctionCall

import dispatcher
import mission_tools
from platform_test_helpers import admin_headers, agui_body, component_payload, user_headers

BASE_URL = "http://tackui.internal:3000"
MISSION_ID = "mission-abc123"
CYCLE_ID = "cycle-1"
TOKEN = "mission-token-secret-value-do-not-log"


@pytest.fixture(autouse=True)
def scrub_mission_env(monkeypatch):
    """Make every test hermetic against a developer's mission env.

    Args:
        monkeypatch: pytest's patcher (restores the env after each test).
    """
    monkeypatch.delenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, raising=False)


def _mission_context(**overrides):
    """A well-formed mission context payload.

    Args:
        **overrides: Fields to replace/add.

    Returns:
        The context dict.
    """
    context = {
        "mission_id": MISSION_ID,
        "cycle_id": CYCLE_ID,
        "approval_mode": "ask_before_risky",
        "risk_tools": [],
    }
    context.update(overrides)
    return context


def _mission_deps(**overrides):
    """A well-formed mission dependency dict.

    Args:
        **overrides: Dependency keys to replace/add.

    Returns:
        The deps dict.
    """
    deps = {
        mission_tools.MISSION_CONTEXT_KEY: _mission_context(),
        mission_tools.MISSION_CALLBACK_TOKEN_KEY: TOKEN,
    }
    deps.update(overrides)
    return deps


def _run_context(deps):
    """A RunContext carrying one run's deps (the entrypoint's only input).

    Args:
        deps: The dependency dict.

    Returns:
        A RunContext for a mission cycle.
    """
    return RunContext(run_id="run-1", session_id="thread-1", dependencies=deps)


def _report_tool() -> Function:
    """Build the report Function under a valid env (helper for short tests).

    Returns:
        The mission_report Function.
    """
    tools = mission_tools.build_mission_tools(_mission_deps())
    assert [fn.name for fn in tools] == ["mission_report", "save_artifact", "notify_mission_owner", "recall_mission_memory"]
    return next(fn for fn in tools if fn.name == mission_tools.MISSION_REPORT_TOOL_NAME)


def _artifact_tool() -> Function:
    """Build the artifact Function under a valid env (helper for short tests).

    Returns:
        The save_artifact Function.
    """
    tools = mission_tools.build_mission_tools(_mission_deps())
    return next(fn for fn in tools if fn.name == mission_tools.SAVE_ARTIFACT_TOOL_NAME)


# -- the injection gate ------------------------------------------------------


def test_normal_deps_get_no_mission_tools():
    """A normal chat run (no deps, empty deps, credential deps) is untouched."""
    assert mission_tools.build_mission_tools(None) == []
    assert mission_tools.build_mission_tools({}) == []
    assert mission_tools.build_mission_tools({"openai_api_key": "sk-runner"}) == []


def test_both_mission_keys_get_the_mission_tools(monkeypatch):
    """Both reserved keys present -> the report and artifact Functions."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)

    tools = mission_tools.build_mission_tools(_mission_deps())

    assert [fn.name for fn in tools] == ["mission_report", "save_artifact", "notify_mission_owner", "recall_mission_memory"]
    assert tools[0].parameters["required"] == [
        "status",
        "summary",
        "plan",
        "state",
    ]
    assert tools[1].parameters["required"] == ["name", "mime"]


def test_json_string_mission_context_is_parsed(monkeypatch):
    """Older/test paths may deliver the context as a JSON string; parse it."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    deps = _mission_deps(
        **{mission_tools.MISSION_CONTEXT_KEY: json.dumps(_mission_context())}
    )

    tools = mission_tools.build_mission_tools(deps)

    assert [fn.name for fn in tools] == ["mission_report", "save_artifact", "notify_mission_owner", "recall_mission_memory"]


@pytest.mark.parametrize(
    ("context", "needle"),
    [
        ("not-json{", None),
        (json.dumps({"cycle_id": CYCLE_ID}), "mission_id"),
        ({"mission_id": "   ", "cycle_id": CYCLE_ID}, "mission_id"),
        ({"mission_id": MISSION_ID, "cycle_id": ""}, "cycle_id"),
        ({"mission_id": 7, "cycle_id": CYCLE_ID}, "mission_id"),
        (["mission", "cycle"], None),
        (None, None),
    ],
)
def test_malformed_mission_context_fails_closed(monkeypatch, context, needle):
    """Missing/blank ids and non-object contexts are refused, never injected."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    deps = _mission_deps(**{mission_tools.MISSION_CONTEXT_KEY: context})

    with pytest.raises(mission_tools.MissionConfigError) as excinfo:
        mission_tools.build_mission_tools(deps)

    message = str(excinfo.value)
    assert mission_tools.MISSION_CONTEXT_ERROR in message
    if needle is not None:
        assert needle in message
    assert TOKEN not in message


def test_mission_context_without_token_fails_closed(monkeypatch):
    """A context-only signal is a malformed mission run, not normal chat."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    deps = {mission_tools.MISSION_CONTEXT_KEY: _mission_context()}

    with pytest.raises(mission_tools.MissionConfigError) as excinfo:
        mission_tools.build_mission_tools(deps)

    assert str(excinfo.value) == mission_tools.MISSION_TOKEN_ERROR


def test_mission_token_without_context_fails_closed(monkeypatch):
    """A token-only signal is refused the same way."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    deps = {mission_tools.MISSION_CALLBACK_TOKEN_KEY: TOKEN}

    with pytest.raises(mission_tools.MissionConfigError) as excinfo:
        mission_tools.build_mission_tools(deps)

    assert mission_tools.MISSION_CONTEXT_ERROR in str(excinfo.value)


@pytest.mark.parametrize(
    "value",
    [
        None,  # unset
        "",  # blank
        "   ",  # whitespace
        "not-a-url",
        "ftp://example.com",
        "http://",
        "http://example.com/?query=1",
        "http://example.com/#fragment",
        "http://example.com:notaport",
        "http://[bad",
        "http://example.com/a b",
    ],
)
def test_unusable_callback_base_url_is_refused(monkeypatch, value):
    """Unset/blank/invalid base URL refuses the run before any tool exists."""
    if value is None:
        monkeypatch.delenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, raising=False)
    else:
        monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, value)

    with pytest.raises(mission_tools.MissionConfigError) as excinfo:
        mission_tools.build_mission_tools(_mission_deps())

    assert str(excinfo.value) == mission_tools.MISSION_CALLBACK_URL_ERROR
    assert TOKEN not in str(excinfo.value)


# -- the tool contract -------------------------------------------------------


def test_schema_requires_status_and_summary_and_leaks_nothing(monkeypatch):
    """The model-facing schema carries the five statuses and no token/URL."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _report_tool()
    params = fn.parameters

    assert params["required"] == ["status", "summary", "plan", "state"]
    assert params["properties"]["status"]["enum"] == [
        "continue",
        "wait",
        "blocked",
        "done",
        "failed",
    ]
    assert params["properties"]["blocker"]["properties"]["kind"]["enum"] == [
        "input",
        "secret",
        "connection",
        "tool",
        "approval",
    ]
    assert "run_context" not in params["properties"]

    model_facing = json.dumps({"description": fn.description, "parameters": params})
    assert TOKEN not in model_facing
    assert mission_tools.MISSION_CALLBACK_TOKEN_KEY not in model_facing
    assert mission_tools.MISSION_CALLBACK_BASE_URL_ENV not in model_facing
    assert "Bearer" not in model_facing
    assert "http://" not in model_facing
    assert "https://" not in model_facing
    assert "MISSION RULES" in fn.description
    assert "blocked" in fn.description
    # The model-facing contract names the canonical input question fields and
    # tells the agent that attached-tool API failures are not missing tools.
    assert '"key"' in fn.description
    assert '"label"' in fn.description
    assert '"select"' in fn.description
    assert "never \"id\"" in fn.description
    assert "already attached" in fn.description
    assert "MUST include plan" in fn.description
    assert "mark completed work done" in fn.description
    assert "status, summary, plan, and state are required" in fn.description
    assert "CHECK-IN DUE" in fn.description
    assert "Owner check-ins stay independent" in params["properties"]["wake_at"]["description"]
    assert params["properties"]["handoff"]["maxLength"] == 1500
    assert params["properties"]["decision"]["maxLength"] == 500
    assert "complete current plan" in params["properties"]["plan"]["description"]
    task = params["properties"]["plan"]["items"]
    assert task["required"] == ["id", "step", "status", "priority"]
    fields = task["properties"]
    assert fields["priority"]["enum"] == ["high", "medium", "low"]
    assert "cancelled" in fields["status"]["enum"]
    assert fields["depends_on"]["maxItems"] == 10
    assert fields["note"]["maxLength"] == 240
    assert "due_at" in fields
    assert "Required on every report" in params["properties"]["state"]["description"]
    request_description = params["properties"]["blocker"]["properties"]["request"][
        "description"
    ]
    assert "key" in request_description
    assert "not attached" in request_description


async def test_report_posts_the_exact_callback_request(monkeypatch):
    """Success: mission-id path, bearer header, JSON body == report args."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL + "/")
    fn = _report_tool()
    seen = []

    def handler(request):
        """Record the request and answer like tackui's report route."""
        seen.append(request)
        return httpx.Response(200, json={"ok": True, "cycle_id": CYCLE_ID})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))
    report = {
        "status": "continue",
        "summary": "Drafted the first three listings.",
        "next_step": "Publish after approval.",
        "plan": [
            {"id": 1, "step": "Research", "status": "done", "priority": "medium"},
            {
                "id": 2, "step": "Draft listings", "status": "doing", "priority": "high",
                "depends_on": [1], "due_at": "2026-06-01T12:00:00Z", "note": "Summer sale",
            },
        ],
        "state": {"created": 3},
    }

    result = await fn.entrypoint(run_context=_run_context(_mission_deps()), **report)

    assert result == {"ok": True, "cycle_id": CYCLE_ID}
    assert len(seen) == 1
    request = seen[0]
    assert request.method == "POST"
    assert str(request.url) == f"{BASE_URL}/api/internal/missions/{MISSION_ID}/report"
    assert request.headers["authorization"] == f"Bearer {TOKEN}"
    assert request.headers["content-type"].startswith("application/json")
    assert json.loads(request.content) == report
    assert TOKEN not in str(request.url)


async def test_entrypoint_reads_the_token_and_ids_at_call_time(monkeypatch):
    """The Function captures no mission state: the LIVE deps win at call time."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    # Built from one mission's deps...
    fn = _report_tool()
    other_id = "mission-from-call-time"
    other_token = "token-from-call-time"
    other_deps = {
        mission_tools.MISSION_CONTEXT_KEY: _mission_context(mission_id=other_id),
        mission_tools.MISSION_CALLBACK_TOKEN_KEY: other_token,
    }
    seen = []

    def handler(request):
        """Record the request (the call-time deps must be the source)."""
        seen.append(request)
        return httpx.Response(200, json={"ok": True, "cycle_id": CYCLE_ID})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))

    await fn.entrypoint(
        run_context=_run_context(other_deps), status="done", summary="Finished."
    )

    # ...but the call uses the run_context's deps, not the factory's.
    assert str(seen[0].url) == f"{BASE_URL}/api/internal/missions/{other_id}/report"
    assert seen[0].headers["authorization"] == f"Bearer {other_token}"


async def test_agno_injects_run_context_into_the_report_call(monkeypatch):
    """agno supplies the live RunContext; the model never sees that parameter."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _report_tool()
    fn.process_entrypoint(strict=False)
    fn._run_context = _run_context(_mission_deps())
    seen = []

    def handler(request):
        """Record the request made through agno's FunctionCall path."""
        seen.append(request)
        return httpx.Response(200, json={"ok": True, "cycle_id": CYCLE_ID})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))

    result = await FunctionCall(
        function=fn,
        arguments={
            "status": "continue",
            "summary": "Did the work.",
            "plan": [],
            "state": {},
        },
    ).aexecute()

    assert result.status == "success"
    assert result.result == {"ok": True, "cycle_id": CYCLE_ID}
    assert fn._framework_params == {"run_context"}
    assert fn.parameters["required"] == ["status", "summary", "plan", "state"]
    assert "run_context" not in fn.parameters["properties"]
    assert str(seen[0].url).endswith(f"/missions/{MISSION_ID}/report")


async def test_report_refuses_to_run_without_mission_deps(monkeypatch):
    """A call on a reconstructed normal context fails instead of reporting."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _report_tool()

    with pytest.raises(mission_tools.MissionReportError) as excinfo:
        await fn.entrypoint(
            run_context=_run_context({"openai_api_key": "sk-runner"}),
            status="continue",
            summary="No mission here.",
        )

    assert "only available on mission runs" in str(excinfo.value)


async def test_non_2xx_error_includes_status_and_body_not_token(monkeypatch):
    """Non-2xx is model-readable (status + body) and token-free."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _report_tool()

    def handler(request):
        """Reject the report like the route's zod validation."""
        return httpx.Response(
            422,
            json={
                "code": "INVALID_REPORT",
                "message": "A blocked report must include a blocker request.",
            },
        )

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))

    with pytest.raises(mission_tools.MissionReportError) as excinfo:
        await fn.entrypoint(
            run_context=_run_context(_mission_deps()),
            status="blocked",
            summary="Need an approval.",
        )

    message = str(excinfo.value)
    assert "422" in message
    assert "A blocked report must include a blocker request." in message
    assert TOKEN not in message


async def test_non_2xx_error_body_is_truncated(monkeypatch):
    """A huge error page must not be echoed wholesale into the tool result."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _report_tool()

    def handler(request):
        """Answer with a body far beyond the cap."""
        return httpx.Response(500, text="x" * 5000)

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))

    with pytest.raises(mission_tools.MissionReportError) as excinfo:
        await fn.entrypoint(
            run_context=_run_context(_mission_deps()),
            status="continue",
            summary="Working.",
        )

    message = str(excinfo.value)
    assert "HTTP 500" in message
    assert "..." in message
    assert len(message) < 2000


# -- save_artifact -----------------------------------------------------------


def test_artifact_schema_requires_name_and_mime_and_leaks_nothing(monkeypatch):
    """The artifact schema names the MIME allowlist and no transport secrets."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _artifact_tool()
    params = fn.parameters

    assert params["required"] == ["name", "mime"]
    assert params["additionalProperties"] is False
    assert set(params["properties"]["mime"]["enum"]) == {
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "application/pdf",
        "text/csv",
        "text/plain",
        "application/zip",
    }
    assert "image/svg+xml" not in params["properties"]["mime"]["enum"]
    assert "text/html" not in params["properties"]["mime"]["enum"]
    assert "run_context" not in params["properties"]

    model_facing = json.dumps({"description": fn.description, "parameters": params})
    assert TOKEN not in model_facing
    assert mission_tools.MISSION_CALLBACK_TOKEN_KEY not in model_facing
    assert mission_tools.MISSION_CALLBACK_BASE_URL_ENV not in model_facing
    assert "Bearer" not in model_facing
    assert "http://" not in model_facing
    assert "https://" not in model_facing


async def test_artifact_posts_the_exact_callback_request(monkeypatch):
    """Success: artifacts path, bearer header, JSON body == url arguments."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _artifact_tool()
    seen = []

    def handler(request):
        """Record the request and answer like the artifact route."""
        seen.append(request)
        return httpx.Response(200, json={"artifact_id": "artifact-1"})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))

    result = await fn.entrypoint(
        run_context=_run_context(_mission_deps()),
        name="listing-front.png",
        mime="image/png",
        url="https://cdn.example.com/front.png",
        metadata={"width": 2000},
    )

    assert result == {"artifact_id": "artifact-1"}
    assert len(seen) == 1
    request = seen[0]
    assert request.method == "POST"
    assert str(request.url) == (
        f"{BASE_URL}/api/internal/missions/{MISSION_ID}/artifacts"
    )
    assert request.headers["authorization"] == f"Bearer {TOKEN}"
    assert request.headers["content-type"].startswith("application/json")
    assert json.loads(request.content) == {
        "name": "listing-front.png",
        "mime": "image/png",
        "url": "https://cdn.example.com/front.png",
        "metadata": {"width": 2000},
    }
    assert TOKEN not in str(request.url)


async def test_artifact_accepts_base64_only(monkeypatch):
    """A small generated file travels as base64; no url key is invented."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _artifact_tool()
    seen = []

    def handler(request):
        """Record the request."""
        seen.append(request)
        return httpx.Response(200, json={"artifact_id": "artifact-2"})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))

    result = await fn.entrypoint(
        run_context=_run_context(_mission_deps()),
        name="notes.txt",
        mime="text/plain",
        base64="aGVsbG8=",
    )

    assert result == {"artifact_id": "artifact-2"}
    body = json.loads(seen[0].content)
    assert body == {"name": "notes.txt", "mime": "text/plain", "base64": "aGVsbG8="}


@pytest.mark.parametrize(
    "arguments",
    [
        {"name": "x.png", "mime": "image/png"},
        {
            "name": "x.png",
            "mime": "image/png",
            "url": "https://a.example/x.png",
            "base64": "aGVsbG8=",
        },
        {"name": "   ", "mime": "image/png", "base64": "aGVsbG8="},
        {"name": "x.png", "mime": "", "base64": "aGVsbG8="},
        {
            "name": "x.png",
            "mime": "image/png",
            "base64": "a" * (mission_tools.MAX_ARTIFACT_BASE64_CHARS + 1),
        },
    ],
)
async def test_artifact_rejects_unusable_arguments_before_http(
    monkeypatch, arguments
):
    """Bad argument shapes fail locally, with no network call."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _artifact_tool()
    called = []

    def handler(request):  # pragma: no cover - the test asserts it is not called
        """Fail the test if a request is made."""
        called.append(request)
        return httpx.Response(200, json={"artifact_id": "nope"})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))

    with pytest.raises(mission_tools.MissionArtifactError) as excinfo:
        await fn.entrypoint(run_context=_run_context(_mission_deps()), **arguments)

    assert called == []
    assert TOKEN not in str(excinfo.value)


async def test_artifact_non_2xx_error_includes_status_and_body_not_token(monkeypatch):
    """A rejected upload is model-readable (status + body) and token-free."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _artifact_tool()

    def handler(request):
        """Reject the artifact like the route's MIME sniffing."""
        return httpx.Response(
            400,
            json={
                "error": "The artifact bytes are text/plain, not the declared image/png.",
                "code": "ARTIFACT_INVALID",
            },
        )

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))

    with pytest.raises(mission_tools.MissionArtifactError) as excinfo:
        await fn.entrypoint(
            run_context=_run_context(_mission_deps()),
            name="x.png",
            mime="image/png",
            base64="aGVsbG8=",
        )

    message = str(excinfo.value)
    assert "400" in message
    assert "declared image/png" in message
    assert TOKEN not in message


async def test_artifact_refuses_to_run_without_mission_deps(monkeypatch):
    """A call on a reconstructed normal context fails instead of uploading."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    fn = _artifact_tool()

    with pytest.raises(mission_tools.MissionArtifactError) as excinfo:
        await fn.entrypoint(
            run_context=_run_context({"openai_api_key": "sk-runner"}),
            name="x.png",
            mime="image/png",
            base64="aGVsbG8=",
        )

    assert "only available on mission runs" in str(excinfo.value)


# -- risky-tool arming -------------------------------------------------------


def _risk_function(name: str) -> Function:
    """A minimal Function the arming helper can inspect.

    Args:
        name: The tool name.

    Returns:
        A fresh Function with no entrypoint behavior.
    """
    return Function(name=name, entrypoint=lambda: None)


def test_arm_marks_only_the_workers_risk_tools():
    """The worker's list wins; safe tools stay unguarded."""
    risky = _risk_function("update_listing")
    safe = _risk_function("create_draft_listing")
    agent = SimpleNamespace(tools=[risky, safe])
    deps = _mission_deps(
        **{
            mission_tools.MISSION_CONTEXT_KEY: _mission_context(
                risk_tools=["update_listing", "publish_listing"]
            )
        }
    )

    assert mission_tools.arm_mission_risk_tools(agent, deps) == 1
    assert risky.requires_confirmation is True
    assert safe.requires_confirmation in (None, False)


def test_arm_walks_into_toolkit_children():
    """A keyed toolkit holds its Functions; the helper must reach them."""
    from agno.tools import Toolkit

    risky = _risk_function("publish_listing")
    safe = _risk_function("get_shop")
    toolkit = Toolkit(name="etsy", tools=[risky, safe])
    agent = SimpleNamespace(tools=[toolkit])
    deps = _mission_deps(
        **{
            mission_tools.MISSION_CONTEXT_KEY: _mission_context(
                risk_tools=["publish_listing"]
            )
        }
    )

    assert mission_tools.arm_mission_risk_tools(agent, deps) == 1
    assert toolkit.get_functions()["publish_listing"].requires_confirmation is True
    assert toolkit.get_functions()["get_shop"].requires_confirmation in (None, False)


def test_arm_is_a_noop_for_auto_mode_and_normal_runs():
    """Only ask_before_risky mission runs are armed."""
    risky = _risk_function("update_listing")
    agent = SimpleNamespace(tools=[risky])

    auto = _mission_deps(
        **{
            mission_tools.MISSION_CONTEXT_KEY: _mission_context(
                approval_mode="auto", risk_tools=["update_listing"]
            )
        }
    )
    assert mission_tools.arm_mission_risk_tools(agent, auto) == 0
    assert risky.requires_confirmation in (None, False)
    assert mission_tools.arm_mission_risk_tools(agent, {"openai_api_key": "sk"}) == 0


def test_arm_falls_back_to_the_code_owned_risk_list(monkeypatch):
    """An older worker's context without risk_tools still arms the writes."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    risky = _risk_function("update_listing")
    agent = SimpleNamespace(tools=[risky])
    context = _mission_context()
    context.pop("risk_tools")
    deps = _mission_deps(**{mission_tools.MISSION_CONTEXT_KEY: context})

    assert mission_tools.arm_mission_risk_tools(agent, deps) == 1
    assert risky.requires_confirmation is True


@pytest.mark.parametrize("risk_tools", [["ok", 7], ["ok", "  "], "update_listing", ["x" * 101]])
def test_malformed_risk_tools_fail_closed(monkeypatch, risk_tools):
    """A malformed code-owned list refuses the run instead of skipping arming."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    deps = _mission_deps(
        **{mission_tools.MISSION_CONTEXT_KEY: _mission_context(risk_tools=risk_tools)}
    )

    with pytest.raises(mission_tools.MissionConfigError) as excinfo:
        mission_tools.build_mission_tools(deps)

    assert "risk_tools" in str(excinfo.value)


# -- the dispatcher: refusal and injection -----------------------------------


async def test_resume_path_hands_the_mission_tool_to_resume_paused_run(monkeypatch):
    """The approval-resume branch receives the same agent, mission tool included.

    A true paused-run resume needs a real agno session row; this pins the
    dispatcher's side of it: the agent passed into ``resume_paused_run`` is
    the one the route attached the mission tool to, with the mission deps.
    """
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    tools = mission_tools.build_mission_tools(_mission_deps())
    deps = _mission_deps()
    agent = SimpleNamespace(id="mission-resume-agent", tools=tools)
    captured = {}

    async def fake_resume(entity, session_id, tool_messages, run_context, run_kwargs):
        """Record what the resume branch would execute with."""
        captured["tools"] = [tool.name for tool in (entity.tools or [])]
        captured["deps"] = run_context.dependencies

        async def empty_stream():
            """No agno events — the point is the resume hand-off."""
            if False:  # pragma: no cover - makes this an async generator
                yield

        return empty_stream()

    monkeypatch.setattr(dispatcher, "resume_paused_run", fake_resume)
    run_input = RunAgentInput(
        threadId="thread-resume",
        runId="run-resume",
        messages=[
            ToolMessage(id="tm-1", content='{"accepted": true}', toolCallId="call-1")
        ],
        tools=[],
        context=[],
        state={},
    )

    events = [
        event
        async for event in dispatcher._stream_component_run(
            agent, run_input, user_id="user-1", deps=deps
        )
    ]

    assert captured["tools"] == ["mission_report", "save_artifact", "notify_mission_owner", "recall_mission_memory"]
    assert captured["deps"] == deps
    assert events and events[0].type == EventType.RUN_STARTED


def _create_component(client, component_id: str) -> None:
    """Create a published component with no config tools.

    Args:
        client: The TestClient fixture.
        component_id: The component's handle.
    """
    res = client.post(
        "/components",
        headers=admin_headers(sub="frontend-service"),
        json=component_payload(component_id=component_id),
    )
    assert res.status_code in (200, 201), res.text


def _capture_stream(monkeypatch):
    """Replace the run stream and record the agent's tool names per run.

    Args:
        monkeypatch: pytest's patcher.

    Returns:
        The list of captured tool-name lists, appended once per started run.
    """
    captured = []

    async def fake_stream(agent, run_input, user_id, deps):
        """Record what the dispatcher attached, then stream nothing."""
        captured.append(
            [getattr(tool, "name", type(tool).__name__) for tool in (agent.tools or [])]
        )
        if False:  # pragma: no cover - makes this an async generator
            yield

    monkeypatch.setattr(dispatcher, "_stream_component_run", fake_stream)
    return captured


def _mission_wire_context():
    """The AG-UI context items a mission run delivers (JSON-encoded values).

    Returns:
        The ``context`` list for ``agui_body``.
    """
    return [
        {
            "description": mission_tools.MISSION_CONTEXT_KEY,
            "value": json.dumps(_mission_context()),
        },
        {
            "description": mission_tools.MISSION_CALLBACK_TOKEN_KEY,
            "value": TOKEN,
        },
    ]


def test_wire_mission_run_injects_the_tool_and_normal_run_does_not(client, monkeypatch):
    """Dispatcher attach: mission deps add the tool; normal deps do not."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    component_id = "mission-inject-agent"
    _create_component(client, component_id)
    captured = _capture_stream(monkeypatch)

    mission_res = client.post(
        f"/agui/{component_id}",
        headers=user_headers(),
        json=agui_body(
            thread_id="thread-mission-inject",
            context=_mission_wire_context(),
        ),
    )
    assert mission_res.status_code == 200, mission_res.text
    assert captured and "mission_report" in captured[-1]
    assert "save_artifact" in captured[-1]
    assert TOKEN not in mission_res.text

    normal_res = client.post(
        f"/agui/{component_id}",
        headers=user_headers(),
        json=agui_body(thread_id="thread-normal-inject"),
    )
    assert normal_res.status_code == 200, normal_res.text
    assert captured and "mission_report" not in captured[-1]
    assert "save_artifact" not in captured[-1]


def test_recovery_route_reports_a_missing_builder_agent_to_the_worker(client, monkeypatch):
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    context = _mission_wire_context()
    context[0]["value"] = json.dumps(_mission_context(recovery_mode="normal"))
    response = client.post(
        "/agui/missing-mission-agent/mission-recovery",
        headers=user_headers(),
        json=agui_body(thread_id="missing-mission-component", context=context),
    )

    assert response.status_code == 200
    assert "RUN_ERROR" in response.text
    assert "MISSION_AGENT_UNAVAILABLE" in response.text


def test_wire_mission_run_without_callback_url_is_refused_before_streaming(
    client, monkeypatch, caplog
):
    """No base URL: the run ends with the constant RUN_ERROR, stream never starts."""
    component_id = "mission-refused-agent"
    _create_component(client, component_id)
    captured = _capture_stream(monkeypatch)
    built = []

    def build_spy(*args, **kwargs):
        """Record any agent construction (the run must refuse before it)."""
        built.append(True)
        return dispatcher.build_agent_for_run(*args, **kwargs)

    monkeypatch.setattr(dispatcher, "build_agent_for_run", build_spy)

    with caplog.at_level(logging.ERROR):
        res = client.post(
            f"/agui/{component_id}",
            headers=user_headers(),
            json=agui_body(
                thread_id="thread-mission-refused",
                context=_mission_wire_context(),
            ),
        )

    assert res.status_code == 200, res.text
    assert "RUN_ERROR" in res.text
    assert mission_tools.MISSION_CALLBACK_URL_ERROR in res.text
    assert captured == [], "the stream must not start without a callback URL"
    assert built == [], "the refusal must happen before agent construction"
    assert TOKEN not in res.text
    assert TOKEN not in caplog.text


def test_wire_malformed_mission_context_is_refused_before_streaming(client, monkeypatch):
    """A malformed context is refused before the agent/stream is built."""
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    component_id = "mission-malformed-agent"
    _create_component(client, component_id)
    captured = _capture_stream(monkeypatch)
    context = [
        {
            "description": mission_tools.MISSION_CONTEXT_KEY,
            "value": json.dumps({"cycle_id": CYCLE_ID}),  # no mission_id
        },
        {
            "description": mission_tools.MISSION_CALLBACK_TOKEN_KEY,
            "value": TOKEN,
        },
    ]

    res = client.post(
        f"/agui/{component_id}",
        headers=user_headers(),
        json=agui_body(thread_id="thread-mission-malformed", context=context),
    )

    assert res.status_code == 200, res.text
    assert "RUN_ERROR" in res.text
    assert mission_tools.MISSION_CONTEXT_ERROR in res.text
    assert captured == []
    assert TOKEN not in res.text


def test_independent_work_omits_guarded_writes_and_keeps_safe_tools():
    from agno.tools import Toolkit

    toolkit = Toolkit(name="etsy", tools=[_risk_function("publish_listing"), _risk_function("get_shop")])
    toolkit.async_functions["publish_listing"] = _risk_function("publish_listing")
    agent = SimpleNamespace(tools=[toolkit, _risk_function("update_listing"), _risk_function("mission_report")])
    deps = _mission_deps(
        **{mission_tools.MISSION_CONTEXT_KEY: _mission_context(
            independent_work=True, risk_tools=["publish_listing", "update_listing"]
        )}
    )
    assert mission_tools.arm_mission_risk_tools(agent, deps) == 0
    assert list(toolkit.get_async_functions()) == ["get_shop"]
    assert [fn.name for fn in agent.tools] == ["etsy", "mission_report"]
    blocker = mission_tools.MISSION_REPORT_PARAMETERS["properties"]["blocker"]
    assert blocker["properties"]["task_id"]["type"] == "integer"


async def test_recall_posts_to_mission_bound_callback(monkeypatch):
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    tool = next(fn for fn in mission_tools.build_mission_tools(_mission_deps())
                if fn.name == "recall_mission_memory")

    def handler(request):
        assert str(request.url) == f"{BASE_URL}/api/internal/missions/{MISSION_ID}/memory"
        assert request.headers["authorization"] == f"Bearer {TOKEN}"
        assert json.loads(request.content) == {"query": "December shipping", "kind": "lesson"}
        return httpx.Response(200, json={"memories": [{"text": "Check carrier schedules."}]})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))
    assert await tool.entrypoint(
        run_context=_run_context(_mission_deps()), query="December shipping", kind="lesson",
    ) == {"memories": [{"text": "Check carrier schedules."}]}
    with pytest.raises(RuntimeError, match="only available on mission runs"):
        await tool.entrypoint(run_context=_run_context({}), query="shipping")


async def test_report_scrubs_archive_fields_before_the_mailbox(monkeypatch):
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)

    def handler(request):
        fields = json.loads(request.content)
        assert fields["summary"] == "Verified with [redacted]."
        assert fields["decision"] == "Replace [redacted]."
        assert fields["result"] == "Confirmed [redacted]."
        assert fields["memories"] == [{"kind": "lesson", "text": "Avoid [redacted]."}]
        return httpx.Response(200, json={"ok": True, "cycle_id": CYCLE_ID})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(handler))
    deps = _mission_deps(
        mission_context=_mission_context(memory_secret_keys=["service_key", "mcp_connectors"]),
        service_key="test-private-key",
        mcp_connectors={"shipping": {"token": "connector-key"}},
    )
    await _report_tool().entrypoint(
        run_context=_run_context(deps),
        status="continue",
        summary="Verified with test-private-key.",
        decision="Replace connector-key.",
        result=f"Confirmed {TOKEN}.",
        memories=[{"kind": "lesson", "text": "Avoid test-private-key."}],
    )


def test_policy_endpoint_requires_mission_permissions(client, monkeypatch):
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    component_id = "mission-policy-agent"
    _create_component(client, component_id)
    captured = _capture_stream(monkeypatch)
    response = client.post(
        f"/agui/{component_id}/mission-policy",
        headers=user_headers(),
        json=agui_body(thread_id="policy-thread", context=_mission_wire_context()),
    )
    assert response.status_code == 200
    assert "requires explicit mission tool permissions" in response.text
    assert captured == []


async def test_dispatcher_reports_every_call_in_agno_confirmation_pause():
    from agno.models.response import ToolExecution
    from agno.run.agent import RunPausedEvent
    from agno.run.requirement import RunRequirement

    calls = [
        ToolExecution(tool_call_id="call-1", tool_name="mcp_publish", tool_args={"listing": 1}, requires_confirmation=True),
        ToolExecution(tool_call_id="call-2", tool_name="mcp_shop_update", tool_args={"name": "Shop"}, requires_confirmation=True),
    ]

    async def fake_run(**kwargs):
        assert kwargs["run_context"].client_tools is None
        yield RunPausedEvent(requirements=[RunRequirement(tool_execution=call) for call in calls])

    agent = SimpleNamespace(id="policy-agent", arun=fake_run)
    run_input = RunAgentInput.model_validate(agui_body(
        thread_id="policy-group", context=_mission_wire_context(),
    ))
    events = [event async for event in dispatcher._stream_component_run(
        agent, run_input, user_id="user-1", deps=_mission_deps(), tool_inventory=["mcp_publish"],
    )]
    request = next(event for event in events if getattr(event, "name", None) == "mission.approval_required")
    assert request.value == {"calls": [
        {"toolCallId": "call-1", "action": "mcp_publish", "args": {"listing": 1}},
        {"toolCallId": "call-2", "action": "mcp_shop_update", "args": {"name": "Shop"}},
    ]}
    assert events[-1].type == EventType.RUN_FINISHED


def test_spending_endpoint_requires_a_budgeted_run(client, monkeypatch):
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    component_id = "mission-spending-agent"
    _create_component(client, component_id)
    captured = _capture_stream(monkeypatch)
    response = client.post(
        f"/agui/{component_id}/mission-spending",
        headers=user_headers(),
        json=agui_body(thread_id="spending-thread", context=_mission_wire_context()),
    )
    assert response.status_code == 200
    assert "requires a mission spending limit" in response.text
    assert captured == []


@pytest.mark.asyncio
async def test_notify_mission_owner_uses_live_dependencies_and_redacts(monkeypatch):
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    secret = "account-secret-value"
    captured = []

    def accept(request):
        captured.append(request)
        assert request.url.path == "/api/internal/missions/live-mission/alerts"
        assert request.headers["Authorization"] == f"Bearer {TOKEN}"
        assert json.loads(request.content) == {
            "key": "inventory-sku-1",
            "title": "Stock is low",
            "detail": "Verified inventory. Credentials [redacted] and [redacted].",
        }
        return httpx.Response(201, json={"ok": True, "duplicate": False})

    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(accept))
    tool = next(
        fn for fn in mission_tools.build_mission_tools(_mission_deps())
        if fn.name == "notify_mission_owner"
    )
    context = _run_context(_mission_deps(
        mission_context=_mission_context(mission_id="live-mission", memory_secret_keys=["account"]),
        account={"secret": secret},
    ))
    result = await tool.entrypoint(
        context, "inventory-sku-1", "Stock is low", f"Verified inventory. Credentials {secret} and {TOKEN}."
    )
    assert result == {"ok": True, "duplicate": False}
    with pytest.raises(ValueError, match="without credentials"):
        await tool.entrypoint(context, secret, "Stock is low", "Verified inventory.")
    assert len(captured) == 1


@pytest.mark.asyncio
async def test_notify_mission_owner_returns_a_bounded_rate_limit_result(monkeypatch):
    with pytest.raises(RuntimeError, match="only available on mission runs"):
        await mission_tools._notify_mission_owner(_run_context({}), "event", "Title", "Details.")
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(lambda _: httpx.Response(429)))
    result = await mission_tools._notify_mission_owner(_run_context(_mission_deps()), "event", "Title", "Details.")
    assert result["ok"] is False
    assert "report" in result["detail"]

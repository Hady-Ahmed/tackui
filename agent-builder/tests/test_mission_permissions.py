from types import SimpleNamespace

import pytest
from agno.models.message import Message
from agno.models.openai import OpenAIChat
from agno.models.response import ToolExecution
from agno.tools import Toolkit
from agno.tools.function import Function

from mission_permissions import enforce_mission_tools, mission_function_name, parse_selected_tools

CONNECTOR = "connector", "orders"
TOOLKIT = "toolkit", "catalog"
REPORT = Function(name="mission_report", entrypoint=lambda: None, skip_entrypoint_processing=True)


def tool(name, effects=None, **kwargs):
    async def handler():
        if effects is not None:
            effects.append(name)
        return name

    return Function(name=name, entrypoint=handler, skip_entrypoint_processing=True, **kwargs)


def surface(*, tools=None, remote=None, selected=None, independent=False, report_only=False, apps=None):
    agent = SimpleNamespace(tools=tools)
    toolkit = Toolkit(name="remote")
    toolkit.async_functions = {fn.name: fn for fn in remote or []}
    recovery = SimpleNamespace(
        report_only=report_only,
        guard_tool=lambda fn, **kwargs: None,
        hold_on_tool_error=lambda fn: None,
    )
    names, unavailable = enforce_mission_tools(
        agent, selected or {}, {fn.name: SimpleNamespace(module="catalog") for fn in tools or []},
        {"orders": toolkit}, [REPORT], independent, recovery, apps=apps,
    )
    return agent, names, unavailable


async def test_explicit_permissions_cover_only_discovered_selected_functions():
    write = tool("write")
    agent, names, missing = surface(
        tools=[tool("read"), tool("new"), tool("write")], remote=[write, tool("new_remote")],
        selected={(*TOOLKIT, "read"): "allow", (*CONNECTOR, "write"): "ask", (*CONNECTOR, "removed"): "allow"},
    )
    allowed = {fn.name: fn for fn in await agent.aget_tools()}
    assert set(allowed) == {"mission_report", mission_function_name((*TOOLKIT, "read")),
                            mission_function_name((*CONNECTOR, "write"))}
    assert allowed[mission_function_name((*TOOLKIT, "read"))].requires_confirmation is False
    assert allowed[mission_function_name((*CONNECTOR, "write"))].requires_confirmation is True
    assert names[mission_function_name((*CONNECTOR, "write"))] == "write"
    assert write.requires_confirmation is not True
    assert missing == ["orders / removed is unavailable."]


@pytest.mark.parametrize("still_selected,still_discovered", [(False, True), (True, False), (False, False)])
async def test_revoked_and_removed_tools_cannot_resume_even_with_a_matching_name_elsewhere(still_selected, still_discovered):
    write = tool("write")
    alias = mission_function_name((*CONNECTOR, "write"))
    selected = {(*TOOLKIT, "write"): "allow"}
    if still_selected:
        selected[*CONNECTOR, "write"] = "ask"
    agent, _, _ = surface(tools=[write], remote=[write] if still_discovered else [], selected=selected)
    parked = ToolExecution(tool_name=alias, tool_call_id="parked", confirmed=True, requires_confirmation=True)
    allowed = {fn.name: fn for fn in await agent.aget_tools(run_response=SimpleNamespace(tools=[parked]))}
    assert parked.confirmed is False
    assert allowed[alias].entrypoint is not write.entrypoint
    assert "unavailable" in allowed[alias].entrypoint()
    assert alias not in {fn.name for fn in await agent.aget_tools()}


async def test_agno_parks_ask_first_and_executes_allowed_functions():
    effects = []
    agent, _, _ = surface(
        remote=[tool(name, effects) for name in ("read", "write", "new")],
        selected={(*CONNECTOR, "read"): "allow", (*CONNECTOR, "write"): "ask"},
    )
    functions = {fn.name: fn for fn in await agent.aget_tools()}
    model = OpenAIChat(id="test-model", api_key="dummy")
    requested = Message(role="assistant", tool_calls=[
        {"id": name, "type": "function", "function": {"name": mission_function_name((*CONNECTOR, name)), "arguments": "{}"}}
        for name in ("read", "write", "new")
    ])
    calls = model.get_function_calls_to_run(requested, [], functions)
    events = [event async for event in model.arun_function_calls(calls, [])]
    paused = [call.tool_name for event in events for call in getattr(event, "tool_executions", []) or []
              if call.requires_confirmation]
    assert effects == ["read"]
    assert paused == [mission_function_name((*CONNECTOR, "write"))]


async def test_unsupported_permissions_surface_a_reason_and_independent_work_hides_ask_tools():
    agent, _, missing = surface(
        remote=[tool("remote_execution", external_execution=True), tool("write")],
        selected={(*CONNECTOR, "remote_execution"): "ask", (*CONNECTOR, "write"): "ask"},
        independent=True,
    )
    assert [fn.name for fn in await agent.aget_tools()] == ["mission_report"]
    assert missing == ["orders / remote_execution cannot run with Mission permissions."]


@pytest.mark.parametrize("update", [{"permission": "deny"}, {"name": "bad name"}, {"source": ""}, {"kind": "implicit"}])
def test_invalid_selection_is_rejected(update):
    with pytest.raises(ValueError):
        parse_selected_tools([{"kind": "connector", "source": "orders", "name": "write", "permission": "allow", **update}])


def test_duplicate_selection_is_rejected():
    selection = {"kind": "connector", "source": "orders", "name": "write", "permission": "ask"}
    with pytest.raises(ValueError):
        parse_selected_tools([selection, selection])


async def test_mission_app_approval_cannot_resume_with_a_different_version():
    selection = {"kind": "app", "source": "notion", "name": "NOTION_FETCH_BLOCK_CONTENTS",
                 "version": "20251201_00", "permission": "ask"}
    old = next(iter(parse_selected_tools([selection])))
    current = parse_selected_tools([{**selection, "version": "20251202_00"}])
    new = next(iter(current))
    action = tool(selection["name"])
    agent, _, _ = surface(selected=current, apps={new: action})
    parked = ToolExecution(
        tool_name=mission_function_name(old), tool_call_id="parked", confirmed=True, requires_confirmation=True,
    )
    allowed = {fn.name: fn for fn in await agent.aget_tools(run_response=SimpleNamespace(tools=[parked]))}
    assert parked.confirmed is False
    assert allowed[parked.tool_name].entrypoint is not action.entrypoint
    assert allowed[mission_function_name(new)].requires_confirmation
    independent, _, _ = surface(selected=current, apps={new: action}, independent=True)
    assert [fn.name for fn in await independent.aget_tools()] == ["mission_report"]
    with pytest.raises(ValueError):
        parse_selected_tools([{**selection, "version": "latest"}])

from types import SimpleNamespace

import pytest
from agno.models.response import ToolExecution
from agno.tools.function import Function
from agno.tools.mcp import MCPTools

from mission_permissions import enforce_tool_policy, parse_tool_policy


def tool(name: str) -> Function:
    def handler() -> str:
        return f"Called {name}"

    return Function(name=name, entrypoint=handler, skip_entrypoint_processing=True)


def agent_with(*sources):
    async def discover(**kwargs):
        return sources

    return SimpleNamespace(aget_tools=discover)


async def test_applies_policy_to_mcp_and_implicit_tools_without_mutating_sources():
    connector = MCPTools(url="http://test.invalid/mcp", transport="streamable-http")
    connector.functions = {
        "get_orders": tool("get_orders"),
        "publish_listing": tool("publish_listing"),
        "delete_listing": tool("delete_listing"),
    }
    connector.async_functions = {"async_update": tool("async_update")}
    report = tool("mission_report")
    forged_report = tool("mission_report")
    agent = agent_with(report, forged_report, connector, tool("search_knowledge"), {"type": "web_search"})
    policy = parse_tool_policy({
        "default": "deny",
        "rules": [
            {"tool": "get_orders", "decision": "allow"},
            {"tool": "publish_listing", "decision": "approval"},
            {"tool": "async_update", "decision": "approval"},
        ],
    })
    inventory = enforce_tool_policy(agent, policy, [report], independent=False)
    available = {fn.name: fn for fn in await agent.aget_tools()}
    assert set(available) == {"mission_report", "get_orders", "publish_listing", "async_update"}
    assert available["mission_report"].entrypoint is report.entrypoint
    assert available["get_orders"].requires_confirmation is False
    for name in ("publish_listing", "async_update"):
        assert available[name].requires_confirmation is True
        assert available[name].approval_type == "required"
    assert connector.functions["publish_listing"].requires_confirmation is not True
    assert "delete_listing" in inventory
    assert "search_knowledge" in inventory


async def test_default_applies_to_new_tools_and_independent_work_hides_pending_writes():
    agent = agent_with(tool("mcp_update"), tool("duplicate"), tool("duplicate"), tool("get_orders"))
    enforce_tool_policy(agent, {
        "default": "approval",
        "rules": [{"tool": "get_orders", "decision": "allow"}],
    }, [], independent=True)
    assert [fn.name for fn in await agent.aget_tools()] == ["get_orders"]


async def test_policy_revocation_clears_prior_approval_and_only_supplies_rejection_stub():
    write = tool("publish_listing")
    agent = agent_with(write)
    enforce_tool_policy(agent, {"default": "deny", "rules": []}, [], independent=False)
    pending = [
        ToolExecution(tool_name="publish_listing", tool_call_id=str(i), confirmed=True, requires_confirmation=True)
        for i in range(2)
    ]
    available = await agent.aget_tools(run_response=SimpleNamespace(tools=pending))
    assert all(call.confirmed is False for call in pending)
    assert len(available) == 1 and available[0].entrypoint is not write.entrypoint
    assert "unavailable" in available[0].entrypoint()
    assert await agent.aget_tools() == []


@pytest.mark.parametrize("policy", [
    {"default": "unknown", "rules": []},
    {"default": "deny", "rules": [{"tool": "mission_report", "decision": "deny"}]},
    {"default": "deny", "rules": [{"tool": "bad tool name", "decision": "allow"}]},
    {"default": "deny", "rules": [{"tool": "dup", "decision": "deny"}] * 2},
])
def test_invalid_policy_is_rejected(policy):
    with pytest.raises(ValueError):
        parse_tool_policy(policy)


async def test_agno_executes_allowed_mcp_read_and_parks_guarded_write():
    from agno.models.message import Message
    from agno.models.openai import OpenAIChat

    executed = []
    connector = MCPTools(url="http://test.invalid/mcp", transport="streamable-http")

    def make_remote(name):
        async def handler():
            executed.append(name)
            return name

        return Function(name=name, entrypoint=handler, skip_entrypoint_processing=True)

    connector.functions = {
        name: make_remote(name) for name in ("read_orders", "publish_listing", "delete_listing")
    }
    agent = agent_with(connector)
    enforce_tool_policy(agent, {
        "default": "deny",
        "rules": [
            {"tool": "read_orders", "decision": "allow"},
            {"tool": "publish_listing", "decision": "approval"},
        ],
    }, [], independent=False)
    functions = {fn.name: fn for fn in await agent.aget_tools()}
    model = OpenAIChat(id="test-model", api_key="dummy")
    requested = Message(role="assistant", tool_calls=[
        {"id": name, "type": "function", "function": {"name": name, "arguments": "{}"}}
        for name in ("read_orders", "publish_listing", "delete_listing")
    ])
    transcript = []
    calls = model.get_function_calls_to_run(requested, transcript, functions)
    assert [call.function.name for call in calls] == ["read_orders", "publish_listing"]
    results = []
    events = [event async for event in model.arun_function_calls(calls, results)]
    paused = [
        call.tool_name
        for event in events
        for call in (getattr(event, "tool_executions", None) or [])
        if call.requires_confirmation
    ]
    assert executed == ["read_orders"]
    assert paused == ["publish_listing"]


async def test_owner_alert_follows_permissions_and_only_the_internal_tool_is_unmetered():
    alert = tool("notify_mission_owner")
    forged = tool("notify_mission_owner")
    meter = SimpleNamespace(tool_names=[])
    agent = agent_with(alert, forged)
    enforce_tool_policy(agent, {"default": "allow", "rules": []}, [alert], independent=False, spending_meter=meter)
    available = await agent.aget_tools()
    assert len(available) == 1
    assert available[0].entrypoint is alert.entrypoint
    assert available[0].requires_confirmation is False

    denied_agent = agent_with(alert)
    enforce_tool_policy(denied_agent, {"default": "deny", "rules": []}, [alert], independent=False, spending_meter=meter)
    assert await denied_agent.aget_tools() == []

    remote_agent = agent_with(forged)
    enforce_tool_policy(remote_agent, {"default": "allow", "rules": []}, [], independent=False, spending_meter=meter)
    assert await remote_agent.aget_tools() == []

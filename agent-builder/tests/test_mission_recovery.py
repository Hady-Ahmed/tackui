from types import SimpleNamespace

import httpx
import pytest
from agno.exceptions import StopAgentRun
from agno.models.openai import OpenAIChat
from agno.tools.function import Function, FunctionCall

from mission_permissions import enforce_mission_tools
from mission_recovery import RecoveryGuard


def configure(tool, recovery, internal=None):
    agent = SimpleNamespace(tools=[tool])
    selected = {("toolkit", "example", tool.name): "allow"}
    index = {tool.name: SimpleNamespace(module="example")}
    enforce_mission_tools(agent, selected, index, {}, internal or [], False, recovery)
    return agent


def guard(callback, mode="normal"):
    return RecoveryGuard(
        base_url="http://callback.test", mission_id="mission",
        token="run-token", mode=mode, post_json=callback,
    )


@pytest.mark.parametrize("authorization", ["accepted", "refused", "unavailable"])
async def test_mcp_entrypoint_requires_a_committed_recovery_receipt(authorization):
    seen = []

    async def callback(url, token, payload):
        assert url.endswith("/mission/tool-attempts")
        assert token == "run-token"
        assert payload == {"tool": "mcp_write"}
        seen.append("receipt")
        if authorization == "unavailable":
            raise RuntimeError("Receipt service unavailable.")
        return httpx.Response(200, json={"authorized": True}) if authorization == "accepted" else httpx.Response(409)

    def write():
        seen.append("tool call")
        return "ok"

    agent = configure(Function(name="mcp_write", entrypoint=write, skip_entrypoint_processing=True), guard(callback))
    functions = await agent.aget_tools()
    model = OpenAIChat(id="test", api_key="dummy")
    async for _ in model.arun_function_calls([FunctionCall(function=functions[0], arguments={}, call_id="call-1")], []):
        pass
    assert seen == (["receipt", "tool call"] if authorization == "accepted" else ["receipt"])


async def test_corrective_report_attempt_cannot_execute_tools_even_with_allow_policy():
    async def callback(*args, **kwargs):
        pytest.fail("the corrective report must not authorize tool attempts")

    def handler():
        return {}

    report = Function(name="mission_report", entrypoint=handler, skip_entrypoint_processing=True)

    write = Function(name="mcp_write", entrypoint=handler, skip_entrypoint_processing=True)
    agent = configure(write, guard(callback, "report_only"), [report])
    assert [fn.name for fn in await agent.aget_tools()] == ["mission_report"]


async def test_a_tool_error_stops_the_run_instead_of_inviting_the_model_to_repeat_it():
    authorized = []

    async def callback(*args, **kwargs):
        authorized.append(kwargs["payload"]["tool"])
        return httpx.Response(200, json={"authorized": True})

    def effectful_tool():
        raise httpx.ReadTimeout("the remote outcome is unknown")

    recovery = guard(callback)
    agent = configure(Function(name="mcp_write", entrypoint=effectful_tool, skip_entrypoint_processing=True), recovery)
    functions = await agent.aget_tools()
    call = FunctionCall(function=functions[0], arguments={}, call_id="call-1")
    with pytest.raises(StopAgentRun, match="uncertain outcome"):
        await call.aexecute()
    assert recovery.uncertain

    followup = FunctionCall(function=functions[0], arguments={}, call_id="call-2")
    with pytest.raises(StopAgentRun, match="uncertain outcome"):
        await followup.aexecute()
    assert authorized == ["mcp_write"]

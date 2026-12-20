from types import SimpleNamespace

import httpx
import pytest
from agno.models.openai import OpenAIChat
from agno.tools.function import Function, FunctionCall

from mission_permissions import enforce_tool_policy
from mission_spending import SpendingMeter, SpendingRefused, active_meter
from models import PlatformMixin


def meter_for(post_json):
    return SpendingMeter(
        base_url="http://callback.test", mission_id="mission", token="reserved-token",
        run_id="run-2", post_json=post_json, tool_names=["mcp_paid"],
    )


async def test_model_requests_reserve_before_invoking_provider_including_streams():
    events = []

    class Provider:
        id = "example-model"

        async def ainvoke(self):
            events.append("model")
            return "ok"

        async def ainvoke_stream(self):
            events.append("stream")
            yield "chunk"

    class PlatformModel(PlatformMixin, Provider):
        pass

    async def callback(url, token, payload):
        assert url.endswith("/mission/spending")
        assert token == "reserved-token"
        assert payload["runId"] == "run-2"
        assert payload["kind"] == "model"
        assert payload["name"] == "example-model"
        events.append("authorize")
        return httpx.Response(200, json={"authorized": True})

    model = PlatformModel()
    token = active_meter.set(meter_for(callback))
    try:
        assert await model.ainvoke() == "ok"
        assert [chunk async for chunk in model.ainvoke_stream()] == ["chunk"]
        assert events == ["authorize", "model", "authorize", "stream"]
    finally:
        active_meter.reset(token)
    assert await model.ainvoke() == "ok"
    assert events[-1] == "model"


@pytest.mark.parametrize("approval", [True, False])
async def test_paid_mcp_call_reserves_before_any_hook_or_entrypoint(approval):
    seen = []

    async def callback(url, token, payload):
        assert payload["kind"] == "tool"
        assert payload["name"] == "mcp_paid"
        seen.append("reserve")
        if approval:
            return httpx.Response(200, json={"authorized": True})
        return httpx.Response(409, json={"code": "MISSION_SPENDING_LIMIT"})

    def pre_hook():
        seen.append("pre-hook")

    def paid():
        seen.append("paid")
        return "ok"

    async def get_tools(**kwargs):
        return [
            Function(name="mcp_paid", entrypoint=paid, pre_hook=pre_hook, skip_entrypoint_processing=True),
            Function(name="unpriced_mcp", entrypoint=paid, skip_entrypoint_processing=True),
        ]

    agent = SimpleNamespace(aget_tools=get_tools)
    enforce_tool_policy(agent, {"default": "allow", "rules": []}, [], independent=False,
                        spending_meter=meter_for(callback))
    functions = await agent.aget_tools()
    assert [function.name for function in functions] == ["mcp_paid"]

    # The real Agno execution path must await the reservation even though
    # the underlying tool is synchronous.
    model = OpenAIChat(id="test-model", api_key="dummy")
    results = []
    async for _ in model.arun_function_calls(
        [FunctionCall(function=functions[0], arguments={}, call_id="call-2")], results,
    ):
        pass
    assert seen == (["reserve", "pre-hook", "paid"] if approval else ["reserve"])


async def test_provider_is_untouched_when_reservation_callback_is_unavailable():
    class Provider:
        id = "example-model"

        async def ainvoke(self):
            pytest.fail("provider called without authorization")

    class PlatformModel(PlatformMixin, Provider):
        pass

    async def callback(url, token, payload):
        raise httpx.ConnectError("unavailable")

    token = active_meter.set(meter_for(callback))
    try:
        with pytest.raises(SpendingRefused, match="authorization is unavailable"):
            await PlatformModel().ainvoke()
    finally:
        active_meter.reset(token)

"""Reserve the configured charge before a mission invokes a paid surface."""
import contextvars
import inspect
from typing import Optional
from urllib.parse import quote
from uuid import uuid4

import httpx
from agno.exceptions import StopAgentRun

active_meter: contextvars.ContextVar[Optional["SpendingMeter"]] = contextvars.ContextVar(
    "mission_spending_meter", default=None,
)
inside_model_request: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "mission_inside_model_request", default=False,
)


class SpendingRefused(Exception):
    pass


class SpendingMeter:
    def __init__(self, *, base_url, mission_id, token, run_id, post_json, tool_names):
        self.url = f"{base_url}/api/internal/missions/{quote(mission_id, safe='')}/spending"
        self.token = token
        self.run_id = run_id
        self.post_json = post_json
        self.tool_names = frozenset(tool_names)

    async def authorize(self, kind: str, name: str) -> None:
        try:
            response = await self.post_json(
                self.url,
                token=self.token,
                payload={
                    "operationId": str(uuid4()),
                    "runId": self.run_id,
                    "kind": kind,
                    "name": name,
                },
            )
            payload = response.json()
        except (httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
            raise SpendingRefused("Mission spending authorization is unavailable.") from exc
        if response.is_success and isinstance(payload, dict) and payload.get("authorized") is True:
            return
        code = payload.get("code") if isinstance(payload, dict) else None
        if code == "MISSION_SPENDING_LIMIT":
            raise SpendingRefused("This operation requires an increase to the mission spending limit.")
        if code == "MISSION_SPENDING_UNPRICED":
            raise SpendingRefused("This tool has no configured spending amount for this mission.")
        raise SpendingRefused("Mission spending authorization is unavailable.")

    def guard_tool(self, function, agent_hooks) -> None:
        # Agno runs pre-hooks before middleware and the actual entrypoint.
        # Reserve before either can have side effects.
        previous = function.pre_hook

        async def reserve_before_tool(fc, agent, team, run_context):
            try:
                await self.authorize("tool", function.name)
            except SpendingRefused as exc:
                raise StopAgentRun(str(exc)) from exc
            if previous:
                injected = {"fc": fc, "agent": agent, "team": team, "run_context": run_context}
                result = previous(**{
                    name: value for name, value in injected.items()
                    if name in inspect.signature(previous).parameters
                })
                if inspect.isawaitable(result):
                    await result

        async def use_async_execution(function, args):
            # The async middleware also sends formerly sync Functions through
            # Agno's async executor, which awaits the reservation pre-hook.
            return await function(**args)

        function.pre_hook = reserve_before_tool
        function.tool_hooks = [use_async_execution, *(agent_hooks or function.tool_hooks or [])]
        function.cache_results = False

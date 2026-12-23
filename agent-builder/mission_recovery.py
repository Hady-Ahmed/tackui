"""Commit a recovery receipt before running a potentially effectful tool."""

import inspect
from urllib.parse import quote

from agno.exceptions import RunCancelledException, StopAgentRun

UNCERTAIN_TOOL_OUTCOME = "A tool returned an uncertain outcome. The mission needs a recovery review."


class RecoveryGuard:
    def __init__(self, *, base_url, mission_id, token, mode, post_json):
        self.url = f"{base_url}/api/internal/missions/{quote(mission_id, safe='')}/tool-attempts"
        self.token = token
        self.report_only = mode == "report_only"
        self.post_json = post_json
        self.uncertain = False

    def guard_tool(self, function, *, display_name=None) -> None:
        previous = function.pre_hook

        async def track_before_tool(fc, agent, team, run_context):
            if self.uncertain:
                raise StopAgentRun(UNCERTAIN_TOOL_OUTCOME)
            try:
                response = await self.post_json(
                    self.url, token=self.token, payload={"tool": display_name or function.name},
                )
                if not response.is_success or response.json().get("authorized") is not True:
                    raise StopAgentRun("The mission could not safely authorize this tool attempt.")
                if previous:
                    injected = {"fc": fc, "agent": agent, "team": team, "run_context": run_context}
                    result = previous(**{
                        name: value for name, value in injected.items()
                        if name in inspect.signature(previous).parameters
                    })
                    if inspect.isawaitable(result):
                        await result
            except (StopAgentRun, RunCancelledException):
                raise
            except Exception as exc:
                # Agno can continue after ordinary pre-hook errors. Fail closed.
                raise StopAgentRun("The mission could not safely authorize this tool attempt.") from exc

        function.pre_hook = track_before_tool

    def hold_on_tool_error(self, function) -> None:
        async def execute(function, args):
            try:
                return await function(**args)
            except (StopAgentRun, RunCancelledException):
                raise
            except Exception as exc:
                # An exception can happen after the provider committed the
                # action. Stop this model run before it can retry the call.
                self.uncertain = True
                raise StopAgentRun(UNCERTAIN_TOOL_OUTCOME) from exc

        function.tool_hooks = [execute, *(function.tool_hooks or [])]

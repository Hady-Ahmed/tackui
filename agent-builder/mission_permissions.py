"""Enforce owner permissions on the final per-run Agno tool surface."""
import re
from collections import defaultdict
from typing import Any

from agno.tools import Toolkit
from agno.tools.function import Function

TOOL_NAME = re.compile(r"[A-Za-z0-9_.:-]{1,160}")
DECISIONS = ("allow", "approval", "deny")


def parse_tool_policy(value: Any) -> dict:
    if not isinstance(value, dict) or set(value) != {"default", "rules"} or value["default"] not in DECISIONS:
        raise ValueError("Invalid mission tool permissions")
    rules = value["rules"]
    if not isinstance(rules, list) or len(rules) > 100:
        raise ValueError("Invalid mission tool rules")
    seen = set()
    for rule in rules:
        if not isinstance(rule, dict) or set(rule) != {"tool", "decision"}:
            raise ValueError("Invalid mission tool rule")
        name = rule["tool"]
        if (
            not isinstance(name, str) or not TOOL_NAME.fullmatch(name)
            or name == "mission_report" or name in seen or rule["decision"] not in DECISIONS
        ):
            raise ValueError("Invalid mission tool rule")
        seen.add(name)
    return value


def _denied_tool_call(**kwargs) -> str:
    return "This tool is unavailable under the mission's current permissions."


def enforce_tool_policy(
    agent, policy: dict, mission_tools: list[Function], independent: bool, spending_meter=None, recovery=None,
) -> list[str]:
    """Wrap Agno's final discovery for fresh runs and continuations.

    That list includes late MCP functions and Agno's built-in knowledge and
    memory tools. Provider-native descriptors have no local enforcement
    point, so they are excluded from missions using explicit permissions.
    """
    # The Etsy toolkit imports mission_tools, which imports policy validation.
    from toolkits.etsy import EtsyTools

    # Match the built-in implementation, never a name supplied by an MCP server.
    read_only_etsy_methods = (
        EtsyTools.get_shop, EtsyTools.get_taxonomy, EtsyTools.get_seller_taxonomy,
        EtsyTools.list_listings, EtsyTools.get_listing,
    )
    original = agent.aget_tools
    decisions = {rule["tool"]: rule["decision"] for rule in policy["rules"]}
    internal = {tool.name: tool.entrypoint for tool in mission_tools}
    inventory: list[str] = []
    agent_hooks = getattr(agent, "tool_hooks", None)
    if spending_meter or recovery:
        # The global hooks replace Function hooks in Agno. Carry them into
        # the per-tool chain so authorization still runs first.
        agent.tool_hooks = None

    async def permission_checked_tools(*args, **kwargs):
        sources = await original(*args, **kwargs)
        candidates: dict[str, list[Function]] = defaultdict(list)
        for source in sources:
            if isinstance(source, Toolkit):
                functions = source.get_async_functions().values()
            elif isinstance(source, Function):
                functions = [source]
            elif callable(source) and hasattr(source, "__name__"):
                functions = [Function.from_callable(source)]
            else:
                continue
            for fn in functions:
                if not TOOL_NAME.fullmatch(fn.name):
                    continue
                if fn.name in internal and fn.entrypoint is not internal[fn.name]:
                    continue
                if fn.external_execution or fn.requires_user_input:
                    continue
                candidates[fn.name].append(fn)

        # Keep observed names within the worker journal's event size limit.
        inventory[:] = sorted(name for name in candidates if name != "mission_report")[:40]
        allowed = []
        for name, functions in candidates.items():
            # Two attached services may publish the same name. Refuse to
            # select one by incidental attachment order.
            if len(functions) != 1 or (recovery and recovery.report_only and name != "mission_report"):
                continue
            decision = "allow" if name == "mission_report" else decisions.get(name, policy["default"])
            if decision == "deny" or (decision == "approval" and independent):
                continue
            paid_surface = name not in ("mission_report", "recall_mission_memory") and (
                name != "notify_mission_owner" or name not in internal
            )
            if spending_meter and paid_surface and name not in spending_meter.tool_names:
                continue
            guarded = decision == "approval"
            function = functions[0]._per_run_copy()
            function.requires_confirmation = guarded
            function.approval_type = "required" if guarded else None
            function.cache_results = False
            spending_guarded = bool(spending_meter and paid_surface)
            trusted_read = getattr(function.entrypoint, "__func__", None) in read_only_etsy_methods
            recovery_guarded = bool(recovery and not trusted_read and (
                name not in ("mission_report", "recall_mission_memory", "notify_mission_owner")
                or name not in internal
            ))
            if recovery_guarded:
                recovery.guard_tool(function)
            if spending_guarded:
                spending_meter.guard_tool(function, agent_hooks)
            elif (spending_meter or recovery) and agent_hooks:
                function.tool_hooks = agent_hooks
            if recovery_guarded:
                recovery.hold_on_tool_error(function)
            allowed.append(function)
        # Re-read the current permitted tool names before Agno executes any
        # previously confirmed requirements. A denied or removed tool has
        # no entrypoint in the continuation and must never run.
        run_response = kwargs.get("run_response")
        if run_response is not None:
            eligible = {fn.name for fn in allowed}
            rejection_stubs = set()
            for call in run_response.tools or []:
                if call.requires_confirmation and call.tool_name not in eligible:
                    call.confirmed = False
                    call.confirmation_note = "Current mission tool permissions deny this call."
                    # Agno needs a function with the original name to write
                    # the rejection message. This stub has no external
                    # entrypoint and cannot perform the previously parked action.
                    if call.tool_name and call.tool_name not in rejection_stubs:
                        allowed.append(Function(
                            name=call.tool_name, entrypoint=_denied_tool_call,
                            skip_entrypoint_processing=True,
                        ))
                        rejection_stubs.add(call.tool_name)
        return allowed

    agent.aget_tools = permission_checked_tools
    return inventory

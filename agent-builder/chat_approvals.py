"""Builder approvals over AG-UI's standard interrupt and resume messages."""
import hashlib
import json
import re
from dataclasses import dataclass, field

from ag_ui.core import Interrupt, ToolMessage
from agno.run.base import RunStatus

from tool_permissions import (
    CHAT_ASK_PREFIX, can_confirm, exposed_functions, scoped_function_name, selection_permission, set_tool_confirmation,
)

APP_KEY = re.compile(r"composio:[a-z0-9][a-z0-9_-]{0,99}")
APP_ACTION = re.compile(r"[A-Z][A-Z0-9_]{0,159}")
MCP_TOOL = re.compile(r"[A-Za-z0-9_.:-]{1,160}")


class ChatApprovalError(ValueError):
    pass


@dataclass(frozen=True)
class ChatToolApprovals:
    tools: frozenset[str] = frozenset()
    connectors: frozenset[str] = frozenset()
    app_actions: dict = field(default_factory=dict)
    mcp_tools: dict = field(default_factory=dict)

    def fingerprint(self):
        # Must match the signed policy in lib/agents/registry.ts.
        policy = [sorted(self.tools), sorted(self.connectors)]
        if any(self.app_actions.values()) or any(self.mcp_tools.values()):
            for groups in (self.app_actions, self.mcp_tools):
                policy.append([(source, sorted(overrides.items())) for source, overrides in sorted(groups.items()) if overrides])
        canonical = json.dumps(policy, separators=(",", ":"), ensure_ascii=False)
        return hashlib.sha256(canonical.encode()).hexdigest()

    @classmethod
    def from_config(cls, config):
        if "tool_approvals" not in config:
            return cls()
        approvals = config["tool_approvals"]
        if (not isinstance(approvals, dict) or not {"tools", "connectors"} <= approvals.keys()
                or approvals.keys() - {"tools", "connectors", "appActions", "mcpTools"}):
            raise ChatApprovalError("This agent's saved approval settings are invalid.")
        for key in ("tools", "connectors"):
            values = approvals[key]
            if not isinstance(values, list) or any(not isinstance(value, str) or not 0 < len(value) <= 200 for value in values):
                raise ChatApprovalError("This agent's saved approval settings are invalid.")
        for key, pattern in (("appActions", APP_ACTION), ("mcpTools", MCP_TOOL)):
            groups = approvals.get(key, {})
            if not isinstance(groups, dict) or any(
                not isinstance(source, str) or not 0 < len(source) <= 200
                or (key == "appActions" and not APP_KEY.fullmatch(source))
                or not isinstance(values, dict) or any(
                    not isinstance(name, str) or not pattern.fullmatch(name) or value not in ("allow", "ask", "off")
                    for name, value in values.items()
                )
                for source, values in groups.items()
            ):
                raise ChatApprovalError("This agent's saved approval settings are invalid.")
        return cls(
            frozenset(approvals["tools"]), frozenset(approvals["connectors"]),
            approvals.get("appActions", {}), approvals.get("mcpTools", {}),
        )


def apply_chat_tool_approvals(agent, approvals, connectors, connector_index, app_approval_name):
    names = {}

    def gated_function(kind, source, fn, display=None):
        if not can_confirm(fn):
            return []
        function = fn._per_run_copy()
        function.name = scoped_function_name(
            (kind, source, fn.name, agent.id, fn.parameters), prefix=CHAT_ASK_PREFIX,
        )
        names[function.name] = display or fn.name
        return [set_tool_confirmation(function, True)]

    tools = []
    for source in agent.tools or []:
        functions = list(exposed_functions([source]))
        if not any(fn.name in approvals.tools for fn in functions):
            tools.append(source)
            continue
        for fn in functions:
            tools.extend(gated_function("toolkit", fn.name, fn) if fn.name in approvals.tools else [fn])
    for connector_id, source in connectors.items():
        overrides = approvals.mcp_tools.get(connector_id, {})
        default = "ask" if connector_id in approvals.connectors else "allow"
        if default == "ask" or overrides:
            url, label = connector_index[connector_id]
            for fn in exposed_functions([source]):
                permission = selection_permission(default, overrides, fn.name)
                if permission == "ask":
                    tools.extend(gated_function("connector", (connector_id, url), fn, f"{fn.name} via {label or connector_id}"))
                elif permission == "allow":
                    tools.append(fn)
        else:
            tools.append(source)
    if app_approval_name:
        names[app_approval_name] = "App action"
    agent.tools = tools
    return names


def is_managed_approval(call):
    return call is not None and (call.tool_name or "").startswith(CHAT_ASK_PREFIX)


def make_chat_interrupt(run_id, call, names, app_approval_name):
    args = call.tool_args or {}
    name = names[call.tool_name]
    if call.tool_name == app_approval_name and isinstance(args.get("action"), str):
        name = args["action"][:200]
    details = json.dumps(args.get("arguments", {}) if call.tool_name == app_approval_name else args, ensure_ascii=False)
    if len(details) > 600:
        details = details[:599] + "…"
    return Interrupt(
        id=f"{run_id}:{call.tool_call_id}",
        tool_call_id=call.tool_call_id,
        reason=f"Run {name}?",
        message=f"Review the tool inputs before approving. {details}" if args else "The agent is requesting permission to run this tool.",
    )


async def chat_resume_messages(agent, run_input, user_id, legacy_messages, names):
    """Translate a decision on the saved call into Agno's continuation input."""
    entries = run_input.resume or []
    if not entries and not legacy_messages:
        return []
    session = await agent.aget_session(session_id=run_input.thread_id)
    paused = [
        run for run in (session.runs or []) if run.status == RunStatus.paused
    ] if session else []
    if not entries:
        legacy_ids = {message.tool_call_id for message in legacy_messages}
        if any(
            is_managed_approval(requirement.tool_execution) and requirement.tool_execution.tool_call_id in legacy_ids
            for run in paused for requirement in (run.requirements or [])
        ):
            raise ChatApprovalError("Use the approval card to approve or deny this tool.")
        return legacy_messages

    error = "This approval is no longer available. Ask the agent to try the action again."
    answers = {entry.interrupt_id: entry for entry in entries}
    if len(answers) != len(entries):
        raise ChatApprovalError(error)
    matching = []
    for run in paused:
        if run.agent_id != agent.id or run.user_id != user_id:
            continue
        requirements = [req for req in (run.requirements or []) if not req.is_resolved()]
        pending = {
            f"{run.run_id}:{call.tool_call_id}": call
            for requirement in requirements
            if requirement.pause_type == "confirmation"
            and is_managed_approval(call := requirement.tool_execution) and call.tool_call_id
        }
        if len(pending) == len(requirements) and pending.keys() == answers.keys():
            matching.append(pending)
    if len(matching) != 1:
        raise ChatApprovalError(error)

    messages = []
    for interrupt_id, call in matching[0].items():
        entry = answers[interrupt_id]
        choice = entry.payload.get("approved") if isinstance(entry.payload, dict) else None
        if call.tool_name not in names or (entry.status == "resolved" and not isinstance(choice, bool)):
            raise ChatApprovalError(error)
        # Agno locates paused calls by tool-call ID. An ambiguous match
        # must never continue another saved call even for the same owner.
        if sum(
            req.tool_execution is not None and req.tool_execution.tool_call_id == call.tool_call_id
            for run in paused for req in (run.requirements or [])
        ) != 1:
            raise ChatApprovalError(error)
        messages.append(ToolMessage(
            id=interrupt_id, role="tool", tool_call_id=call.tool_call_id,
            content=json.dumps({"accepted": entry.status == "resolved" and choice is True}),
        ))
    return messages

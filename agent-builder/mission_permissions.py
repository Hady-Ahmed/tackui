"""Mission capabilities, bound to a source and a function before every run."""
import re

from agno.tools.function import Function
from composio_apps import is_mission_app_action
from tool_permissions import can_confirm, exposed_functions, scoped_function_name, set_tool_confirmation

TOOL_NAME = re.compile(r"[A-Za-z0-9_.:-]{1,160}")


def parse_selected_tools(value):
    if not isinstance(value, list) or len(value) > 500:
        raise ValueError("Invalid Mission tool selections")
    selected = {}
    identities = set()
    bundle_sources = set()
    individual_sources = set()
    for tool in value:
        if not isinstance(tool, dict):
            raise ValueError("Invalid Mission tool selection")
        fields = {"kind", "source", "name", "permission"}
        is_app = tool.get("kind") == "app"
        is_bundle = tool.get("kind") == "app_bundle"
        if is_app or is_bundle:
            fields.add("version")
        if is_bundle:
            fields.add("overrides")
        if set(tool) != fields:
            raise ValueError("Invalid Mission tool selection")
        kind, source, name, permission = (tool[key] for key in ("kind", "source", "name", "permission"))
        if (
            kind not in ("toolkit", "connector", "app", "app_bundle") or not isinstance(source, str)
            or not 0 < len(source) <= 200
            or not isinstance(name, str) or not TOOL_NAME.fullmatch(name) or permission not in ("allow", "ask")
        ):
            raise ValueError("Invalid Mission tool selection")
        identity = kind, source, name
        if identity in identities:
            raise ValueError("Duplicate Mission tool selection")
        identities.add(identity)
        if is_app or is_bundle:
            version = tool["version"]
            if not is_mission_app_action(source, "ALL_ACTIONS" if is_bundle else name, version):
                raise ValueError("Invalid Mission app action")
            identity += (version,)
        if is_app:
            individual_sources.add(source)
        if is_bundle:
            overrides = tool["overrides"]
            if name != "all_actions" or not isinstance(overrides, dict) or any(
                not is_mission_app_action(source, action, version) or policy not in ("allow", "ask", "off")
                for action, policy in overrides.items()
            ):
                raise ValueError("Invalid Mission app permissions")
            bundle_sources.add(source)
            permission = {"default": permission, "overrides": overrides}
        selected[identity] = permission
    if bundle_sources & individual_sources:
        raise ValueError("Conflicting Mission app selections")
    return selected


mission_function_name = scoped_function_name


def _unavailable(**kwargs):
    return "This tool is unavailable under the Mission's current selection."


def enforce_mission_tools(agent, selected, toolkit_index, connectors, internal, independent, recovery, *, apps=None):
    """Install exactly the discovered and selected functions, including on resume."""
    available = dict(apps or {})
    for fn in exposed_functions(agent.tools or []):
        entry = toolkit_index.get(fn.name)
        if entry:
            available["toolkit", entry.module, fn.name] = fn
    for connector_id, toolkit in connectors.items():
        for fn in exposed_functions([toolkit]):
            available["connector", connector_id, fn.name] = fn

    allowed = {fn.name: fn for fn in internal}
    display_names = {}
    unavailable = []
    for key, permission in selected.items():
        if key[0] == "app_bundle":
            continue
        fn = available.get(key)
        if not fn:
            unavailable.append(f"{key[1]} / {key[2]} is unavailable.")
            continue
        if not can_confirm(fn):
            unavailable.append(f"{key[1]} / {key[2]} cannot run with Mission permissions.")
            continue
        if recovery.report_only or (permission == "ask" and independent):
            continue
        function = fn._per_run_copy()
        function.name = mission_function_name(key)
        set_tool_confirmation(function, permission == "ask")
        recovery.guard_tool(function, display_name=fn.name)
        recovery.hold_on_tool_error(function)
        allowed[function.name] = function
        display_names[function.name] = fn.name

    if recovery.report_only:
        allowed = {"mission_report": allowed["mission_report"]}
    agent.tools = list(allowed.values())

    async def permission_checked_tools(*args, **kwargs):
        run_response = kwargs.get("run_response")
        functions = list(allowed.values())
        if run_response is not None:
            rejected = set()
            for call in run_response.tools or []:
                if call.requires_confirmation and call.tool_name not in allowed:
                    call.confirmed = False
                    call.confirmation_note = "This tool is no longer available to the Mission."
                    if call.tool_name and call.tool_name not in rejected:
                        functions.append(Function(
                            name=call.tool_name, entrypoint=_unavailable, skip_entrypoint_processing=True,
                        ))
                        rejected.add(call.tool_name)
        return functions

    agent.aget_tools = permission_checked_tools
    return display_names, unavailable

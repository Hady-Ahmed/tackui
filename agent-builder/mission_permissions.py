"""Mission capabilities, bound to a source and a function before every run."""
import hashlib
import json
import re

from agno.tools import Toolkit
from agno.tools.function import Function

TOOL_NAME = re.compile(r"[A-Za-z0-9_.:-]{1,160}")


def parse_selected_tools(value):
    if not isinstance(value, list) or len(value) > 500:
        raise ValueError("Invalid Mission tool selections")
    selected = {}
    for tool in value:
        if not isinstance(tool, dict) or set(tool) != {"kind", "source", "name", "permission"}:
            raise ValueError("Invalid Mission tool selection")
        kind, source, name, permission = (tool[key] for key in ("kind", "source", "name", "permission"))
        if (
            kind not in ("toolkit", "connector") or not isinstance(source, str) or not 0 < len(source) <= 200
            or not isinstance(name, str) or not TOOL_NAME.fullmatch(name) or permission not in ("allow", "ask")
            or (kind, source, name) in selected
        ):
            raise ValueError("Invalid Mission tool selection")
        selected[kind, source, name] = permission
    return selected


def mission_function_name(key):
    # A parked call must never bind to a different connector/toolkit that
    # publishes the same function name. Keep names valid for model APIs.
    digest = hashlib.sha256(json.dumps(key).encode()).hexdigest()[:20]
    return f"{re.sub(r'[^A-Za-z0-9_-]', '_', key[2])[:42]}__{digest}"


def exposed_functions(sources):
    for source in sources:
        if isinstance(source, Toolkit):
            yield from source.get_async_functions().values()
        elif isinstance(source, Function):
            yield source


def _unavailable(**kwargs):
    return "This tool is unavailable under the Mission's current selection."


def enforce_mission_tools(agent, selected, toolkit_index, connectors, internal, independent, recovery):
    """Install exactly the discovered and selected functions, including on resume."""
    available = {}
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
        fn = available.get(key)
        if not fn:
            unavailable.append(f"{key[1]} / {key[2]} is unavailable.")
            continue
        if fn.external_execution or fn.requires_user_input or fn.entrypoint is None:
            unavailable.append(f"{key[1]} / {key[2]} cannot run with Mission permissions.")
            continue
        if recovery.report_only or (permission == "ask" and independent):
            continue
        function = fn._per_run_copy()
        function.name = mission_function_name(key)
        function.requires_confirmation = permission == "ask"
        function.approval_type = "required" if function.requires_confirmation else None
        function.cache_results = False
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

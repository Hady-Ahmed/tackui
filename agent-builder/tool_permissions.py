"""Shared source binding and confirmation policy for Agno tools."""
import hashlib
import json
import re

from agno.tools import Toolkit
from agno.tools.function import Function

CHAT_ASK_PREFIX = "tackui_ask_"


def selection_permission(default, overrides, name):
    return overrides.get(name, default)


def scoped_function_name(key, prefix=""):
    # Pending calls must not bind to a different source publishing the same
    # name. Keep the final name within the model APIs' 64-character limit.
    digest = hashlib.sha256(json.dumps(key).encode()).hexdigest()[:20]
    name = re.sub(r"[^A-Za-z0-9_-]", "_", key[2])
    return f"{prefix}{name[:42 - len(prefix)]}__{digest}"


def exposed_functions(sources):
    for source in sources:
        if isinstance(source, Toolkit):
            yield from source.get_async_functions().values()
        elif isinstance(source, Function):
            yield source


def can_confirm(function):
    return not (function.external_execution or function.requires_user_input or function.entrypoint is None)


def set_tool_confirmation(function, required):
    function.requires_confirmation = required
    function.approval_type = "required" if required else None
    function.cache_results = False
    return function

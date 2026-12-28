"""Per-run Composio actions for the accounts authorized by TackUI."""

import asyncio
import json
import os
import re
from collections import defaultdict

import httpx
from agno.tools.function import Function

_API = "https://backend.composio.dev/api/v3.1"
_APP = re.compile(r"[a-z0-9][a-z0-9_-]{0,99}")
_ACCOUNT = re.compile(r"ca_[A-Za-z0-9_-]+")
_ACTION = re.compile(r"[A-Z][A-Z0-9_]{0,199}")
_VERSION = re.compile(r"\d{8}_\d+")
_RESULT_LIMIT = 80_000
REQUEST_MISSION_APP_ACTION = "request_mission_app_action"


class AppSetupError(Exception):
    pass


def is_mission_app_action(app, action, version):
    return bool(
        isinstance(app, str) and _APP.fullmatch(app)
        and isinstance(action, str) and len(action) <= 160 and _ACTION.fullmatch(action)
        and isinstance(version, str) and re.fullmatch(r"[0-9]{8}_[0-9]{1,8}", version)
    )


async def _request(key: str, method: str, path: str, **kwargs) -> dict | None:
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(25, connect=5), follow_redirects=False) as client:
            response = await client.request(method, f"{_API}/{path}", headers={"x-api-key": key}, **kwargs)
            response.raise_for_status()
            data = response.json()
            return data if isinstance(data, dict) else None
    except (httpx.HTTPError, ValueError):
        return None


def _authorized_accounts(apps, accounts, verified_user):
    key = os.environ.get("COMPOSIO_API_KEY", "").strip()
    if not key:
        raise AppSetupError("Apps are unavailable on this agent’s runtime.")
    if not isinstance(accounts, dict) or not isinstance(verified_user, str) or not verified_user:
        raise AppSetupError("This run needs your connected app accounts.")
    allowed_accounts: dict[str, str] = {}
    for slug in apps:
        account = accounts.get(slug)
        if not isinstance(account, str) or not _ACCOUNT.fullmatch(account):
            raise AppSetupError("This run needs your connected app accounts.")
        allowed_accounts[slug] = account
    return key, allowed_accounts


async def _execute(key, account, user, action, version, arguments):
    response = await _request(key, "POST", f"tools/execute/{action}", json={
        "connected_account_id": account,
        "user_id": user,
        "version": version,
        "arguments": arguments,
    })
    if not response or response.get("successful") is not True:
        return None
    result = json.dumps(response.get("data"), ensure_ascii=False)
    if len(result) > _RESULT_LIMIT:
        return json.dumps({"truncated": True, "preview": result[:_RESULT_LIMIT]}, ensure_ascii=False)
    return result


def app_functions(declared: object, accounts: object, verified_user: object) -> list[Function]:
    if declared is None or declared == []:
        return []
    if not isinstance(declared, list):
        raise AppSetupError("The agent’s app selection is invalid.")
    apps: list[str] = []
    for item in declared:
        slug = item.get("slug") if isinstance(item, dict) else None
        if not isinstance(slug, str) or not _APP.fullmatch(slug):
            raise AppSetupError("The agent’s app selection is invalid.")
        apps.append(slug)
    key, allowed_accounts = _authorized_accounts(apps, accounts, verified_user)
    discovered: dict[tuple[str, str], str] = {}

    async def find_app_actions(app: str, query: str) -> str:
        """Find actions in an app and return the argument schema for each match."""
        if app not in allowed_accounts:
            return json.dumps({"error": "This app is outside the agent’s selection."})
        response = await _request(key, "GET", "tools", params={
            "toolkit_slug": app,
            "query": query[:240],
            "limit": 8,
            "toolkit_versions": "latest",
            "include_deprecated": "false",
        })
        items = response.get("items") if response else None
        if not isinstance(items, list):
            return json.dumps({"error": "Couldn’t look up actions for this app."})
        matches = []
        for tool in items[:8]:
            if not isinstance(tool, dict) or tool.get("is_deprecated"):
                continue
            toolkit = tool.get("toolkit")
            action, version = tool.get("slug"), tool.get("version")
            if (not isinstance(toolkit, dict) or toolkit.get("slug") != app or
                not isinstance(action, str) or not _ACTION.fullmatch(action) or
                not isinstance(version, str) or not _VERSION.fullmatch(version)):
                continue
            result = {
                "action": action,
                "description": tool.get("description"),
                "arguments_schema": tool.get("input_parameters"),
            }
            if len(json.dumps(result)) > _RESULT_LIMIT // 8:
                continue
            discovered[(app, action)] = version
            matches.append(result)
        return json.dumps({"actions": matches})

    async def run_app_action(app: str, action: str, arguments: dict) -> str:
        """Run a discovered action using the current user's connected account."""
        version = discovered.get((app, action))
        if version is None or app not in allowed_accounts:
            return json.dumps({"error": "Find the action in an enabled app before running it."})
        result = await _execute(key, allowed_accounts[app], verified_user, action, version, arguments)
        if result is None:
            return json.dumps({
                "error": "The app action did not confirm success. Check the app before retrying a change.",
            })
        return result

    find = Function.from_callable(find_app_actions)
    find.description = "Find supported actions and argument schemas for enabled apps: " + ", ".join(apps)
    return [find, Function.from_callable(run_app_action)]


def _mission_function(key, account, user, action, version, tool):
    async def execute(**arguments):
        result = await _execute(key, account, user, action, version, arguments)
        if result is None:
            raise RuntimeError("The app action did not confirm success.")
        return result

    description = tool.get("description")
    return Function(
        name=action, description=description if isinstance(description, str) else action,
        parameters=tool["input_parameters"], entrypoint=execute, skip_entrypoint_processing=True,
    )


async def mission_app_functions(selected, accounts, verified_user):
    groups = defaultdict(list)
    for identity in selected:
        if identity[0] == "app":
            _, app, action, version = identity
            groups[app, version].append(action)
    if not groups:
        return {}
    key, allowed_accounts = _authorized_accounts({app for app, _ in groups}, accounts, verified_user)
    concurrency = asyncio.Semaphore(6)

    async def load(app, version, actions):
        async with concurrency:
            response = await _request(key, "GET", "tools", params={
                "tool_slugs": ",".join(actions),
                f"toolkit_versions[{app}]": version,
                "limit": len(actions),
                "include_deprecated": "false",
            })
        items = response.get("items") if response else None
        if not isinstance(items, list):
            return {}
        functions = {}
        for tool in items:
            if not isinstance(tool, dict) or tool.get("is_deprecated"):
                continue
            toolkit, action = tool.get("toolkit"), tool.get("slug")
            parameters = tool.get("input_parameters")
            if (not isinstance(toolkit, dict) or toolkit.get("slug") != app or action not in actions
                or tool.get("version") != version or not isinstance(parameters, dict)
                or parameters.get("type") != "object"):
                continue
            functions["app", app, action, version] = _mission_function(
                key, allowed_accounts[app], verified_user, action, version, tool,
            )
        return functions

    batches = await asyncio.gather(*(
        load(app, version, actions[offset:offset + 25])
        for (app, version), actions in groups.items()
        for offset in range(0, len(actions), 25)
    ))
    return {identity: function for batch in batches for identity, function in batch.items()}


def mission_app_bundle_tools(selected, accounts, verified_user, independent, recovery):
    bundles = {identity[1]: (identity[3], policy) for identity, policy in selected.items() if identity[0] == "app_bundle"}
    if recovery.report_only or not bundles:
        return []
    key, allowed_accounts = _authorized_accounts(bundles, accounts, verified_user)
    modes = {mode for _, policy in bundles.values() for mode in (policy["default"], *policy["overrides"].values())}
    modes.discard("off")
    if independent:
        modes.discard("ask")

    def permission(app, action, version):
        if not is_mission_app_action(app, action, version):
            return None
        bundle = bundles.get(app)
        if bundle is None or bundle[0] != version:
            return None
        policy = bundle[1]
        return policy["overrides"].get(action, policy["default"])

    def matches(tool, app, action, version):
        if not isinstance(tool, dict) or tool.get("is_deprecated"):
            return False
        toolkit, parameters = tool.get("toolkit"), tool.get("input_parameters")
        return (
            tool.get("slug") == action and tool.get("version") == version
            and isinstance(toolkit, dict) and toolkit.get("slug") == app
            and isinstance(parameters, dict) and parameters.get("type") == "object"
        )

    async def find_mission_app_actions(app: str, query: str) -> str:
        """Find enabled actions in a Mission app. Use the returned version, schema and execution tool."""
        bundle = bundles.get(app)
        if bundle is None:
            return json.dumps({"error": "This app is outside the Mission’s selection."})
        version = bundle[0]
        response = await _request(key, "GET", "tools", params={
            "toolkit_slug": app, f"toolkit_versions[{app}]": version, "query": query[:240],
            "limit": 32, "include_deprecated": "false",
        })
        items = response.get("items") if response else None
        if not isinstance(items, list):
            return json.dumps({"error": "Couldn’t look up actions for this app."})
        results = []
        for tool in items:
            action = tool.get("slug") if isinstance(tool, dict) else None
            mode = permission(app, action, version)
            if mode not in modes or not matches(tool, app, action, version):
                continue
            result = {
                "action": action, "version": version, "description": tool.get("description"),
                "arguments_schema": tool["input_parameters"],
                "execute_with": REQUEST_MISSION_APP_ACTION if mode == "ask" else "run_mission_app_action",
            }
            if len(json.dumps(result)) <= _RESULT_LIMIT // 8:
                results.append(result)
            if len(results) == 8:
                break
        return json.dumps({"actions": results})

    async def execute(mode, app, action, version, arguments):
        # Recheck the exact selection on every invocation, including a resumed
        # approval whose app, version, or policy could have changed.
        if mode not in modes or permission(app, action, version) != mode:
            return json.dumps({"error": "This action is unavailable under the Mission’s current permissions."})
        tool = await _request(key, "GET", f"tools/{action}", params={"version": version})
        if not matches(tool, app, action, version):
            return json.dumps({"error": "This app action is unavailable."})
        result = await _execute(key, allowed_accounts[app], verified_user, action, version, arguments)
        if result is None:
            raise RuntimeError("The app action did not confirm success.")
        return result

    async def run_mission_app_action(app: str, action: str, version: str, arguments: dict) -> str:
        """Run an app action the Mission owner allowed automatically."""
        return await execute("allow", app, action, version, arguments)

    async def request_mission_app_action(app: str, action: str, version: str, arguments: dict) -> str:
        """Ask the Mission owner to approve this app action before it executes."""
        return await execute("ask", app, action, version, arguments)

    find = Function.from_callable(find_mission_app_actions)
    find.description += " Mission apps: " + ", ".join(bundles) + "."
    functions = [find]
    for mode, entrypoint in (("allow", run_mission_app_action), ("ask", request_mission_app_action)):
        if mode not in modes:
            continue
        function = Function.from_callable(entrypoint)
        function.requires_confirmation = mode == "ask"
        function.approval_type = "required" if function.requires_confirmation else None
        recovery.guard_tool(function)
        recovery.hold_on_tool_error(function)
        functions.append(function)
    return functions

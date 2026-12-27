"""Per-run Composio actions for the accounts authorized by TackUI."""

import json
import os
import re

import httpx
from agno.tools.function import Function

_API = "https://backend.composio.dev/api/v3.1"
_APP = re.compile(r"[a-z0-9][a-z0-9_-]{0,99}")
_ACCOUNT = re.compile(r"ca_[A-Za-z0-9_-]+")
_ACTION = re.compile(r"[A-Z][A-Z0-9_]{0,199}")
_VERSION = re.compile(r"\d{8}_\d+")
_RESULT_LIMIT = 80_000


class AppSetupError(Exception):
    pass


async def _request(key: str, method: str, path: str, **kwargs) -> dict | None:
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(25, connect=5), follow_redirects=False) as client:
            response = await client.request(method, f"{_API}/{path}", headers={"x-api-key": key}, **kwargs)
            response.raise_for_status()
            data = response.json()
            return data if isinstance(data, dict) else None
    except (httpx.HTTPError, ValueError):
        return None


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
        response = await _request(key, "POST", f"tools/execute/{action}", json={
            "connected_account_id": allowed_accounts[app],
            "user_id": verified_user,
            "version": version,
            "arguments": arguments,
        })
        if not response or response.get("successful") is not True:
            return json.dumps({
                "error": "The app action did not confirm success. Check the app before retrying a change.",
            })
        result = json.dumps(response.get("data"), ensure_ascii=False)
        if len(result) > _RESULT_LIMIT:
            return json.dumps({"truncated": True, "preview": result[:_RESULT_LIMIT]}, ensure_ascii=False)
        return result

    find = Function.from_callable(find_app_actions)
    find.description = "Find supported actions and argument schemas for enabled apps: " + ", ".join(apps)
    return [find, Function.from_callable(run_app_action)]

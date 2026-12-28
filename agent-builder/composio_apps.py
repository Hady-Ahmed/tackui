"""Per-run Composio actions for the accounts authorized by TackUI."""

import asyncio
import json
import os
import re
from collections import defaultdict
from itertools import zip_longest

import anyio
import httpx
from agno.tools.function import Function
from tool_permissions import CHAT_ASK_PREFIX, scoped_function_name, selection_permission, set_tool_confirmation

_API = "https://backend.composio.dev/api/v3.1"
_APP = re.compile(r"[a-z0-9][a-z0-9_-]{0,99}")
_ACCOUNT = re.compile(r"ca_[A-Za-z0-9_-]+")
_SESSION = re.compile(r"trs_[A-Za-z0-9_-]{1,128}")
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


def _valid_action(tool, app, version):
    if not isinstance(tool, dict) or tool.get("is_deprecated"):
        return False
    toolkit, slug = tool.get("toolkit"), tool.get("slug")
    actual_version, parameters = tool.get("version"), tool.get("input_parameters")
    return (
        isinstance(toolkit, dict) and toolkit.get("slug") == app
        and isinstance(slug, str) and _ACTION.fullmatch(slug) is not None
        and isinstance(actual_version, str) and _VERSION.fullmatch(actual_version) is not None
        and actual_version == version
        and isinstance(parameters, dict) and parameters.get("type") == "object"
    )


def _search_result(actions):
    if actions:
        return json.dumps({"actions": actions})
    return json.dumps({
        "actions": [],
        "hint": "No actions matched this search. Try a shorter phrase for one operation.",
    })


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
    return _bounded_result(response.get("data"))


def _bounded_result(data):
    result = json.dumps(data, ensure_ascii=False)
    if len(result) > _RESULT_LIMIT:
        return json.dumps({"truncated": True, "preview": result[:_RESULT_LIMIT]}, ensure_ascii=False)
    return result


def chat_app_session(
    declared: object, accounts: object, verified_user: object, approval_apps: frozenset[str] = frozenset(),
    action_overrides: dict | None = None,
) -> "ComposioSession | None":
    if declared is None or declared == []:
        return None
    if not isinstance(declared, list):
        raise AppSetupError("The agent’s app selection is invalid.")
    apps: list[str] = []
    for item in declared:
        slug = item.get("slug") if isinstance(item, dict) else None
        if not isinstance(slug, str) or not _APP.fullmatch(slug):
            raise AppSetupError("The agent’s app selection is invalid.")
        apps.append(slug)
    key, allowed_accounts = _authorized_accounts(apps, accounts, verified_user)
    return ComposioSession(key, allowed_accounts, verified_user, approval_apps, action_overrides)


class ComposioSession:
    def __init__(
        self, key: str, accounts: dict[str, str], user: str, approval_apps: frozenset[str] = frozenset(),
        action_overrides: dict | None = None,
    ):
        self._key = key
        self._accounts = accounts
        self._user = user
        self._session_id: str | None = None
        self._lock = asyncio.Lock()
        self._discovered: set[tuple[str, str]] = set()
        self._approval_apps = approval_apps & accounts.keys()
        self._action_overrides = {app: overrides for app, overrides in (action_overrides or {}).items() if app in accounts}
        asks = self._approval_apps | {app for app, overrides in self._action_overrides.items() if "ask" in overrides.values()}
        binding = ("app", user, "request_app_action", sorted((app, accounts[app]) for app in asks))
        if self._action_overrides:
            binding += (sorted((app, sorted(actions.items())) for app, actions in self._action_overrides.items()),)
        self.approval_function_name = scoped_function_name(
            binding, prefix=CHAT_ASK_PREFIX,
        ) if asks else None

    def _permission(self, app, action):
        return selection_permission(
            "ask" if app in self._approval_apps else "allow", self._action_overrides.get(app, {}), action,
        )

    async def _open(self) -> str | None:
        async with self._lock:
            if self._session_id is None:
                # Capture the session ID even if the stream is cancelled during creation.
                # The stream closes the session in its cancellation-shielded cleanup.
                with anyio.CancelScope(shield=True):
                    response = await _request(self._key, "POST", "tool_router/session", json={
                        "user_id": self._user,
                        "toolkits": {"enable": list(self._accounts)},
                        "connected_accounts": {app: [account] for app, account in self._accounts.items()},
                        "multi_account": {"enable": True, "require_explicit_selection": True},
                        "manage_connections": {"enable": False},
                        "instant": False,
                        "workbench": {"enable": False},
                        "proxy_execute": {"enable": False},
                        "execute": {"enable_multi_execute": False},
                    })
                    session_id = response.get("session_id") if response else None
                    if isinstance(session_id, str) and _SESSION.fullmatch(session_id):
                        self._session_id = session_id
            return self._session_id

    async def close(self) -> None:
        session_id, self._session_id = self._session_id, None
        self._discovered.clear()
        if session_id is not None:
            await _request(self._key, "DELETE", f"tool_router/session/{session_id}", timeout=5)

    async def search(self, app: str, queries: list[str]):
        if app not in self._accounts:
            raise AppSetupError("This app is outside the run’s selection.")
        if not 1 <= len(queries) <= 5 or any(not isinstance(query, str) or not query.strip() for query in queries):
            raise AppSetupError("Provide one to five plain-language action queries.")
        session_id = await self._open()
        if session_id is None:
            raise AppSetupError(
                "Couldn’t start the app session. Ask your TackUI admin to check the Composio Session permissions."
            )
        response = await _request(self._key, "POST", f"tool_router/session/{session_id}/search", json={
            "queries": [{"use_case": f"{app}: {query.strip()[:300]}"} for query in queries],
        })
        schemas = response.get("tool_schemas") if response else None
        if not isinstance(schemas, dict):
            raise AppSetupError("Couldn’t look up actions for this app.")
        # Keep the provider's recommendations, and recheck the app boundary
        # before exposing any schema or accepting a subsequent execution.
        available = {
            action: schema for action, schema in schemas.items()
            if _ACTION.fullmatch(action) and not action.startswith("COMPOSIO_")
            and _schema_matches(schema, app, action)
        }
        return _recommendations(response, available)

    async def find_app_actions(self, app: str, queries: list[str]) -> str:
        """Find actions and their input schemas using Composio's natural-language search."""
        try:
            candidates = await self.search(app, queries)
        except AppSetupError as error:
            return json.dumps({"error": str(error)})
        candidates = {action: schema for action, schema in candidates.items() if self._permission(app, action) != "off"}
        missing = [action for action, schema in candidates.items() if not _has_input_schema(schema)][:8]
        if missing:
            candidates.update(await self._action_schemas(app, missing, self._session_id))

        matches = []
        for action, schema in candidates.items():
            if not _has_input_schema(schema):
                continue
            result = {
                "action": action,
                "description": schema.get("description"),
                "arguments_schema": schema["input_schema"],
            }
            if self.approval_function_name:
                result["execute_with"] = (
                    self.approval_function_name if self._permission(app, action) == "ask" else "run_app_action"
                )
            if len(json.dumps(result)) > _RESULT_LIMIT // 8:
                continue
            self._discovered.add((app, action))
            matches.append(result)
            if len(matches) == 8:
                break
        return _search_result(matches)

    async def run_app_action(self, app: str, action: str, arguments: dict) -> str:
        """Run an action found in this session using the connected account."""
        permission = self._permission(app, action)
        if permission == "ask":
            return json.dumps({"error": "Use the approval tool returned by find_app_actions for this action."})
        if permission == "off":
            return json.dumps({"error": "This action is excluded by the agent's permissions."})
        if self._session_id is None or (app, action) not in self._discovered:
            return json.dumps({"error": "Find the action in an enabled app before running it."})
        return await self._execute_action(self._session_id, app, action, arguments)

    async def request_app_action(self, app: str, action: str, arguments: dict) -> str:
        """Ask for approval to run an action returned by find_app_actions."""
        if app not in self._accounts or self._permission(app, action) != "ask" or not _ACTION.fullmatch(action) or action.startswith("COMPOSIO_"):
            return json.dumps({"error": "This action is unavailable under the app's current permissions."})
        # Agno invokes this entrypoint only after confirmation of its saved
        # arguments. Reopen the user's scoped Session and verify the exact
        # action still belongs to this app before executing.
        session_id = await self._open()
        if session_id is None or action not in await self._action_schemas(app, [action], session_id):
            return json.dumps({"error": "Couldn’t verify the approved app action."})
        return await self._execute_action(session_id, app, action, arguments)

    async def _action_schemas(self, app, actions, session_id):
        response = await _request(self._key, "POST", f"tool_router/session/{session_id}/execute_meta", json={
            "slug": "COMPOSIO_GET_TOOL_SCHEMAS",
            "arguments": {"tool_slugs": actions},
        })
        data = response.get("data") if response and response.get("result_type") == "completed" else None
        schemas = data.get("tool_schemas") if isinstance(data, dict) else None
        if not isinstance(schemas, dict):
            return {}
        return {
            action: schemas[action] for action in actions
            if _schema_matches(schemas.get(action), app, action) and _has_input_schema(schemas[action])
        }

    async def _execute_action(self, session_id, app, action, arguments):
        response = await _request(self._key, "POST", f"tool_router/session/{session_id}/execute", json={
            "tool_slug": action,
            "account": self._accounts[app],
            "arguments": arguments,
        })
        if not response or response.get("result_type") != "completed" or response.get("error"):
            return json.dumps({
                "error": "The app action did not confirm success. Check the app before retrying a change.",
            })
        return _bounded_result(response.get("data"))

    def functions(self) -> list[Function]:
        find = Function.from_callable(self.find_app_actions)
        find.description = (
            "Discover actions and input schemas for an enabled app. Describe each operation "
            "in a separate plain-language query, including prerequisite lookups. Enabled apps: "
            + ", ".join(self._accounts) + "."
        )
        functions = [find, Function.from_callable(self.run_app_action)]
        if self.approval_function_name:
            find.description += " Call the execution tool specified by execute_with."
            request = Function.from_callable(self.request_app_action, name=self.approval_function_name)
            functions.append(set_tool_confirmation(request, True))
        return functions


def _has_input_schema(schema):
    parameters = schema.get("input_schema")
    return (isinstance(parameters, dict) and parameters.get("type") == "object"
            and schema.get("hasFullSchema") is not False)


def _schema_matches(schema, app, action):
    toolkit = schema.get("toolkit") if isinstance(schema, dict) else None
    return isinstance(toolkit, str) and toolkit.lower() == app and schema.get("tool_slug") == action


def _recommendations(response, schemas):
    results = response.get("results")
    if not isinstance(results, list):
        return schemas
    ordered = {}
    for field in ("primary_tool_slugs", "related_tool_slugs"):
        recommendations = [result[field] for result in results
                           if isinstance(result, dict) and isinstance(result.get(field), list)]
        for group in zip_longest(*recommendations):
            for action in group:
                if isinstance(action, str) and action in schemas:
                    ordered[action] = schemas[action]
    return ordered | schemas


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


async def _pinned_app_tools(key, app, version, actions):
    if not actions:
        return {}
    response = await _request(key, "GET", "tools", params={
        "tool_slugs": ",".join(actions),
        f"toolkit_versions[{app}]": version,
        "limit": len(actions),
        "include_deprecated": "false",
    })
    items = response.get("items") if response else None
    if not isinstance(items, list):
        return None
    allowed = set(actions)
    return {tool["slug"]: tool for tool in items
            if _valid_action(tool, app, version) and tool["slug"] in allowed}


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
            tools = await _pinned_app_tools(key, app, version, actions)
        return {
            ("app", app, action, version): _mission_function(
                key, allowed_accounts[app], verified_user, action, version, tool,
            )
            for action, tool in (tools or {}).items()
        }

    batches = await asyncio.gather(*(
        load(app, version, actions[offset:offset + 25])
        for (app, version), actions in groups.items()
        for offset in range(0, len(actions), 25)
    ))
    return {identity: function for batch in batches for identity, function in batch.items()}


def mission_app_bundle_tools(selected, accounts, verified_user, independent, recovery):
    bundles = {identity[1]: (identity[3], policy) for identity, policy in selected.items() if identity[0] == "app_bundle"}
    if recovery.report_only or not bundles:
        return [], None
    key, allowed_accounts = _authorized_accounts(bundles, accounts, verified_user)
    session = ComposioSession(key, allowed_accounts, verified_user)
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
        return selection_permission(policy["default"], policy["overrides"], action)

    async def find_mission_app_actions(app: str, queries: list[str]) -> str:
        """Find enabled actions in a Mission app. Use the returned version, schema and execution tool."""
        bundle = bundles.get(app)
        if bundle is None:
            return json.dumps({"error": "This app is outside the Mission’s selection."})
        version = bundle[0]
        try:
            recommendations = await session.search(app, queries)
        except AppSetupError as error:
            return json.dumps({"error": str(error)})
        actions = [action for action in recommendations if permission(app, action, version) in modes][:25]
        # Sessions suggest current actions. The Mission's saved version is
        # authoritative for the schema that is shown and the action that runs.
        tools = await _pinned_app_tools(key, app, version, actions)
        if tools is None:
            return json.dumps({"error": "Couldn’t load actions in the Mission’s pinned app version."})
        results = []
        for action in actions:
            tool = tools.get(action)
            if tool is None:
                continue
            result = {
                "action": action, "version": version, "description": tool.get("description"),
                "arguments_schema": tool["input_parameters"],
                "execute_with": REQUEST_MISSION_APP_ACTION if permission(app, action, version) == "ask"
                else "run_mission_app_action",
            }
            if len(json.dumps(result)) <= _RESULT_LIMIT // 8:
                results.append(result)
            if len(results) == 8:
                break
        return _search_result(results)

    async def execute(mode, app, action, version, arguments):
        # Recheck the exact selection on every invocation, including a resumed
        # approval whose app, version, or policy could have changed.
        if mode not in modes or permission(app, action, version) != mode:
            return json.dumps({"error": "This action is unavailable under the Mission’s current permissions."})
        tool = await _request(key, "GET", f"tools/{action}", params={"version": version})
        if not _valid_action(tool, app, version) or tool["slug"] != action:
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
    find.description = (
        "Discover actions for a Mission app using one plain-language query per operation. "
        "Use the returned version and execution tool. Mission apps: " + ", ".join(bundles) + "."
    )
    functions = [find]
    for mode, entrypoint in (("allow", run_mission_app_action), ("ask", request_mission_app_action)):
        if mode not in modes:
            continue
        function = Function.from_callable(entrypoint)
        set_tool_confirmation(function, mode == "ask")
        recovery.guard_tool(function)
        recovery.hold_on_tool_error(function)
        functions.append(function)
    return functions, session

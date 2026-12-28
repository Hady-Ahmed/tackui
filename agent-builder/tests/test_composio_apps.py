import asyncio
import json
from types import SimpleNamespace

import pytest

import composio_apps
from mission_permissions import parse_selected_tools


APPS = [{"slug": "github", "name": "GitHub"}, {"slug": "slack", "name": "Slack"}]
ACCOUNTS = {"github": "ca_github", "slack": "ca_slack", "gmail": "ca_not_declared"}


@pytest.fixture(autouse=True)
def clean_database():
    """These action tests mock Composio and don’t use Postgres."""


def test_app_actions_require_every_declared_account_and_verified_identity(monkeypatch):
    monkeypatch.setenv("COMPOSIO_API_KEY", "project-key")
    assert composio_apps.chat_app_session(None, ACCOUNTS, None) is None
    with pytest.raises(composio_apps.AppSetupError):
        composio_apps.chat_app_session(APPS, {"github": "ca_github"}, "runner")
    with pytest.raises(composio_apps.AppSetupError):
        composio_apps.chat_app_session(APPS, ACCOUNTS, None)


@pytest.mark.asyncio
async def test_chat_session_pins_runner_and_accounts_and_finds_actions_from_plain_language(monkeypatch):
    monkeypatch.setenv("COMPOSIO_API_KEY", "session-key")
    requests = []
    search = "NOTION_SEARCH_NOTION_PAGE"
    read = "NOTION_FETCH_BLOCK_CONTENTS"
    session_path = "tool_router/session/trs_test"

    def schema(action, app="notion", full=True):
        return {
            "tool_slug": action, "toolkit": app.upper(), "description": "Read Notion",
            **({"input_schema": {"type": "object"}} if full else {"hasFullSchema": False}),
        }

    async def request(key, method, path, **kwargs):
        assert key == "session-key"
        requests.append((method, path, kwargs))
        if path == "tool_router/session":
            return {"session_id": "trs_test"}
        if path == f"{session_path}/search":
            return {
                "tool_schemas": {
                    read: schema(read, full=False),
                    search: schema(search),
                    "SLACK_SEND_MESSAGE": schema("SLACK_SEND_MESSAGE", "slack"),
                    "COMPOSIO_MANAGE_CONNECTIONS": schema("COMPOSIO_MANAGE_CONNECTIONS"),
                },
                "results": [{"primary_tool_slugs": [search]}, {"primary_tool_slugs": [read]}],
                "toolkit_connection_statuses": [{"id": "ca_preview", "current_user_info": {"email": "secret"}}],
            }
        if path == f"{session_path}/execute_meta":
            return {"result_type": "completed", "data": {"tool_schemas": {read: schema(read)}}}
        if path == f"{session_path}/execute":
            return {"result_type": "completed", "data": {"blocks": 3}}
        assert (method, path) == ("DELETE", session_path)
        return {"deleted": True}

    monkeypatch.setattr(composio_apps, "_request", request)
    session = composio_apps.chat_app_session(
        [{"slug": "notion"}], {"notion": "ca_preview", "slack": "ca_other"}, "runner",
    )
    discover, execute = session.functions()
    assert "slack" not in discover.description
    assert "error" in json.loads(await discover.entrypoint("slack", ["send a message"]))
    assert "error" in json.loads(await execute.entrypoint("notion", read, {}))
    unused = composio_apps.chat_app_session(APPS, ACCOUNTS, "another-runner")
    await unused.close()
    assert requests == []

    queries = ["Find a Notion page by title", "Read the child blocks of that page"]
    result = await discover.entrypoint("notion", queries)
    assert [tool["action"] for tool in json.loads(result)["actions"]] == [search, read]
    assert "ca_preview" not in result and "secret" not in result and "trs_test" not in result
    assert requests == [
        ("POST", "tool_router/session", {"json": {
            "user_id": "runner", "toolkits": {"enable": ["notion"]},
            "connected_accounts": {"notion": ["ca_preview"]},
            "multi_account": {"enable": True, "require_explicit_selection": True},
            "manage_connections": {"enable": False}, "instant": False,
            "workbench": {"enable": False}, "proxy_execute": {"enable": False},
            "execute": {"enable_multi_execute": False},
        }}),
        ("POST", f"{session_path}/search", {"json": {
            "queries": [{"use_case": f"notion: {query}"} for query in queries],
        }}),
        ("POST", f"{session_path}/execute_meta", {"json": {
            "slug": "COMPOSIO_GET_TOOL_SCHEMAS", "arguments": {"tool_slugs": [read]},
        }}),
    ]
    for app, action in [("slack", search), ("notion", "SLACK_SEND_MESSAGE"),
                        ("notion", "COMPOSIO_MANAGE_CONNECTIONS")]:
        assert "error" in json.loads(await execute.entrypoint(app, action, {}))
    assert len(requests) == 3
    assert json.loads(await execute.entrypoint("notion", read, {"block_id": "page"})) == {"blocks": 3}
    assert requests[-1] == ("POST", f"{session_path}/execute", {"json": {
        "tool_slug": read, "account": "ca_preview", "arguments": {"block_id": "page"},
    }})
    await session.close()
    assert requests[-1] == ("DELETE", session_path, {"timeout": 5})
    assert "error" in json.loads(await execute.entrypoint("notion", read, {}))


@pytest.mark.asyncio
async def test_chat_app_policy_cannot_execute_through_the_automatic_tool(monkeypatch):
    monkeypatch.setenv("COMPOSIO_API_KEY", "session-key")
    action = "GITHUB_CREATE_ISSUE"

    async def request(_key, method, path, **kwargs):
        if method == "POST" and path == "tool_router/session":
            return {"session_id": "trs_test"}
        if path.endswith("/search"):
            return {"tool_schemas": {
                action: {"tool_slug": action, "toolkit": "github", "input_schema": {"type": "object"}},
            }}
        if method == "DELETE":
            return {}
        raise AssertionError("An app marked Ask first must not execute automatically.")

    monkeypatch.setattr(composio_apps, "_request", request)
    session = composio_apps.chat_app_session(APPS, ACCOUNTS, "runner", frozenset({"github"}))
    find, automatic, approval = session.functions()
    result = json.loads(await find.entrypoint("github", ["Create an issue"]))
    assert result["actions"][0]["execute_with"] == approval.name
    assert approval.requires_confirmation
    assert "error" in json.loads(await automatic.entrypoint("github", action, {}))
    await session.close()


@pytest.mark.asyncio
async def test_chat_session_reports_setup_failure_and_never_falls_back_to_catalog_search(monkeypatch):
    monkeypatch.setenv("COMPOSIO_API_KEY", "session-key")

    async def request(key, method, path, **kwargs):
        assert (method, path) == ("POST", "tool_router/session")
        return None

    monkeypatch.setattr(composio_apps, "_request", request)
    session = composio_apps.chat_app_session(APPS, ACCOUNTS, "runner")
    discover, _ = session.functions()
    result = json.loads(await discover.entrypoint("github", ["find an issue"]))
    assert "Session permissions" in result["error"]
    await session.close()


def test_mission_binds_only_the_pinned_action_to_the_owners_account(monkeypatch):
    async def verify():
        selected = ("app", "github", "GITHUB_GET_ISSUE", "20251201_00")
        requests = []
        metadata = {
            "slug": selected[2], "version": selected[3], "toolkit": {"slug": "github"},
            "input_parameters": {"type": "object", "properties": {"issue": {"type": "integer"}}},
        }

        async def request(key, method, path, **kwargs):
            requests.append((key, method, path, kwargs))
            if method == "GET":
                return {"items": [
                    {**metadata, "version": "20251202_00"},
                    {**metadata, "toolkit": {"slug": "slack"}},
                    {**metadata, "slug": "GITHUB_DELETE_ISSUE"},
                    metadata,
                ]}
            if kwargs["json"]["arguments"] == {"issue": 42}:
                return {"successful": True, "data": {"issue": 42}}
            return {"successful": False}

        monkeypatch.setenv("COMPOSIO_API_KEY", "project-key")
        monkeypatch.setattr(composio_apps, "_request", request)
        with pytest.raises(composio_apps.AppSetupError):
            await composio_apps.mission_app_functions({selected: "ask"}, ACCOUNTS, None)
        with pytest.raises(composio_apps.AppSetupError):
            await composio_apps.mission_app_functions({selected: "ask"}, {"slack": "ca_slack"}, "owner")
        assert requests == []
        functions = await composio_apps.mission_app_functions({selected: "ask"}, ACCOUNTS, "owner")
        assert list(functions) == [selected]
        assert requests[-1][3]["params"]["toolkit_versions[github]"] == "20251201_00"
        fn = functions[selected]
        assert fn.parameters == metadata["input_parameters"]
        assert json.loads(await fn.entrypoint(issue=42)) == {"issue": 42}
        assert requests[-1] == ("project-key", "POST", "tools/execute/GITHUB_GET_ISSUE", {"json": {
            "connected_account_id": "ca_github", "user_id": "owner", "version": "20251201_00",
            "arguments": {"issue": 42},
        }})
        with pytest.raises(RuntimeError, match="did not confirm success"):
            await fn.entrypoint(issue=777)

    asyncio.run(verify())


async def test_mission_session_search_filters_actions_and_loads_only_the_pinned_schemas(monkeypatch):
    version = "20261211_00"
    search, read, excluded = "NOTION_SEARCH_NOTION_PAGE", "NOTION_FETCH_BLOCK_CONTENTS", "NOTION_CREATE_NOTION_PAGE"
    newer_only = "NOTION_GET_PAGE_MARKDOWN"
    selected = parse_selected_tools([{
        "kind": "app_bundle", "source": "notion", "name": "all_actions", "version": version,
        "permission": "allow", "overrides": {search: "ask", excluded: "off"},
    }])
    guarded = []
    recovery = SimpleNamespace(report_only=False, guard_tool=lambda fn: guarded.append(fn.name),
                               hold_on_tool_error=lambda fn: None)
    requests = []
    queries = ["Find a Notion page by title", "Read its child blocks"]

    def metadata(action, pinned=version):
        return {
            "slug": action, "version": pinned, "toolkit": {"slug": "notion"},
            "description": "Pinned action description",
            "input_parameters": {"type": "object", "properties": {"pinned_input": {"type": "string"}}},
        }

    async def request(key, method, path, **kwargs):
        requests.append((method, path, kwargs))
        if path == "tool_router/session":
            assert kwargs["json"]["user_id"] == "owner"
            assert kwargs["json"]["connected_accounts"] == {"notion": ["ca_notion_owner"]}
            assert kwargs["json"]["toolkits"] == {"enable": ["notion"]}
            return {"session_id": "trs_mission"}
        if path == "tool_router/session/trs_mission/search":
            assert kwargs["json"]["queries"] == [{"use_case": f"notion: {query}"} for query in queries]
            actions = [excluded, search, read, newer_only]
            return {
                "tool_schemas": {
                    action: {"tool_slug": action, "toolkit": "NOTION",
                             "input_schema": {"type": "object", "properties": {"latest_input": {"type": "string"}}}}
                    for action in actions
                },
                "results": [{"primary_tool_slugs": actions}],
            }
        if path == "tools":
            params = kwargs["params"]
            assert params["toolkit_versions[notion]"] == version
            assert excluded not in params["tool_slugs"]
            return {"items": [metadata(search), metadata(read), metadata(newer_only, pinned="20261212_00")]}
        if path == f"tools/{search}" and method == "GET":
            return metadata(search)
        if path == f"tools/execute/{search}":
            return {"successful": True, "data": {"ok": True}}
        assert (method, path) == ("DELETE", "tool_router/session/trs_mission")
        return {"deleted": True}

    monkeypatch.setenv("COMPOSIO_API_KEY", "project-key")
    monkeypatch.setattr(composio_apps, "_request", request)
    accounts = {"notion": "ca_notion_owner", "slack": "ca_unselected"}
    (lookup, run, ask), session = composio_apps.mission_app_bundle_tools(selected, accounts, "owner", False, recovery)
    assert guarded == [run.name, ask.name]
    assert ask.requires_confirmation and not run.requires_confirmation
    reported = json.loads(await lookup.entrypoint("notion", queries))["actions"]
    assert [(item["action"], item["version"], item["execute_with"]) for item in reported] == [
        (search, version, ask.name), (read, version, run.name),
    ]
    assert all("pinned_input" in item["arguments_schema"]["properties"] for item in reported)

    for function, app, action, pinned in (
        (run, "slack", read, version),
        (run, "notion", search, version),
        (run, "notion", excluded, version),
        (ask, "notion", excluded, version),
        (ask, "notion", search, "20261212_00"),
    ):
        assert "error" in json.loads(await function.entrypoint(app, action, pinned, {}))
    assert len(requests) == 3
    assert json.loads(await ask.entrypoint("notion", search, version, {"query": "Example"})) == {"ok": True}
    assert requests[-1] == ("POST", f"tools/execute/{search}", {"json": {
        "connected_account_id": "ca_notion_owner", "user_id": "owner", "version": version,
        "arguments": {"query": "Example"},
    }})
    independent, _ = composio_apps.mission_app_bundle_tools(selected, accounts, "owner", True, recovery)
    assert [fn.name for fn in independent] == [lookup.name, run.name]
    await session.close()
    assert requests[-1][:2] == ("DELETE", "tool_router/session/trs_mission")

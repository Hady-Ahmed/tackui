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
    assert composio_apps.app_functions(None, ACCOUNTS, None) == []
    with pytest.raises(composio_apps.AppSetupError):
        composio_apps.app_functions(APPS, {"github": "ca_github"}, "runner")
    with pytest.raises(composio_apps.AppSetupError):
        composio_apps.app_functions(APPS, ACCOUNTS, None)


def test_action_execution_is_bound_to_discovered_toolkit_and_runner(monkeypatch):
    asyncio.run(check_action_execution(monkeypatch))


async def check_action_execution(monkeypatch):
    monkeypatch.setenv("COMPOSIO_API_KEY", "project-key")
    requests = []

    async def request(key, method, path, **kwargs):
        assert key == "project-key"
        requests.append((method, path, kwargs))
        if method == "GET":
            return {"items": [
                {"slug": "GITHUB_CREATE_ISSUE", "toolkit": {"slug": "github"}, "version": "20251201_00",
                 "input_parameters": {"type": "object"}},
                {"slug": "SLACK_SEND_MESSAGE", "toolkit": {"slug": "slack"}, "version": "20251201_00"},
            ]}
        return {"successful": True, "data": {"number": 42}}

    monkeypatch.setattr(composio_apps, "_request", request)
    discover, execute = composio_apps.app_functions(APPS, ACCOUNTS, "runner")
    assert "gmail" not in discover.description
    assert "error" in json.loads(await discover.entrypoint("gmail", "send"))
    assert "error" in json.loads(await execute.entrypoint("github", "GITHUB_CREATE_ISSUE", {}))
    assert requests == []

    found = json.loads(await discover.entrypoint("github", "create issue"))
    assert [tool["action"] for tool in found["actions"]] == ["GITHUB_CREATE_ISSUE"]
    assert "error" in json.loads(await execute.entrypoint("github", "SLACK_SEND_MESSAGE", {}))
    assert "error" in json.loads(await execute.entrypoint("slack", "GITHUB_CREATE_ISSUE", {}))
    assert json.loads(await execute.entrypoint("github", "GITHUB_CREATE_ISSUE", {"title": "Bug"})) == {"number": 42}
    assert requests[-1] == ("POST", "tools/execute/GITHUB_CREATE_ISSUE", {"json": {
        "connected_account_id": "ca_github",
        "user_id": "runner",
        "version": "20251201_00",
        "arguments": {"title": "Bug"},
    }})

    _, other_execution = composio_apps.app_functions(APPS, ACCOUNTS, "another-runner")
    assert "error" in json.loads(await other_execution.entrypoint("github", "GITHUB_CREATE_ISSUE", {}))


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


def test_mission_whole_app_routes_each_action_by_its_current_permission(monkeypatch):
    async def verify():
        version = "20261211_00"
        selected = parse_selected_tools([{
            "kind": "app_bundle", "source": "github", "name": "all_actions", "version": version,
            "permission": "allow",
            "overrides": {"GITHUB_CREATE_ISSUE": "ask", "GITHUB_DELETE_ISSUE": "off"},
        }])
        guarded = []
        recovery = SimpleNamespace(report_only=False, guard_tool=lambda fn: guarded.append(fn.name),
                                   hold_on_tool_error=lambda fn: None)
        calls = []

        def metadata(action):
            return {"slug": action, "version": version, "toolkit": {"slug": "github"},
                    "input_parameters": {"type": "object"}}

        async def request(key, method, path, **kwargs):
            calls.append((method, path, kwargs))
            if path == "tools":
                assert kwargs["params"]["toolkit_versions[github]"] == version
                return {"items": [metadata(action) for action in (
                    "GITHUB_GET_ISSUE", "GITHUB_CREATE_ISSUE", "GITHUB_DELETE_ISSUE",
                )]}
            if method == "GET":
                return metadata(path.split("/")[-1])
            return {"successful": True, "data": {"ok": True}}

        monkeypatch.setenv("COMPOSIO_API_KEY", "project-key")
        monkeypatch.setattr(composio_apps, "_request", request)
        functions = composio_apps.mission_app_bundle_tools(selected, ACCOUNTS, "owner", False, recovery)
        lookup, run, ask = functions
        assert guarded == [run.name, ask.name]
        assert ask.requires_confirmation and not run.requires_confirmation
        reported = json.loads(await lookup.entrypoint("github", "issue"))
        assert [(item["action"], item["execute_with"]) for item in reported["actions"]] == [
            ("GITHUB_GET_ISSUE", run.name), ("GITHUB_CREATE_ISSUE", ask.name),
        ]
        for app, action, pinned in (
            ("slack", "GITHUB_GET_ISSUE", version),
            ("github", "GITHUB_CREATE_ISSUE", version),
            ("github", "GITHUB_DELETE_ISSUE", version),
            ("github", "GITHUB_GET_ISSUE", "20261212_00"),
        ):
            assert "error" in json.loads(await run.entrypoint(app, action, pinned, {}))
        assert len(calls) == 1
        assert json.loads(await ask.entrypoint("github", "GITHUB_CREATE_ISSUE", version, {"title": "Example"})) == {"ok": True}
        assert calls[-1] == ("POST", "tools/execute/GITHUB_CREATE_ISSUE", {"json": {
            "connected_account_id": "ca_github", "user_id": "owner", "version": version,
            "arguments": {"title": "Example"},
        }})
        independent = composio_apps.mission_app_bundle_tools(selected, ACCOUNTS, "owner", True, recovery)
        assert [fn.name for fn in independent] == [lookup.name, run.name]
        assert "error" in json.loads(await ask.entrypoint("github", "GITHUB_CREATE_ISSUE", "20261212_00", {}))
        assert len(calls) == 3

    asyncio.run(verify())

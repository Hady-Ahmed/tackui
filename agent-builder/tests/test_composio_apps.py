import asyncio
import json

import pytest

import composio_apps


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

"""Exercise discovery and approval across real Mission pause and resume requests."""

import json
from types import SimpleNamespace

import httpx
import pytest
from agno.models.openai import OpenAIChat
from openai.types.chat import ChatCompletionChunk

import composio_apps
import mission_tools
from models import platform_model_class
from platform_test_helpers import agui_body, mint_token


OWNER = "mission-owner"
MISSION = "notion-approval-mission"
THREAD = "notion-approval-thread"
VERSION = "20261211_00"
READ = "NOTION_FETCH_BLOCK_CONTENTS"
EXCLUDED = "NOTION_CREATE_NOTION_PAGE"
PlatformOpenAIChat = platform_model_class(OpenAIChat, "openai_api_key", "OPENAI_API_KEY")


class MissionSearchModel(PlatformOpenAIChat):
    calls = 0

    def get_async_client(self):
        async def create(**kwargs):
            MissionSearchModel.calls += 1
            assert MissionSearchModel.calls <= 4, "The model fixture repeated a Mission step."
            if MissionSearchModel.calls == 1:
                call = ("lookup", "find_mission_app_actions", {
                    "app": "notion", "queries": ["Read the child blocks of a Notion page"],
                })
            elif MissionSearchModel.calls == 2:
                call = ("excluded", "run_mission_app_action", {
                    "app": "notion", "action": EXCLUDED, "version": VERSION, "arguments": {},
                })
            elif MissionSearchModel.calls == 3:
                call = ("approval", "request_mission_app_action", {
                    "app": "notion", "action": READ, "version": VERSION,
                    "arguments": {"block_id": "shared-page"},
                })
            else:
                call = None

            async def stream():
                if call is None:
                    delta = {"role": "assistant", "content": "Mission continued."}
                    reason = "stop"
                else:
                    call_id, name, arguments = call
                    delta = {"role": "assistant", "tool_calls": [{
                        "index": 0, "id": call_id, "type": "function",
                        "function": {"name": name, "arguments": json.dumps(arguments)},
                    }]}
                    reason = "tool_calls"
                for part, finish in ((delta, None), ({}, reason)):
                    yield ChatCompletionChunk.model_validate({
                        "id": "mission-fixture", "object": "chat.completion.chunk", "created": 0, "model": self.id,
                        "choices": [{"index": 0, "delta": part, "finish_reason": finish}],
                    })

            return stream()

        return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))


def run_mission(client, *, account, run_id, messages=None, version=VERSION, read_policy="ask"):
    context = {
        "mission_id": MISSION, "cycle_id": "cycle-1", "recovery_mode": "normal",
        "component": {"model": {"id": "gpt-4o-mini", "name": "OpenAIChat"}},
        "tools": [{
            "kind": "app_bundle", "source": "notion", "name": "all_actions", "version": version,
            "permission": "allow", "overrides": {READ: read_policy, EXCLUDED: "off"},
        }],
    }
    body = agui_body(thread_id=THREAD, message="Read the Getting Started page in Notion.",
                     user_id="wrong-forwarded-user", context=[
        {"description": mission_tools.MISSION_CONTEXT_KEY, "value": json.dumps(context)},
        {"description": mission_tools.MISSION_CALLBACK_TOKEN_KEY, "value": "test-mission-token"},
        {"description": "composio_accounts", "value": json.dumps({"notion": account})},
        {"description": "openai_api_key", "value": "test-model-key"},
    ])
    body["run_id"] = run_id
    if messages is not None:
        body["messages"] = messages
    token = mint_token(["app:mission"], sub=OWNER, claims={"mission_id": MISSION, "thread_id": THREAD})
    response = client.post(f"/mission-runs/{MISSION}", json=body, headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200, response.text
    events = [json.loads(line.removeprefix("data:").strip())
              for line in response.text.splitlines() if line.startswith("data:")]
    assert [event for event in events if event["type"] == "RUN_ERROR"] == []
    assert events[-1]["type"] == "RUN_FINISHED"
    return events


@pytest.mark.parametrize("decision", ["accept", "deny", "exclude", "change_version"])
def test_mission_session_discovery_and_pinned_approval_resume(client, app, monkeypatch, decision):
    MissionSearchModel.calls = 0
    app.state.agent_os.registry.models[0] = MissionSearchModel(id="gpt-4o-mini")
    monkeypatch.setenv("COMPOSIO_API_KEY", "test-project-key")
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, "http://tackui.internal")
    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx.MockTransport(
        lambda request: httpx.Response(200, json={"authorized": True}),
    ))
    executed = []
    sessions = []
    closed = []
    reads = []

    def pinned_metadata():
        return {
            "slug": READ, "toolkit": {"slug": "notion"}, "version": VERSION,
            "input_parameters": {"type": "object", "properties": {"block_id": {"type": "string"}}},
        }

    async def request(key, method, path, **kwargs):
        if method == "POST" and path == "tool_router/session":
            sessions.append(kwargs["json"])
            return {"session_id": "trs_mission"}
        if method == "POST" and path == "tool_router/session/trs_mission/search":
            assert kwargs["json"]["queries"] == [{"use_case": "notion: Read the child blocks of a Notion page"}]
            return {"tool_schemas": {
                action: {"toolkit": "NOTION", "tool_slug": action} for action in (EXCLUDED, READ)
            }}
        if method == "DELETE":
            closed.append(path)
            return {"deleted": True}
        if method == "GET" and path == "tools":
            assert kwargs["params"]["tool_slugs"] == READ
            assert kwargs["params"]["toolkit_versions[notion]"] == VERSION
            return {"items": [pinned_metadata()]}
        if method == "GET" and path == f"tools/{READ}":
            reads.append(kwargs["params"]["version"])
            return pinned_metadata()
        if method == "POST" and path.startswith("tools/execute/"):
            executed.append((path, kwargs["json"]))
            return {"successful": True, "data": {"blocks": 3}}
        raise AssertionError((method, path))

    monkeypatch.setattr(composio_apps, "_request", request)
    events = run_mission(client, account="ca_owner_initial", run_id="initial")
    lookup = next(event["content"] for event in events
                  if event["type"] == "TOOL_CALL_RESULT" and event["toolCallId"] == "lookup")
    assert [action["action"] for action in json.loads(lookup)["actions"]] == [READ]
    assert any(event["type"] == "TOOL_CALL_RESULT" and event["toolCallId"] == "excluded"
               and "unavailable" in event["content"] for event in events)
    approval = next(event for event in events if event.get("name") == "mission.approval_required")
    assert approval["value"]["calls"] == [{
        "toolCallId": "approval", "action": READ,
        "args": {"app": "notion", "action": READ, "version": VERSION, "arguments": {"block_id": "shared-page"}},
    }]
    assert executed == reads == []
    assert len(sessions) == 1
    assert sessions[0]["user_id"] == OWNER
    assert sessions[0]["connected_accounts"] == {"notion": ["ca_owner_initial"]}
    assert closed == ["tool_router/session/trs_mission"]

    run_mission(client, account="ca_owner_reconnected", run_id="resume", messages=[{
        "id": "decision", "role": "tool", "tool_call_id": "approval",
        "content": json.dumps({"accepted": decision != "deny"}),
    }], version="20261212_00" if decision == "change_version" else VERSION,
        read_policy="off" if decision == "exclude" else "ask")
    if decision == "accept":
        assert reads == [VERSION]
        assert executed == [(f"tools/execute/{READ}", {
            "connected_account_id": "ca_owner_reconnected", "user_id": OWNER,
            "version": VERSION, "arguments": {"block_id": "shared-page"},
        })]
    else:
        assert executed == reads == []
    assert len(sessions) == 1

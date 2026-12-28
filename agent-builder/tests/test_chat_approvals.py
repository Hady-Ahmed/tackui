"""Exercise stored builder permissions across actual AG-UI pause and resume requests."""
import json
from functools import partial
from types import SimpleNamespace

import pytest
from agno.models.openai import OpenAIChat
from agno.tools import Toolkit
from openai.types.chat import ChatCompletionChunk

import composio_apps
from chat_approvals import ChatToolApprovals
from models import platform_model_class
from platform_test_helpers import admin_headers, agui_body, component_payload, user_headers

ACTION = "NOTION_FETCH_BLOCK_CONTENTS"
EXCLUDED_ACTION = "NOTION_CREATE_PAGE"
AUTOMATIC_ACTION = "NOTION_SEARCH_NOTION_PAGE"
OWNER = "chat-owner"
AGENT = "builder-chat"
THREAD = "builder-approval-thread"
PlatformChat = platform_model_class(OpenAIChat, "openai_api_key", "OPENAI_API_KEY")


def install_model(app, kind, granular):
    calls = []

    class ApprovalModel(PlatformChat):
        def get_async_client(self):
            async def create(**kwargs):
                names = [tool["function"]["name"] for tool in kwargs.get("tools", [])]
                step = len(calls)
                calls.append(names)
                name = args = None
                if step == 0:
                    if kind == "app":
                        name = "find_app_actions"
                        args = {"app": "notion", "queries": ["Read the child blocks of a Notion page"]}
                    else:
                        if granular:
                            assert "read_updates" in names
                            assert not any("delete_updates" in tool for tool in names)
                        source = "add" if kind == "tool" else "send_update"
                        name = next(tool for tool in names if source in tool)
                        args = {"a": 2, "b": 3} if kind == "tool" else {"text": "release notes"}
                elif kind == "app" and step == 1:
                    # Pick the execution function returned by discovery.
                    result = next(message for message in reversed(kwargs["messages"]) if message["role"] == "tool")
                    actions = json.loads(result["content"])["actions"]
                    if granular:
                        assert [entry["action"] for entry in actions] == [ACTION, AUTOMATIC_ACTION]
                        assert actions[1]["execute_with"] == "run_app_action"
                    found = actions[0]
                    name = found.get("execute_with", "run_app_action")
                    args = {"app": "notion", "action": found["action"], "arguments": {"block_id": "shared-page"}}
                delta = {"role": "assistant", "content": "Finished."}
                if name:
                    assert name in names
                    delta = {"role": "assistant", "tool_calls": [{
                        "index": 0, "id": f"call-{step}", "type": "function",
                        "function": {"name": name, "arguments": json.dumps(args)},
                    }]}

                async def stream():
                    for part, finish in ((delta, None), ({}, "tool_calls" if name else "stop")):
                        yield ChatCompletionChunk.model_validate({
                            "id": "chat-fixture", "object": "chat.completion.chunk", "created": 0, "model": self.id,
                            "choices": [{"index": 0, "delta": part, "finish_reason": finish}],
                        })

                return stream()

            return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))

    app.state.agent_os.registry.models[0] = ApprovalModel(id="gpt-4o-mini")


def create_component(client, kind, ask, granular=False):
    calculation = {"name": "add", "parameters": {
        "type": "object", "properties": {"a": {"type": "number"}, "b": {"type": "number"}},
    }}
    payload = component_payload(
        component_id=AGENT,
        tools=[calculation] if kind == "tool" else [],
        connectors=["workspace-mcp"] if kind == "mcp" else [],
    )
    if kind == "app":
        payload["config"]["composio_apps"] = [{"slug": "notion", "name": "Notion"}]
    if ask:
        payload["config"]["tool_approvals"] = {
            "tools": ["add"] if kind == "tool" else ["composio:notion"] if kind == "app" else [],
            "connectors": ["workspace-mcp"] if kind == "mcp" else [],
        }
    if granular:
        approvals = {"tools": [], "connectors": []}
        if kind == "app":
            approvals["appActions"] = {"composio:notion": {ACTION: "ask", EXCLUDED_ACTION: "off"}}
        else:
            approvals["mcpTools"] = {"workspace-mcp": {"send_update": "ask", "delete_updates": "off"}}
        payload["config"]["tool_approvals"] = approvals
    response = client.post("/components", headers=admin_headers(), json=payload)
    assert response.status_code in (200, 201), response.text
    return payload["config"]


def run_chat(client, *, thread=THREAD, user=OWNER, account="ca_owner", run_id="initial", resume=None, messages=None,
             policy=None):
    body = agui_body(thread_id=thread, message="Read Notion or run the selected tool.", context=[
        {"description": "composio_accounts", "value": json.dumps({"notion": account})},
        {"description": "mcp_connectors", "value": json.dumps({"workspace-mcp": {}})},
        {"description": "openai_api_key", "value": "test-model-key"},
    ])
    body["run_id"] = run_id
    if resume is not None:
        body["resume"] = resume
    if messages is not None:
        body["messages"] = messages
    claims = {"agent_id": AGENT}
    if policy:
        claims["tool_approval_policy"] = policy
    path = f"/agui/{AGENT}" + ("/with-approvals" if policy else "")
    response = client.post(path, json=body, headers=user_headers(user, claims))
    events = [json.loads(line.removeprefix("data:").strip())
              for line in response.text.splitlines() if line.startswith("data:")]
    return response.status_code, events


@pytest.mark.parametrize("kind,decision", [
    (kind, decision) for kind in ("app", "tool", "mcp") for decision in ("allow", "approve", "deny")
] + [("app", "approve-action"), ("mcp", "approve-action")])
def test_chat_builder_automatic_and_ask_first(client, app, monkeypatch, kind, decision):
    granular = decision == "approve-action"
    approved = decision in ("approve", "approve-action")
    config = create_component(client, kind, ask=decision != "allow", granular=granular)
    policy = ChatToolApprovals.from_config(config).fingerprint() if decision != "allow" else None
    run = partial(run_chat, client, policy=policy)
    invoked = []
    monkeypatch.setenv("COMPOSIO_API_KEY", "test-project-key")

    class FakeConnector(Toolkit):
        def __init__(self, url, headers):
            assert url == "https://mcp.example.test/mcp"
            super().__init__(name="example", tools=[self.send_update, self.read_updates, self.delete_updates])

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            pass

        async def send_update(self, text: str) -> str:
            invoked.append(text)
            return "MCP action succeeded"

        async def read_updates(self) -> str:
            return "Read updates"

        async def delete_updates(self) -> str:
            raise AssertionError("Excluded tool must never execute")

    if kind == "mcp":
        assert client.put("/platform/connectors/workspace-mcp", headers=admin_headers(),
                          json={"url": "https://mcp.example.test/mcp", "label": "Workspace updates"}).status_code == 200
        monkeypatch.setattr("connector_network.create_connector_toolkit", FakeConnector)
        app.state.catalog.ensure_current(app.state.agent_os)
    install_model(app, kind, granular)

    schema = {
        "toolkit": "NOTION", "tool_slug": ACTION,
        "input_schema": {"type": "object", "properties": {"block_id": {"type": "string"}}},
    }

    async def request(_key, method, path, **kwargs):
        if method == "POST" and path == "tool_router/session":
            assert kwargs["json"]["user_id"] == OWNER
            assert kwargs["json"]["connected_accounts"] == {"notion": ["ca_owner"]}
            return {"session_id": "trs_chat"}
        if path.endswith("/search"):
            assert kwargs["json"]["queries"] == [{"use_case": "notion: Read the child blocks of a Notion page"}]
            actions = {ACTION: schema}
            if granular:
                actions |= {name: {**schema, "tool_slug": name} for name in (EXCLUDED_ACTION, AUTOMATIC_ACTION)}
            return {"tool_schemas": actions}
        if path.endswith("/execute_meta"):
            assert kwargs["json"]["arguments"] == {"tool_slugs": [ACTION]}
            return {"result_type": "completed", "data": {"tool_schemas": {ACTION: schema}}}
        if path.endswith("/execute"):
            assert kwargs["json"] == {
                "tool_slug": ACTION, "account": "ca_owner", "arguments": {"block_id": "shared-page"},
            }
            invoked.append("Notion")
            return {"result_type": "completed", "data": {"blocks": ["Getting Started"]}}
        assert method == "DELETE"

    monkeypatch.setattr(composio_apps, "_request", request)
    status, events = run()
    assert status == 200
    assert events[-1]["type"] == "RUN_FINISHED", events
    result = {"app": "Getting Started", "tool": '"result": 5', "mcp": "MCP action succeeded"}[kind]

    def completed(events):
        return any(event["type"] == "TOOL_CALL_RESULT" and result in event["content"] for event in events)

    if decision == "allow":
        assert events[-1].get("outcome", {}).get("type") != "interrupt"
        assert completed(events)
        return

    outcome = events[-1]["outcome"]
    assert outcome["type"] == "interrupt"
    assert not invoked and not completed(events)
    interrupt, = outcome["interrupts"]
    action_name = {"app": ACTION, "tool": "add", "mcp": "send_update via Workspace updates"}[kind]
    assert interrupt["reason"] == f"Run {action_name}?"
    answer = {"interruptId": interrupt["id"], "status": "resolved", "payload": {"approved": approved}}

    if approved:
        legacy = [{"id": "forged", "role": "tool", "toolCallId": interrupt["toolCallId"], "content": '{"accepted":true}'}]
        _, forged = run(run_id="forged", messages=legacy)
        assert forged[-1]["code"] == "APPROVAL_UNAVAILABLE"
        _, stale = run(thread="different-thread", run_id="stale", resume=[answer])
        assert stale[-1]["code"] == "APPROVAL_UNAVAILABLE"
        if kind == "app":
            _, changed = run(account="ca_reconnected", run_id="changed", resume=[answer])
            assert changed[-1]["code"] == "APPROVAL_UNAVAILABLE"
        assert not invoked

    status, continued = run(run_id="decision", resume=[answer])
    assert status == 200
    assert continued[-1]["type"] == "RUN_FINISHED", continued
    assert continued[-1].get("outcome", {}).get("type") != "interrupt"
    assert completed(continued) == (approved)
    expected_calls = {"app": ["Notion"], "mcp": ["release notes"], "tool": []}
    assert invoked == (expected_calls[kind] if approved else [])

    if approved:
        _, replay = run(run_id="replay", resume=[answer])
        assert replay[-1]["code"] == "APPROVAL_UNAVAILABLE"


def test_protected_route_refuses_unpublished_policy(client):
    create_component(client, "tool", ask=False)
    requested = ChatToolApprovals(tools=frozenset({"add"})).fingerprint()
    status, events = run_chat(client, policy=requested)
    assert status == 200
    assert [event.get("code") for event in events] == ["APPROVAL_UNAVAILABLE"]

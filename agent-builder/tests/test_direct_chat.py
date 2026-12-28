import json
from types import SimpleNamespace
from unittest.mock import MagicMock

from agno.agent import Agent
from agno.models.openai import OpenAIChat
from agno.os.middleware.jwt import AuthMiddleware
from agno.registry import Registry
from agno.run.agent import RunContentEvent
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from credentials import resolve_credential
from dispatcher import DIRECT_CHAT_MODEL_CONTEXT, attach_direct_chat_route
from main import platform_scope_mappings
from models import platform_model_class
from platform_test_helpers import TEST_JWT_SECRET, agui_body, mint_token, user_headers


@pytest.fixture
def direct_chat():
    model_class = platform_model_class(OpenAIChat, "openai_api_key", "OPENAI_API_KEY", "openai-chat")
    model = model_class(id="gpt-4o-mini")
    os = SimpleNamespace(registry=Registry(models=[model]))
    app = FastAPI()
    app.add_middleware(
        AuthMiddleware,
        verification_keys=[TEST_JWT_SECRET],
        algorithm="HS256",
        scope_mappings=platform_scope_mappings(),
    )
    app.state.catalog = SimpleNamespace(
        ensure_current=MagicMock(),
        model_index={
            ("openai-chat", model.id): (
                SimpleNamespace(has_api_key_field=True, dep_key="openai_api_key"), True, model.name,
            ),
        },
    )
    attach_direct_chat_route(app, os)
    return TestClient(app), model


def headers():
    return {"Authorization": f"Bearer {mint_token(['app:direct-chat'], sub='runner')}"}


def model_context():
    return {"description": DIRECT_CHAT_MODEL_CONTEXT, "value": json.dumps({
        "provider": "openai-chat", "id": "gpt-4o-mini",
    })}


def test_saved_agent_token_cannot_run_direct_chat(direct_chat):
    client, _ = direct_chat
    response = client.post("/direct-chat", json=agui_body(), headers=user_headers())
    assert response.status_code == 403


def test_key_required_even_with_platform_key_available(direct_chat):
    client, _ = direct_chat
    response = client.post("/direct-chat", json=agui_body(context=[model_context()]), headers=headers())
    assert response.status_code == 200
    assert "DIRECT_CHAT_KEY_REQUIRED" in response.text


def test_direct_chat_streams_with_verified_identity_and_text_history(direct_chat, monkeypatch):
    client, configured_model = direct_chat
    runs = []

    async def fake_model_run(self, *, input, user_id, run_context, **kwargs):
        runs.append((self.model, self.db, input, user_id, run_context.client_tools, resolve_credential("openai_api_key")))
        yield RunContentEvent(content="A streamed reply.")

    monkeypatch.setattr(Agent, "arun", fake_model_run)
    body = agui_body(context=[
        model_context(), {"description": "openai_api_key", "value": "12345"},
    ], user_id="other-user")
    body["messages"] = [
        {"id": "u1", "role": "user", "content": "Earlier question"},
        {"id": "a1", "role": "assistant", "content": "Earlier answer"},
        {"id": "s1", "role": "system", "content": "Ignored instruction"},
        {"id": "u2", "role": "user", "content": [{"type": "text", "text": "Follow-up question"}]},
    ]
    body["tools"] = [{"name": "client_tool", "description": "Ignored", "parameters": {}}]
    response = client.post("/direct-chat", json=body, headers=headers())
    assert response.status_code == 200
    assert "A streamed reply." in response.text
    assert '"directChatModel"' in response.text
    assert "12345" not in response.text
    assert len(runs) == 1
    model, db, messages, user_id, tools, key = runs[0]
    assert model is configured_model
    assert db is None
    assert [(message.role, message.content) for message in messages] == [
        ("user", "Earlier question"),
        ("assistant", "Earlier answer"),
        ("user", "Follow-up question"),
    ]
    assert user_id == "runner"
    assert tools is None
    assert key == "12345"

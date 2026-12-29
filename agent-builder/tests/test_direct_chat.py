import json
import time
from types import SimpleNamespace
from unittest.mock import MagicMock

from ag_ui.core import RunAgentInput
from agno.agent import Agent
from agno.exceptions import ModelProviderError
from agno.models.openai import OpenAIChat
from agno.models.openrouter.openrouter import OpenRouter
from agno.os.middleware.jwt import AuthMiddleware
from agno.registry import Registry
from agno.run.agent import RunContentEvent
from fastapi import FastAPI
import httpx
from openai import RateLimitError
from fastapi.testclient import TestClient
import pytest

from credentials import resolve_credential
from dispatcher import (
    DIRECT_CHAT_MODEL_CONTEXT, ModelBindingError, _rehydrate_run_agent, _stream_component_run, attach_direct_chat_route,
)
from main import platform_scope_mappings
from models import FREE_ROUTER_BINDING, FREE_ROUTER_DEP_KEY, FREE_ROUTER_LIMIT_REACHED, build_free_router, platform_model_class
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


def free_context(model="openrouter/free"):
    return {"description": DIRECT_CHAT_MODEL_CONTEXT, "value": json.dumps({
        "provider": "openrouter-free", "id": model,
    })}


def test_free_router_requires_its_own_credential(direct_chat):
    client, _ = direct_chat
    response = client.post("/direct-chat", json=agui_body(context=[
        free_context(), {"description": "openrouter_api_key", "value": "personal-key"},
    ]), headers=headers())
    assert "DIRECT_CHAT_FREE_UNAVAILABLE" in response.text


def test_free_router_cannot_route_to_a_forged_model(direct_chat):
    client, _ = direct_chat
    response = client.post("/direct-chat", json=agui_body(context=[
        free_context("vendor/paid"), {"description": "direct_chat_openrouter_api_key", "value": "operator-key"},
    ]), headers=headers())
    assert "DIRECT_CHAT_MODEL_UNAVAILABLE" in response.text


def test_free_router_uses_fixed_model_without_catalog_configuration(direct_chat, monkeypatch):
    client, _ = direct_chat
    models = []

    async def fake_model_run(self, **kwargs):
        models.append(self.model)
        yield RunContentEvent(content="Reply from the free router.")

    monkeypatch.setattr(Agent, "arun", fake_model_run)
    body = agui_body(context=[
        free_context(), {"description": "direct_chat_openrouter_api_key", "value": "operator-key"},
    ])
    response = client.post("/direct-chat", json=body, headers=headers())
    assert "Reply from the free router." in response.text
    assert '"provider":"openrouter-free"' in response.text
    assert "operator-key" not in response.text
    assert len(models) == 1
    model = models[0]
    assert model.id == "openrouter/free"
    assert model.api_key == "operator-key"
    assert model.base_url == "https://openrouter.ai/api/v1"
    assert model.models is None
    client.app.state.catalog.ensure_current.assert_not_called()


def test_shared_router_binding_requires_its_own_key_and_ignores_config_overrides():
    os = SimpleNamespace(registry=Registry(models=[]))
    config = {"model": {
        "id": "openrouter/free", "name": FREE_ROUTER_BINDING,
        "models": ["vendor/paid"], "base_url": "https://wrong.example",
    }}
    with pytest.raises(ModelBindingError):
        _rehydrate_run_agent(config, os, {"openrouter_api_key": "personal-key"})

    agent = _rehydrate_run_agent(config, os, {FREE_ROUTER_DEP_KEY: "deployment-key"})
    assert agent.model.id == "openrouter/free"
    assert agent.model.base_url == "https://openrouter.ai/api/v1"
    assert agent.model.models is None
    assert agent.model.api_key == "deployment-key"


def test_upstream_rate_limit_emits_safe_rate_limit_code(direct_chat, monkeypatch):
    client, _ = direct_chat

    async def reject(self, *args, **kwargs):
        raise ModelProviderError("private provider detail", status_code=429)
        yield  # Keep the patched method an async generator.

    monkeypatch.setattr(OpenRouter, "ainvoke_stream", reject)
    response = client.post("/direct-chat", json=agui_body(context=[
        free_context(), {"description": FREE_ROUTER_DEP_KEY, "value": "operator-key"},
    ]), headers=headers())
    assert response.status_code == 200
    assert FREE_ROUTER_LIMIT_REACHED in response.text
    assert "private provider detail" not in response.text


@pytest.mark.asyncio
@pytest.mark.parametrize("should_retry", [True, False])
async def test_mission_rate_limit_sends_only_reset_metadata(monkeypatch, should_retry):
    retry_at = int(time.time() * 1000) + 3_600_000

    async def reject(self, *args, **kwargs):
        response = httpx.Response(429, request=httpx.Request("POST", "https://openrouter.ai/api/v1/chat/completions"),
                                  headers={
                                      "X-RateLimit-Reset": str(retry_at),
                                      "X-Should-Retry": str(should_retry).lower(),
                                      "X-Private-Provider-Header": "private upstream detail",
                                  })
        sdk_error = RateLimitError("private upstream detail", response=response, body=None)
        raise ModelProviderError("private upstream detail", status_code=429) from sdk_error
        yield

    monkeypatch.setattr(OpenRouter, "ainvoke_stream", reject)
    agent = Agent(model=build_free_router("operator-key"))
    run = RunAgentInput.model_validate(agui_body())
    events = [event async for event in _stream_component_run(agent, run, "runner", {}, mission_tool_names=[])]
    retry = next(event for event in events if getattr(event, "name", None) == "mission.free_router_rate_limit")
    assert retry.value == {"retryAt": retry_at, "retryAllowed": should_retry}
    assert events[-1].code == FREE_ROUTER_LIMIT_REACHED
    assert "private upstream detail" not in "".join(event.model_dump_json() for event in events)

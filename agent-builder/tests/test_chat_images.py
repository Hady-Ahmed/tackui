from base64 import b64encode
import json
from types import SimpleNamespace

from agno.media import Image
from agno.run.agent import RunCompletedEvent, RunContentEvent, ToolCallCompletedEvent
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from chat_images import ChatImages, ResponsesImageOutput, native_image_attrs
import dispatcher


PNG = b"\x89PNG\r\n\x1a\nfixture"
JPEG = b"\xff\xd8\xfffixture"


def test_capture_model_and_tool_images_once():
    capture = ChatImages()
    model = Image(content=PNG, mime_type="image/png")
    tool = Image(content=JPEG, mime_type="image/jpeg")
    capture.collect(RunContentEvent(image=model))
    capture.collect(ToolCallCompletedEvent(images=[tool]))
    capture.collect(RunCompletedEvent(images=[model, tool]))
    assert [event.value for event in capture.events()] == [
        {"mime": "image/png", "data": b64encode(PNG).decode()},
        {"mime": "image/jpeg", "data": b64encode(JPEG).decode()},
    ]


def test_remote_image_does_not_cause_a_fetch():
    capture = ChatImages()
    capture.collect(RunCompletedEvent(images=[Image(url="https://example.test/output.png")]))
    assert [event.value for event in capture.events()] == [{"unavailable": True}]


def test_request_image_modalities_only_for_image_models():
    assert native_image_attrs("google-gemini", "gemini-3-pro-image-preview", {}) == {
        "response_modalities": ["TEXT", "IMAGE"],
    }
    assert native_image_attrs("openrouter", "google/gemini-nano-banana-3", {"extra_body": {"other": True}}) == {
        "extra_body": {"modalities": ["text", "image"], "other": True},
    }
    assert native_image_attrs("google-gemini", "gemini-3.1-pro", {}) == {}


def test_responses_parses_final_image_without_relabeling_as_function_call():
    stream_event = SimpleNamespace(type="response.output_item.done", item=SimpleNamespace(
        type="image_generation_call", result=b64encode(PNG).decode(),
    ))
    existing_tool = {"id": "other"}
    parsed, tool = ResponsesImageOutput()._parse_provider_response_delta(stream_event, None, existing_tool)
    assert parsed.images[0].content == PNG
    assert tool is existing_tool


@pytest.mark.parametrize("web_search", [True, False])
def test_direct_chat_delivers_uploaded_bytes_and_returns_generated_image(monkeypatch, web_search):
    class FixtureModel:
        platform_provider_slug = "google-gemini"

    class FixtureAgent:
        def __init__(self, model, tools, instructions, tool_call_limit):
            self.model = model
            assert bool(tools) is web_search
            assert bool(instructions) is web_search
            assert tool_call_limit == (dispatcher.MAX_CALLS if web_search else None)

        async def arun(self, **kwargs):
            (message,) = kwargs["input"]
            assert message.role == "user"
            assert message.images[0].content == PNG
            yield RunContentEvent(content="I received the image.")
            yield RunCompletedEvent(images=[Image(content=JPEG)])

    monkeypatch.setattr(dispatcher, "Agent", FixtureAgent)
    app = FastAPI()

    @app.middleware("http")
    async def fixture_claims(request, call_next):
        request.state.claims = {"sub": "test", "scopes": ["app:direct-chat"]}
        return await call_next(request)

    provider, model = "google-gemini", "gemini-3-pro-image-preview"
    definition = SimpleNamespace(has_api_key_field=True, dep_key="google_api_key")
    app.state.catalog = SimpleNamespace(
        ensure_current=lambda _: None,
        model_index={(provider, model): (definition, False, "FixtureModel")},
    )
    dispatcher.attach_direct_chat_route(app, SimpleNamespace(registry=SimpleNamespace(
        get_model=lambda *_args, **_kwargs: FixtureModel(),
    )))
    response = TestClient(app).post("/direct-chat", json={
        "threadId": "thread", "runId": "run", "state": {}, "tools": [], "forwardedProps": {},
        "messages": [{"role": "user", "id": "msg", "content": [{"type": "image", "source": {
            "type": "data", "mimeType": "image/png", "value": b64encode(PNG).decode(),
        }}]}],
        "context": [
            {"description": dispatcher.DIRECT_CHAT_MODEL_CONTEXT, "value": json.dumps({"provider": provider, "id": model})},
            {"description": "google_api_key", "value": "fixture-only"},
            *([] if web_search else [{"description": dispatcher.WEB_SEARCH_CONTEXT, "value": "false"}]),
        ],
    })
    assert response.status_code == 200
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events[-2]["value"] == {"mime": "image/jpeg", "data": b64encode(JPEG).decode()}
    assert events[-1]["type"] == "RUN_FINISHED"

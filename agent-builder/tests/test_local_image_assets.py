"""Local GPT Image toolkit + process-local asset resolution for save_artifact.

The stock agno DalleTools calls retired dall-e-3 and expects URLs; OpenAI's
current GPT Image models return base64 JSON. The local toolkit stores those
bytes under an opaque ``agentos-asset://`` URL and ``save_artifact`` resolves
it in-process to base64 before posting to tackui, so the model never has to
echo a multi-megabyte base64 body.
"""
import base64
import json
from types import SimpleNamespace

import pytest
from agno.run.base import RunContext

import local_assets
import mission_tools
from toolkits.dalle import DalleTools

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
PNG_B64 = base64.b64encode(PNG_BYTES).decode("ascii")

BASE_URL = "http://tackui.internal:3000"
MISSION_ID = "mission-abc123"
CYCLE_ID = "cycle-1"
TOKEN = "mission-token-secret-value-do-not-log"


@pytest.fixture(autouse=True)
def clear_assets():
    """Every test starts and ends with an empty local asset store."""
    local_assets.clear_local_assets()
    yield
    local_assets.clear_local_assets()


def _mission_context():
    return {
        "mission_id": MISSION_ID,
        "cycle_id": CYCLE_ID,
        "approval_mode": "ask_before_risky",
        "risk_tools": [],
    }


def _run_context():
    deps = {
        mission_tools.MISSION_CONTEXT_KEY: _mission_context(),
        mission_tools.MISSION_CALLBACK_TOKEN_KEY: TOKEN,
    }
    return RunContext(run_id="run-1", session_id="thread-1", dependencies=deps)


class _FakeImages:
    def __init__(self, response):
        self.response = response
        self.calls = []

    def generate(self, **kwargs):
        self.calls.append(kwargs)
        return self.response


class _FakeOpenAI:
    last_images = None

    def __init__(self, api_key=None):
        self.api_key = api_key
        self.images = _FakeOpenAI.images

    @classmethod
    def with_response(cls, response):
        cls.images = _FakeImages(response)
        return cls


def test_create_image_stores_base64_bytes_and_returns_asset_url(monkeypatch):
    fake_openai = _FakeOpenAI.with_response(
        SimpleNamespace(
            data=[
                SimpleNamespace(
                    b64_json=PNG_B64,
                    url=None,
                    revised_prompt="A square product image",
                )
            ]
        )
    )
    monkeypatch.setattr("toolkits.dalle.OpenAI", fake_openai)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    toolkit = DalleTools(api_key="test-key")

    result = toolkit.create_image("a clean square product image")

    assert fake_openai.images.calls == [
        {
            "prompt": "a clean square product image",
            "model": "gpt-image-2.5-sunburst",
            "n": 1,
            "size": "1024x1024",
            "quality": "low",
            "output_format": "jpeg",
        }
    ]
    assert "Image generated with model gpt-image-2.5-sunburst" in result.content
    assert "agentos-asset://" in result.content
    # The fake bytes are PNG by magic; _sniff_mime overrides the requested
    # format. The default request format itself is JPEG for small listings.
    assert "image/png" in result.content
    assert "save_artifact" in result.content
    assert PNG_B64 not in result.content
    asset_ref = next(
        token for token in result.content.split() if token.startswith(local_assets.ASSET_URL_PREFIX)
    )
    resolved = local_assets.resolve_local_asset(asset_ref)
    assert resolved is not None
    assert resolved.data == PNG_BYTES
    assert resolved.mime == "image/png"


def test_create_image_reports_model_error_actionably(monkeypatch):
    class RaisingImages:
        def generate(self, **kwargs):
            raise RuntimeError("model 'dall-e-3' does not exist")

    class FakeOpenAI:
        def __init__(self, api_key=None):
            self.api_key = api_key
            self.images = RaisingImages()

    monkeypatch.setattr("toolkits.dalle.OpenAI", FakeOpenAI)
    toolkit = DalleTools(api_key="test-key", model="dall-e-3")

    result = toolkit.create_image("a product image")

    assert "Error generating image with model 'dall-e-3'" in result.content
    assert "does not exist" in result.content
    assert "configure an available GPT Image model" in result.content
    assert "agentos-asset://" not in result.content


async def test_save_artifact_resolves_local_asset_to_base64(monkeypatch):
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx_transport_capture())
    asset_ref = local_assets.put_asset(PNG_BYTES, "image/png")
    fn = mission_tools.build_mission_tools(_run_context().dependencies)[1]

    result = await fn.entrypoint(
        run_context=_run_context(),
        name="listing-front.png",
        mime="image/png",
        url=asset_ref,
    )

    assert result == {"artifact_id": "artifact-asset-1"}
    request = mission_tools._HTTP_TRANSPORT.captured[0]
    assert str(request.url) == (
        f"{BASE_URL}/api/internal/missions/{MISSION_ID}/artifacts"
    )
    body = json.loads(request.content)
    assert body == {
        "name": "listing-front.png",
        "mime": "image/png",
        "base64": PNG_B64,
    }
    assert request.headers["authorization"] == f"Bearer {TOKEN}"


async def test_save_artifact_rejects_unknown_local_asset_before_http(monkeypatch):
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, BASE_URL)
    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", httpx_transport_capture())
    fn = mission_tools.build_mission_tools(_run_context().dependencies)[1]

    with pytest.raises(mission_tools.MissionArtifactError) as excinfo:
        await fn.entrypoint(
            run_context=_run_context(),
            name="listing-front.png",
            mime="image/png",
            url="agentos-asset://does-not-exist",
        )

    assert "could not resolve that agentos-asset:// URL" in str(excinfo.value)
    assert mission_tools._HTTP_TRANSPORT.captured == []


def httpx_transport_capture():
    """Build a MockTransport that records requests and answers like the route."""
    import httpx

    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"artifact_id": "artifact-asset-1"})

    transport = httpx.MockTransport(handler)
    # attach a list on the transport so the test can inspect requests
    transport.captured = requests
    return transport

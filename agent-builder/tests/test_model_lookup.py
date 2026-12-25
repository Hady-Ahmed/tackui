import pytest
import httpx
from fastapi import HTTPException

from discovery import ModelProvider
from model_lookup import lookup_models, model_lookup_state


def provider(slug, key="PROVIDER_KEY"):
    return ModelProvider(slug, slug, "TestModel", object, key, True)


@pytest.fixture
def mock_request(monkeypatch):
    client_class = httpx.AsyncClient

    def install(handler):
        monkeypatch.setattr("model_lookup.httpx.AsyncClient", lambda **kw: client_class(
            transport=httpx.MockTransport(handler), **kw
        ))

    return install


@pytest.mark.parametrize(
    "slug, url, header, row, choice",
    [
        ("openai-chat", "https://api.openai.com/v1/models", "authorization", {"id": "unknown-tuned-id"}, ("unknown-tuned-id", "unknown-tuned-id")),
        ("anthropic-claude", "https://api.anthropic.com/v1/models", "x-api-key", {"id": "claude-example", "display_name": "Claude Example"}, ("claude-example", "Claude Example")),
        ("google-gemini", "https://generativelanguage.googleapis.com/v1beta/models", "x-goog-api-key", {"name": "models/gemini-example", "displayName": "Gemini Example", "supportedGenerationMethods": ["generateContent"]}, ("gemini-example", "Gemini Example")),
        ("deepseek", "https://api.deepseek.com/models", "authorization", {"id": "deepseek-example", "name": "DeepSeek Example"}, ("deepseek-example", "DeepSeek Example")),
        ("groq", "https://api.groq.com/openai/v1/models", "authorization", {"id": "vendor/groq-example"}, ("vendor/groq-example", "vendor/groq-example")),
        ("openrouter-responses", "https://openrouter.ai/api/v1/models/user", "authorization", {"id": "vendor/example:free", "name": "Free Model"}, ("vendor/example:free", "Free Model")),
    ],
)
async def test_lookup_normalizes_each_provider_response(mock_request, slug, url, header, row, choice):
    def upstream(request):
        assert str(request.url.copy_with(query=None)) == url
        assert request.method == "GET"
        expected = "Bearer model-key" if header == "authorization" else "model-key"
        assert request.headers[header] == expected
        if slug == "anthropic-claude":
            assert request.headers["anthropic-version"] == "2023-06-01"
        collection = "models" if slug == "google-gemini" else "data"
        return httpx.Response(200, json={collection: [row]})

    mock_request(upstream)
    assert await lookup_models(provider(slug), {"PROVIDER_KEY": "model-key"}) == [
        {"id": choice[0], "name": choice[1]},
    ]


async def test_pagination_and_server_base_url_keep_the_same_destination(mock_request):
    queries = []

    def upstream(request):
        assert str(request.url.copy_with(query=None)) == "http://lookup.test/v1/models"
        queries.append(request.url.params.get("after"))
        if len(queries) == 1:
            return httpx.Response(200, json={"data": [{"id": "first"}], "has_more": True, "last_id": "first"})
        return httpx.Response(200, json={"data": [{"id": "first"}, {"id": "second"}, {"id": "model:api_key=bad"}]})

    mock_request(upstream)
    result = await lookup_models(provider("openai-chat"), {
        "PROVIDER_KEY": "model-key", "OPENAI_BASE_URL": "http://lookup.test/v1/",
    })
    assert queries == [None, "first"]
    assert [model["id"] for model in result] == ["first", "second"]


async def test_keyless_openrouter_uses_the_public_list(mock_request):
    def upstream(request):
        assert str(request.url) == "https://openrouter.ai/api/v1/models"
        assert "authorization" not in request.headers
        return httpx.Response(200, json={"data": []})

    mock_request(upstream)
    assert model_lookup_state(provider("openrouter"), {}) == "ready"
    assert await lookup_models(provider("openrouter"), {}) == []
    assert model_lookup_state(provider("openai-chat"), {}) == "missing_key"
    assert model_lookup_state(provider("azure-openai-chat"), {}) is None
    assert model_lookup_state(provider("google-gemini"), {"GOOGLE_GENAI_USE_VERTEXAI": "true"}) is None


@pytest.mark.parametrize("status, expected", [(302, 502), (401, 502), (429, 503)])
async def test_lookup_never_follows_redirects_or_returns_upstream_errors(mock_request, status, expected):
    def upstream(request):
        assert request.url.host == "api.openai.com"
        return httpx.Response(status, headers={"location": "https://redirect.test"}, text="model-key")

    mock_request(upstream)
    with pytest.raises(HTTPException) as error:
        await lookup_models(provider("openai-chat"), {"PROVIDER_KEY": "model-key"})
    assert error.value.status_code == expected
    assert "model-key" not in error.value.detail

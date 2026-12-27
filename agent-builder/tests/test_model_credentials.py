import pytest
from agno.exceptions import ModelAuthenticationError, ModelProviderError
from google.genai.errors import ClientError

from credentials import reset_run_credentials, set_run_credentials
from models import MODEL_API_KEY_REJECTED, SavedModelApiKeyRejected, platform_model_class


class FailingProvider:
    def __init__(self, error):
        self.error = error

    async def ainvoke(self):
        raise self.error

    async def ainvoke_stream(self):
        yield await self.ainvoke()


async def run_model(dep_key, error, *, streaming=True, use_saved_key=True):
    model_cls = platform_model_class(FailingProvider, dep_key, None)
    model = model_cls(error)
    token = set_run_credentials({dep_key: "synthetic-saved-key"} if use_saved_key else {})
    try:
        if streaming:
            return [chunk async for chunk in model.ainvoke_stream()]
        return await model.ainvoke()
    finally:
        reset_run_credentials(token)


@pytest.mark.parametrize("provider", ["openai", "anthropic", "groq", "openrouter"])
@pytest.mark.parametrize("streaming", [False, True])
async def test_model_401_with_saved_key_has_a_safe_recovery_code(provider, streaming):
    with pytest.raises(SavedModelApiKeyRejected) as caught:
        await run_model(f"{provider}_api_key", ModelProviderError("private response", 401), streaming=streaming)
    assert caught.value.type == MODEL_API_KEY_REJECTED
    assert "private response" not in str(caught.value)


async def test_authentication_error_without_a_saved_key_stays_an_operator_failure():
    error = ModelAuthenticationError("test platform credential failed")
    with pytest.raises(ModelAuthenticationError) as caught:
        await run_model("anthropic_api_key", error, use_saved_key=False)
    assert caught.value is error


@pytest.mark.parametrize("status", [400, 403, 429, 500])
async def test_other_statuses_are_not_mislabeled_as_a_saved_key_rejection(status):
    error = ModelProviderError("test model permissions or upstream failure", status)
    with pytest.raises(ModelProviderError) as caught:
        await run_model("anthropic_api_key", error)
    assert caught.value is error


@pytest.mark.parametrize("reason,rejected", [("API_KEY_INVALID", True), ("ACCESS_TOKEN_SCOPE_INSUFFICIENT", False)])
async def test_gemini_requires_a_structured_key_rejection_reason(reason, rejected):
    error = ModelProviderError("private provider response", 400)
    error.__cause__ = ClientError(400, {"error": {
        "status": "INVALID_ARGUMENT", "message": "private provider response", "details": [{
            "@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": reason,
        }],
    }})
    if rejected:
        with pytest.raises(SavedModelApiKeyRejected):
            await run_model("google_api_key", error)
    else:
        with pytest.raises(ModelProviderError) as caught:
            await run_model("google_api_key", error)
        assert caught.value is error

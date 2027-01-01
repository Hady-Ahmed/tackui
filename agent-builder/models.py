"""Platform model classes — per-run API keys without shared-state races.

Registry model instances are SHARED across every run: one object per model
id serves every user, so it cannot hold any single runner's key. A runner's
key arrives per run (via the run's dependencies) and must reach client
construction WITHOUT mutating the shared instance — concurrent runs of
different users would otherwise see each other's keys.

The generic mechanism (replaces one hand-written subclass per provider):

- ``PlatformMixin`` resolves the per-run credential at client-construction
  time. When a per-run key exists and differs from the instance's, a
  THROWAWAY copy of the model (``dataclasses.replace`` — field values only,
  no cached clients) is built with the runner's key and the provider's own
  ``get_client`` machinery constructs the client. Nothing provider-specific
  lives here: OpenAI-SDK-backed providers, ollama, llama.cpp — each builds
  its own client type; the mixin only supplies the key.
- ``platform_model_class`` generates the wrapper subclass at catalog-rebuild
  time for whatever provider class the discovery scan found. Adding a
  provider = enabling it in the admin UI; no code.
- A provider whose keyless construction fails never appears (discovery
  skips it) — nothing dead is ever served.
"""
import dataclasses
from email.utils import parsedate_to_datetime
import math
import time
from typing import Any, Dict, Optional

from agno.exceptions import AgnoError, ModelAuthenticationError, ModelProviderError
from agno.models.openrouter.openrouter import OpenRouter

from chat_images import ResponsesImageOutput
from credentials import resolve_credential


MODEL_API_KEY_REJECTED = "MODEL_API_KEY_REJECTED"
FREE_ROUTER_PROVIDER = "openrouter-free"
FREE_ROUTER_MODEL = "openrouter/free"
FREE_ROUTER_BINDING = "TackUIFreeOpenRouter"
FREE_ROUTER_DEP_KEY = "direct_chat_openrouter_api_key"
FREE_ROUTER_LIMIT_REACHED = "FREE_ROUTER_LIMIT_REACHED"
FREE_ROUTER_LIMIT_MESSAGE = "The free model rate limit was reached. Try again later or choose a model with your own API key."


class FreeRouterRateLimitError(AgnoError):
    def __init__(self):
        super().__init__(FREE_ROUTER_LIMIT_MESSAGE, status_code=429)
        self.type = FREE_ROUTER_LIMIT_REACHED


class FreeOpenRouter(OpenRouter):
    """The deployment-backed router uses a fresh client for each run."""

    platform_provider_slug = FREE_ROUTER_PROVIDER
    retry_at_ms: int | None = None
    retry_allowed = True

    def _remember_rate_limit(self, error: ModelProviderError) -> None:
        response = getattr(error.__cause__, "response", None)
        headers = getattr(response, "headers", {})
        self.retry_allowed = headers.get("x-should-retry", "").lower() != "false"
        now_ms = time.time() * 1000
        for name in ("retry-after", "x-ratelimit-reset"):
            header = headers.get(name)
            if not header:
                continue
            try:
                number = float(header)
                retry_at = now_ms + number * 1000 if name == "retry-after" else number
            except ValueError:
                if name != "retry-after":
                    continue
                try:
                    retry_at = parsedate_to_datetime(header).timestamp() * 1000
                except (OverflowError, OSError, ValueError):
                    continue
            if math.isfinite(retry_at) and now_ms < retry_at <= now_ms + 7 * 86400 * 1000:
                self.retry_at_ms = math.ceil(retry_at)
                return

    @staticmethod
    def _is_rate_limited(error: ModelProviderError) -> bool:
        # Agno preserves the HTTP status on failed requests. After HTTP 200,
        # the SDK can raise an APIError with the SSE error's code instead.
        return error.status_code == 429 or str(getattr(error.__cause__, "code", "")) == "429"

    async def ainvoke(self, *args, **kwargs):
        try:
            return await super().ainvoke(*args, **kwargs)
        except ModelProviderError as error:
            if self._is_rate_limited(error):
                self._remember_rate_limit(error)
                raise FreeRouterRateLimitError() from None
            raise

    async def ainvoke_stream(self, *args, **kwargs):
        try:
            async for chunk in super().ainvoke_stream(*args, **kwargs):
                yield chunk
        except ModelProviderError as error:
            if self._is_rate_limited(error):
                self._remember_rate_limit(error)
                raise FreeRouterRateLimitError() from None
            raise


def build_free_router(key: str) -> FreeOpenRouter:
    return FreeOpenRouter(id=FREE_ROUTER_MODEL, name=FREE_ROUTER_BINDING, api_key=key, max_retries=0)


class SavedModelApiKeyRejected(ModelAuthenticationError):
    def __init__(self):
        super().__init__("The model provider rejected the saved API key.")
        self.type = MODEL_API_KEY_REJECTED
        self.error_id = MODEL_API_KEY_REJECTED


class PlatformMixin:
    """Per-run key resolution for shared model instances.

    ``credential_dep_key`` / ``platform_env_key`` are plain class attributes
    stamped onto the generated subclass (never dataclass fields). The
    ``credential_dep_key`` is the dependency key the run client delivers the runner's
    key under — derived from the provider's agno MODULE as
    ``<module>_api_key`` (never from the catalog slug: one vendor's API
    doors share the vendor's single key) and cross-checked by the catalog
    (a mismatched key would be injected on the wire and never read).
    """

    credential_dep_key: str = ""
    # Stamped onto every generated subclass and surfaced to the admin API
    # payloads (env_key_set / platform_tier gating) — never read
    # platform-side: the platform env-key fallback happens inside agno.
    platform_env_key: Optional[str] = None
    platform_provider_slug: Optional[str] = None

    def _per_run_api_key(self) -> Optional[str]:
        if not self.credential_dep_key:
            return None
        return resolve_credential(self.credential_dep_key)

    def _run_keyed_copy(self) -> Any:
        """A throwaway copy of this model with the runner's key baked in.

        ``dataclasses.replace`` re-runs ``__init__`` with current field
        values — cached clients are explicitly cleared so the copy builds
        its own. The copy is discarded after client construction; the shared
        instance is never mutated.
        """
        field_names = {f.name for f in dataclasses.fields(self)}
        kwargs: Dict[str, Any] = {"api_key": self._per_run_api_key()}
        for cached in ("client", "async_client"):
            if cached in field_names:
                kwargs[cached] = None
        return dataclasses.replace(self, **kwargs)

    def get_client(self):
        key = self._per_run_api_key()
        if key and key != getattr(self, "api_key", None):
            return self._run_keyed_copy().get_client()
        return super().get_client()

    def get_async_client(self):
        key = self._per_run_api_key()
        if key and key != getattr(self, "api_key", None):
            return self._run_keyed_copy().get_async_client()
        return super().get_async_client()

    def _saved_key_was_rejected(self, error: ModelProviderError | ModelAuthenticationError) -> bool:
        if not self._per_run_api_key():
            return False
        if error.status_code == 401:
            return True
        if self.credential_dep_key != "google_api_key" or error.status_code not in (400, 403):
            return False

        # Gemini can reject a key with INVALID_ARGUMENT. Match the SDK's
        # structured reason since that status also covers bad request input.
        from google.genai.errors import ClientError

        cause = error.__cause__
        if not isinstance(cause, ClientError) or not isinstance(cause.details, dict):
            return False
        payload = cause.details.get("error", cause.details)
        details = payload.get("details") if isinstance(payload, dict) else None
        return isinstance(details, list) and any(
            isinstance(item, dict)
            and item.get("@type") == "type.googleapis.com/google.rpc.ErrorInfo"
            and item.get("reason") == "API_KEY_INVALID"
            for item in details
        )

    async def ainvoke(self, *args, **kwargs):
        try:
            return await super().ainvoke(*args, **kwargs)
        except (ModelProviderError, ModelAuthenticationError) as error:
            if self._saved_key_was_rejected(error):
                raise SavedModelApiKeyRejected() from None
            raise

    async def ainvoke_stream(self, *args, **kwargs):
        try:
            async for chunk in super().ainvoke_stream(*args, **kwargs):
                yield chunk
        except (ModelProviderError, ModelAuthenticationError) as error:
            if self._saved_key_was_rejected(error):
                raise SavedModelApiKeyRejected() from None
            raise


def platform_model_class(
    provider_cls: type, dep_key: str, platform_env_key: Optional[str], provider_slug: Optional[str] = None,
) -> type:
    """Generate the platform wrapper subclass for one discovered provider."""
    bases = (PlatformMixin, ResponsesImageOutput, provider_cls) if provider_slug in (
        "openai-responses", "azure-openai-responses",
    ) else (PlatformMixin, provider_cls)
    return type(
        f"Platform{provider_cls.__name__}",
        bases,
        {
            "credential_dep_key": dep_key,
            "platform_env_key": platform_env_key,
            "platform_provider_slug": provider_slug,
        },
    )

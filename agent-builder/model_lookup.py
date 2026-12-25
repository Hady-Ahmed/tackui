"""Read model IDs and names from supported providers for the admin catalog."""

import asyncio
from dataclasses import dataclass
import json
from typing import Literal, Mapping

import httpx
from fastapi import HTTPException

from discovery import ModelProvider


@dataclass(frozen=True)
class ModelList:
    url: str
    base_url_env: str | None = None
    path: str = "/models"
    cursor_arg: str | None = None


_OPENAI = ModelList("https://api.openai.com/v1", "OPENAI_BASE_URL", cursor_arg="after")
_OPENROUTER = ModelList("https://openrouter.ai/api/v1")
_LISTS = {
    "openai-chat": _OPENAI,
    "openai-responses": _OPENAI,
    "anthropic-claude": ModelList("https://api.anthropic.com", "ANTHROPIC_BASE_URL", "/v1/models", "after_id"),
    "google-gemini": ModelList("https://generativelanguage.googleapis.com/v1beta", cursor_arg="pageToken"),
    "openrouter": _OPENROUTER,
    "openrouter-responses": _OPENROUTER,
    "deepseek": ModelList("https://api.deepseek.com"),
    "groq": ModelList("https://api.groq.com", "GROQ_BASE_URL", "/openai/v1/models"),
}

_MAX_LIST_BYTES = 4 * 1024 * 1024
_MAX_PAGES = 16


def model_lookup_state(
    provider: ModelProvider | None, env: Mapping[str, str]
) -> Literal["ready", "missing_key"] | None:
    if provider is None or provider.slug not in _LISTS:
        return None
    if provider.slug == "google-gemini" and env.get("GOOGLE_GENAI_USE_VERTEXAI", "").lower() == "true":
        return None  # Vertex uses a different catalog and credentials.
    if provider.slug in ("openrouter", "openrouter-responses"):
        return "ready"  # A public catalog is available without a platform key.
    return "ready" if env.get(provider.platform_env_key or "") else "missing_key"


def _model_choice(slug: str, item: object) -> dict[str, str] | None:
    if not isinstance(item, dict):
        return None
    model_id = item.get("id")
    name = item.get("display_name") or item.get("name")
    if slug == "google-gemini":
        methods = item.get("supportedGenerationMethods")
        if not isinstance(methods, list) or "generateContent" not in methods:
            return None
        resource = item.get("name")
        model_id = resource.removeprefix("models/") if isinstance(resource, str) else None
        name = item.get("displayName")
    if not isinstance(model_id, str) or len(slug) + len(model_id) + 1 > 300:
        return None
    # A list response contains literal IDs. Reject anything the catalog
    # grammar would interpret as options or as an empty segment.
    if "=" in model_id or any(not part or part != part.strip() or part == "tier" for part in model_id.split(":")):
        return None
    if any(char in model_id for char in "\r\n\t"):
        return None
    return {"id": model_id, "name": name.strip()[:200] if isinstance(name, str) and name.strip() else model_id}


async def _read_page(client: httpx.AsyncClient, url: str, params: dict[str, str]) -> dict:
    async with client.stream("GET", url, params=params) as response:
        if response.status_code in (401, 403):
            raise HTTPException(502, "The provider rejected the server credentials for model lookup.")
        if response.status_code == 429:
            raise HTTPException(503, "The provider rate-limited model lookup. Try again shortly.")
        response.raise_for_status()
        raw = bytearray()
        async for chunk in response.aiter_bytes(chunk_size=65536):
            raw.extend(chunk)
            if len(raw) > _MAX_LIST_BYTES:
                raise ValueError("model list exceeded size limit")
    page = json.loads(raw)
    if not isinstance(page, dict):
        raise ValueError("invalid model list")
    return page


async def lookup_models(provider: ModelProvider, env: Mapping[str, str]) -> list[dict[str, str]]:
    state = model_lookup_state(provider, env)
    if state is None:
        raise HTTPException(404, "Live model lookup is unavailable for this provider.")
    if state == "missing_key":
        raise HTTPException(400, "Set the provider's server API key to browse models.")

    slug = provider.slug
    config = _LISTS[slug]
    # Destinations are provider constants or process environment set by the
    # deployment operator. An admin request only chooses a discovered slug.
    base_url = env.get(config.base_url_env or "") or config.url
    path = config.path
    key = env.get(provider.platform_env_key or "")
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    params: dict[str, str] = {}
    collection = "data"
    if slug == "anthropic-claude":
        headers = {"x-api-key": key or "", "anthropic-version": "2023-06-01"}
        params = {"limit": "100"}
    elif slug == "google-gemini":
        headers = {"x-goog-api-key": key or ""}
        params = {"pageSize": "100"}
        collection = "models"
    elif slug in ("openrouter", "openrouter-responses"):
        if key:
            path = "/models/user"
    elif config is _OPENAI:
        for variable, header in (("OPENAI_ORG_ID", "OpenAI-Organization"), ("OPENAI_PROJECT_ID", "OpenAI-Project")):
            if value := env.get(variable):
                headers[header] = value

    models: dict[str, dict[str, str]] = {}
    try:
        async with asyncio.timeout(8), httpx.AsyncClient(headers=headers, follow_redirects=False) as client:
            for _ in range(_MAX_PAGES):
                page = await _read_page(client, base_url.rstrip("/") + path, params)
                rows = page.get(collection)
                if not isinstance(rows, list):
                    raise ValueError("invalid model list")
                for item in rows:
                    if model := _model_choice(slug, item):
                        models.setdefault(model["id"], model)
                if config.cursor_arg is None:
                    break
                cursor = page.get("nextPageToken") if collection == "models" else (
                    page.get("last_id") if page.get("has_more") is True else None
                )
                if not cursor:
                    break
                if not isinstance(cursor, str) or cursor == params.get(config.cursor_arg):
                    raise ValueError("invalid model list cursor")
                params[config.cursor_arg] = cursor
            else:
                raise ValueError("model list exceeded page limit")
    except (TimeoutError, httpx.TimeoutException):
        raise HTTPException(504, "The provider took too long to list models. Try again shortly.") from None
    except (httpx.HTTPError, httpx.InvalidURL, ValueError):
        # Upstream error bodies and exception messages may echo credentials.
        raise HTTPException(502, "Couldn’t load the provider’s model list. Try again or enter the ID directly.") from None

    return list(models.values())

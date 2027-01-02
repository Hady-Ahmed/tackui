"""The server-owned search tool offered to Direct Chat models."""

import re
from contextlib import aclosing
from threading import BoundedSemaphore
from urllib.parse import urlsplit

import anyio
from agno.run.agent import RunContentEvent, RunErrorEvent, ToolCallStartedEvent
from ddgs import DDGS

from chat_citations import ReplyCitations, clean_text

WEB_SEARCH_CONTEXT = "tackui_direct_chat_web_search"
MAX_CALLS = 2
MAX_RESULTS = 5
SEARCH_TIMEOUT = 6
_search_slots = BoundedSemaphore(8)

WEB_SEARCH_INSTRUCTIONS = (
    "You may search the web when fresh facts, external sources, or verification would help. "
    "Answer ordinary conversation and self-contained tasks directly. "
    "Send only the terms necessary for the search and omit secrets and private details. "
    "If search is unavailable, say so when relevant and help with what you can verify."
)
TOOL_REJECTION = re.compile(
    r"no endpoints found that support tool use|"
    r"\b(?:tools?|function calling|tool calling|tool use)\b.{0,40}\b(?:not supported|unsupported|not allowed)\b|"
    r"\b(?:does not|doesn't|do not) support (?:tools?|tool calling|tool use|function calling)\b|"
    r"\bunsupported (?:parameter[^a-z]+)?['`\"]?tools?\b",
    re.IGNORECASE,
)


def _search(query: str):
    if not _search_slots.acquire(blocking=False):
        raise RuntimeError("Web search is busy.")
    try:
        return DDGS(timeout=4).text(query, backend="duckduckgo", max_results=MAX_RESULTS, page=1)
    finally:
        _search_slots.release()


def _public_link(value):
    if not isinstance(value, str) or len(value) > 2048 or re.search(r"[\x00-\x20\\]", value):
        return None
    try:
        url = urlsplit(value)
        if url.scheme in ("https", "http") and url.hostname and url.username is None and url.password is None:
            return value
    except ValueError:
        pass
    return None


def build_web_search(citations: ReplyCitations):
    calls = 0

    async def search_direct_chat_web(query: str) -> dict:
        """Search DuckDuckGo for public web results using a short query."""
        nonlocal calls
        if calls >= MAX_CALLS:
            return {"error": "Web search limit reached for this reply."}
        calls += 1
        if not query.strip() or len(query) > 300:
            return {"error": "A web search query must have between 1 and 300 characters."}
        try:
            with anyio.fail_after(SEARCH_TIMEOUT):
                matches = await anyio.to_thread.run_sync(
                    _search, query.strip(), abandon_on_cancel=True,
                )
        except Exception:
            return {"error": "Web search is temporarily unavailable."}

        results = []
        for match in matches[:MAX_RESULTS]:
            url = _public_link(match.get("href"))
            title = clean_text(match.get("title"), 300)
            excerpt = clean_text(match.get("body"), 600)
            if not url or not title or not excerpt:
                continue
            source = {"kind": "web", "url": url, "title": title, "excerpt": excerpt}
            source_id = citations.register(("web", url, excerpt), source)
            if source_id:
                results.append({"citation_id": source_id, "title": title, "excerpt": excerpt, "url": url})
        return {"results": results}

    return search_direct_chat_web


async def retry_without_web_search(agent, **run_kwargs):
    """Retry a tool-incompatible model once, before it has produced a reply."""
    started_reply = False
    async with aclosing(agent.arun(**run_kwargs)) as stream:
        async for chunk in stream:
            if not started_reply and isinstance(chunk, RunErrorEvent) and TOOL_REJECTION.search(chunk.content or ""):
                break
            if isinstance(chunk, (RunContentEvent, ToolCallStartedEvent)):
                started_reply = True
            yield chunk
        else:
            return
    agent.tools = []
    agent.instructions = []
    async with aclosing(agent.arun(**run_kwargs)) as stream:
        async for chunk in stream:
            if isinstance(chunk, RunContentEvent) and chunk.content and not started_reply:
                started_reply = True
                yield RunContentEvent(content="Web search was unavailable for this reply.\n\n")
            yield chunk

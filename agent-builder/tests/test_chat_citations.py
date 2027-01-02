from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from ag_ui.core import TextMessageContentEvent, TextMessageEndEvent
from agno.knowledge.document import Document

import direct_web_search
from chat_citations import ReplyCitations


def content(message_id, delta):
    return TextMessageContentEvent(message_id=message_id, delta=delta)


@pytest.mark.asyncio
async def test_web_search_bounds_calls_and_results_and_binds_only_current_retrieval(monkeypatch):
    requests = []

    def search(query):
        requests.append(query)
        return [
            {"href": "javascript:alert(1)", "title": "Unsafe", "body": "Unsafe"},
            *[
                {"href": f"https://example.com/{i}", "title": f"Source {i}", "body": "A retrieved excerpt."}
                for i in range(8)
            ],
        ]

    monkeypatch.setattr(direct_web_search, "_search", search)
    citations = ReplyCitations()
    tool = direct_web_search.build_web_search(citations)
    first = await tool("  release notes  ")
    assert len(first["results"]) == 4
    assert all(item["url"].startswith("https://") for item in first["results"])
    source_id = first["results"][0]["citation_id"]
    assert (await tool("release notes"))["results"][0]["citation_id"] == source_id
    assert "error" in await tool("over limit")
    assert requests == ["release notes", "release notes"]

    assert citations.after_event(content("reply", f"A fact [Source](#tackui-source-{source_id[:8]}")) is None
    citations.after_event(content("reply", f"{source_id[8:]}) [Invented](#tackui-source-0000000000000000)"))
    event = citations.after_event(TextMessageEndEvent(message_id="reply"))
    assert event.content["replyId"] == "reply"
    assert [item["id"] for item in event.content["sources"]] == [source_id]
    next_turn = ReplyCitations()
    next_turn.after_event(content("next", f"[Copy](#tackui-source-{source_id})"))
    assert next_turn.after_event(TextMessageEndEvent(message_id="next")) is None


@pytest.mark.asyncio
async def test_search_failure_stays_a_tool_result(monkeypatch):
    def fail(_query):
        raise RuntimeError("Private upstream response")

    monkeypatch.setattr(direct_web_search, "_search", fail)
    citations = ReplyCitations()
    result = await direct_web_search.build_web_search(citations)("release notes")
    assert result == {"error": "Web search is temporarily unavailable."}
    assert not citations.sources


@pytest.mark.asyncio
async def test_knowledge_uses_actual_agno_document_and_preserves_location():
    docs = [Document(name="Handbook", content="The actual retrieved passage.", meta_data={"page": 4, "section": "Shipping"})]
    knowledge = SimpleNamespace(aretrieve=AsyncMock(return_value=docs))
    agent = SimpleNamespace(knowledge=knowledge, instructions="Use the handbook.")
    citations = ReplyCitations()
    citations.attach_knowledge(agent, "workspace-corpus")
    results = await agent.knowledge_retriever("shipping", 3, {"type": "policy"}, "runner")
    knowledge.aretrieve.assert_awaited_once_with(
        query="shipping", max_results=3, filters={"type": "policy"}, user_id="runner", run_response=None,
    )
    assert agent.instructions[0] == "Use the handbook."
    source_id = results[0]["citation_id"]
    assert citations.sources[source_id] == {
        "id": source_id, "kind": "knowledge", "title": "Handbook", "excerpt": "The actual retrieved passage.",
        "page": 4, "section": "Shipping", "corpus": "workspace-corpus",
    }

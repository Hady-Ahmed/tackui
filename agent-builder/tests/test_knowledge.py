"""The knowledge store: parse, round-trip, and the isolation behavior contract (#233).

The isolation tests pin BEHAVIOR, not implementation: chunks inserted through
one corpus's named Knowledge instance are invisible to another corpus's search
(sync AND async paths), invisible in its content list, and survive its
deletes. If a future agno upgrade changes the stamping/filtering mechanics,
these tests fail loudly — the isolation property is contractual.

No network: every embedding goes through ``FakeEmbedder`` (deterministic
token-bucket vectors — see knowledge_test_helpers), against the real pgvector
testcontainer.
"""
import hashlib

import pytest

from agno.knowledge.content import Content, ContentStatus, FileData
from agno.knowledge.knowledge import Knowledge
from agno.os.routers.knowledge.knowledge import process_content
from agno.utils.string import generate_id

import knowledge as knowledge_store
from knowledge_test_helpers import FakeEmbedder, build_fake_knowledge

# Distinct vocabularies for the two corpora — verified to hash into disjoint
# buckets (FakeEmbedder, dims=256), so retrieval assertions are exact.
BANANA_DOC = "The banana harvest ripens in the orchard every summer."
ROCKET_DOC = "The rocket propellant feeds the engine during launch orbit."


def _stamped_content(knowledge, name: str, text: str) -> Content:
    """Build an upload's Content exactly like the upload route does.

    Corpus-stamped metadata (corpus-unique content ids — the shared-table
    collision fix), hash + id pinned before processing, shared-bucket owner.

    Args:
        knowledge: The corpus's Knowledge instance (its name is stamped).
        name: The content's display name.
        text: The pasted text payload.

    Returns:
        The ready-to-process Content.
    """
    content = Content(
        name=name,
        metadata=knowledge_store.corpus_stamp(knowledge.name),
        file_data=FileData(content=text.encode("utf-8"), type="manual"),
        size=len(text.encode("utf-8")),
        user_id=None,
    )
    content.content_hash = knowledge._build_content_hash(content)
    content.id = generate_id(content.content_hash)
    return content


# -- embedder config parse ---------------------------------------------------


def test_parse_embedder_config_defaults_when_unset():
    """Unset or empty KNOWLEDGE_EMBEDDER falls back to the platform default —
    an operator who configures nothing gets the default embedder, not a broken deployment."""
    assert knowledge_store.parse_embedder_config({}) == knowledge_store.DEFAULT_EMBEDDER
    assert knowledge_store.parse_embedder_config({knowledge_store.EMBEDDER_ENV_VAR: ""}) == (
        knowledge_store.DEFAULT_EMBEDDER
    )
    assert knowledge_store.parse_embedder_config({knowledge_store.EMBEDDER_ENV_VAR: "  "}) == (
        knowledge_store.DEFAULT_EMBEDDER
    )
    assert knowledge_store.DEFAULT_EMBEDDER.provider == "openai"
    assert knowledge_store.DEFAULT_EMBEDDER.model == "text-embedding-3-small"


def test_parse_embedder_config_parses_provider_and_model():
    """The '<provider>:<model>' grammar parses; provider matching is case-insensitive."""
    config = knowledge_store.parse_embedder_config({knowledge_store.EMBEDDER_ENV_VAR: "openai:text-embedding-3-large"})
    assert (config.provider, config.model) == ("openai", "text-embedding-3-large")
    config = knowledge_store.parse_embedder_config({knowledge_store.EMBEDDER_ENV_VAR: " OpenAI : text-embedding-3-small "})
    assert (config.provider, config.model) == ("openai", "text-embedding-3-small")


def test_parse_embedder_config_fails_closed_on_malformed_values():
    """A malformed value raises KnowledgeConfigError (a ValueError) AT USE TIME with an
    operator-readable message that does NOT echo the configured value (the message
    reaches browsers through tackui's proxy — a misconfigured env value could hold a pasted
    secret). Secret-shaped bad values: a leak means the error text would carry a credential."""
    for bad in ("sk-pasted-secret", "sk-pasted-secret:", ":sk-model-part", "cohere:embed-english"):
        with pytest.raises(knowledge_store.KnowledgeConfigError) as excinfo:
            knowledge_store.parse_embedder_config({knowledge_store.EMBEDDER_ENV_VAR: bad})
        message = str(excinfo.value)
        assert "KNOWLEDGE_EMBEDDER" in message, bad
        assert bad not in message, f"the raw env value must not be echoed: {bad}"
        assert "sk-pasted-secret" not in message and "cohere" not in message


def test_parse_embedder_error_is_a_valueerror():
    """KnowledgeConfigError IS a ValueError — callers catching the builtin stay correct."""
    with pytest.raises(ValueError):
        knowledge_store.parse_embedder_config({knowledge_store.EMBEDDER_ENV_VAR: "garbage"})


def test_corpus_stamp_round_trip():
    """The corpus stamp rides the Content metadata and reads back — and two corpora
    stamp differently, which is what makes their content hashes (and ids) corpus-unique."""
    stamp_a = knowledge_store.corpus_stamp("kb-comp-a")
    stamp_b = knowledge_store.corpus_stamp("kb-comp-b")
    assert knowledge_store.corpus_of(dict(stamp_a)) == "kb-comp-a"
    assert knowledge_store.corpus_of(dict(stamp_b)) == "kb-comp-b"
    assert knowledge_store.corpus_of(None) is None
    assert knowledge_store.corpus_of({"unrelated": "metadata"}) is None
    assert stamp_a != stamp_b


# -- the file-upload identity: the filename keys it (#287), the bytes feed it (#307)


def _stamped_file_upload(kb, name: str, filename: str, payload: bytes) -> Content:
    """Build a file-upload's Content exactly like the upload route does.

    Corpus-stamped metadata (corpus-unique content ids), hash + id pinned
    before processing, shared-bucket owner — the tripwire home calls this so
    the recipe under test is the one the route exercises.

    Args:
        kb: The corpus's Knowledge instance (its name is stamped).
        name: The upload's explicit display name.
        filename: The multipart filename.
        payload: The uploaded bytes.

    Returns:
        The ready-to-process Content.
    """
    content = Content(
        name=name,
        metadata=knowledge_store.corpus_stamp(kb.name),
        file_data=FileData(content=payload, type="text/plain", filename=filename, size=len(payload)),
        size=len(payload),
        user_id=None,
    )
    content.content_hash = kb._build_content_hash(content)
    content.id = generate_id(content.content_hash)
    return content


def test_content_hash_keys_on_the_filename_for_file_uploads(agno_db, postgres_dsn):
    """The filename still keys the identity on byte-identical payloads (#287):
    with the explicit name and corpus stamp held equal, the same multipart
    filename hashes to the same content id and a different one to a different
    id — agno's base hash (which the service composes its payload digest
    onto, #307) still appends the filename, which is why the route bounds it."""
    kb = build_fake_knowledge("hash-agent", agno_db, postgres_dsn)
    payload = BANANA_DOC.encode("utf-8")

    same_twice = [_stamped_file_upload(kb, "Handbook", "notes.txt", payload) for _ in range(2)]
    renamed = _stamped_file_upload(kb, "Handbook", "other-notes.txt", payload)
    assert same_twice[0].id == same_twice[1].id, "same name + same filename + same bytes → one identity"
    assert same_twice[0].id != renamed.id, "the filename must still key the identity"


def test_content_hash_keys_on_the_bytes_for_file_uploads(agno_db, postgres_dsn):
    """The #307 decision pinned at the store: with the explicit name, the
    filename, and the corpus stamp held equal, DIFFERENT bytes hash to
    DIFFERENT content ids — a re-upload with changed content must land as a
    distinct document, never silently dedupe against the old one (the agent
    would keep answering from the old text while the author believes the doc
    was updated). Identical bytes stay one identity (dedupe preserved), and
    the same bytes under different names stay separate (unchanged)."""
    kb = build_fake_knowledge("bytes-agent", agno_db, postgres_dsn)

    v1 = _stamped_file_upload(kb, "Handbook", "notes.txt", BANANA_DOC.encode("utf-8"))
    v2 = _stamped_file_upload(kb, "Handbook", "notes.txt", ROCKET_DOC.encode("utf-8"))
    v1_again = _stamped_file_upload(kb, "Handbook", "notes.txt", BANANA_DOC.encode("utf-8"))
    other_name = _stamped_file_upload(kb, "Orchard handbook", "notes.txt", BANANA_DOC.encode("utf-8"))
    assert v1.id != v2.id, "same name + same filename + different bytes → distinct ids (#307)"
    assert v1.id == v1_again.id, "same name + same filename + same bytes → one identity (dedupe preserved)"
    assert v1.id != other_name.id, "same bytes under a different name → separate (unchanged)"


def test_content_hash_keys_on_the_bytes_for_pasted_text(agno_db, postgres_dsn):
    """Pasted text rides the same file_data branch (the route builds
    ``FileData(content=..., type="manual")`` — no filename), so the bytes feed
    its identity too: the same name with a REVISED text lands distinct, and
    the same name with the same text dedupes as before. Before #307 this
    branch keyed on the service-set type alone — the same silent-stale shape
    the decision kills for file uploads. The type-only case is coherent under
    the one recipe: the type still participates (agno's base) but the bytes
    now dominate, and the type is service-set here, never client-controlled."""
    kb = build_fake_knowledge("textbytes-agent", agno_db, postgres_dsn)

    first = _stamped_content(kb, "Pasted notes", BANANA_DOC)
    revised = _stamped_content(kb, "Pasted notes", ROCKET_DOC)
    again = _stamped_content(kb, "Pasted notes", BANANA_DOC)
    assert first.id != revised.id, "same name + different text → distinct ids (#307)"
    assert first.id == again.id, "same name + same text → one identity (dedupe preserved)"


def test_content_hash_composition_is_pinned_offline():
    """The #307 composition pinned OFFLINE — the container pins above skip
    without Docker, and a recipe this pure should be visible on every run.
    Driving a construction-free CorpusKnowledge (the override needs no
    instance state; agno's base reads only the content's fields), the
    file-upload hash is exactly agno's base with the payload digest composed
    after it: ``sha256(f"{base}:{sha256(payload)[:16]}")``. The base is
    re-derived through agno's unbound method so the pin is independent of
    the override it verifies."""
    kb = knowledge_store.CorpusKnowledge.__new__(knowledge_store.CorpusKnowledge)
    kb.name = "offline-agent"

    file_upload = _stamped_file_upload(kb, "Handbook", "notes.txt", BANANA_DOC.encode("utf-8"))
    payload = BANANA_DOC.encode("utf-8")
    base = Knowledge._build_content_hash(kb, file_upload)
    expected = hashlib.sha256(f"{base}:{hashlib.sha256(payload).hexdigest()[:16]}".encode()).hexdigest()
    assert file_upload.content_hash == expected, "the composition formula drifted"

    revised = _stamped_file_upload(kb, "Handbook", "notes.txt", ROCKET_DOC.encode("utf-8"))
    assert file_upload.id != revised.id, "different bytes → distinct ids (offline)"
    same_again = _stamped_file_upload(kb, "Handbook", "notes.txt", BANANA_DOC.encode("utf-8"))
    assert file_upload.id == same_again.id, "same bytes → one identity (offline)"


# -- upload → status → search round-trip -------------------------------------


def test_url_ingest_is_one_page_through_the_hardened_reader(agno_db, postgres_dsn):
    """The platform URL ingest fetches exactly the submitted page through the
    HARDENED reader (#251): ``public_only=True`` routes read/async_read to
    agno's public_fetch transport (per-hop resolve + global-address
    classification, DNS pinning, same-origin redirects) instead of the raw
    ``follow_redirects=True`` crawl loop. ``max_links=1`` stays pinned (the
    one-page cap, Hady-Ahmed/tackui#260 — without it, a single-page site's
    #anchor nav produced one row per fragment) though it is moot on the
    hardened path. Only the ``website`` key is provided."""
    kb = build_fake_knowledge("urlcap-agent", agno_db, postgres_dsn)
    assert set(kb.readers.keys()) == {"website"}
    reader = kb.readers["website"]
    assert reader.public_only is True
    assert reader.max_links == 1


def test_url_ingest_reader_helper_builds_the_hardened_reader():
    """The route's attach seam hands out the same hardened reader the
    construction pins — and stays None-able when the agno website reader is
    not importable (the route turns that into a clean 503, never a
    factory-default fetch)."""
    reader = knowledge_store.url_ingest_reader()
    assert reader is not None
    assert reader.public_only is True
    assert reader.max_links == 1


@pytest.mark.parametrize("scheme", ["postgres", "postgresql", "postgresql+psycopg"])
async def test_upload_process_search_round_trip(agno_db, postgres_dsn, scheme):
    """Upload → status processing → completed → exact retrieval — the service's whole
    ingest path (agno's stock process_content) with the fake embedder, no network."""
    dsn = f"{scheme}://{postgres_dsn.split('://', 1)[1]}"
    corpus = f"roundtrip-{scheme}"
    kb = build_fake_knowledge(corpus, agno_db, dsn)
    content = _stamped_content(kb, "orchard-notes.txt", BANANA_DOC)
    assert kb.get_content_by_id(content.id) is None  # nothing recorded before processing

    await process_content(kb, content)

    row = kb.get_content_by_id(content.id)
    assert row is not None
    assert row.status == ContentStatus.COMPLETED  # agno's terminal status (the "ready" chip)
    assert row.size == len(BANANA_DOC.encode("utf-8"))
    # Exact retrieval: the banana query ranks the banana chunk first — the
    # same corpus holds nothing else, and a rocket query must not rank a
    # banana chunk as a rocket match (pgvector is top-k with NO default
    # similarity threshold, so a low-similarity hit still returns; the
    # contract is content membership, not emptiness).
    hits = kb.search("banana harvest orchard", max_results=2)
    assert hits, "the corpus's own chunk must be retrievable"
    assert "banana" in hits[0].content
    async_hits = await kb.asearch("banana harvest orchard", max_results=2)
    assert async_hits and "banana" in async_hits[0].content
    # A query about the OTHER vocabulary still searches (no crash) — but its
    # hits are this corpus's own chunks only, never a rocket match.
    hits = kb.search("rocket propellant engine", max_results=2)
    assert all("rocket" not in (h.content or "") for h in hits)


# -- the isolation behavior contract -----------------------------------------


async def _isolate_two_corpora(agno_db, postgres_dsn):
    """Shared setup: corpus A (banana doc) and corpus B (rocket doc) on the one table."""
    kb_a = build_fake_knowledge("iso-agent-a", agno_db, postgres_dsn)
    kb_b = build_fake_knowledge("iso-agent-b", agno_db, postgres_dsn)
    assert kb_a.name == "iso-agent-a" and kb_b.name == "iso-agent-b"
    assert kb_a.isolate_vector_search is True and kb_b.isolate_vector_search is True
    await process_content(kb_a, _stamped_content(kb_a, "a.txt", BANANA_DOC))
    await process_content(kb_b, _stamped_content(kb_b, "b.txt", ROCKET_DOC))
    return kb_a, kb_b


async def test_isolation_sync_search(agno_db, postgres_dsn):
    """SYNC contract: corpus B's search never returns corpus A's chunks — and vice versa.

    pgvector is top-k with no default similarity threshold, so an
    orthogonal query still returns the corpus's OWN chunk; the contract is
    that no hit ever carries foreign content."""
    kb_a, kb_b = await _isolate_two_corpora(agno_db, postgres_dsn)
    a_hits = kb_a.search("banana harvest", max_results=5)
    assert a_hits and "banana" in a_hits[0].content
    b_hits = kb_b.search("banana harvest", max_results=5)
    assert all("banana" not in (h.content or "") for h in b_hits), "corpus B must not see corpus A's chunks"
    b_own = kb_b.search("rocket propellant", max_results=5)
    assert b_own and "rocket" in b_own[0].content
    a_foreign = kb_a.search("rocket propellant", max_results=5)
    assert all("rocket" not in (h.content or "") for h in a_foreign), "corpus A must not see corpus B's chunks"


async def test_isolation_async_search(agno_db, postgres_dsn):
    """ASYNC contract (the dispatcher's run-time path): same isolation through ``asearch``."""
    kb_a, kb_b = await _isolate_two_corpora(agno_db, postgres_dsn)
    a_hits = await kb_a.asearch("banana harvest", max_results=5)
    assert a_hits and "banana" in a_hits[0].content
    b_foreign = await kb_b.asearch("banana harvest", max_results=5)
    assert all("banana" not in (h.content or "") for h in b_foreign)
    b_hits = await kb_b.asearch("rocket propellant", max_results=5)
    assert b_hits and "rocket" in b_hits[0].content
    a_foreign = await kb_a.asearch("rocket propellant", max_results=5)
    assert all("rocket" not in (h.content or "") for h in a_foreign)


async def test_isolation_content_list(agno_db, postgres_dsn):
    """The content list is linked_to-scoped: each corpus lists only its own rows."""
    kb_a, kb_b = await _isolate_two_corpora(agno_db, postgres_dsn)
    list_a = [c.name for c in kb_a.get_content()[0]]
    list_b = [c.name for c in kb_b.get_content()[0]]
    assert list_a == ["a.txt"] and list_b == ["b.txt"]


async def test_isolation_delete(agno_db, postgres_dsn):
    """Deleting through corpus A does not remove corpus B's rows (list OR retrieval)."""
    kb_a, kb_b = await _isolate_two_corpora(agno_db, postgres_dsn)
    a_id = kb_a.get_content()[0][0].id
    assert knowledge_store.corpus_of(kb_a.get_content_by_id(a_id).metadata) == "iso-agent-a"
    assert kb_a.remove_content_by_id(a_id) is True

    assert [c.name for c in kb_a.get_content()[0]] == []
    b_rows = kb_b.get_content()[0]
    assert [c.name for c in b_rows] == ["b.txt"]
    b_hits = kb_b.search("rocket propellant", max_results=5)
    assert b_hits and "rocket" in b_hits[0].content


async def test_identical_content_across_corpora_is_isolated(agno_db, postgres_dsn):
    """The shared-table collision fix: byte-identical uploads (same name, same text) into
    two corpora must NOT collapse onto one content id — the corpus stamp makes the hashes
    corpus-unique, so both corpora ingest their own copy, and deleting A's copy leaves B's
    retrievable. Without the stamp, agno's shared-bucket skip_if_exists + unfiltered
    delete_by_content_id would break exactly this."""
    kb_a = build_fake_knowledge("same-agent-a", agno_db, postgres_dsn)
    kb_b = build_fake_knowledge("same-agent-b", agno_db, postgres_dsn)
    content_a = _stamped_content(kb_a, "shared-notes.txt", "Identical bytes for both corpora.")
    content_b = _stamped_content(kb_b, "shared-notes.txt", "Identical bytes for both corpora.")
    assert content_a.id != content_b.id, "the corpus stamp must make identical uploads' ids differ"

    await process_content(kb_a, content_a)
    await process_content(kb_b, content_b)

    a_hits = kb_a.search("identical bytes corpora", max_results=5)
    b_hits = kb_b.search("identical bytes corpora", max_results=5)
    assert a_hits and b_hits, "both corpora must hold (and retrieve) their own copy"

    assert kb_a.remove_content_by_id(content_a.id) is True
    assert kb_a.get_content()[0] == []
    assert [c.name for c in kb_b.get_content()[0]] == ["shared-notes.txt"]
    assert kb_b.search("identical bytes corpora", max_results=5), "corpus B's copy must survive A's delete"


async def test_shared_bucket_retrieval(agno_db, postgres_dsn):
    """The org-corpus rule: rows inserted UNSCOPED (the service-token path — user_id
    None) are retrievable by ANY scoped user's search (pgvector's user scope matches
    ``user_id = X OR user_id IS NULL``), while an owner-stamped row stays that owner's."""
    kb = build_fake_knowledge("bucket-agent", agno_db, postgres_dsn)
    # The service's upload path: unscoped → the shared bucket.
    shared = _stamped_content(kb, "org-doc.txt", BANANA_DOC)
    await process_content(kb, shared)
    # An owner-stamped row (what a future per-user overlay would write).
    await kb.ainsert(text_content=ROCKET_DOC, name="alice-private.txt", user_id="alice")

    # Any runner (here: two different users) retrieves the shared corpus…
    assert kb.search("banana harvest", user_id="runner-1", max_results=5)
    assert (await kb.asearch("banana harvest", user_id="runner-2", max_results=5))
    # …but alice's private row is wall-to-wall for SCOPED callers: only alice's
    # own scope sees it (bob's candidates are the shared doc only — pgvector is
    # top-k with no threshold, so the assertion is content membership, not emptiness).
    assert kb.search("rocket propellant", user_id="alice", max_results=5)
    bob_hits = kb.search("rocket propellant", user_id="bob", max_results=5)
    assert all("rocket" not in (h.content or "") for h in bob_hits)
    # …and the unscoped caller sees everything — alice's row included: agno's
    # documented semantic for user_id=None is "searches everything" (the run
    # half runs service-scoped/unscoped on org corpora by design; per-user
    # overlays at run time are a follow-up concern, not this store's contract).
    assert kb.search("banana harvest", user_id=None, max_results=5)
    assert kb.search("rocket propellant", user_id=None, max_results=5)


# -- the cold-start table-creation race (#243) --------------------------------


def test_cold_start_duplicate_table_race_retries_cleanly(postgres_dsn, agno_db, monkeypatch):
    """The deterministic cold-start race: a first-use construction whose probe reads
    the table ABSENT while a concurrent winner creates it — the loser's ``CREATE TABLE``
    fails with the REAL psycopg DuplicateTable (SQLAlchemy-wrapped) and the build
    absorbs it with one retry, ending with a usable instance.

    The interleave is forced, not lucky: the loser's vector store (created inside
    ``build_knowledge``) is the first instance to call ``table_exists`` — its first
    two reads are forced absent (the second is ``create()``'s re-check, the TOCTOU
    stale snapshot) while a REAL sibling ``PgVector.create`` — the concurrent winner,
    running the genuine extension + ``CREATE TABLE`` flow — brings the table into
    existence underneath. Without the retry the second forced-absent read leads to a
    DuplicateTable ``ProgrammingError`` propagating out of ``build_knowledge``; with
    it, construction succeeds and the instance is usable. The forced reads are
    consumed exactly (``left == 0``) — the retry path is proven taken, not skipped."""
    import psycopg

    from agno.vectordb.pgvector import PgVector

    # The fresh-table premise must hold in ANY suite ordering: ``clean_database``
    # TRUNCATEs but never drops, so earlier tests in this file may have left the
    # shared table behind (which would make the winner's create() a no-op and
    # the forced race vacuous). Drop it — the winner below genuinely creates it.
    with psycopg.connect(postgres_dsn) as conn:
        conn.execute(f"DROP TABLE IF EXISTS public.{knowledge_store.KNOWLEDGE_TABLE}")
        conn.commit()

    real_table_exists = PgVector.table_exists
    component_id = "race-retry-agent"
    state = {"loser": None, "left": 0}

    def raced_table_exists(self):
        """Force the loser's two absent reads; let every other instance read for real."""
        if state["loser"] is None:
            state["loser"] = self
            state["left"] = 2
        if self is state["loser"] and state["left"] > 0:
            state["left"] -= 1
            if state["left"] == 1:
                # The concurrent winner: creates the shared table NOW (the real
                # CREATE EXTENSION + CREATE TABLE flow) while the loser's snapshot
                # still reads absent — the TOCTOU window, materialized.
                PgVector(
                    table_name=knowledge_store.KNOWLEDGE_TABLE,
                    schema=knowledge_store.KNOWLEDGE_SCHEMA,
                    db_url=postgres_dsn,
                    embedder=FakeEmbedder(),
                ).create()
            return False
        return real_table_exists(self)

    monkeypatch.setattr(PgVector, "table_exists", raced_table_exists)
    knowledge = knowledge_store.build_knowledge(
        component_id, agno_db, FakeEmbedder(), db_url=postgres_dsn
    )

    # The instance's name is the caller's addressing key, verbatim — no
    # ``kb-`` derivation, no shape validation (#373).
    assert knowledge.name == component_id
    # Both forced-absent reads were consumed (the stale probe AND create()'s
    # re-check) — the CREATE TABLE really raced, the retry really fired.
    assert state["left"] == 0
    # The table exists (the winner made it; the retry's probe saw it) and the
    # absorbed instance is usable end to end: its contents-db round-trip works.
    assert knowledge.vector_db.table_exists() is True
    contents, _count = knowledge.get_content()
    assert contents == []


def test_parallel_cold_constructions_on_fresh_table_both_succeed(postgres_dsn, agno_db):
    """The real concurrency shape (against the container): TWO threads constructing
    the SAME corpus on a fresh table, released together — both constructions succeed
    (a landed race is absorbed by the retry; a serialized one succeeds plainly) and
    both instances see the shared table."""
    import psycopg
    from threading import Barrier, Thread

    # The fresh-table premise must hold in ANY suite ordering: ``clean_database``
    # TRUNCATEs but never drops, so an earlier test's table would make both
    # threads probe PRESENT (no DDL, no race, zero regression power). Drop it —
    # the constructions below genuinely race the first-use creation.
    with psycopg.connect(postgres_dsn) as conn:
        conn.execute(f"DROP TABLE IF EXISTS public.{knowledge_store.KNOWLEDGE_TABLE}")
        conn.commit()

    built = []

    def construct():
        """One concurrent first-use construction of the SAME corpus."""
        barrier.wait()
        built.append(
            knowledge_store.build_knowledge(
                "race-par-agent", agno_db, FakeEmbedder(), db_url=postgres_dsn
            )
        )

    barrier = Barrier(2, timeout=30)
    threads = [Thread(target=construct) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)

    assert len(built) == 2, "both constructions succeeded (no exception escaped)"
    assert [k.name for k in built] == ["race-par-agent", "race-par-agent"]
    assert all(k.vector_db.table_exists() is True for k in built)


def test_cold_start_retry_pins_the_duplicate_table_flavor(monkeypatch):
    """Offline simulation pinning WHAT the build retries on: a construction attempt
    failing with SQLAlchemy's ProgrammingError whose DBAPI error is psycopg's
    DuplicateTable (SQLSTATE 42P07) is absorbed with EXACTLY ONE retry; nothing else
    would be. The real race raises the same wrapper shape (verified against the
    container in ``test_cold_start_duplicate_table_race_retries_cleanly``)."""
    import psycopg
    from sqlalchemy.exc import ProgrammingError

    duplicate = psycopg.errors.DuplicateTable(
        'relation "public.builder_knowledge" already exists'
    )
    calls = []

    class RacedKnowledge:
        """The construction whose first attempt loses the race."""

        def __init__(self, **kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                raise ProgrammingError(
                    "CREATE TABLE public.builder_knowledge ...", {}, duplicate
                )
            self.kwargs = kwargs

    monkeypatch.setattr(knowledge_store, "CorpusKnowledge", RacedKnowledge)
    fake_db = object()  # unused — Knowledge is faked; only its construction is simulated

    knowledge = knowledge_store.build_knowledge(
        "sim-race-agent", fake_db, FakeEmbedder(), db_url="postgresql://u:p@localhost:1/offline"
    )

    assert isinstance(knowledge, RacedKnowledge)
    assert knowledge.kwargs["name"] == "sim-race-agent"
    assert len(calls) == 2, "the duplicate-table failure is absorbed by exactly one retry"
    assert calls[0] == calls[1], "the retry re-runs the SAME construction"


def _offline_unique_violation(constraint_name):
    """A psycopg3 ``UniqueViolation`` (SQLSTATE 23505) reporting ``constraint_name``,
    exactly as a server-raised error does. Offline, ``diag`` is a read-only
    property (the real Diagnostic is populated by libpq at raise time), so the
    subclass pins the name the production guard reads
    (``.diag.constraint_name``) — the same surface a real pg_class/pg_extension
    name conflict carries."""
    import psycopg
    from types import SimpleNamespace

    class NamedUniqueViolation(psycopg.errors.UniqueViolation):
        @property
        def diag(self):
            return SimpleNamespace(constraint_name=constraint_name)

    return NamedUniqueViolation("duplicate key value violates unique constraint")


def test_cold_start_retry_pins_the_catalog_name_conflict_flavor(monkeypatch):
    """The OVERLAPPING-DDL race flavor, pinned offline: when the winner's DDL is
    still uncommitted, Postgres blocks the loser's ``CREATE TABLE`` on a catalog
    unique index and fails it with a unique violation (23505) — NOT the friendly
    duplicate_table 42P07, which arrives only when the conflicting table was
    already committed. Empirically (pgvector/pg16, verified live) the loser dies
    on ``pg_type_typname_nsp_index`` (its row type in pg_type collides first) and
    the concurrent ``CREATE EXTENSION IF NOT EXISTS vector`` on
    ``pg_extension_name_index``; ``pg_class_relname_nsp_index`` is the same
    benign shape, kept as defense. All three flavors are absorbed with EXACTLY
    ONE retry, same args — and a data-level 23505 is NOT (see
    ``test_cold_start_retry_never_masks_other_programming_errors``)."""
    from sqlalchemy.exc import IntegrityError

    for constraint in (
        "pg_type_typname_nsp_index",
        "pg_extension_name_index",
        "pg_class_relname_nsp_index",
    ):
        calls = []

        class RacedKnowledge:
            """The construction whose first attempt loses the overlap race."""

            def __init__(self, **kwargs):
                calls.append(kwargs)
                if len(calls) == 1:
                    raise IntegrityError(
                        "CREATE TABLE public.builder_knowledge ...",
                        {},
                        _offline_unique_violation(constraint),
                    )
                self.kwargs = kwargs

        monkeypatch.setattr(knowledge_store, "CorpusKnowledge", RacedKnowledge)
        knowledge = knowledge_store.build_knowledge(
            "sim-overlap-agent",
            object(),  # unused — Knowledge is faked; only its construction is simulated
            FakeEmbedder(),
            db_url="postgresql://u:p@localhost:1/offline",
        )

        assert isinstance(knowledge, RacedKnowledge)
        assert knowledge.kwargs["name"] == "sim-overlap-agent"
        assert len(calls) == 2, (
            f"the catalog name-conflict ({constraint}) is absorbed by exactly one retry"
        )
        assert calls[0] == calls[1], "the retry re-runs the SAME construction"


def test_cold_start_retry_never_masks_other_programming_errors(monkeypatch):
    """The flip side: a construction failure that is NOT the duplicate-table flavor
    (a genuine misconfiguration — a syntax-level ProgrammingError, a DBAPI error
    carrying no SQLSTATE at all) — and NOT a catalog name-conflict — propagates
    untouched after the FIRST attempt — no retry masks a real failure, so the
    callers' degrade paths still see it. Data-level unique violations (23505 on
    any constraint other than the catalog name-conflict indexes) stay LOUD:
    a constraint like ``users_pkey`` is a real integrity failure, not the race's
    good news, and is never retried."""
    import psycopg
    from sqlalchemy.exc import IntegrityError, ProgrammingError

    syntax = psycopg.errors.SyntaxError("syntax error in CREATE TABLE")
    assert syntax.sqlstate == "42601" and syntax.sqlstate != knowledge_store.DUPLICATE_TABLE_SQLSTATE

    for orig in (syntax, RuntimeError("no SQLSTATE at all")):
        calls = []

        class FailingKnowledge:
            """The construction failing with a NON-duplicate-table error."""

            def __init__(self, **kwargs):
                calls.append(kwargs)
                raise ProgrammingError("CREATE TABLE public.builder_knowledge ...", {}, orig)

        monkeypatch.setattr(knowledge_store, "CorpusKnowledge", FailingKnowledge)
        with pytest.raises(ProgrammingError):
            knowledge_store.build_knowledge(
                "sim-fail-agent",
                object(),  # unused — the faked construction raises before any db use
                FakeEmbedder(),
                db_url="postgresql://u:p@localhost:1/offline",
            )
        assert len(calls) == 1, "a non-duplicate-table failure is never retried"

    for constraint in ("users_pkey", "synthetic_data_constraint_idx"):
        calls = []

        class DataViolatingKnowledge:
            """The construction failing with a DATA-level unique violation."""

            def __init__(self, **kwargs):
                calls.append(kwargs)
                raise IntegrityError(
                    "INSERT INTO ai.agno_knowledge ...",
                    {},
                    _offline_unique_violation(constraint),
                )

        monkeypatch.setattr(knowledge_store, "CorpusKnowledge", DataViolatingKnowledge)
        with pytest.raises(IntegrityError):
            knowledge_store.build_knowledge(
                "sim-data-violation-agent",
                object(),  # unused — the faked construction raises before any db use
                FakeEmbedder(),
                db_url="postgresql://u:p@localhost:1/offline",
            )
        assert len(calls) == 1, f"a data-level 23505 ({constraint}) is never retried"


# -- capability probe ---------------------------------------------------------


class ProbeConn:
    """A standalone fake connection for the probe's installability behaviors.

    Answers the availability query with ``available`` rows, raises
    ``create_error`` on the CREATE EXTENSION when one is set, records every
    statement, and flags the transaction-control calls — the probe's
    rollback discipline is contractual (#257: a capability GET persists no
    DDL), so the fake asserts it directly.

    The ``__exit__`` deliberately does nothing: psycopg's REAL connection
    context manager commits on a clean exit, which is exactly why the probe
    must call ``rollback()`` explicitly — on the fake, only explicit calls
    show up, so ``rolled_back``/``committed`` pin the discipline itself.
    """

    def __init__(self, available=1, create_error=None):
        self.available = available
        self.create_error = create_error
        self.queries = []
        self.rolled_back = False
        self.committed = False

    def execute(self, query, *args, **kwargs):
        self.queries.append(query)
        if "CREATE EXTENSION" in query:
            if self.create_error is not None:
                raise self.create_error
        self._row = (self.available,)
        return self

    def fetchone(self):
        return self._row

    def rollback(self):
        self.rolled_back = True

    def commit(self):
        self.committed = True

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _install_probe_conn(monkeypatch, conn):
    """Point ``psycopg.connect`` at a fake connection (restored after)."""
    import psycopg

    monkeypatch.setattr(psycopg, "connect", lambda *args, **kwargs: conn)


def test_pgvector_probe_true_against_the_container(postgres_dsn):
    """The capability probe is TRUE against the pgvector container — available even
    before first use (the probe reads pg_available_extensions, because
    ``CREATE EXTENSION`` runs lazily at first table creation) AND installable
    (the rolled-back CREATE attempt succeeds or no-ops on the real server)."""
    probe = knowledge_store.pgvector_probe(postgres_dsn)
    assert probe.ok is True
    assert probe.reason is None


def test_pgvector_probe_false_when_unreachable():
    """An unreachable Postgres probes FALSE — never raises: the probe feeds a
    capability signal (the config endpoint answers enabled=false, not a 500),
    with the generic unreachable reason."""
    probe = knowledge_store.pgvector_probe(
        "postgresql://nobody:nope@127.0.0.1:1/void", connect_timeout=1
    )
    assert probe.ok is False
    assert probe.reason == knowledge_store.PGVECTOR_UNREACHABLE


def test_pgvector_probe_false_when_the_extension_is_missing(postgres_dsn, monkeypatch):
    """A REACHABLE Postgres without the pgvector extension also probes false — the
    reachable-but-unsupported deployment (a plain postgres image) must not advertise
    the capability. Proved against the real container by pretending the extension is
    absent: the probe's query is stubbed at the connection level."""
    import psycopg

    class NoVectorCursor:
        """A cursor whose pg_available_extensions query answers empty."""

        def __init__(self, inner):
            self._inner = inner

        def execute(self, query, *args, **kwargs):
            if "pg_available_extensions" in query:
                self._result = [(0,)]
            else:
                self._result = self._inner.execute(query, *args, **kwargs).fetchall()
            return self

        def fetchone(self):
            return self._result[0] if self._result else None

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    class NoVectorConn:
        """A connection wrapper answering the probe's query with 'extension absent'."""

        def __init__(self, inner):
            self._inner = inner

        def execute(self, query, *args, **kwargs):
            return NoVectorCursor(self._inner).execute(query, *args, **kwargs)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            self._inner.close()
            return False

    real_connect = psycopg.connect

    def fake_connect(*args, **kwargs):
        return NoVectorConn(real_connect(*args, **kwargs))

    monkeypatch.setattr(psycopg, "connect", fake_connect)
    probe = knowledge_store.pgvector_probe(postgres_dsn)
    assert probe.ok is False
    assert probe.reason == knowledge_store.PGVECTOR_EXTENSION_MISSING


def test_pgvector_probe_false_when_the_role_cannot_install(monkeypatch):
    """The #257 blind spot: an AVAILABLE extension the connecting role cannot
    install must not read as enabled. The probe's rolled-back CREATE attempt
    raises psycopg's InsufficientPrivilege (the self-hosted non-superuser
    shape that availability alone reported enabled, then 500'd every route)
    — answered as disabled with the not-installable reason, and the aborted
    transaction is rolled back."""
    import psycopg

    conn = ProbeConn(
        available=1,
        create_error=psycopg.errors.InsufficientPrivilege(
            "permission denied to create extension vector"
        ),
    )
    _install_probe_conn(monkeypatch, conn)
    probe = knowledge_store.pgvector_probe("postgresql://probe:fake@localhost/probe")
    assert probe.ok is False
    assert probe.reason == knowledge_store.PGVECTOR_EXTENSION_NOT_INSTALLABLE
    assert conn.rolled_back, "the aborted transaction must be rolled back"
    assert conn.committed is False


def test_pgvector_probe_success_rolls_back_and_persists_nothing(monkeypatch):
    """A can-install role probes TRUE — and the probe's CREATE attempt is rolled
    back, never committed: a capability GET persists no DDL (the lazy first-use
    install keeps that job). The rollback is observable on the connection the
    probe was handed, so the fake pins it directly."""
    conn = ProbeConn(available=1)
    _install_probe_conn(monkeypatch, conn)
    probe = knowledge_store.pgvector_probe("postgresql://probe:fake@localhost/probe")
    assert probe.ok is True
    assert probe.reason is None
    assert conn.rolled_back, "the install attempt must not persist"
    assert conn.committed is False, "a clean exit would commit — the probe must not"
    create_calls = [q for q in conn.queries if "CREATE EXTENSION" in q]
    assert create_calls == ["CREATE EXTENSION IF NOT EXISTS vector"], (
        "the probe proves installability with one rolled-back attempt"
    )

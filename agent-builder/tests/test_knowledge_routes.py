"""The knowledge routes (/platform/knowledge/*) — validation, capability, authz, lifecycle.

Posture pinned here: admin/service-token scope only (tackui proxies; a user
token is 403, anonymous is 401 — the full route inventory is additionally
pinned in test_auth_lockdown.py), the capability signal never errors, upload
validation is fail-closed (BYOK key required, format allowlist, size cap,
URL shape, chunk params), deletes are idempotent with foreign-corpus ids
answered 404, and the optional chunk params demonstrably reach the actual
chunking — the stored chunk boundaries are pinned, not just the validation.

The upload lifecycle test runs the REAL route → background-task → agno
processing flow against the pgvector container, with the fake embedder
substituted at the provider-dispatch seam (``knowledge._provider_embedder``) —
no network (#233). Everything else about the construction is the real
``build_knowledge_for`` (env parse, shared table, isolation flag).
"""
import threading
import time
from contextlib import contextmanager

import pytest

from agno.knowledge.content import Content, ContentStatus

import knowledge as knowledge_store
import knowledge_api
from knowledge_api import _content_entry
from knowledge_test_helpers import FakeEmbedder, RejectingEmbedder, build_fake_knowledge

from platform_test_helpers import admin_headers, user_headers


@pytest.fixture
def offline_embedder(monkeypatch):
    """Swap the provider-dispatch seam for the deterministic fake embedder.

    The ambient ``KNOWLEDGE_EMBEDDER`` is scrubbed suite-wide (conftest's
    ``hermetic_embedder_env``): ``build_knowledge_for`` parses the env BEFORE
    dispatching to this seam, so the parse must read the platform default —
    a malformed developer-shell export must not 503 these tests (#240).

    Args:
        monkeypatch: pytest's patcher (restores the seam after the test).

    Returns:
        The seam name patched, for test readability.
    """
    monkeypatch.setattr(
        knowledge_store,
        "_provider_embedder",
        lambda provider, model, api_key: FakeEmbedder(),
    )
    return knowledge_store


# -- capability endpoint ------------------------------------------------------


def test_capability_endpoint_reports_enabled(client):
    """pgvector up + embedder importable + default env → enabled, with the config echoed."""
    res = client.get("/platform/knowledge/config", headers=admin_headers())
    assert res.status_code == 200
    body = res.json()
    assert body == {"enabled": True, "provider": "openai", "model": "text-embedding-3-small"}


def test_capability_endpoint_serves_config_not_a_corpus(client):
    """Route-order pin: /config must answer the capability payload, never be swallowed
    by the dynamic GET /{component_id} route (FastAPI matches in registration order)."""
    res = client.get("/platform/knowledge/config", headers=admin_headers())
    assert res.status_code == 200
    assert set(res.json().keys()) == {"enabled", "provider", "model"}


def test_capability_endpoint_with_a_custom_embedder_env(client, monkeypatch):
    """The provider/model fields echo the configured embedder — the credential contract
    tackui derives (openai → openai_api_key) follows this field."""
    monkeypatch.setenv("KNOWLEDGE_EMBEDDER", "openai:text-embedding-3-large")
    body = client.get("/platform/knowledge/config", headers=admin_headers()).json()
    assert body["enabled"] is True
    assert body == {"enabled": True, "provider": "openai", "model": "text-embedding-3-large"}


def test_capability_endpoint_on_malformed_embedder_env(client, monkeypatch):
    """A malformed KNOWLEDGE_EMBEDDER must NOT crash boot or the endpoint: enabled=false,
    provider/model EMPTY (the configured value is never echoed — the payload reaches
    browsers through tackui's proxy), and the generic misconfigured reason (#257)."""
    monkeypatch.setenv("KNOWLEDGE_EMBEDDER", "openai-no-colon")
    body = client.get("/platform/knowledge/config", headers=admin_headers()).json()
    assert body == {
        "enabled": False,
        "provider": "",
        "model": "",
        "reason": "embedder-misconfigured",
    }


def test_capability_endpoint_reports_cannot_install_as_disabled(client, monkeypatch):
    """The #257 blind spot: a role that cannot CREATE the extension answers
    enabled=false WITH the not-installable reason — the section renders
    disabled (with a why) instead of enabled-then-everything-503s. The probe
    is stubbed at the module seam; the probe's own behavior is pinned in
    test_knowledge.py."""
    monkeypatch.setattr(
        knowledge_store,
        "pgvector_probe",
        lambda db_url=None, connect_timeout=5: knowledge_store.PgVectorProbe(
            ok=False, reason=knowledge_store.PGVECTOR_EXTENSION_NOT_INSTALLABLE
        ),
    )
    body = client.get("/platform/knowledge/config", headers=admin_headers()).json()
    assert body == {
        "enabled": False,
        "provider": "openai",
        "model": "text-embedding-3-small",
        "reason": "extension-not-installable",
    }


# -- authz: the routes are service-token scope only ---------------------------


def test_user_token_is_403_on_every_knowledge_route(client):
    """User-scope tokens never talk to this service — tackui proxies everything with
    its service token (same posture as the catalog admin API)."""
    h = user_headers()
    assert client.get("/platform/knowledge/config", headers=h).status_code == 403
    assert client.get("/platform/knowledge/some-component", headers=h).status_code == 403
    assert client.post("/platform/knowledge/some-component/content", headers=h).status_code == 403
    assert client.delete("/platform/knowledge/some-component", headers=h).status_code == 403
    assert client.delete(
        "/platform/knowledge/some-component/content/whatever", headers=h
    ).status_code == 403
    assert client.post(
        "/platform/knowledge/copy", headers=h, json={"source": "a", "target": "b"}
    ).status_code == 403


def test_anonymous_is_401_on_every_knowledge_route(client):
    """No token → 401 on all six routes (the middleware answers before any handler)."""
    assert client.get("/platform/knowledge/config").status_code == 401
    assert client.get("/platform/knowledge/some-component").status_code == 401
    assert client.post("/platform/knowledge/some-component/content").status_code == 401
    assert client.delete("/platform/knowledge/some-component").status_code == 401
    assert client.delete("/platform/knowledge/some-component/content/whatever").status_code == 401
    assert client.post("/platform/knowledge/copy", json={"source": "a", "target": "b"}).status_code == 401


# -- upload validation --------------------------------------------------------


def _post_text(client, component_id="route-agent", text="hello world", **form):
    """POST one text upload with standard admin auth.

    Args:
        client: The TestClient fixture.
        component_id: The corpus's component id.
        text: The pasted text.
        **form: Extra form fields (embedding_key, name, chunk params...).

    Returns:
        The response.
    """
    form.setdefault("embedding_key", "sk-test-creator-key")
    return client.post(
        f"/platform/knowledge/{component_id}/content",
        headers=admin_headers(),
        data={"text_content": text, **form},
    )


def test_upload_requires_an_embedding_key(client):
    """BYOK, fail-closed: no creator key → 400 naming the field — never a silent
    platform-key spend (no env fallback exists for the embedder)."""
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"text_content": "hello"},
    )
    assert res.status_code == 400
    assert "embedding_key" in res.json()["detail"]


def test_upload_requires_exactly_one_source(client):
    """Zero sources → 400; two sources → 400 (clean rejection, not silent precedence)."""
    res = client.post(
        "/platform/knowledge/route-agent/content", headers=admin_headers(), data={"embedding_key": "k"}
    )
    assert res.status_code == 400
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "text_content": "hi", "url": "https://example.test/doc"},
    )
    assert res.status_code == 400


def test_upload_rejects_unknown_file_formats_with_the_allowlist(client):
    """The format allowlist: a binary extension is a clean 400 LISTING the accepted
    formats — agno's own fallback (plain-text reader on unknown extensions) would
    ingest garbage chunks instead of rejecting."""
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k"},
        files={"file": ("malware.exe", b"MZ\x90\x00", "application/octet-stream")},
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    for fmt in (".pdf", ".csv", ".xlsx", ".xls", ".docx", ".pptx", ".json", ".md", ".txt"):
        assert fmt in detail, fmt


def test_upload_rejects_legacy_doc_files(client):
    """Legacy binary .doc is NOT an accepted format: agno maps the extension to
    DocxReader, which parses the modern OOXML .docx container — a genuine .doc
    passed the allowlist and then reliably produced a FAILED row on a
    python-docx parse error (#238). Rejected at the route instead: a clean 400
    naming the accepted formats."""
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k"},
        files={"file": ("legacy.doc", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", "application/msword")},
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "'.doc'" in detail
    for fmt in (".docx", ".pdf", ".txt"):
        assert fmt in detail, fmt


def test_upload_rejects_files_over_10mb(client):
    """The size cap: >10 MB per file is a 400 — cheap hygiene, checked before embedding."""
    big = b"x" * (10 * 1024 * 1024 + 1)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k"},
        files={"file": ("big.txt", big, "text/plain")},
    )
    assert res.status_code == 400
    assert "10 MB" in res.json()["detail"]


def test_upload_rejects_text_over_10mb(client):
    """Pasted text is bounded by the same request cap (agno truncates nothing)."""
    res = _post_text(client, text="x" * (10 * 1024 * 1024 + 1))
    assert res.status_code == 400


def test_upload_rejects_malformed_urls(client):
    """URL ingest is shape-checked only (the SSRF decision is tackui's client-side
    guard): non-absolute or non-http(s) URLs are a 400."""
    for bad in ("not a url", "ftp://example.test/doc", "//example.test/doc"):
        res = client.post(
            "/platform/knowledge/route-agent/content",
            headers=admin_headers(),
            data={"embedding_key": "k", "url": bad},
        )
        assert res.status_code == 400, bad


def test_upload_requires_https_urls(client):
    """URL ingest is https-only (#251): the hardened transport pins every
    redirect to the submitted origin — scheme included — so an ``http://``
    submission that redirects to ``https://`` could never be fetched.
    Refused at the gate with that reason; https passes it."""
    res = client.post(
        "/platform/knowledge/gate-https/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "http://example.test/docs/handbook"},
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "https" in detail
    assert "same-origin" in detail
    # Negative space: the refused URL stored nothing and started no task.
    assert client.get("/platform/knowledge/gate-https", headers=admin_headers()).json() == []
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/docs/handbook"},
    )
    assert res.status_code == 202


def test_upload_rejects_sitemap_urls(client):
    """A sitemap-shaped URL is refused (#251): the factory sitemap reader's
    job is a site crawl (up to max_pages pages through its own transport) —
    exactly what the one-page decision (#260) and the hardened single-page
    transport do not do. Detection is agno's own ``is_sitemap_url``
    predicate, the same one its URL path uses for auto-detection — not a
    reinvented heuristic."""
    for bad in (
        "https://example.test/sitemap.xml",
        "https://example.test/sitemap_index.xml",
        "https://example.test/sitemap.xml.gz",
    ):
        res = client.post(
            "/platform/knowledge/gate-sitemap/content",
            headers=admin_headers(),
            data={"embedding_key": "k", "url": bad},
        )
        assert res.status_code == 400, bad
        assert "single page" in res.json()["detail"], bad
    # Negative space: the refused URLs stored nothing and started no task.
    assert client.get("/platform/knowledge/gate-sitemap", headers=admin_headers()).json() == []
    # A non-sitemap .xml is not a sitemap — it rides the hardened page reader.
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/feed.xml"},
    )
    assert res.status_code == 202


def test_upload_rejects_document_format_urls(client):
    """A document-format URL is refused with the remedy (#251): the hardened
    page reader fetches pages, not documents — agno's document readers parse
    pre-downloaded bytes, and the first-class route for those formats is the
    file upload (the same allowlist the file path enforces). A page-shaped
    extension passes the gate."""
    for bad in ("https://example.test/report.pdf", "https://example.test/data.csv"):
        res = client.post(
            "/platform/knowledge/gate-docext/content",
            headers=admin_headers(),
            data={"embedding_key": "k", "url": bad},
        )
        assert res.status_code == 400, bad
        assert "file upload" in res.json()["detail"], bad
    # Negative space: the refused URLs stored nothing and started no task.
    assert client.get("/platform/knowledge/gate-docext", headers=admin_headers()).json() == []
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/docs/handbook.html"},
    )
    assert res.status_code == 202


def test_url_ingest_rides_the_hardened_reader(client, offline_embedder, monkeypatch):
    """THE FIX, end to end (#251): the upload attaches the public-only reader
    to the Content, so the background ingest runs agno's hardened transport
    (per-hop resolve + global-address classification, DNS pinning,
    same-origin redirects) — never the raw ``follow_redirects`` crawl loop
    and never the extension pre-download. Pinned at the exact seam the
    background task calls."""
    captured: dict = {}

    async def recording_process_content(knowledge, content, chunker=None, chunk_size=None, chunk_overlap=None):
        captured["reader"] = content.reader
        captured["url"] = content.url

    monkeypatch.setattr(knowledge_api, "process_content", recording_process_content)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/docs/handbook"},
    )
    assert res.status_code == 202
    reader = captured["reader"]
    assert reader is not None
    assert reader.public_only is True
    assert reader.max_links == 1
    assert captured["url"] == "https://example.test/docs/handbook"


def test_url_ingest_without_the_website_reader_is_a_clean_503(client, offline_embedder, monkeypatch):
    """The stripped-install fallback is FAIL-CLOSED (#251): without the agno
    website reader, URL ingest answers 503 with client-safe copy — never a
    silent factory-default fetch. File/text ingest is unaffected (its readers
    never touch the website key). Under the #306 precedence this is also the
    family's valid-request side: the 503 fires only for a request whose shape
    checks all passed."""
    monkeypatch.setattr(knowledge_store, "WebsiteReader", None)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/docs/handbook"},
    )
    assert res.status_code == 503
    detail = res.json()["detail"]
    assert "unavailable" in detail
    assert "file and text uploads are unaffected" in detail
    res = _post_text(client, component_id="fallback-text-ok", text="The rye harvest ripens.")
    assert res.status_code == 202


def test_upload_rejects_an_over_long_name(client, offline_embedder):
    """The optional display name is bounded (#241): it lands verbatim in the
    contents row and feeds the content-hash input, so a multi-MB name is a
    clean 400 — symmetric with the other request-shape validations. Exactly
    at the cap is accepted: a cap, not a ban."""
    res = _post_text(client, name="x" * 301)
    assert res.status_code == 400
    assert "300" in res.json()["detail"]
    res = _post_text(client, component_id="name-cap-boundary", name="x" * 300, text="The rye harvest ripens.")
    assert res.status_code == 202
    assert res.json()["name"] == "x" * 300


def test_upload_rejects_an_over_long_derived_filename(client, offline_embedder):
    """A multipart filename derives the display name when no explicit name is
    sent (#265), so the same 300-char cap applies post-derivation. Semantics
    pinned: a 400, fail-closed — NOT a truncate, because the content hash
    feeds on the name and silent truncation would rewrite the dedupe identity
    (two uploads differing only past the cap would collapse onto one row).
    Exactly at the cap is accepted: a cap, not a ban."""
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k"},
        files={"file": ("long" * 200 + ".txt", b"data", "text/plain")},
    )
    assert res.status_code == 400
    assert "300" in res.json()["detail"]
    boundary = "f" * 296 + ".txt"
    assert len(boundary) == 300
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k"},
        files={"file": (boundary, b"data", "text/plain")},
    )
    assert res.status_code == 202
    assert res.json()["name"] == boundary


def test_upload_rejects_an_over_long_derived_url(client, offline_embedder):
    """A URL derives the display name when no explicit name is sent (#265) —
    and the URL itself is unbounded (the shape check bounds its form, not its
    length), so the same 300-char cap applies post-derivation. Semantics
    pinned: a 400, fail-closed — NOT a truncate, because the content hash
    feeds on the name and silent truncation would rewrite the dedupe identity.
    Exactly at the cap is accepted: a cap, not a ban."""
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/" + "p" * 300},
    )
    assert res.status_code == 400
    assert "300" in res.json()["detail"]
    boundary = "https://example.test/" + "q" * 279
    assert len(boundary) == 300
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": boundary},
    )
    assert res.status_code == 202
    assert res.json()["name"] == boundary


def test_upload_rejects_a_raw_filename_over_the_cap_even_with_a_short_name(client, monkeypatch):
    """The masking case (#287): an explicit short `name` passes BOTH the
    explicit-name check and the post-derivation display-name cap, but the
    multipart filename still feeds the content hash verbatim (agno's
    ``_build_content_hash`` appends ``file_data.filename``) — unbounded, the
    dedupe identity stays keyed on client input far past any sane length.
    The raw filename gets the same 400. Ordering pinned by poisoning the
    construction seam: a 503 here would mean the cap fired after the
    fresh-Knowledge construction instead of before it."""
    def poison(component_id, db, api_key=None, *, db_url=None, name=None):
        raise AssertionError("the cap must refuse before any corpus construction")

    monkeypatch.setattr(knowledge_store, "build_knowledge_for", poison)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "name": "Notes"},
        files={"file": ("long" * 200 + ".txt", b"data", "text/plain")},
    )
    assert res.status_code == 400
    assert "300" in res.json()["detail"]


def test_upload_rejects_a_raw_url_over_the_cap_even_with_a_short_name(client, monkeypatch):
    """The masking case for URLs (#287): the URL itself (not just its derived
    display name) feeds the content hash, so the same 400 bounds it even when
    a short explicit `name` masks it. A 400, not a truncate — ``content.url``
    is the page the hardened reader fetches, so truncation would corrupt the
    fetch itself. Ordering pinned as above: the refusal precedes the corpus
    construction."""
    def poison(component_id, db, api_key=None, *, db_url=None, name=None):
        raise AssertionError("the cap must refuse before any corpus construction")

    monkeypatch.setattr(knowledge_store, "build_knowledge_for", poison)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "name": "Handbook", "url": "https://example.test/" + "p" * 300},
    )
    assert res.status_code == 400
    assert "300" in res.json()["detail"]


def test_upload_accepts_a_filename_at_the_cap_with_a_short_name(client, offline_embedder):
    """The boundary stays a cap, not a ban, on the masked path too: an explicit
    short name with an exactly-300-char filename uploads fine — the display
    name is the explicit one, and the at-cap filename still keys the identity."""
    boundary = "f" * 296 + ".txt"
    assert len(boundary) == 300
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "name": "Notes"},
        files={"file": (boundary, b"data", "text/plain")},
    )
    assert res.status_code == 202
    assert res.json()["name"] == "Notes"


# -- dedupe identity semantics (#287) -----------------------------------------
#
# The content id IS the content hash's id (pinned before the background
# task), so the wire ids pin the identity recipe end to end. The
# processing seam is stubbed inert: these tests pin the ID COMPUTATION,
# not storage (a second upload's row collision is agno's concern, and the
# fake embedder would make real processing a no-op anyway).
#
# Chosen semantics, unchanged by the raw-input caps: the filename still
# feeds the hash AND the bytes feed it too (#307). Same explicit name +
# same filename + same bytes → one identity; same name + different
# (≤300-char) filenames → distinct identities; same name + same filename +
# DIFFERENT bytes → distinct identities (a changed re-upload never
# silently dedupes) — so a future recipe change must be explicit, not a
# drift.


def test_dedupe_identity_same_name_and_filename_shares_one_id(client, offline_embedder, monkeypatch):
    """Bounded inputs dedupe as before (#287): two uploads with the same
    explicit name, the same filename, and the same bytes land on the SAME
    content id — the cap added no identity drift for at-cap inputs."""
    async def inert_process_content(knowledge, content, chunker=None, chunk_size=None, chunk_overlap=None):
        pass

    monkeypatch.setattr(knowledge_api, "process_content", inert_process_content)
    ids = []
    for _ in range(2):
        res = client.post(
            "/platform/knowledge/route-agent/content",
            headers=admin_headers(),
            data={"embedding_key": "k", "name": "Handbook"},
            files={"file": ("notes.txt", b"same bytes", "text/plain")},
        )
        assert res.status_code == 202
        ids.append(res.json()["id"])
    assert ids[0] == ids[1], "same name + same filename must hash to one identity"


def test_dedupe_identity_same_name_different_filename_stays_distinct(client, offline_embedder, monkeypatch):
    """The filename still feeds the hash (#287, pinned): with the explicit name
    held equal and the payload byte-identical, two different (≤300-char)
    filenames produce DISTINCT content ids — a future content-only identity
    (dropping names/filenames from the hash) must change this test on purpose."""
    async def inert_process_content(knowledge, content, chunker=None, chunk_size=None, chunk_overlap=None):
        pass

    monkeypatch.setattr(knowledge_api, "process_content", inert_process_content)
    ids = []
    for filename in ("notes-a.txt", "notes-b.txt"):
        res = client.post(
            "/platform/knowledge/route-agent/content",
            headers=admin_headers(),
            data={"embedding_key": "k", "name": "Handbook"},
            files={"file": (filename, b"same bytes", "text/plain")},
        )
        assert res.status_code == 202
        ids.append(res.json()["id"])
    assert ids[0] != ids[1], "the filename must still key the identity at bounded lengths"


def test_dedupe_identity_same_name_and_filename_different_bytes_stays_distinct(
    client, offline_embedder, monkeypatch
):
    """The #307 fix pinned at the wire: the same explicit name and the same
    filename with DIFFERENT bytes land on DISTINCT content ids — the second
    upload must never silently dedupe against the first (the agent would keep
    answering from the old text while the author believes the doc was
    updated). The processing seam is stubbed inert like its sibling tests:
    this pins the ID COMPUTATION, not storage."""
    async def inert_process_content(knowledge, content, chunker=None, chunk_size=None, chunk_overlap=None):
        pass

    monkeypatch.setattr(knowledge_api, "process_content", inert_process_content)
    ids = []
    for payload in (b"handbook v1", b"handbook v2 - revised"):
        res = client.post(
            "/platform/knowledge/route-agent/content",
            headers=admin_headers(),
            data={"embedding_key": "k", "name": "Handbook"},
            files={"file": ("notes.txt", payload, "text/plain")},
        )
        assert res.status_code == 202
        ids.append(res.json()["id"])
    assert ids[0] != ids[1], "same name + same filename + different bytes → distinct ids (#307)"


def test_upload_rejects_invalid_chunk_params(client):
    """Chunk params are validated at the route (agno would only fail the whole ingest
    later — a FAILED row instead of a clean 400)."""
    res = _post_text(client, chunk_size=0)
    assert res.status_code == 400
    res = _post_text(client, chunk_size=100, chunk_overlap=100)
    assert res.status_code == 400
    res = _post_text(client, chunk_overlap=-1)
    assert res.status_code == 400


def test_upload_rejects_chunk_params_on_a_url_upload(client):
    """A URL upload carrying chunk params is a 400 naming the reason (#269) —
    the URL reader owns its chunking, so the values could never apply
    and a 202 would read as if they did."""
    for params in ({"chunk_size": 500}, {"chunk_overlap": 5}, {"chunk_size": 500, "chunk_overlap": 0}):
        res = client.post(
            "/platform/knowledge/route-agent/content",
            headers=admin_headers(),
            data={"embedding_key": "k", "url": "https://example.test/doc", **params},
        )
        assert res.status_code == 400, params
        detail = res.json()["detail"]
        assert "file and text uploads only" in detail, params
        assert "page reader" in detail, params


# -- combo refusal ordering (#289) ---------------------------------------------
#
# The #269 refusal hoisted above the fresh-Knowledge construction — the
# verdict is derivable from the source flags alone (the file/text branches
# always build a FileData) — while every cap above it keeps answering
# first. The construction seam is poisoned throughout: an AssertionError
# there means a check fired after the construction instead of before it.


def test_url_chunk_params_answer_after_the_display_name_cap(client, monkeypatch):
    """Precedence pin: a URL upload carrying chunk params AND an overlong
    derived display name answers the NAME-cap 400, not the combo one — the
    cap sits above the hoisted refusal, so the name problem is named first
    (the issue's precedence caveat)."""
    def poison(component_id, db, api_key=None, *, db_url=None, name=None):
        raise AssertionError("the cap must refuse before any corpus construction")

    monkeypatch.setattr(knowledge_store, "build_knowledge_for", poison)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/" + "p" * 300, "chunk_size": "500"},
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "display name exceeds the 300-character cap." in detail
    assert "file and text uploads only" not in detail


def test_url_chunk_params_answer_after_the_raw_url_cap(client, monkeypatch):
    """The stacked-caps ordering: with the derived display name masked by a
    short explicit `name`, the raw-URL cap (#287) still answers before the
    combo refusal — the caps and the hoisted check keep their relative
    order, so an overlong URL is named over the chunk-params mistake."""
    def poison(component_id, db, api_key=None, *, db_url=None, name=None):
        raise AssertionError("the cap must refuse before any corpus construction")

    monkeypatch.setattr(knowledge_store, "build_knowledge_for", poison)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={
            "embedding_key": "k",
            "name": "Handbook",
            "url": "https://example.test/" + "p" * 300,
            "chunk_size": "500",
        },
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "url exceeds the 300-character cap." in detail
    assert "file and text uploads only" not in detail


def test_url_chunk_params_refused_before_knowledge_construction(client, monkeypatch):
    """The hoist itself (#289): with a valid name and URL, the combo refusal
    answers BEFORE the fresh-Knowledge construction — a doomed URL+chunk
    request pays no contents-db/vector-store round trips. The construction
    seam is poisoned: an error here would mean the construction ran before
    the 400."""
    def poison(component_id, db, api_key=None, *, db_url=None, name=None):
        raise AssertionError("the combo refusal must precede any corpus construction")

    monkeypatch.setattr(knowledge_store, "build_knowledge_for", poison)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/doc", "chunk_size": "500"},
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "file and text uploads only" in detail
    assert "page reader" in detail


# -- request-shape beats the stripped-install 503 (#306) -----------------------
#
# Decision recorded for the whole family: the raw-input caps (#287) and the
# #289-hoisted combo refusal run before the `url_ingest_reader()`
# construction, on healthy AND stripped installs alike — an invalid request
# gets its request-shape 400 first, whatever the install shape; the reader's
# 503 fires only once the request itself is valid (that direction is pinned
# by test_url_ingest_without_the_website_reader_is_a_clean_503 above). The
# corpus-construction seam is poisoned throughout: an AssertionError there
# means a 400 fired after construction instead of before it.


def test_over_long_url_answers_its_cap_400_on_a_stripped_install(client, monkeypatch):
    """The family pin for the raw-url cap: on a stripped install (no agno
    website reader), an over-long URL answers the #287 cap 400 — NOT the
    reader's 503 the same request got before the precedence flip. The
    request-shape error wins over the install-shape one."""
    def poison(component_id, db, api_key=None, *, db_url=None, name=None):
        raise AssertionError("the cap must refuse before any corpus construction")

    monkeypatch.setattr(knowledge_store, "WebsiteReader", None)
    monkeypatch.setattr(knowledge_store, "build_knowledge_for", poison)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "name": "Handbook", "url": "https://example.test/" + "p" * 300},
    )
    assert res.status_code == 400
    assert "url exceeds the 300-character cap." in res.json()["detail"]


def test_url_chunk_params_answer_their_combo_400_on_a_stripped_install(client, monkeypatch):
    """The family pin for the #289-hoisted combo refusal (the #289-comment
    case): on a stripped install, a URL + chunk-params request answers the
    combo 400 — NOT the reader's 503. Same precedence, second family
    member."""
    def poison(component_id, db, api_key=None, *, db_url=None, name=None):
        raise AssertionError("the combo refusal must precede any corpus construction")

    monkeypatch.setattr(knowledge_store, "WebsiteReader", None)
    monkeypatch.setattr(knowledge_store, "build_knowledge_for", poison)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/doc", "chunk_size": "500"},
    )
    assert res.status_code == 400
    detail = res.json()["detail"]
    assert "file and text uploads only" in detail
    assert "page reader" in detail


def test_over_long_derived_display_name_answers_the_cap_400_on_a_stripped_install(client, monkeypatch):
    """The family pin for the #265 display-name cap: on a stripped install,
    a URL whose derived display name (the URL itself, no explicit name)
    exceeds the cap answers the #265 400 — NOT the reader's 503. Before the
    precedence flip this request answered 503 on a stripped install and 400
    on a healthy one; the cap is a family member and runs before the
    reader, decided once."""
    def poison(component_id, db, api_key=None, *, db_url=None, name=None):
        raise AssertionError("the cap must refuse before any corpus construction")

    monkeypatch.setattr(knowledge_store, "WebsiteReader", None)
    monkeypatch.setattr(knowledge_store, "build_knowledge_for", poison)
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/" + "p" * 300},
    )
    assert res.status_code == 400
    assert "display name exceeds the 300-character cap." in res.json()["detail"]


def test_chunk_params_still_apply_to_file_and_text_uploads(client, offline_embedder):
    """The URL rejection does not touch the file/text contract: both sources
    carrying chunk params still answer 202 (the params ride the ingest)."""
    res = _post_text(client, component_id="chunk-text-ok", text="The rye harvest ripens.", chunk_size=20, chunk_overlap=0)
    assert res.status_code == 202
    res = client.post(
        "/platform/knowledge/chunk-file-ok/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "chunk_size": "20", "chunk_overlap": "0"},
        files={"file": ("notes.txt", b"harvest notes", "text/plain")},
    )
    assert res.status_code == 202


def test_upload_on_malformed_embedder_env_is_a_clean_use_time_error(client, monkeypatch):
    """Malformed KNOWLEDGE_EMBEDDER fails AT USE TIME on the affected route — a clean
    503 with an operator-readable message (never a boot crash, never a 500 stack)."""
    monkeypatch.setenv("KNOWLEDGE_EMBEDDER", "garbage-without-colon")
    res = _post_text(client)
    assert res.status_code == 503
    assert "KNOWLEDGE_EMBEDDER" in res.json()["detail"]
    # The key-free paths fail the same way (the vector column's dimensions come
    # from the parsed embedder — there is no key-free bypass of a broken env).
    assert client.get("/platform/knowledge/route-agent", headers=admin_headers()).status_code == 503


def test_persistent_construction_failure_is_a_clean_503_on_every_route(client, monkeypatch):
    """A construction failure that is NOT an OperationalError (a reachable store whose
    first-use table creation failed persistently — a missing pgvector extension,
    permission denied; the cold-start duplicate-table race is absorbed upstream by
    the build layer's one retry) answers a clean 503 on EVERY management route,
    never a raw 500 — the dispatcher-aligned degrade posture (#243)."""
    def failing_construction(component_id, db, api_key=None, *, db_url=None, name=None):
        """The sibling DBAPI failure (the shape the dispatcher also degrades on)."""
        raise RuntimeError("simulated persistent CREATE TABLE failure")

    monkeypatch.setattr(knowledge_store, "build_knowledge_for", failing_construction)
    listed = client.get("/platform/knowledge/route-agent", headers=admin_headers())
    assert listed.status_code == 503
    assert listed.json()["detail"] == "knowledge storage failed to initialize"
    upload = _post_text(client, text="The rye harvest ripens.")
    assert upload.status_code == 503
    assert upload.json()["detail"] == "knowledge storage failed to initialize"
    deleted = client.delete(
        "/platform/knowledge/route-agent/content/whatever", headers=admin_headers()
    )
    assert deleted.status_code == 503
    assert deleted.json()["detail"] == "knowledge storage failed to initialize"


def test_insufficient_privilege_construction_is_an_actionable_503(client, monkeypatch):
    """The privilege subcase of the construction failure (#257) gets its own
    actionable detail on every management route — naming the remedy (the
    role lacks the privileges to install the extension / create the table)
    instead of the generic 'failed to initialize'. The exception travels
    SQLAlchemy-wrapped (agno's PgVector.create runs the CREATE through a
    session), so the fake raises exactly that shape; the detail is
    client-safe: no DSN, no role name, no exception text."""
    import psycopg
    from sqlalchemy.exc import ProgrammingError

    def privilege_failure(component_id, db, api_key=None, *, db_url=None, name=None):
        raise ProgrammingError(
            "CREATE EXTENSION IF NOT EXISTS vector;",
            {},
            psycopg.errors.InsufficientPrivilege(
                "permission denied to create extension vector"
            ),
        )

    monkeypatch.setattr(knowledge_store, "build_knowledge_for", privilege_failure)
    listed = client.get("/platform/knowledge/route-agent", headers=admin_headers())
    assert listed.status_code == 503
    assert listed.json()["detail"] == (
        "knowledge storage is unavailable: the database role lacks the "
        "privileges to install the pgvector extension or create its table"
    )
    upload = _post_text(client, text="The rye harvest ripens.")
    assert upload.status_code == 503
    assert upload.json()["detail"] == (
        "knowledge storage is unavailable: the database role lacks the "
        "privileges to install the pgvector extension or create its table"
    )
    deleted = client.delete(
        "/platform/knowledge/route-agent/content/whatever", headers=admin_headers()
    )
    assert deleted.status_code == 503
    assert deleted.json()["detail"] == (
        "knowledge storage is unavailable: the database role lacks the "
        "privileges to install the pgvector extension or create its table"
    )


# -- the full route lifecycle (upload → list → delete) ------------------------


def test_upload_list_delete_lifecycle(client, offline_embedder):
    """The real flow with the fake embedder: 202 processing → the background task
    completes the row → the corpus list shows it → delete → gone. B's corpus is
    untouched throughout (route-level isolation)."""
    # Upload into A.
    res = _post_text(client, component_id="lifecycle-a", text="The banana harvest ripens.", name="Notes")
    assert res.status_code == 202
    body = res.json()
    assert set(body.keys()) == {"id", "name", "status"}
    assert body["name"] == "Notes"
    assert body["status"] == ContentStatus.PROCESSING.value
    content_id = body["id"]

    # Upload into B (the same route machinery; different corpus).
    res_b = _post_text(client, component_id="lifecycle-b", text="The rocket engine launches.", name="Rockets")
    assert res_b.status_code == 202

    # The list is camelCase, corpus-scoped, and the row completed processing
    # (TestClient runs background tasks before the request returns).
    rows = client.get("/platform/knowledge/lifecycle-a", headers=admin_headers()).json()
    assert [r["name"] for r in rows] == ["Notes"]
    row = rows[0]
    assert set(row.keys()) == {"id", "name", "description", "status", "statusMessage", "size", "createdAt", "updatedAt"}
    assert row["id"] == content_id
    assert row["status"] == ContentStatus.COMPLETED.value
    # This service's own ingest never sets a description (the paste-text
    # flow maps name to what the user typed), so the wire carries null —
    # the serializer's absent→null normalization keeps the row shape
    # uniform for tackui's zod schema.
    assert row["description"] is None
    assert row["size"] == len("The banana harvest ripens.".encode("utf-8"))
    assert isinstance(row["createdAt"], int) and row["createdAt"] <= int(time.time()) + 5
    # The completion update may land in a later epoch second than the insert.
    assert isinstance(row["updatedAt"], int) and row["updatedAt"] >= row["createdAt"]
    # Failed/processing rows appear with their chip states — here: B's row is completed too,
    # and the lists do not leak into each other.
    rows_b = client.get("/platform/knowledge/lifecycle-b", headers=admin_headers()).json()
    assert [r["name"] for r in rows_b] == ["Rockets"]
    assert rows_b[0]["status"] == ContentStatus.COMPLETED.value

    # Delete A's row: gone from A; B's corpus untouched.
    res = client.delete(f"/platform/knowledge/lifecycle-a/content/{content_id}", headers=admin_headers())
    assert res.status_code == 200
    assert res.json() == {"ok": True}
    assert client.get("/platform/knowledge/lifecycle-a", headers=admin_headers()).json() == []
    assert [r["name"] for r in client.get("/platform/knowledge/lifecycle-b", headers=admin_headers()).json()] == [
        "Rockets"
    ]


def test_upload_without_a_name_derives_one(client, offline_embedder):
    """Name derivation mirrors the stock router for file/url; pasted text gets a stable
    display name (agno would otherwise name the row from the first 10 raw chars)."""
    res = _post_text(client, text="some pasted notes")
    assert res.status_code == 202
    assert res.json()["name"] == "Pasted text"
    res = client.post(
        "/platform/knowledge/route-agent/content",
        headers=admin_headers(),
        data={"embedding_key": "k", "url": "https://example.test/docs/handbook"},
    )
    assert res.status_code == 202
    assert res.json()["name"] == "https://example.test/docs/handbook"


def test_list_of_an_empty_corpus_is_an_empty_list(client):
    """An unknown/empty corpus is 200 + [] — NOT a 404: these routes do not verify the
    component exists in the components catalog (tackui owns that truth and gates
    authorship before proxying)."""
    res = client.get("/platform/knowledge/never-seen-component", headers=admin_headers())
    assert res.status_code == 200
    assert res.json() == []


def test_delete_is_idempotent(client, offline_embedder):
    """Unknown content id → still {ok: true} (the connector-registry delete posture:
    the delete IS the state; tackui's flow must not error on an already-gone row)."""
    res = client.delete(
        "/platform/knowledge/some-agent/content/never-existed", headers=admin_headers()
    )
    assert res.status_code == 200
    assert res.json() == {"ok": True}


def test_delete_of_another_corpus_content_id_is_404(client, offline_embedder):
    """A content id that exists but belongs to ANOTHER corpus is answered 404 — with
    corpus-unique ids this cannot arise from the list endpoint, so it is a confused
    client, and deleting it anyway would strip a foreign corpus's rows."""
    res = _post_text(client, component_id="owner-a", text="The banana harvest ripens.")
    foreign_id = res.json()["id"]
    res = client.delete(f"/platform/knowledge/owner-b/content/{foreign_id}", headers=admin_headers())
    assert res.status_code == 404
    # The foreign row survived.
    rows = client.get("/platform/knowledge/owner-a", headers=admin_headers()).json()
    assert [r["id"] for r in rows] == [foreign_id]


# -- corpus-level delete (the KB delete cascade's service-side step) -----------


def test_corpus_delete_removes_every_document(client, offline_embedder):
    """DELETE /platform/knowledge/{name} strips every content row of THAT
    corpus — the KB cascade's step, called only after tackui has detached
    every referencing agent — and leaves a sibling corpus untouched (the
    instance's linked_to filter is the scope, the same as the list route)."""
    assert _post_text(client, component_id="cascade-a", text="The banana harvest ripens.", name="Notes").status_code == 202
    assert _post_text(client, component_id="cascade-a", text="The oat harvest ripens.", name="Oats").status_code == 202
    assert _post_text(client, component_id="cascade-b", text="The rocket engine launches.", name="Rockets").status_code == 202

    res = client.delete("/platform/knowledge/cascade-a", headers=admin_headers())
    assert res.status_code == 200
    assert res.json() == {"ok": True}
    assert client.get("/platform/knowledge/cascade-a", headers=admin_headers()).json() == []
    assert [r["name"] for r in client.get("/platform/knowledge/cascade-b", headers=admin_headers()).json()] == [
        "Rockets"
    ]


def test_corpus_delete_is_idempotent(client):
    """An unknown/empty corpus is still {ok: true} — the delete IS the state,
    same posture as the per-row delete (the cascade's retries converge: the
    corpus delete re-runs after a failed attempt without re-finding rows)."""
    res = client.delete("/platform/knowledge/never-seen-corpus", headers=admin_headers())
    assert res.status_code == 200
    assert res.json() == {"ok": True}


def test_corpus_delete_failure_keeps_rows(client, offline_embedder, monkeypatch):
    """A failed removal (the vector delete or a page cascade) is a 503 with
    the rows KEPT — agno's remove_all_content keeps every failed row as the
    retry's work list; answering ok would strand orphaned vectors."""
    assert _post_text(client, component_id="keepme", text="The banana harvest ripens.").status_code == 202
    monkeypatch.setattr(
        knowledge_store.CorpusKnowledge,
        "remove_content_by_id",
        lambda self, content_id, user_id=None, _seen=None: False,
    )
    res = client.delete("/platform/knowledge/keepme", headers=admin_headers())
    assert res.status_code == 503
    rows = client.get("/platform/knowledge/keepme", headers=admin_headers()).json()
    assert len(rows) == 1


def test_failed_row_carries_the_status_message(client, offline_embedder, monkeypatch):
    """A failed ingest's reason reaches the wire. agno stores the classified
    reason on the contents row (``status_message`` — the live-demo case: an
    expired key surfaced as 'authentication (HTTP 401) ... Check the
    embedder's API key and permissions'); the list entry serializes it so the
    author's UI can say WHY a row failed instead of a bare failed chip.
    The seam is swapped for an embedder that constructs but raises agno's
    ``EmbeddingError`` at embed time (status 401 → reason ``authentication``)
    — the exact class the real provider embedder raises, so this pins the
    classified path, not the generic upsert-failure fallback."""
    monkeypatch.setattr(
        knowledge_store, "_provider_embedder", lambda p, m, k: RejectingEmbedder()
    )
    res = _post_text(client, component_id="failmsg", text="The oat harvest ripens.")
    assert res.status_code == 202
    rows = client.get("/platform/knowledge/failmsg", headers=admin_headers()).json()
    assert len(rows) == 1
    assert rows[0]["status"] == "failed"
    message = rows[0]["statusMessage"]
    assert message, "the classified reason must reach the wire"
    # The classified composition (reason + recovery hint), not a generic
    # "Could not upsert embedding" fallback — agno derives both from the
    # EmbeddingError's status code.
    assert message == "The embedding provider rejected the API key. Check it in API keys & tokens, then upload again."
    assert "Provider said:" not in message


def test_completed_row_has_a_null_status_message(client, offline_embedder):
    """The failure-reason field is null on a healthy row — the UI's failed
    branch keys on status, but the wire shape stays uniform."""
    res = _post_text(client, component_id="okmsg", text="The barley harvest ripens.")
    assert res.status_code == 202
    rows = client.get("/platform/knowledge/okmsg", headers=admin_headers()).json()
    assert len(rows) == 1
    assert rows[0]["status"] == "completed"
    assert rows[0]["statusMessage"] is None


# -- the row serializer: description reaches the wire (#253) --------------------
#
# _content_entry is the row shape tackui's zod schema mirrors — a pure
# function over agno's Content, so the mapping is pinned directly: the
# description rides the wire (a row written with one through agno's other
# flows renders as the doc row's second line) and absent/empty serialize
# as null (the same posture as statusMessage), never an omitted key.


def test_content_entry_serializes_a_stored_description():
    """A Content with a description emits it under the camelCase key — the
    wire extension the UI's muted second line consumes."""
    entry = _content_entry(
        Content(id="c1", name="Handbook.pdf", description="The team handbook")
    )
    assert entry["description"] == "The team handbook"
    # The full row contract, pinned key-by-key (tackui's schema mirrors it).
    assert set(entry.keys()) == {
        "id",
        "name",
        "description",
        "status",
        "statusMessage",
        "size",
        "createdAt",
        "updatedAt",
    }


def test_content_entry_normalizes_a_blank_description_to_null():
    """Absent (this service's ingest never sets one) and empty-string
    descriptions both serialize as null — never an omitted key, never an
    empty line in the UI."""
    assert _content_entry(Content(id="c1", name="a"))["description"] is None
    assert _content_entry(Content(id="c1", name="a", description=""))["description"] is None
    # Whitespace-only and padded values normalize too — the UI's truncate
    # would render trailing whitespace as an invisible difference, and a
    # padded value reads as its stripped text.
    assert _content_entry(Content(id="c1", name="a", description="   "))["description"] is None
    assert (
        _content_entry(Content(id="c1", name="a", description="  Handbook  "))["description"]
        == "Handbook"
    )


# -- chunk params reach the actual chunking (#239) ------------------------------
#
# The upload route accepts optional chunk_size/chunk_overlap and validates
# them, but validation alone cannot see a WIRING regression: if the params
# were dropped between the route and agno's ``process_content``, every upload
# would silently chunk at agno's default (FixedSizeChunking(chunk_size=5000))
# while all the 400-pinning tests stayed green. These tests upload a long,
# deterministic text through the REAL route → background task → processing
# flow and read the STORED chunks back (the contents row is one-per-upload —
# the chunks live only in the shared vector table), so the observable is the
# actual chunk boundaries, not echoed params or a stubbed strategy.
#
# The chunking semantics these assertions rely on (verified against agno
# 3.1.12's FixedSizeChunker, the route's DEFAULT_CHUNKER): it is
# CHARACTER-based; each chunk's end walks BACK to the nearest whitespace
# before the requested size (a word-boundary snap — it never splits a word),
# and the next chunk starts ``overlap`` characters before the previous end.
# The pinned text is 100 fixed-width ``wNNN`` tokens joined by single spaces
# (499 chars): every boundary lands on a space, so at chunk_size=20 the
# chunks are 19 or 20 chars — 25 of them, tiling the text contiguously at
# overlap=0 — and at chunk_size=60 there are 9. A dropped param yields ONE
# 499-char chunk instead, so every assertion below fails loudly.
CHUNK_PARAMS_TEXT = " ".join(f"w{i:03d}" for i in range(100))  # 499 chars


def _stored_chunks(client, offline_embedder, agno_db, postgres_dsn, component_id, **form):
    """Upload the pinned text through the real route, then read the corpus's stored chunks.

    The search-side corpus (``build_fake_knowledge`` — the same
    ``<component_id>``-verbatim name the route addresses the corpus by, so the
    same shared table and stamp) reads back what the route's own instance
    wrote. Vector search ranks by similarity, not position, so the
    hits are re-ordered by the chunker's own chunk number.

    Args:
        client: The TestClient fixture.
        offline_embedder: The provider-seam fixture (the route embeds with the fake).
        agno_db: The contents-db fixture for the search-side corpus.
        postgres_dsn: The container DSN (the search-side corpus's vector store).
        component_id: The corpus's component id.
        **form: Extra form fields (chunk_size, chunk_overlap...).

    Returns:
        The stored chunks, ordered by chunk number.
    """
    res = _post_text(client, component_id=component_id, text=CHUNK_PARAMS_TEXT, **form)
    assert res.status_code == 202
    rows = client.get(f"/platform/knowledge/{component_id}", headers=admin_headers()).json()
    assert rows and rows[0]["status"] == ContentStatus.COMPLETED.value, rows
    corpus = build_fake_knowledge(component_id, agno_db, postgres_dsn)
    hits = corpus.search("w000 w001 w002", max_results=100)
    return sorted(hits, key=lambda doc: doc.meta_data.get("chunk", 0))


def test_chunk_params_take_effect_on_the_stored_chunks(client, offline_embedder, agno_db, postgres_dsn):
    """chunk_size/chunk_overlap actually shape the stored chunks (#239).

    Pinned here, per requested shape: the exact chunk counts (25 at size 20,
    9 at size 60 — and the count DIFFERENTIAL between the two uploads of the
    same text kills a silently-ignored-params regression on its own), every
    chunk within its requested size cap, the chunk numbers arriving intact
    in generation order, contiguous tiling of the source at overlap=0 (the
    19-char head chunk reflects the word-boundary snap: the 20th char would
    split ``w004``, so the end walks back to the space at index 19), and at
    overlap=5 consecutive chunks sharing exactly the 5-char seam.

    The fake embedder is irrelevant to the boundaries — chunking happens in
    the reader before any embedding — which is precisely why the observation
    is a wiring check: nothing here can be satisfied by a stubbed strategy.
    """
    small = _stored_chunks(
        client, offline_embedder, agno_db, postgres_dsn, "chunksize-20", chunk_size=20, chunk_overlap=0
    )
    large = _stored_chunks(
        client, offline_embedder, agno_db, postgres_dsn, "chunksize-60", chunk_size=60, chunk_overlap=0
    )
    overlapped = _stored_chunks(
        client, offline_embedder, agno_db, postgres_dsn, "chunksize-20-5", chunk_size=20, chunk_overlap=5
    )

    # Same text, different requested sizes → different chunk counts, each the
    # exact boundary math (19/20-char tiles at size 20; 9 chunks at size 60).
    assert [len(chunk.content) for chunk in small] == [19] + [20] * 24
    assert len(large) == 9
    assert len(small) != len(large)

    # Every stored chunk respects its requested size cap (a dropped param
    # produces ONE 499-char chunk — over both caps).
    assert all(len(chunk.content) <= 20 for chunk in small)
    assert all(len(chunk.content) <= 60 for chunk in large)
    assert all(len(chunk.content) <= 20 for chunk in overlapped)

    # The chunk numbers survive into the vector rows, 1..N in generation order.
    assert [chunk.meta_data.get("chunk") for chunk in small] == list(range(1, 26))

    # At overlap=0 the chunks TILE the source text: contiguous, no gaps, no
    # overlaps — the observed boundaries are exactly the requested geometry.
    assert "".join(chunk.content for chunk in small) == CHUNK_PARAMS_TEXT

    # At overlap=5 consecutive chunks share exactly the 5-char seam (the next
    # chunk starts ``overlap`` chars before the previous one's end).
    for prev, nxt in zip(overlapped, overlapped[1:]):
        assert prev.content[-5:] == nxt.content[:5]


# -- corpus copy (the install-time KB row-copy, no re-embedding) ----------------
#
# POST /platform/knowledge/copy moves a corpus's contents rows and vector
# chunks into a fresh target. The observable is the STORE: rows are read back
# raw (psycopg) and paired source↔target, so the "verbatim modulo linked_to"
# contract is pinned against the real copied bytes — embeddings, chunk text,
# usage, timestamps — not against a route echo. The copied corpus is also
# exercised as a corpus: listed, searched (the fake embedder both stored and
# queries the vectors, so retrieval is exact), and per-row-deleted — the
# copied contents-row identity (the content_id join) is exactly what those
# paths resolve through.

COPY_SOURCE = "copy-source"
COPY_TARGET = "copy-target"

# Real-word vocabulary (the fake embedder's buckets key on words): the long
# doc chunks into many vectors at chunk_size=20, so the copy moves a
# multi-chunk document and the per-document identity join is load-bearing.
BANANA_TEXT = "The banana harvest ripens in the orchard. The plantation fruit ferments slowly. " * 12
ROCKET_TEXT = "The rocket engine launches at dawn."
# A third vocabulary for the second source in the concurrent-copy tests (the
# fake embedder's buckets key on words — the two sources must stay distinct).
NEBULA_TEXT = "The nebula glows across the void."

CONTENTS_COLUMNS = (
    "id", "name", "description", "metadata", "type", "size", "linked_to",
    "access_count", "status", "status_message", "created_at", "updated_at",
    "external_id", "user_id",
)
VECTOR_COLUMNS = (
    "id", "name", "meta_data", "filters", "content", "embedding", "usage",
    "content_hash", "content_id", "user_id", "created_at", "updated_at",
)


def _copy_corpus(client, source=COPY_SOURCE, target=COPY_TARGET):
    """POST the copy with standard admin auth."""
    return client.post(
        "/platform/knowledge/copy",
        headers=admin_headers(),
        json={"source": source, "target": target},
    )


def _raw_contents_rows(postgres_dsn, corpus):
    """The corpus's raw contents rows (agno's ``ai.agno_knowledge``), by display name."""
    import psycopg

    with psycopg.connect(postgres_dsn) as conn:
        rows = conn.execute(
            "SELECT id, name, description, metadata, type, size, linked_to, access_count, "
            "status, status_message, created_at, updated_at, external_id, user_id "
            "FROM ai.agno_knowledge WHERE linked_to = %s ORDER BY name",
            (corpus,),
        ).fetchall()
    return [dict(zip(CONTENTS_COLUMNS, row)) for row in rows]


def _raw_vector_rows(postgres_dsn, corpus):
    """The corpus's raw vector rows, embedding read back as text (comparable verbatim)."""
    import psycopg

    with psycopg.connect(postgres_dsn) as conn:
        rows = conn.execute(
            "SELECT id, name, meta_data, filters, content, embedding::text AS embedding, usage, "
            "content_hash, content_id, user_id, created_at, updated_at "
            "FROM public.builder_knowledge WHERE meta_data @> jsonb_build_object('linked_to', %s::text) "
            "ORDER BY content",
            (corpus,),
        ).fetchall()
    return [dict(zip(VECTOR_COLUMNS, row)) for row in rows]


def _seed_source_corpus(client):
    """One chunked document + one single-chunk document in the source corpus."""
    assert (
        _post_text(
            client, component_id=COPY_SOURCE, text=BANANA_TEXT, name="Bananas", chunk_size=20, chunk_overlap=0
        ).status_code
        == 202
    )
    assert _post_text(client, component_id=COPY_SOURCE, text=ROCKET_TEXT, name="Rockets").status_code == 202


def test_copy_round_trip_rows_match_modulo_linked_to(client, offline_embedder, postgres_dsn):
    """The copy's whole contract against the store: every contents row and
    vector chunk of the source has a target twin identical modulo the
    ``linked_to``/``corpus`` stamps and the derived identity columns (id,
    content_hash, content_id — the join keys, which a verbatim copy could
    never keep: both tables are shared and the source's rows must survive)."""
    _seed_source_corpus(client)
    source_contents = _raw_contents_rows(postgres_dsn, COPY_SOURCE)
    source_vectors = _raw_vector_rows(postgres_dsn, COPY_SOURCE)
    assert len(source_contents) == 2
    assert len(source_vectors) > 2, "the chunked document must contribute several vectors"

    res = _copy_corpus(client)
    assert res.status_code == 200
    # The clean-source pin (#420): a source whose rows are all service-shaped
    # carries no orphans, so the reported drop is 0 — the common case the
    # pathological-source test below contrasts against.
    assert res.json() == {"target": COPY_TARGET, "copied": len(source_vectors), "dropped": 0}

    target_contents = _raw_contents_rows(postgres_dsn, COPY_TARGET)
    target_vectors = _raw_vector_rows(postgres_dsn, COPY_TARGET)
    assert len(target_contents) == len(source_contents)
    assert len(target_vectors) == len(source_vectors)

    target_by_name = {row["name"]: row for row in target_contents}
    for src in source_contents:
        twin = target_by_name[src["name"]]
        for col in (
            "description", "type", "size", "access_count", "status",
            "status_message", "created_at", "updated_at", "external_id", "user_id",
        ):
            assert twin[col] == src[col], col
        assert twin["linked_to"] == COPY_TARGET
        # Metadata verbatim except the corpus stamp — the target's own
        # ownership encoding (its delete route reads it to refuse foreign ids).
        assert twin["metadata"] == {**src["metadata"], "corpus": COPY_TARGET}
        assert twin["id"] != src["id"]

    # Vector twins pair by (chunk text, chunk number) — the copy preserves
    # both verbatim, so the sorted sequences align 1:1 (chunk texts repeat
    # across this document's identical repetitions, so content alone is not
    # a key). Everything verbatim except linked_to and the derived identity
    # (id, content_hash, content_id — the join keys that make the target's
    # own deletes work).
    contents_id_by_name = {row["name"]: row["id"] for row in target_contents}
    source_contents_by_id = {row["id"]: row for row in source_contents}
    target_vectors.sort(key=lambda r: (r["content"], r["meta_data"].get("chunk", 0)))
    source_vectors.sort(key=lambda r: (r["content"], r["meta_data"].get("chunk", 0)))
    for src, twin in zip(source_vectors, target_vectors):
        assert twin["content"] == src["content"]
        for col in ("name", "embedding", "usage", "filters", "user_id", "created_at", "updated_at"):
            assert twin[col] == src[col], col
        # Chunk metadata verbatim except linked_to (the issue's row-copy contract).
        assert twin["meta_data"] == {**src["meta_data"], "linked_to": COPY_TARGET}
        assert twin["id"] != src["id"]
        assert twin["content_hash"] != src["content_hash"]
        # The copied chunk joins ITS corpus's contents row — the source's
        # content_id would make the target's deletes strip the source's vectors.
        source_doc_name = source_contents_by_id[src["content_id"]]["name"]
        assert twin["content_id"] == contents_id_by_name[source_doc_name]

    # The source is untouched.
    assert len(_raw_contents_rows(postgres_dsn, COPY_SOURCE)) == len(source_contents)
    assert len(_raw_vector_rows(postgres_dsn, COPY_SOURCE)) == len(source_vectors)


def test_copied_corpus_is_functional_list_search_and_delete(client, offline_embedder, agno_db, postgres_dsn):
    """The copy is a corpus the installer owns: it lists (the UI's rows),
    retrieves (search hits the copied vectors), and its documents delete
    through the target's own routes — while the source never bleeds."""
    _seed_source_corpus(client)
    assert _copy_corpus(client).status_code == 200

    rows = client.get(f"/platform/knowledge/{COPY_TARGET}", headers=admin_headers()).json()
    by_name = {r["name"]: r for r in rows}
    assert set(by_name) == {"Bananas", "Rockets"}
    assert all(r["status"] == ContentStatus.COMPLETED.value for r in rows)

    # Retrieval: the fake embedder both stored and queries these vectors.
    corpus = build_fake_knowledge(COPY_TARGET, agno_db, postgres_dsn)
    hits = corpus.search("banana harvest orchard", max_results=5)
    assert hits and "banana" in hits[0].content

    # Deleting one copied document strips ITS copied vectors only — a stale
    # content_id would have stripped the source's instead.
    source_vector_count = len(_raw_vector_rows(postgres_dsn, COPY_SOURCE))
    assert client.delete(
        f"/platform/knowledge/{COPY_TARGET}/content/{by_name['Bananas']['id']}", headers=admin_headers()
    ).status_code == 200
    remaining = client.get(f"/platform/knowledge/{COPY_TARGET}", headers=admin_headers()).json()
    assert [r["name"] for r in remaining] == ["Rockets"]
    target_vectors = _raw_vector_rows(postgres_dsn, COPY_TARGET)
    assert target_vectors and all("rocket" in row["content"] for row in target_vectors)
    assert len(_raw_vector_rows(postgres_dsn, COPY_SOURCE)) == source_vector_count


def test_copy_of_a_missing_source_is_404(client):
    """A source with no rows anywhere is 404 — a corpus exists only as its
    rows, so "missing" and "empty" are one state (the nearest legal empty
    copy is the vectorless corpus below). Nothing is created on the refusal."""
    res = _copy_corpus(client, source="never-a-corpus")
    assert res.status_code == 404
    assert "not found" in res.json()["detail"]
    assert client.get(f"/platform/knowledge/{COPY_TARGET}", headers=admin_headers()).json() == []


def test_copy_onto_an_existing_target_is_409(client, offline_embedder):
    """The caller always picks a fresh ``kb-<id>`` name — a collision is a
    caller bug, answered 409, and the existing target is untouched."""
    assert _post_text(client, component_id=COPY_SOURCE, text=ROCKET_TEXT).status_code == 202
    assert _post_text(client, component_id=COPY_TARGET, text=BANANA_TEXT).status_code == 202
    res = _copy_corpus(client)
    assert res.status_code == 409
    assert "already exists" in res.json()["detail"]
    rows = client.get(f"/platform/knowledge/{COPY_TARGET}", headers=admin_headers()).json()
    assert [r["name"] for r in rows] == ["Pasted text"]


def test_copy_with_source_equal_to_target_is_422(client):
    """``source == target`` is refused before any store round-trip."""
    res = _copy_corpus(client, source=COPY_SOURCE, target=COPY_SOURCE)
    assert res.status_code == 422


def test_copy_requires_source_and_target(client):
    """Both names are required body fields — a missing one is FastAPI's
    sanitized 422 (location/message/type, never the submitted value)."""
    res = client.post("/platform/knowledge/copy", headers=admin_headers(), json={})
    assert res.status_code == 422


def test_copy_performs_no_embedding_calls(client, offline_embedder, postgres_dsn, monkeypatch):
    """The copy is a pure row-move: ZERO embedding calls. Counted at the fake
    embedder's own methods (the seam the suite's fakes ride — a construction
    never embeds, an upload does): an upload advances the counters, the copy
    must not."""
    assert _post_text(client, component_id=COPY_SOURCE, text=ROCKET_TEXT).status_code == 202

    calls = []

    def wrap(method):
        original = getattr(FakeEmbedder, method)

        def wrapper(self, text):
            calls.append(method)
            return original(self, text)

        return wrapper

    for method in (
        "get_embedding",
        "get_embedding_and_usage",
        "async_get_embedding",
        "async_get_embedding_and_usage",
    ):
        monkeypatch.setattr(FakeEmbedder, method, wrap(method))

    # Control: an upload embeds (the counters see the embedding path).
    assert _post_text(client, component_id=COPY_SOURCE, text=BANANA_TEXT, name="Bananas").status_code == 202
    assert calls, "the counter must see the upload's embeddings"
    calls.clear()

    res = _copy_corpus(client)
    assert res.status_code == 200
    assert res.json()["copied"] >= 1
    assert calls == []


def test_copy_failure_rolls_back_atomically(client, offline_embedder, postgres_dsn, monkeypatch):
    """A mid-copy failure leaves NO partial target: the contents rows the copy
    already wrote roll back together with the failed vector insert (ONE
    transaction — nothing reachable, and a retry starts clean). The injection
    seam is the store's own vector-copy helper, the second insert of the
    transaction."""
    _seed_source_corpus(client)
    source_vector_count = len(_raw_vector_rows(postgres_dsn, COPY_SOURCE))

    def boom(conn, source, target, mapping):
        raise RuntimeError("injected mid-copy failure")

    monkeypatch.setattr(knowledge_store, "_copy_vector_rows", boom)
    res = _copy_corpus(client)
    assert res.status_code == 503
    assert "nothing was written" in res.json()["detail"]

    # The target is absent everywhere: no contents rows, no vectors, empty list.
    assert _raw_contents_rows(postgres_dsn, COPY_TARGET) == []
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []
    assert client.get(f"/platform/knowledge/{COPY_TARGET}", headers=admin_headers()).json() == []
    # The source is intact.
    assert len(_raw_vector_rows(postgres_dsn, COPY_SOURCE)) == source_vector_count


def test_copy_unique_violation_surfaces_409(client, offline_embedder, postgres_dsn, monkeypatch):
    """A unique violation (23505) inside the transaction is the concurrent-
    creation race — the deterministic ids collided with a winner's committed
    rows the pre-lock fast-path check could not see — and answers 409 like
    that check does, with the transaction rolled back."""
    import psycopg

    _seed_source_corpus(client)

    def race(conn, source, target, mapping):
        raise psycopg.errors.UniqueViolation("injected 23505")

    monkeypatch.setattr(knowledge_store, "_copy_vector_rows", race)
    res = _copy_corpus(client)
    assert res.status_code == 409
    assert _raw_contents_rows(postgres_dsn, COPY_TARGET) == []
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []


def test_copy_other_integrity_failure_surfaces_503(client, offline_embedder, postgres_dsn, monkeypatch):
    """A non-23505 integrity failure is a data error, not a concurrent
    creation — it must NOT be misreported as a 409 collision; it propagates
    to the route's honest 503 with the transaction rolled back."""
    import psycopg

    _seed_source_corpus(client)

    def bad_fk(conn, source, target, mapping):
        raise psycopg.errors.ForeignKeyViolation("injected 23503")

    monkeypatch.setattr(knowledge_store, "_copy_vector_rows", bad_fk)
    res = _copy_corpus(client)
    assert res.status_code == 503
    assert "nothing was written" in res.json()["detail"]
    assert _raw_contents_rows(postgres_dsn, COPY_TARGET) == []
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []


def test_copy_of_a_vectorless_corpus_is_a_zero_row_copy(client, postgres_dsn, monkeypatch):
    """The representable "empty corpus" copy: the source's document exists as
    a contents row but never embedded (a failed upload's row is agno's retry
    anchor — kept). The copy moves the row (the target lists the failed chip)
    and reports ``copied: 0`` — no vectors exist to copy."""
    monkeypatch.setattr(knowledge_store, "_provider_embedder", lambda p, m, k: RejectingEmbedder())
    assert _post_text(client, component_id=COPY_SOURCE, text=ROCKET_TEXT).status_code == 202
    rows = client.get(f"/platform/knowledge/{COPY_SOURCE}", headers=admin_headers()).json()
    assert rows and rows[0]["status"] == "failed"

    res = _copy_corpus(client)
    assert res.status_code == 200
    assert res.json() == {"target": COPY_TARGET, "copied": 0, "dropped": 0}

    target_rows = client.get(f"/platform/knowledge/{COPY_TARGET}", headers=admin_headers()).json()
    assert [r["name"] for r in target_rows] == [rows[0]["name"]]
    assert target_rows[0]["status"] == "failed"
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []


def test_copy_blocked_on_the_target_lock_resolves_409(client, offline_embedder, postgres_dsn):
    """The concurrent different-source race, closed by the target's advisory
    lock (#419, mechanism re-pinned): a second connection holds
    ``pg_advisory_xact_lock`` on the target (the winner mid-copy — a
    transaction-scoped form, which conflicts with the copy's SESSION-level
    exclusive lock on the same hashtext key), the copy BLOCKS — proven via
    pg_locks, not hoped — and when the winner commits its target row
    (releasing the lock atomically), the copy re-checks as its
    transaction's FIRST read — the REPEATABLE READ snapshot is born there,
    post-grant, because the lock was granted before the transaction began —
    finds the target, and answers 409 with nothing written beyond the
    winner's row. The REAL mechanism, both halves: the blocking and the
    re-check. This is also the ordering proof for the re-pinned mechanism
    (#426 item 3): under the falsified in-transaction lock shape the
    advisory-lock statement itself would freeze the RR snapshot BEFORE the
    grant, the re-check would miss the winner's committed row, the copy
    would sail into its inserts, and both writers' rows would commit — the
    silent merge the target-rows assert below pins against."""
    import psycopg

    _seed_source_corpus(client)

    # The winner's open transaction: the advisory lock on the target, held.
    # NOT a ``with`` — a clean context exit would commit and release.
    winner = psycopg.connect(postgres_dsn)
    try:
        winner.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (COPY_TARGET,))

        result = {}

        def loser():
            result["res"] = _copy_corpus(client)

        thread = threading.Thread(target=loser)
        thread.start()
        # Deterministic block-proof: poll pg_locks for an UN-GRANTED advisory
        # lock — the copy's lock request, queued — instead of hoping a sleep
        # was long enough. The loop ends early if the copy finishes without
        # ever showing a waiter, which is exactly the failure the assert
        # below names (the lock was not taken).
        with psycopg.connect(postgres_dsn, autocommit=True) as poll:
            deadline = time.monotonic() + 30
            waiters = 0
            while time.monotonic() < deadline:
                (waiters,) = poll.execute(
                    "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
                ).fetchone()
                if waiters or not thread.is_alive():
                    break
                time.sleep(0.05)
        assert waiters, "the copy never blocked on the target's advisory lock"

        # The winner writes its target row INSIDE the locked transaction and
        # commits — the row lands and the lock releases atomically, the real
        # race's shape. The row is shaped from the source's own (what the
        # copy itself would have written); only its existence matters here.
        winner.execute(
            """
            INSERT INTO ai.agno_knowledge
                (id, name, description, metadata, type, size, linked_to,
                 access_count, status, status_message, created_at, updated_at,
                 external_id, user_id)
            SELECT 'concurrent-winner-row', name, description,
                   COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('corpus', %s::text),
                   type, size, %s, access_count, status, status_message,
                   created_at, updated_at, external_id, user_id
            FROM ai.agno_knowledge WHERE linked_to = %s LIMIT 1
            """,
            (COPY_TARGET, COPY_TARGET, COPY_SOURCE),
        )
        winner.commit()

        thread.join(timeout=30)
        assert not thread.is_alive(), "the copy never finished after the lock released"
    finally:
        # Release whatever remains (the rollback is the release path when the
        # commit never ran) — a failing assert must not wedge the suite's
        # session-scoped container.
        winner.rollback()
        winner.close()

    res = result["res"]
    assert res.status_code == 409
    assert "already exists" in res.json()["detail"]
    # The loser wrote NOTHING: the target holds exactly the winner's row.
    contents = _raw_contents_rows(postgres_dsn, COPY_TARGET)
    assert [row["id"] for row in contents] == ["concurrent-winner-row"]
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []
    # The loser's source is intact (its transaction rolled back pre-inserts).
    assert len(_raw_contents_rows(postgres_dsn, COPY_SOURCE)) == 2


def test_copy_racing_a_different_source_into_one_target_never_merges(client, offline_embedder, postgres_dsn, monkeypatch):
    """The issue's headline scenario end to end (#419): two DIFFERENT sources
    copied concurrently into one target — two REAL ``copy_corpus``
    connections. Deterministic by choreography, not by scheduling luck: two
    events pin the window the pre-fix bug lived in — B's pre-lock
    target check evaluates first (sets ``b_prechecked``), A's pre-lock
    target check waits for it and then evaluates (both provably see the
    target ABSENT), and only then may B's contents insert run (it waits for
    ``a_prechecked``). Pre-fix, both writers therefore always reached their
    inserts with disjoint ids and both committed — the silent merge this
    test fails on. Post-fix, the advisory lock serializes them: exactly one
    wins, the loser re-checks under the lock and raises
    ``TargetCorpusExists``, and the target is ONE winner's copy. The
    coordinated checks are the copy's PRE-LOCK fast paths (the re-pinned
    mechanism runs them in autocommit before the lock; they are the checks
    that answer the sequential case), keyed on each connection's FIRST
    target check — the under-lock re-check is the second and runs plain,
    which is what lets the loser observe the winner's rows."""
    real_exists = knowledge_store._corpus_exists
    real_contents = knowledge_store._copy_contents_rows
    SECOND_SOURCE = "copy-source-2"

    _seed_source_corpus(client)
    assert (
        _post_text(client, component_id=SECOND_SOURCE, text=NEBULA_TEXT, name="Nebula").status_code
        == 202
    )

    b_prechecked = threading.Event()
    a_prechecked = threading.Event()
    roles = {}  # id(conn) -> "a" | "b" — registered at each copy's source check
    target_calls = {}  # id(conn) -> target-check count (1st = the pre-lock fast-path check)

    def exists(conn, corpus):
        """Route each copy's checks: coordinate only the two PRE-lock
        fast-path target checks (a conn's FIRST target check); the source
        checks and the under-lock re-checks run plain. Returns the REAL
        exists verdict — same polarity as ``_corpus_exists`` (True = the
        corpus has rows)."""
        if corpus == COPY_SOURCE:
            roles.setdefault(id(conn), "a")
        elif corpus == SECOND_SOURCE:
            roles.setdefault(id(conn), "b")
        if corpus == COPY_TARGET and target_calls.setdefault(id(conn), 0) == 0:
            target_calls[id(conn)] = 1
            if roles.get(id(conn)) == "a":
                assert b_prechecked.wait(timeout=10), "B never ran its pre-lock target check"
                exists_verdict = real_exists(conn, corpus)
                a_prechecked.set()
                return exists_verdict
            exists_verdict = real_exists(conn, corpus)
            b_prechecked.set()
            return exists_verdict
        return real_exists(conn, corpus)

    def contents(conn, source, target, *_):
        if source == SECOND_SOURCE:
            assert a_prechecked.wait(timeout=10), "A never ran its pre-lock target check"
        return real_contents(conn, source, target, *_)

    monkeypatch.setattr(knowledge_store, "_corpus_exists", exists)
    monkeypatch.setattr(knowledge_store, "_copy_contents_rows", contents)

    outcomes = {}

    def run(source):
        try:
            outcomes[source] = knowledge_store.copy_corpus(source, COPY_TARGET, db_url=postgres_dsn)
        except knowledge_store.TargetCorpusExists as e:
            outcomes[source] = e

    sources = (COPY_SOURCE, SECOND_SOURCE)
    threads = [threading.Thread(target=run, args=(s,), daemon=True) for s in sources]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert all(not t.is_alive() for t in threads), "a copy never finished"

    losers = [v for v in outcomes.values() if isinstance(v, knowledge_store.TargetCorpusExists)]
    winners = [v for v in outcomes.values() if not isinstance(v, knowledge_store.TargetCorpusExists)]
    # Both pre-lock target checks provably saw the target ABSENT, so pre-fix code
    # committed both — the outcome set is the fix's signature, not the
    # scheduler's: one CopyCorpusResult (the winner's copied/dropped counts),
    # one TargetCorpusExists.
    assert len(winners) == 1 and len(losers) == 1, outcomes
    assert isinstance(winners[0], knowledge_store.CopyCorpusResult)

    # The target is exactly the winner's copy — not the sum of both.
    winner = next(s for s in sources if not isinstance(outcomes[s], knowledge_store.TargetCorpusExists))
    assert sorted(r["name"] for r in _raw_contents_rows(postgres_dsn, COPY_TARGET)) == sorted(
        r["name"] for r in _raw_contents_rows(postgres_dsn, winner)
    )
    assert len(_raw_vector_rows(postgres_dsn, COPY_TARGET)) == len(_raw_vector_rows(postgres_dsn, winner))


# -- the dedupe merge mode (#436) -----------------------------------------------
#
# ``POST /platform/knowledge/copy`` with ``dedupe: true`` is the builder
# sync's "bring in the author's new documents" merge: the TARGET is the
# INSTALLER's own corpus (their storage key — ``linked_to`` never changes,
# no new KB entity, no ref change), rows whose derived identity is already
# in the target SKIP (the issue's dedupe key is the vector table's
# ``content_hash``; the contents-id twin is the same derivation, checked
# too so a partially-vectorless target skips whole), nothing in the target
# is ever removed, and the SAME session-lock + enforced-REPEATABLE-READ
# discipline serializes the merge against every other writer. The merge is
# ADDS-ONLY and idempotent for present hashes: because the derived
# identity is deterministic per (source row, target), an install-copied
# corpus and its re-merge dedupe EXACTLY — only rows the author added
# since install copy. The embedder contracts are NOT (and cannot be)
# verified here — vector rows carry no model stamp — so the mismatch
# refusal lives caller-side (the web sync route) and is pinned there.


def _merge_corpus(client, source=COPY_SOURCE, target=COPY_TARGET):
    """POST the copy with ``dedupe: true`` — the sync merge, standard auth."""
    return client.post(
        "/platform/knowledge/copy",
        headers=admin_headers(),
        json={"source": source, "target": target, "dedupe": True},
    )


def test_merge_into_an_empty_target_copies_dedupes_and_grows(client, offline_embedder, agno_db, postgres_dsn):
    """The empty-slot corpus merge and the dedupe idempotence, end to end:
    the installer's corpus may exist only as their KB row (an empty slot —
    the service has no rows for it yet), so the FIRST merge is a full
    copy; the author's new documents merge on top; and RE-running the
    merge adds NOTHING for already-present hashes. The derived identity is
    pinned to :func:`knowledge._copied_identity` — the SAME derivation the
    install copy ran with this target name, which is what makes the
    install corpus and its re-merge dedupe exactly."""
    _seed_source_corpus(client)
    source_vectors = _raw_vector_rows(postgres_dsn, COPY_SOURCE)

    # FIRST merge into the empty slot: a full copy, the same contract as
    # the plain copy modulo the target pre-existing as a name.
    res = _merge_corpus(client)
    assert res.status_code == 200
    assert res.json() == {"target": COPY_TARGET, "copied": len(source_vectors), "dropped": 0}

    target_vectors = _raw_vector_rows(postgres_dsn, COPY_TARGET)
    assert len(target_vectors) == len(source_vectors)
    # The dedupe KEY derivation, pinned: every merged row's content_hash
    # is exactly the install copy's derivation for (source contents id,
    # installer storage key) — and the contents rows carry the matching
    # generate_id twin, so both tables dedupe as a unit.
    source_contents_ids = {r["id"] for r in _raw_contents_rows(postgres_dsn, COPY_SOURCE)}
    derived = {knowledge_store._copied_identity(old_id, COPY_TARGET) for old_id in source_contents_ids}
    assert {r["content_hash"] for r in target_vectors} == {h for _, h in derived}
    assert {r["content_id"] for r in target_vectors} == {i for i, _ in derived}
    # `linked_to` stays the INSTALLER's storage key — the merge adds rows
    # to their corpus, it does not re-point anything.
    assert all(r["meta_data"]["linked_to"] == COPY_TARGET for r in target_vectors)
    # The merged corpus is functional: it retrieves (the control).
    target_corpus = build_fake_knowledge(COPY_TARGET, agno_db, postgres_dsn)
    hits = target_corpus.search("banana harvest orchard", max_results=5)
    assert hits and "banana" in hits[0].content

    # The author ADDS a document since install — exactly the merge's case.
    QUASAR = "The quasar pulse echoes across the silence."
    assert (
        _post_text(client, component_id=COPY_SOURCE, text=QUASAR, name="Quasar").status_code
        == 202
    )
    added_vectors = [
        r for r in _raw_vector_rows(postgres_dsn, COPY_SOURCE) if r not in source_vectors
    ]
    assert added_vectors

    # SECOND merge: only the new document's vectors copy.
    res2 = _merge_corpus(client)
    assert res2.status_code == 200
    assert res2.json() == {"target": COPY_TARGET, "copied": len(added_vectors), "dropped": 0}
    assert len(_raw_vector_rows(postgres_dsn, COPY_TARGET)) == len(source_vectors) + len(added_vectors)

    # RE-run with nothing new: ZERO rows added — the issue's dedupe
    # idempotence, and the counts stay exact (no orphan misreads: the
    # deduped rows are not reported as `dropped`).
    res3 = _merge_corpus(client)
    assert res3.status_code == 200
    assert res3.json() == {"target": COPY_TARGET, "copied": 0, "dropped": 0}
    assert len(_raw_vector_rows(postgres_dsn, COPY_TARGET)) == len(source_vectors) + len(added_vectors)
    assert len(_raw_contents_rows(postgres_dsn, COPY_TARGET)) == 3


def test_merge_never_removes_the_installer_documents(client, offline_embedder, postgres_dsn):
    """NEVER removes: the installer's own uploads — and the author's
    documents the installer already merged — are untouchable. The author
    DELETING one of their documents since install propagates NOTHING: the
    merged copy keeps the deleted document (deletion propagation does not
    exist, on purpose), and the merge still adds the author's new one."""
    _seed_source_corpus(client)
    assert _merge_corpus(client).status_code == 200
    before = _raw_vector_rows(postgres_dsn, COPY_TARGET)

    # The installer curates their own corpus: one new document.
    INSTALLER_DOC = "The installer document persists through every merge."
    assert (
        _post_text(client, component_id=COPY_TARGET, text=INSTALLER_DOC, name="Mine").status_code
        == 202
    )
    installer_rows = len(_raw_vector_rows(postgres_dsn, COPY_TARGET)) - len(before)
    assert installer_rows, "the installer's own upload must exist before the merge"

    # The author deletes one of THEIR documents and adds another.
    rockets_id = next(
        r["id"] for r in _raw_contents_rows(postgres_dsn, COPY_SOURCE) if r["name"] == "Rockets"
    )
    assert (
        client.delete(
            f"/platform/knowledge/{COPY_SOURCE}/content/{rockets_id}", headers=admin_headers()
        ).status_code
        == 200
    )
    COMET = "The comet tail shimmers against the dark."
    assert (
        _post_text(client, component_id=COPY_SOURCE, text=COMET, name="Comet").status_code
        == 202
    )

    res = _merge_corpus(client)
    assert res.status_code == 200
    # Only the Comet's vectors copy; the deleted Rockets dedupes nothing
    # (it is GONE from the source) and its merged copy survives.
    assert res.json()["copied"] == len(
        [r for r in _raw_vector_rows(postgres_dsn, COPY_SOURCE) if "comet" in r["content"]]
    )
    assert res.json()["dropped"] == 0

    target_contents = _raw_contents_rows(postgres_dsn, COPY_TARGET)
    target_vectors = _raw_vector_rows(postgres_dsn, COPY_TARGET)
    names = sorted(r["name"] for r in target_contents)
    # The deleted author document STAYS (never removes); the installer's
    # own document stays; the new one arrived.
    assert names == ["Bananas", "Comet", "Mine", "Rockets"]
    # Vector parity: the installer's doc + the pre-merge author copy are
    # exactly as they were, plus the Comet's vectors.
    rockets_twin = next(r for r in target_contents if r["name"] == "Rockets")
    assert rockets_twin["id"] in {r["content_id"] for r in target_vectors}
    assert len(target_vectors) == len(before) + installer_rows + len(
        [r for r in _raw_vector_rows(postgres_dsn, COPY_SOURCE) if "comet" in r["content"]]
    )
    # The installer's own row is untouched byte-for-byte (the merge is a
    # pure addition to their corpus).
    mine_vectors = [r for r in target_vectors if "installer document" in r["content"]]
    assert len(mine_vectors) == installer_rows


def test_merge_concurrent_with_copy_under_the_target_lock(client, offline_embedder, postgres_dsn, monkeypatch):
    """Concurrent merge vs. plain copy under the SAME advisory lock (the
    #420 proof-test pattern): the merge takes the target's session-EXCLUSIVE
    lock and is held mid-transaction at its dedupe read (the choreography
    seam — the helper is merge-only, so the patch is unambiguous), the
    plain copy BLOCKS behind it (proven via pg_locks, not hoped), and when
    the merge commits and releases, the copy's under-lock re-check — the
    RR snapshot born post-grant — answers 409 with nothing written. The
    target ends as exactly the merge's rows: one writer's outcome each,
    no corruption either way."""
    import psycopg

    _seed_source_corpus(client)
    source_vectors = _raw_vector_rows(postgres_dsn, COPY_SOURCE)

    real_ids = knowledge_store._corpus_contents_ids
    merge_in_txn = threading.Event()
    copy_queued = threading.Event()

    def pausing_ids(conn, corpus):
        """The merge's dedupe read — the snapshot's birth point. Held open
        until the copy has provably queued on the lock the merge holds.
        The helper is merge-only (the plain path never calls it), so the
        corpus check is the unambiguous discriminator — no thread
        identity needed."""
        if corpus == COPY_TARGET:
            merge_in_txn.set()
            assert copy_queued.wait(timeout=30), "the copy never queued"
        return real_ids(conn, corpus)

    monkeypatch.setattr(knowledge_store, "_corpus_contents_ids", pausing_ids)

    result = {}

    def merge_runner():
        result["merge"] = _merge_corpus(client)

    def copy_runner():
        result["copy"] = _copy_corpus(client)

    merge_thread = threading.Thread(target=merge_runner)
    merge_thread.start()
    assert merge_in_txn.wait(timeout=30), "the merge never reached its dedupe read"

    copy_thread = threading.Thread(target=copy_runner)
    copy_thread.start()

    # Deterministic block-proof: the copy's advisory lock request, queued —
    # the merge HOLDS the target's session-exclusive lock mid-transaction.
    with psycopg.connect(postgres_dsn, autocommit=True) as poll:
        deadline = time.monotonic() + 30
        waiters = 0
        while time.monotonic() < deadline:
            (waiters,) = poll.execute(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
            ).fetchone()
            if waiters or not copy_thread.is_alive():
                break
            time.sleep(0.05)
    assert waiters, "the copy never blocked on the target's advisory lock"
    copy_queued.set()

    merge_thread.join(timeout=30)
    copy_thread.join(timeout=30)
    assert not merge_thread.is_alive() and not copy_thread.is_alive()

    merge_res, copy_res = result["merge"], result["copy"]
    assert merge_res.status_code == 200
    assert merge_res.json() == {"target": COPY_TARGET, "copied": len(source_vectors), "dropped": 0}
    assert copy_res.status_code == 409
    assert "already exists" in copy_res.json()["detail"]
    # The target is exactly the merge's rows — the copy wrote NOTHING.
    assert len(_raw_vector_rows(postgres_dsn, COPY_TARGET)) == len(source_vectors)
    assert sorted(r["name"] for r in _raw_contents_rows(postgres_dsn, COPY_TARGET)) == [
        "Bananas",
        "Rockets",
    ]
    # The source is intact.
    assert len(_raw_vector_rows(postgres_dsn, COPY_SOURCE)) == len(source_vectors)


def test_concurrent_merges_of_one_source_into_one_target_serialize(
    client, offline_embedder, postgres_dsn
):
    """Two REAL ``copy_corpus`` merges (dedupe mode) racing into one target:
    the advisory lock serializes them, and the LOSER's dedupe read — its
    transaction's FIRST read, the REPEATABLE READ snapshot born post-grant —
    sees the winner's committed rows and skips every one (copied 0). The
    union is exactly ONE copy's rows: no double-copy, no unique violation,
    under any interleaving or scheduling."""
    _seed_source_corpus(client)
    source_vectors = _raw_vector_rows(postgres_dsn, COPY_SOURCE)

    outcomes = {}

    def run():
        try:
            outcomes[threading.current_thread().name] = knowledge_store.copy_corpus(
                COPY_SOURCE, COPY_TARGET, db_url=postgres_dsn, dedupe=True
            )
        except Exception as e:  # noqa: BLE001 — the assertion shapes the failure below
            outcomes[threading.current_thread().name] = e

    threads = [
        threading.Thread(target=run, name=f"merge-{i}", daemon=True) for i in range(2)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert all(not thread.is_alive() for thread in threads), "a merge never finished"

    counts = sorted(
        outcome.copied if isinstance(outcome, knowledge_store.CopyCorpusResult) else str(outcome)
        for outcome in outcomes.values()
    )
    assert counts == [0, len(source_vectors)], outcomes
    # Every outcome was a clean result — no exception, no lock wait timeout.
    assert all(isinstance(o, knowledge_store.CopyCorpusResult) for o in outcomes.values()), outcomes
    # Exactly one copy's rows in the target.
    assert len(_raw_vector_rows(postgres_dsn, COPY_TARGET)) == len(source_vectors)
    assert sorted(r["name"] for r in _raw_contents_rows(postgres_dsn, COPY_TARGET)) == [
        "Bananas",
        "Rockets",
    ]


def test_merge_of_a_missing_source_is_404_and_of_self_is_422(client, offline_embedder):
    """The merge's refusals mirror the plain copy's: a source with no rows
    anywhere is 404 (the web sync route treats it as the zero-corpus
    no-op — nothing to add), and ``source == target`` stays 422 before any
    store round-trip (a self-merge would dedupe everything away anyway —
    and the 422 is the honest answer)."""
    res = _merge_corpus(client, source="never-a-corpus")
    assert res.status_code == 404
    assert "not found" in res.json()["detail"]
    assert client.get(f"/platform/knowledge/{COPY_TARGET}", headers=admin_headers()).json() == []
    self_res = _merge_corpus(client, source=COPY_TARGET, target=COPY_TARGET)
    assert self_res.status_code == 422


# -- the upload side of the corpus write lock (#426 item 1) ---------------------
#
# #419 left one residual on the copy route: an UPLOAD (the add-documents
# path) took no lock, so an upload committing between the copy's under-lock
# re-check and its inserts still merged into the target silently. The fix
# gives uploads the lock's session-level shared twin
# (``knowledge.corpus_write_lock``), held across the upload's whole
# processing window — the shape the code forces, since the route performs
# no inserts itself (agno's ``process_content`` owns the actual
# transactions) and the copy's re-check needs the upload's write PHASE to
# be atomic to it, not a shared transaction. Breakage-pinned both ways:
# stashing the upload's lock (no-op context) makes the first test below
# fail at its block-proof (the copy provably never queues), and dropping
# the wiring makes the second fail with an empty recording.

UPLOAD_ROW_ID = "concurrent-upload-row"


def test_copy_racing_an_upload_into_one_target_never_merges(client, offline_embedder, postgres_dsn):
    """The copy-vs-upload race, closed by the upload's corpus write lock
    (#426 item 1): the upload holds ``corpus_write_lock`` on the target
    while it writes, the copy BLOCKS — proven via pg_locks, not hoped — and
    when the upload commits its row and releases, the copy's under-lock
    re-check sees the row and answers ``TargetCorpusExists`` with nothing
    written beyond the upload's row. Pre-fix (upload takes no lock), the
    copy never blocks at all — the block-proof below cannot observe a
    waiter, and with the proof's choreography removed the copy sails
    through its checks and inserts while the upload is still pending: the
    both-commit silent merge, caught by the target-rows assert. The copy's
    lock is its session-level exclusive (the upload's session-shared twin
    excludes it both directions on the same hashtext key — one advisory tag
    namespace across session and transaction scopes)."""
    import psycopg

    _seed_source_corpus(client)

    lock_held = threading.Event()
    copy_blocking = threading.Event()  # the main thread may now prove the wait

    def upload_side():
        """The upload's write phase, exactly as the background task runs it:
        the real lock around the (simulated) processing that commits the
        contents row."""
        with knowledge_store.corpus_write_lock(COPY_TARGET, db_url=postgres_dsn):
            lock_held.set()
            # The write lands INSIDE the lock span — the shape the copy's
            # re-check must not be able to straddle.
            assert copy_blocking.wait(timeout=10), "the copy never reached its lock wait"
            with psycopg.connect(postgres_dsn) as w:
                w.execute(
                    """
                    INSERT INTO ai.agno_knowledge
                        (id, name, description, metadata, type, size, linked_to,
                         access_count, status, status_message, created_at, updated_at,
                         external_id, user_id)
                    SELECT %s, name, description,
                           COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('corpus', %s::text),
                           type, size, %s, access_count, status, status_message,
                           created_at, updated_at, external_id, user_id
                    FROM ai.agno_knowledge WHERE linked_to = %s LIMIT 1
                    """,
                    (UPLOAD_ROW_ID, COPY_TARGET, COPY_TARGET, COPY_SOURCE),
                )
                w.commit()

    result = {}

    def copy_side():
        try:
            result["res"] = knowledge_store.copy_corpus(COPY_SOURCE, COPY_TARGET, db_url=postgres_dsn)
        except knowledge_store.TargetCorpusExists as e:
            result["res"] = e

    upload_thread = threading.Thread(target=upload_side, daemon=True)
    upload_thread.start()
    assert lock_held.wait(timeout=10), "the upload never acquired the corpus write lock"

    copy_thread = threading.Thread(target=copy_side, daemon=True)
    copy_thread.start()
    # Deterministic block-proof: poll pg_locks for an UN-GRANTED advisory
    # lock — the copy's session-exclusive request, queued behind the
    # upload's session-shared lock (the same hashtext key; the conflict this
    # fix relies on). The loop ends early if the copy finishes without ever
    # showing a waiter — exactly the stashed-lock failure the assert names.
    with psycopg.connect(postgres_dsn, autocommit=True) as poll:
        deadline = time.monotonic() + 30
        waiters = 0
        while time.monotonic() < deadline:
            (waiters,) = poll.execute(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
            ).fetchone()
            if waiters or not copy_thread.is_alive():
                break
            time.sleep(0.05)
    try:
        assert waiters, "the copy never blocked on the upload's corpus write lock"
    finally:
        # Whatever the outcome above, the upload side must finish — a failing
        # assert must not strand the choreography thread against the suite's
        # session-scoped container.
        copy_blocking.set()

    upload_thread.join(timeout=30)
    assert not upload_thread.is_alive(), "the upload never released the corpus write lock"
    copy_thread.join(timeout=30)
    assert not copy_thread.is_alive(), "the copy never finished after the upload released"

    res = result["res"]
    assert isinstance(res, knowledge_store.TargetCorpusExists), res
    # The loser wrote NOTHING: the target holds exactly the upload's row.
    contents = _raw_contents_rows(postgres_dsn, COPY_TARGET)
    assert [row["id"] for row in contents] == [UPLOAD_ROW_ID]
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []
    # The copy's source is intact (its transaction rolled back pre-inserts).
    assert len(_raw_contents_rows(postgres_dsn, COPY_SOURCE)) == 2


def test_upload_processing_holds_the_corpus_write_lock(client, offline_embedder, monkeypatch):
    """The wiring pin (#426 item 1): the upload's background task enters
    ``corpus_write_lock`` around agno's ``process_content`` — with the
    corpus's OWN name (the string the copy's target lock keys on) and the
    resolved DSN — and processing provably runs INSIDE the span. The real
    helper is wrapped, not replaced: the lock round-trips to the store, so
    a wiring drop or a bad DSN fails here, not just a missing recording."""
    entered = []
    state = {"held": False, "processing_saw_held": None}
    real_write_lock = knowledge_store.corpus_write_lock

    @contextmanager
    def recording_lock(corpus, *, db_url):
        with real_write_lock(corpus, db_url=db_url):
            entered.append(corpus)
            state["held"] = True
            try:
                yield
            finally:
                state["held"] = False

    monkeypatch.setattr(knowledge_store, "corpus_write_lock", recording_lock)

    async def recording_process_content(knowledge, content, chunker=None, chunk_size=None, chunk_overlap=None):
        state["processing_saw_held"] = state["held"]

    monkeypatch.setattr(knowledge_api, "process_content", recording_process_content)

    res = _post_text(client, component_id="lock-wiring", text="The rye harvest ripens.")
    assert res.status_code == 202
    assert entered == ["lock-wiring"]
    assert state["processing_saw_held"] is True, "processing ran outside the corpus write lock"


def test_concurrent_uploads_share_the_corpus_write_lock(postgres_dsn):
    """The lock's MODE pin (#426 item 1): ``corpus_write_lock`` is a SESSION
    SHARED advisory lock, so two same-corpus uploads hold it SIMULTANEOUSLY —
    per #413's pinned append semantics their rows are disjoint and must coexist,
    and serializing them (an exclusive lock) would stall each upload through
    the other's whole embedding window for zero correctness gain. The other
    exclusion direction is pinned too: an EXCLUSIVE acquirer (the copy's
    session-level exclusive shape — the hand-rolled acquirer here uses the
    transaction-scoped form, which sits in the SAME advisory tag namespace on
    the same hashtext key, so this pins both that shared excludes exclusive in
    every scope and that the copy's lock and the upload's lock still collide)
    is NOT granted while a shared holder is live — that is the copy-vs-upload
    serialization the whole design relies on — and is granted exactly once the
    shared holders release. Mechanism, not timing: with both holders provably
    live, pg_locks shows two GRANTED advisory locks on the same
    ``hashtext(corpus)`` key; the block-proof poll shows the exclusive waiter
    un-granted. A shared→exclusive swap fails FAST
    at the second acquisition's hold-wait (exclusive excludes exclusive, so the
    second thread never acquires and the 10s-bounded wait fires) and again at
    the two-granted assert; a stashed/lost lock fails the two-granted assert,
    and a re-keyed lock fails it too (the granted objids no longer match the
    key) — or, if only the COPY's key drifted, the un-granted-waiter assert
    catches it (the exclusive acquirer would be granted immediately)."""
    import psycopg

    SHARED_LOCK_CORPUS = "concurrent-shared-uploads"

    first_held = threading.Event()
    second_held = threading.Event()
    proceed = threading.Event()  # both provably held; the holders may release

    def holder(acquired):
        with knowledge_store.corpus_write_lock(SHARED_LOCK_CORPUS, db_url=postgres_dsn):
            acquired.set()
            assert proceed.wait(timeout=30), "the coexistence proof never finished"

    first = threading.Thread(target=holder, args=(first_held,), daemon=True)
    second = threading.Thread(target=holder, args=(second_held,), daemon=True)
    try:
        first.start()
        second.start()
        # Both acquisitions granted SIMULTANEOUSLY — the swap-catcher: with an
        # exclusive lock the second thread queues behind the first indefinitely
        # (this acquisition has no bounded wait by design), so this 10s-bounded
        # hold-wait fires within seconds instead of the regression hanging.
        assert first_held.wait(timeout=10) and second_held.wait(timeout=10), (
            "the two same-corpus uploads did not both hold the corpus write lock"
        )
        # The mechanism, read off pg_locks from a third connection: exactly two
        # GRANTED advisory locks, both on the same ``hashtext(corpus)`` key.
        # The suite is serial, so no key filtering beyond locktype/granted —
        # the same idiom as the block-proof queries below.
        with psycopg.connect(postgres_dsn, autocommit=True) as poll:
            (key,) = poll.execute("SELECT hashtext(%s)", (SHARED_LOCK_CORPUS,)).fetchone()
            objids = [
                row[0]
                for row in poll.execute(
                    "SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND granted"
                ).fetchall()
            ]
        assert sorted(objids) == [key, key], (
            f"the concurrent uploads do not hold the advisory lock on key {key} "
            f"simultaneously; pg_locks granted advisory objids: {objids}"
        )

        # The negative control — an EXCLUSIVE acquirer, hand-rolled in the
        # transaction-scoped form on its own transaction (NOT autocommit:
        # the xact lock lives in it), queued behind the live shared
        # holders — the same advisory namespace and conflict matrix the
        # copy's session-level exclusive rides. (The blocking
        # ``pg_advisory_xact_lock``
        # returns void — the grant is proven by the execute returning plus the
        # pg_locks polls, not by a fetchable result.)
        xc = psycopg.connect(postgres_dsn)
        try:
            def exclusive_acquirer():
                xc.execute(
                    "SELECT pg_advisory_xact_lock(hashtext(%s))", (SHARED_LOCK_CORPUS,)
                ).fetchone()

            xact_thread = threading.Thread(target=exclusive_acquirer, daemon=True)
            xact_thread.start()
            # Deterministic block-proof (the copy tests' idiom): poll pg_locks
            # for the UN-GRANTED exclusive waiter. If it is granted anyway, the
            # upload lock is not on this key — exactly the re-key failure the
            # assert names.
            with psycopg.connect(postgres_dsn, autocommit=True) as poll:
                deadline = time.monotonic() + 30
                waiters = 0
                while time.monotonic() < deadline:
                    (waiters,) = poll.execute(
                        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
                    ).fetchone()
                    if waiters or not xact_thread.is_alive():
                        break
                    time.sleep(0.05)
            assert waiters, (
                "the exclusive acquirer was not queued behind the shared holders "
                "(granted immediately — the upload lock is not on the copy's key)"
            )

            # Both shared holders release; the queued exclusive then proceeds.
            proceed.set()
            first.join(timeout=30)
            second.join(timeout=30)
            assert not first.is_alive() and not second.is_alive(), (
                "a shared holder never released the corpus write lock"
            )
            with psycopg.connect(postgres_dsn, autocommit=True) as poll:
                deadline = time.monotonic() + 30
                granted_ids = []
                while time.monotonic() < deadline:
                    granted_ids = [
                        row[0]
                        for row in poll.execute(
                            "SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND granted"
                        ).fetchall()
                    ]
                    if granted_ids or not xact_thread.is_alive():
                        break
                    time.sleep(0.05)
            assert granted_ids == [key], (
                f"the exclusive acquirer was never granted after the shared holders "
                f"released; pg_locks granted advisory objids: {granted_ids}"
            )
            xact_thread.join(timeout=10)
            assert not xact_thread.is_alive(), "the exclusive acquirer never finished"
        finally:
            # The rollback is the release path (the xact lock lives in the open
            # transaction) — a failing assert must not wedge the suite's
            # session-scoped container.
            xc.rollback()
            xc.close()
    finally:
        # Release the choreography on ANY failure path — a failing assert must
        # not strand the holder threads against the suite's session-scoped
        # container (the racing test's finally idiom).
        proceed.set()
        first.join(timeout=5)
        second.join(timeout=5)


# -- the bounded advisory wait (#426 item 2) ------------------------------------
#
# Breakage-pinned both ways: enlarging ``CORPUS_LOCK_TIMEOUT`` past any
# observation window (the mechanism reduced to the pre-#426 unbounded wait)
# makes the test below fail at its "the copy hung past the bounded lock
# wait" assert; unmapping the 503 (letting ``LockNotAvailable`` reach the
# route's ``OperationalError`` branch) fails the exact-detail assert.


def test_copy_lock_wait_timeout_is_a_retryable_503(client, offline_embedder, postgres_dsn, monkeypatch):
    """A wedged holder cannot hang the copy (#426 item 2): the advisory
    target lock's wait is bounded by ``lock_timeout`` (``CORPUS_LOCK_TIMEOUT``,
    set SESSION-level on the copy's dedicated connection — the copy's lock is
    a session lock granted on an autocommit connection, where the per-
    transaction ``set_config`` form is a no-op), and expiry answers a
    RETRYABLE 503 — the
    disposition the TS keyed-lock gives bounded-wait contention, not 409 —
    with nothing written. The bound is interpolated into the ``SET`` from the
    module constant read at call time, so this monkeypatch drives it through
    the interpolation seam. The block is proven via pg_locks before the
    bound is allowed to fire; the exact detail is pinned so the mapping
    cannot silently degrade into the generic 503 (or the unreachable
    branch LockNotAvailable subclasses)."""
    import psycopg

    # The chosen value is itself part of the contract: mirror the TS
    # keyed-lock's 30s bounded-wait default (normal contention never trips
    # it; a wedged holder fails a copy in bounded time).
    assert knowledge_store.CORPUS_LOCK_TIMEOUT == "30s"
    _seed_source_corpus(client)
    # The trip value: long enough that the pg_locks poll provably observes
    # the wait first, short enough that the test fails fast.
    monkeypatch.setattr(knowledge_store, "CORPUS_LOCK_TIMEOUT", "1s")

    # The wedged holder: an open transaction on the target's advisory lock,
    # never released until the test's cleanup.
    blocker = psycopg.connect(postgres_dsn)
    try:
        blocker.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (COPY_TARGET,))

        result = {}

        def loser():
            result["res"] = _copy_corpus(client)

        thread = threading.Thread(target=loser)
        thread.start()
        with psycopg.connect(postgres_dsn, autocommit=True) as poll:
            deadline = time.monotonic() + 30
            waiters = 0
            while time.monotonic() < deadline:
                (waiters,) = poll.execute(
                    "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
                ).fetchone()
                if waiters or not thread.is_alive():
                    break
                time.sleep(0.05)
        assert waiters, "the copy never blocked on the target's advisory lock"

        # The bound must FIRE, not hang: the thread finishes on its own,
        # well inside the join window (the trip value is 1s).
        thread.join(timeout=30)
        assert not thread.is_alive(), "the copy hung past the bounded lock wait"
    finally:
        # Release whatever remains — a failing assert must not wedge the
        # suite's session-scoped container (or strand the copy's wait).
        blocker.rollback()
        blocker.close()

    res = result["res"]
    assert res.status_code == 503
    assert res.json()["detail"] == (
        "Copy timed out waiting for the corpus's write lock — nothing was written; retry."
    )
    # Nothing was written anywhere: the target is absent in both stores.
    assert _raw_contents_rows(postgres_dsn, COPY_TARGET) == []
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []
    # The source is intact (the copy's transaction rolled back at the trip).
    assert len(_raw_contents_rows(postgres_dsn, COPY_SOURCE)) == 2


# -- the enforced REPEATABLE READ (#426 item 3, re-pinned) ----------------------
#
# Breakage-pinned both ways: stashing the enforcement (``COPY_TXN_ISOLATION``
# → ``None``, psycopg emits a plain ``BEGIN`` and the DSN's preset applies)
# makes the test below fail at its capture assert — the isolation it reads
# off the copy's own transaction reads ``read committed`` (the DSN's preset)
# instead of the enforced ``repeatable read``. (Under this DSN the race
# outcome itself stays correct — READ COMMITTED's per-statement snapshots
# keep the re-check truthful, which was the old mechanism's reliance — so
# the capture is what pins the enforcement here; the frozen-snapshot
# property the enforcement now buys is pinned by the mid-copy-delete test
# below.)


def test_copy_enforces_repeatable_read_against_a_read_committed_dsn(client, offline_embedder, postgres_dsn, monkeypatch):
    """The isolation enforcement (#426 item 3, re-pinned), against the exact
    misconfiguration shape it exists for: a DSN presetting a transaction
    isolation of its own (``default_transaction_isolation=read committed``).
    The copy's transaction must run REPEATABLE READ anyway — the
    driver-level ``BEGIN ISOLATION LEVEL REPEATABLE READ`` overrides the
    preset — and that level is what the re-pinned mechanism is built on:
    the exclusive session lock is granted BEFORE the transaction begins, so
    the RR snapshot is born at the transaction's first read (the under-lock
    re-check) and sees the lock holder's just-committed rows. The pinned
    race: the copy blocks on the target's advisory lock, the blocker then
    commits a row into the target and releases — the re-check observes the
    row and answers ``TargetCorpusExists`` (nothing written beyond the
    blocker's row). The transaction's ACTUAL isolation is read off the
    copy's own connection at its first in-transaction statement (the
    re-check — the pre-lock checks are autocommit fast paths now and would
    only show the session default), so a silently-ignored setting fails the
    capture assert even before the outcome asserts run."""
    import psycopg
    from psycopg.conninfo import conninfo_to_dict, make_conninfo

    # The operator-misconfiguration shape: libpq's `options` carries server
    # settings at connect time; the value's space is backslash-escaped
    # because libpq splits the options string on unescaped spaces.
    parts = {k: v for k, v in conninfo_to_dict(postgres_dsn).items() if v is not None}
    rc_dsn = make_conninfo("", **parts, options=r"-c default_transaction_isolation=read\ committed")
    # The premise is proven, not assumed: the preset really applies.
    with psycopg.connect(rc_dsn) as probe:
        assert probe.execute("SHOW default_transaction_isolation").fetchone()[0] == "read committed"

    _seed_source_corpus(client)

    captured = {}
    real_exists = knowledge_store._corpus_exists
    target_checks = {}  # id(conn) -> target-check count (2nd = the under-lock re-check)

    def exists(conn, corpus):
        """Capture the copy transaction's ACTUAL isolation at its first
        IN-TRANSACTION statement — the under-lock re-check (the copy's
        second target check). The two pre-lock checks run in autocommit
        before the transaction begins, where ``SHOW transaction_isolation``
        would only report the session (DSN) default."""
        if corpus == COPY_TARGET:
            n = target_checks.setdefault(id(conn), 0) + 1
            target_checks[id(conn)] = n
            if n == 2 and "iso" not in captured:
                captured["iso"] = conn.execute("SHOW transaction_isolation").fetchone()[0]
        return real_exists(conn, corpus)

    monkeypatch.setattr(knowledge_store, "_corpus_exists", exists)

    WRITER_ROW_ID = "concurrent-writer-row"
    blocker = psycopg.connect(postgres_dsn)
    try:
        blocker.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (COPY_TARGET,))

        result = {}

        def loser():
            try:
                result["res"] = knowledge_store.copy_corpus(COPY_SOURCE, COPY_TARGET, db_url=rc_dsn)
            except knowledge_store.TargetCorpusExists as e:
                result["res"] = e

        thread = threading.Thread(target=loser, daemon=True)
        thread.start()
        with psycopg.connect(postgres_dsn, autocommit=True) as poll:
            deadline = time.monotonic() + 30
            waiters = 0
            while time.monotonic() < deadline:
                (waiters,) = poll.execute(
                    "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
                ).fetchone()
                if waiters or not thread.is_alive():
                    break
                time.sleep(0.05)
        assert waiters, "the copy never blocked on the target's advisory lock"

        # While the copy waits: the concurrent writer commits its target
        # row and releases the lock atomically — the commit the re-check
        # must observe (its RR snapshot is born after the grant, at this
        # very statement).
        blocker.execute(
            """
            INSERT INTO ai.agno_knowledge
                (id, name, description, metadata, type, size, linked_to,
                 access_count, status, status_message, created_at, updated_at,
                 external_id, user_id)
            SELECT %s, name, description,
                   COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('corpus', %s::text),
                   type, size, %s, access_count, status, status_message,
                   created_at, updated_at, external_id, user_id
            FROM ai.agno_knowledge WHERE linked_to = %s LIMIT 1
            """,
            (WRITER_ROW_ID, COPY_TARGET, COPY_TARGET, COPY_SOURCE),
        )
        blocker.commit()

        thread.join(timeout=30)
        assert not thread.is_alive(), "the copy never finished after the lock released"
    finally:
        blocker.rollback()
        blocker.close()

    # The enforcement, read off the copy's own transaction: REPEATABLE READ
    # despite the RC preset — the level the lock-first ordering relies on.
    assert captured["iso"] == "repeatable read", captured
    res = result["res"]
    assert isinstance(res, knowledge_store.TargetCorpusExists), res
    # The loser wrote NOTHING: the target holds exactly the writer's row —
    # the merge a stale snapshot would have committed is absent.
    contents = _raw_contents_rows(postgres_dsn, COPY_TARGET)
    assert [row["id"] for row in contents] == [WRITER_ROW_ID]
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []
    # The copy's source is intact (its transaction rolled back pre-inserts).
    assert len(_raw_contents_rows(postgres_dsn, COPY_SOURCE)) == 2


# -- the frozen snapshot (the re-pinned #426 item 3's copy-body guarantee) ------
#
# Breakage-pinned both ways: stashing the enforcement (``COPY_TXN_ISOLATION``
# → ``None`` → plain ``BEGIN`` → the container's READ COMMITTED default) makes
# the test below fail at its copied-count assert — under READ COMMITTED every
# statement takes a fresh snapshot, the vector-copy statement's snapshot
# post-dates the mid-copy delete, and the deleted rows drop out of the copy:
# the target keeps the Bananas contents twin with ZERO vectors behind it (a
# listed document that never retrieves — content-without-vectors; the contents
# insert preceded the delete in this choreography, so the orphan direction
# cannot arise here). The session-lock stash (an in-transaction advisory lock)
# is caught by the rival-commit test above instead: this test's choreography
# has no lock wait, so the snapshot's birth time shifts but stays ahead of the
# delete, and the frozen-snapshot property holds under it either way.


def test_mid_copy_source_delete_cannot_ghost_the_copy(client, offline_embedder, postgres_dsn, monkeypatch):
    """The frozen snapshot (the re-pinned #426 item 3): a source row deleted
    while the copy is IN FLIGHT — after the transaction's snapshot is born,
    before the vector insert — cannot strand the copy. The choreography
    monkeypatches the store's contents-copy helper and, after it returns (its
    id-map read AND its contents insert both already ran inside the copy's
    REPEATABLE READ transaction), deletes the Bananas document — contents row
    and its vectors, a real document delete's shape — on a second connection.
    The copy must reflect the SNAPSHOT INSTANT: the Bananas rows were in the
    snapshot, so the target gets the full document (contents twin + every
    vector) — the concurrent delete does not propagate into the copy and
    cannot ghost it (a listed document whose search returns nothing). Three
    invariants are pinned: the copied count is the snapshot's full vector
    count, every target vector row joins an existing target contents row (no
    orphans — the identity join the target's own deletes and the KB cascade
    resolve through), and the Bananas twin carries every vector the snapshot
    gave it. Under the old per-statement READ COMMITTED shape the vector-copy
    statement's fresh snapshot post-dates the delete and the Bananas vectors
    silently drop out. Honesty note: a delete landing BEFORE the snapshot is
    born (pre-lock, or between grant and first read) is correctly OMITTED by
    the copy — this choreography pins the window where the snapshot matters
    (delete after the re-check/id-map read)."""
    import psycopg

    _seed_source_corpus(client)
    source_contents = _raw_contents_rows(postgres_dsn, COPY_SOURCE)
    source_vectors = _raw_vector_rows(postgres_dsn, COPY_SOURCE)
    bananas_id = next(r["id"] for r in source_contents if r["name"] == "Bananas")
    bananas_vector_count = len([r for r in source_vectors if r["content_id"] == bananas_id])
    assert bananas_vector_count > 1, "the chunked document must have several vectors"

    deleted = threading.Event()
    real_contents = knowledge_store._copy_contents_rows

    def contents_then_delete(conn, source, target, *_):
        mapping = real_contents(conn, source, target, *_)
        # The delete lands AFTER the snapshot is born — the id-map read and
        # the contents insert above both ran inside the copy's transaction —
        # and BEFORE the vector insert: exactly the window the frozen
        # snapshot pins.
        with psycopg.connect(postgres_dsn) as killer:
            killer.execute(
                "DELETE FROM public.builder_knowledge "
                "WHERE meta_data @> jsonb_build_object('linked_to', %s::text) AND content_id = %s",
                (COPY_SOURCE, bananas_id),
            )
            killer.execute("DELETE FROM ai.agno_knowledge WHERE id = %s", (bananas_id,))
            killer.commit()
        deleted.set()
        return mapping

    monkeypatch.setattr(knowledge_store, "_copy_contents_rows", contents_then_delete)

    res = _copy_corpus(client)
    assert deleted.is_set(), "the delete never landed mid-copy"
    assert res.status_code == 200
    # The snapshot instant's full count: every source vector row the
    # snapshot saw copied — the mid-copy delete dropped none of them.
    assert res.json()["copied"] == len(source_vectors)

    target_contents = _raw_contents_rows(postgres_dsn, COPY_TARGET)
    target_vectors = _raw_vector_rows(postgres_dsn, COPY_TARGET)
    # Both documents copied — the deleted-mid-copy one included (it was in
    # the snapshot).
    assert sorted(r["name"] for r in target_contents) == ["Bananas", "Rockets"]
    # No ghosts and no orphans: every target vector row joins an existing
    # target contents row (the join the target's per-document deletes and
    # the KB cascade resolve through).
    contents_ids = {r["id"] for r in target_contents}
    assert target_vectors and all(r["content_id"] in contents_ids for r in target_vectors)
    # Per-document parity with the snapshot: the Bananas twin carries every
    # vector the snapshot gave it — the ghost a fresh per-statement snapshot
    # would produce (a listed document with zero vectors behind it) is
    # absent.
    bananas_twin_id = next(r["id"] for r in target_contents if r["name"] == "Bananas")
    assert len([r for r in target_vectors if r["content_id"] == bananas_twin_id]) == bananas_vector_count

    # The source honestly lost the document (the delete was real); the copy
    # is the snapshot it promised the installer.
    assert [r["name"] for r in _raw_contents_rows(postgres_dsn, COPY_SOURCE)] == ["Rockets"]


# -- the orphan-vector drop is observable (#420) ---------------------------------
#
# The vector copy's join skips source-side ORPHAN vector rows — chunks carrying
# the source's ``linked_to`` containment whose ``content_id`` matches no
# contents row of the source. The operator decision keeps the drop
# (synthesizing contents rows would fabricate name/status metadata the source
# never had — ghost entries in the installer's doc list; aborting would convert
# a cosmetic anomaly into a failed install) but makes it OBSERVABLE: the
# response reports ``dropped``, computed inside the copy's REPEATABLE READ
# transaction as the source's containment-scoped vector-row count minus the
# rows the join copied. The arithmetic is exact under the real mechanics
# because count and join share ONE predicate and ONE snapshot: the join is
# functional (the id map's old ids are the contents table's primary key, so at
# most one match per row) and the contents copy takes EVERY contents row of
# the source from the same snapshot, so a copied-row gap cannot exist.
# Breakage-pinned: forcing the report to 0 fails the orphan test's
# exact-response assert — and only it (a clean source's dropped is
# legitimately 0, so the round-trip/vectorless exact-dict pins cannot catch
# that breakage). Dropping the FIELD entirely fails the orphan test AND the
# two clean-source exact-dict asserts (the key vanishes from every response).
# A join that loses its containment predicate leaks the foreign-corpus fixture
# row (its content_id collides with a source contents id) into the target and
# fails the copied-count assert.


def _fake_vector_literal(text: str) -> str:
    """The fake embedder's vector for ``text`` as a pgvector string literal.

    pgvector's text input format is ``[v1,v2,...]``; the injected orphan rows
    get the SAME embedding an upload of ``text`` would have stored, so agno's
    search retrieves them exactly like a real chunk (the pathological-source
    fact the orphan test pins).
    """
    return "[" + ",".join(repr(value) for value in FakeEmbedder().get_embedding(text)) + "]"


def _inject_vector_row(postgres_dsn, *, row_id, corpus, content, content_id, name="Orphan chunk"):
    """Insert one raw vector row directly — the orphan fixtures' seam.

    The service's own write paths never produce an orphan (uploads create the
    contents row first; deletes keep it as the retry anchor), so the
    pathological state is built by hand: a row shaped exactly like an agno
    chunk (the fake embedder's own vector for ``content``, so the source's own
    search retrieves it) carrying ``corpus``'s ``linked_to`` containment but a
    ``content_id`` the caller chooses — matching nothing, or matching a
    FOREIGN corpus's contents row. The connection is context-managed (committed
    and closed on exit).
    """
    import psycopg

    with psycopg.connect(postgres_dsn) as conn:
        conn.execute(
            """
            INSERT INTO public.builder_knowledge
                (id, name, meta_data, filters, content, embedding, usage,
                 content_hash, content_id, user_id, created_at, updated_at)
            VALUES (%s, %s, jsonb_build_object('linked_to', %s::text), NULL,
                    %s, %s::vector, NULL, %s, %s, NULL, now(), now())
            """,
            (
                row_id,
                name,
                corpus,
                content,
                _fake_vector_literal(content),
                f"{row_id}-hash",
                content_id,
            ),
        )


def test_copy_of_a_pathological_source_skips_orphans_and_reports_dropped(
    client, offline_embedder, agno_db, postgres_dsn
):
    """The orphan policy (#420): a pathological source's orphan vector rows
    are SKIPPED by the copy and REPORTED in ``dropped`` — while the source
    itself keeps them, retrievable from its own search (agno's isolation is
    the ``linked_to`` containment alone, so an orphan IS reachable at run
    time — pinned here so the semantics cannot silently flip). The fixture
    uploads a service-shaped source, then injects orphans directly via SQL:
    one whose ``content_id`` matches nothing, one whose ``content_id`` matches
    a DIFFERENT corpus's contents row (the join must scope by the containment
    predicate — a content-id collision with a foreign corpus's row is still an
    orphan of THIS one), and one foreign-corpus row whose ``content_id``
    collides with a SOURCE contents id (the containment predicate must keep it
    out of the target — and out of both counts, which scope by the same
    predicate). Pinned: the response counts are exact (``copied`` = the
    non-orphan rows, ``dropped`` = the injected orphans), the target has no
    trace of the orphans (row-level, list-level, and by search — with a
    control proving the target's search machinery itself works), the source is
    intact, and a second copy from the same source reports the same
    ``dropped`` (idempotent observation)."""
    _seed_source_corpus(client)
    real_vectors = _raw_vector_rows(postgres_dsn, COPY_SOURCE)
    bananas_id = next(
        r["id"] for r in _raw_contents_rows(postgres_dsn, COPY_SOURCE) if r["name"] == "Bananas"
    )

    # A second corpus whose contents-row id the second orphan's content_id
    # collides with (the cross-corpus orphan flavor).
    OTHER = "copy-other-corpus"
    assert _post_text(client, component_id=OTHER, text=NEBULA_TEXT, name="Nebula").status_code == 202
    other_contents_id = _raw_contents_rows(postgres_dsn, OTHER)[0]["id"]

    quasar_text = "The quasar pulse echoes across the silence."
    mosaic_text = "The mosaic pattern repeats without end."
    _inject_vector_row(
        postgres_dsn,
        row_id="orphan-quasar-row",
        corpus=COPY_SOURCE,
        content=quasar_text,
        content_id="no-such-contents-row",
    )
    _inject_vector_row(
        postgres_dsn,
        row_id="orphan-mosaic-row",
        corpus=COPY_SOURCE,
        content=mosaic_text,
        content_id=other_contents_id,
    )
    # The leak probe: a FOREIGN corpus's vector row whose content_id collides
    # with a SOURCE contents id — what a containment-less join would copy.
    _inject_vector_row(
        postgres_dsn,
        row_id="foreign-leak-probe-row",
        corpus=OTHER,
        content="The foreign leak probe writes itself.",
        content_id=bananas_id,
        name="Leak probe chunk",
    )

    # The pathological state is real: the source's own scope carries the two
    # orphans (the leak probe is outside it), and the source's own search
    # retrieves them — the issue's verified fact (an orphan chunk IS returned
    # by the source corpus's own search, including the dispatcher's run-time
    # retrieval).
    source_rows = _raw_vector_rows(postgres_dsn, COPY_SOURCE)
    assert len(source_rows) == len(real_vectors) + 2
    assert {r["id"] for r in source_rows} >= {"orphan-quasar-row", "orphan-mosaic-row"}
    source_corpus = build_fake_knowledge(COPY_SOURCE, agno_db, postgres_dsn)
    quasar_hits = source_corpus.search("quasar pulse echoes", max_results=3)
    assert quasar_hits and "quasar" in quasar_hits[0].content
    mosaic_hits = source_corpus.search("mosaic pattern repeats", max_results=3)
    assert mosaic_hits and "mosaic" in mosaic_hits[0].content

    res = _copy_corpus(client)
    assert res.status_code == 200
    # Exact counts: copied = the non-orphan rows; dropped = the injected
    # orphans. The leak probe belongs to the OTHER corpus's containment scope
    # and appears in neither count.
    assert res.json() == {"target": COPY_TARGET, "copied": len(real_vectors), "dropped": 2}

    # No trace of the orphans in the target — row-level, list-level, search.
    target_vectors = _raw_vector_rows(postgres_dsn, COPY_TARGET)
    target_contents_ids = {r["id"] for r in _raw_contents_rows(postgres_dsn, COPY_TARGET)}
    assert len(target_vectors) == len(real_vectors)
    for row in target_vectors:
        assert row["content_id"] in target_contents_ids, row["content"]
        assert "quasar" not in row["content"] and "mosaic" not in row["content"]
    target_list = client.get(f"/platform/knowledge/{COPY_TARGET}", headers=admin_headers()).json()
    assert sorted(r["name"] for r in target_list) == ["Bananas", "Rockets"]
    target_corpus = build_fake_knowledge(COPY_TARGET, agno_db, postgres_dsn)
    assert all("quasar" not in h.content for h in target_corpus.search("quasar pulse echoes", max_results=5))
    # Control: the target's search machinery itself works — the copied corpus
    # still retrieves, so the orphan-absence above is not a broken-search
    # artifact.
    control_hits = target_corpus.search("banana harvest orchard", max_results=5)
    assert control_hits and "banana" in control_hits[0].content

    # The source is INTACT — the drop is a property of the copy, not a
    # mutation of the source — and the issue's core fact holds at the exact
    # observation moment: post-copy, the source's own search STILL retrieves
    # its orphans.
    assert len(_raw_vector_rows(postgres_dsn, COPY_SOURCE)) == len(real_vectors) + 2
    assert "quasar" in source_corpus.search("quasar pulse echoes", max_results=3)[0].content

    # A SECOND copy from the same pathological source reports the same
    # observation — the drop is a property of the source, idempotent.
    SECOND_TARGET = COPY_TARGET + "-2"
    res2 = _copy_corpus(client, target=SECOND_TARGET)
    assert res2.status_code == 200
    assert res2.json() == {"target": SECOND_TARGET, "copied": len(real_vectors), "dropped": 2}
    assert len(_raw_vector_rows(postgres_dsn, SECOND_TARGET)) == len(real_vectors)
    assert all(
        "foreign leak probe" not in r["content"] for r in _raw_vector_rows(postgres_dsn, SECOND_TARGET)
    )


def test_copy_of_an_all_orphan_source_copies_nothing_and_reports_the_full_count(
    client, offline_embedder, agno_db, postgres_dsn
):
    """The empty-map branch of the dropped arithmetic (#420 review): a source
    that exists ONLY as orphan vector rows (no contents rows at all — the
    service's own write paths cannot produce this, but existence is any row in
    either store, so the copy proceeds) copies NOTHING and reports its FULL
    vector count as ``dropped`` — the count must not be skipped when the id
    map is empty."""
    ALL_ORPHAN_SOURCE = COPY_SOURCE + "-all-orphan"
    _inject_vector_row(
        postgres_dsn,
        row_id="all-orphan-a",
        corpus=ALL_ORPHAN_SOURCE,
        content="An orphan without a contents row.",
        content_id="no-such-contents-a",
    )
    _inject_vector_row(
        postgres_dsn,
        row_id="all-orphan-b",
        corpus=ALL_ORPHAN_SOURCE,
        content="A second orphan without a contents row.",
        content_id="no-such-contents-b",
    )
    res = _copy_corpus(client, source=ALL_ORPHAN_SOURCE)
    assert res.status_code == 200
    assert res.json() == {"target": COPY_TARGET, "copied": 0, "dropped": 2}
    assert _raw_vector_rows(postgres_dsn, COPY_TARGET) == []
    assert len(_raw_vector_rows(postgres_dsn, ALL_ORPHAN_SOURCE)) == 2

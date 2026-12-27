"""The knowledge management API — ``/platform/knowledge/*`` (service-token scope only).

tackui PROXIES these routes server-side with its service token (the same
posture as the catalog admin API — users never talk to this service directly;
the scope mappings' ``METHOD /*`` catch-alls already enforce admin-only, so a
user-scope token is 403 and an anonymous caller is 401 before any handler
runs). Every route resolves the component's corpus on demand via
:func:`knowledge.build_knowledge_for` — no instance registry, no caching: the
embedder carries a per-call API key (BYOK), and a shared instance would race
keys across concurrent requests.

Routes:

- ``GET  /platform/knowledge/config`` — the capability signal tackui gates the
  builder's Knowledge section on (``{enabled, provider, model}``; a disabled
  answer adds a generic, client-safe ``reason``). Never errors: ``enabled=false``
  with the config echoed is how tackui distinguishes "the service answered,
  knowledge is off" from "the service is unreachable" (a failed fetch — its
  own rendering path).
- ``GET  /platform/knowledge/{component_id}`` — the corpus's content list
  (camelCase payload, the frontend consumes these directly). Includes
  failed/processing rows — the UI renders status chips.
- ``POST /platform/knowledge/{component_id}/content`` — multipart ingest:
  ``file`` | ``text_content`` | ``url``, plus optional ``name``,
  ``chunk_size``/``chunk_overlap`` (file/text uploads only — a URL upload
  carrying them is a 400, the URL reader owns its own chunking), and the
  REQUIRED ``embedding_key`` — the
  creator's per-call key. **Never logged, never persisted**: this module must
  not log any request body or form value (a leaked key in a log is the
  incident); processing runs as a background task holding the key only for
  the embedding calls. URL ingest is https-only, single-page, and rides the
  hardened public-only reader attached to the Content (#251) — sitemap
  URLs and document-format URLs are refused with a clean 400.
- ``DELETE /platform/knowledge/{component_id}/content/{content_id}`` —
  idempotent (mirrors the connector-registry delete posture: an unknown id is
  still ``{ok: true}`` — the delete IS the state, and tackui's delete flow
  must not error on an already-gone row).
- ``DELETE /platform/knowledge/{component_id}`` — delete the ENTIRE corpus
  (every content row and its vectors), the KB delete cascade's service-side
  step. Idempotent the same way (an unknown/empty corpus is still
  ``{ok: true}``); a 503 means some rows were kept as retry anchors. Detach
  never calls this — the corpus survives an agent's detach; only the KB's
  own deletion removes it.
- ``POST /platform/knowledge/copy`` — row-copy one corpus into a fresh one
  (install-time KB copies): every contents row and vector chunk of
  ``source`` lands in ``target`` with a fresh ``linked_to``/corpus stamp,
  chunks and embeddings verbatim, ZERO embedding calls, ONE transaction (any
  failure leaves no partial target). Source-side orphan vector rows (chunks
  with no contents row to join) are skipped and REPORTED as ``dropped`` in
  the ``{"target", "copied", "dropped"}`` response (#420). 404 source
  missing, 409 target exists, 422 ``source == target``.

A component id is just a string key here: these routes do NOT verify the
component exists in the components catalog — tackui owns that truth and gates
authorship before proxying (the same posture as the catalog's template ids).
The key IS the corpus's name, used verbatim: tackui resolves it (the KB row's
storage key; legacy corpora keep their ``kb-<component_id>`` keys) and this
service never derives, rewrites, or shape-validates it (#373).
"""
import asyncio
import os
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import urlparse

import anyio
from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy.exc import OperationalError

from agno.knowledge.content import Content, ContentStatus, FileData
from agno.knowledge.reader.reader_factory import ReaderFactory
from agno.knowledge.reader.utils.urls import is_sitemap_url
from agno.os.routers.knowledge.knowledge import process_content
from agno.utils.log import log_error
from agno.utils.string import generate_id

import knowledge as knowledge_store

# Cheap hygiene, not a quota (#233): reject oversized uploads before they are
# buffered or embedded. Applies to file uploads and to pasted text alike —
# agno truncates nothing, so this is the practical request-size bound.
MAX_UPLOAD_BYTES = 10 * 1024 * 1024  # 10 MB

# The optional display name lands verbatim in the contents row and feeds the
# content-hash input — unbounded it would let a multi-MB string reach both.
# Bounded for symmetry with the other validated inputs, not a quota (#241):
# 300 chars is generous for a display name.
MAX_NAME_CHARS = 300

# Format allowlist: only extensions agno ships a real reader for. agno itself
# silently falls back to the plain-text reader on unknown extensions, which
# turns a binary file into garbage chunks — this service rejects instead of
# ingesting noise. Must stay in lockstep with the reader packages declared in
# pyproject.toml (the agno per-format extras): an accepted extension whose
# reader package is missing would surface only at upload time as a FAILED row.
# Legacy binary .doc is deliberately ABSENT: agno maps it to DocxReader, which
# parses the modern OOXML .docx container, so a genuine .doc passed the
# allowlist and then reliably FAILED on a python-docx parse error (#238) — a
# clean 400 naming the accepted formats instead; re-save legacy .doc as .docx.
ALLOWED_EXTENSIONS = (".pdf", ".csv", ".xlsx", ".xls", ".docx", ".pptx", ".json", ".md", ".txt")

# When the client passes chunk_size/chunk_overlap without naming a chunker,
# agno's stock flow would silently ignore them (its ``process_content`` only
# applies chunk params when a reader is already attached). "FixedSizeChunker"
# is agno's own lazy default strategy (``Reader.chunk_document`` falls back to
# ``FixedSizeChunking(chunk_size=5000)``), so naming it explicitly preserves
# the default strategy while honoring the client's numbers. URL ingestion is
# REJECTED when it carries chunk params (#269): the URL reader owns its own
# chunking (agno's URL readers never take the caller's numbers), so the
# params could never apply — a 400 beats a silent ignore.
DEFAULT_CHUNKER = "FixedSizeChunker"


class CopyCorpusRequest(BaseModel):
    """The corpus-copy body: the two corpus names, addressed verbatim (#373).

    Bounded by MAX_NAME_CHARS — the same cap the upload route applies to the
    display name that lands in these tables per row: corpus names ride the
    same columns (``linked_to``, the metadata stamps), so an unbounded body
    string would write an unbounded value into every copied row. A shape
    bound, never a rewrite — the names attach verbatim.

    ``dedupe`` (#436) — the builder-sync merge mode: when true, ``target``
    is the INSTALLER's existing corpus and rows whose derived identity is
    already present skip instead of colliding (adds-only, never removes).
    Default false — the plain copy, byte-for-byte. Deployment lockstep:
    a caller that sends ``dedupe: true`` against a service predating #436
    gets the field IGNORED and the plain copy's target-exists 409 — service
    and web must deploy together.
    """

    source: str = Field(..., min_length=1, max_length=MAX_NAME_CHARS)
    target: str = Field(..., min_length=1, max_length=MAX_NAME_CHARS)
    dedupe: bool = Field(
        default=False,
        description=(
            "Merge mode (#436): skip rows whose derived identity already "
            "exists in the target; the target may be the installer's own "
            "corpus."
        ),
    )


def _db_url(request: Request) -> str:
    """Resolve the service's Postgres DSN for the vector store.

    Args:
        request: The current request (``build_app`` installs the resolved DSN
            on ``app.state.db_url``).

    Returns:
        The DSN.

    Raises:
        HTTPException: 503 when no DSN is configured (a mis-deployed service —
            knowledge storage cannot work; clean signal, not a stack trace).
    """
    url = getattr(request.app.state, "db_url", None) or os.environ.get("DATABASE_URL")
    if not url:
        raise HTTPException(status_code=503, detail="knowledge storage is not configured (no database DSN)")
    return url


def _contents_db(request: Request):
    """The service's agno PostgresDb — the contents db every corpus reads/writes.

    Args:
        request: The current request.

    Returns:
        The agno db backing the app (components/sessions/contents).

    Raises:
        HTTPException: 503 when the app has no agno db installed.
    """
    agent_os = getattr(request.app.state, "agent_os", None)
    db = getattr(agent_os, "db", None) if agent_os is not None else None
    if db is None:
        raise HTTPException(status_code=503, detail="knowledge storage is not ready")
    return db


def _knowledge_for(request: Request, component_id: str, api_key: Optional[str]):
    """Build the corpus's Knowledge instance for one request, mapping config/storage failures.

    Fresh per call (see :mod:`knowledge`). Sync routes run on the threadpool so
    the construction round-trip is off-loop there; the async upload route wraps
    THIS helper in ``anyio.to_thread``.

    The construction catch mirrors the dispatcher's broadened degrade posture
    (``dispatcher.plan_per_run_knowledge``): any construction failure maps to
    a clean 503, never a raw 500 — a management route cannot do its job
    without its storage, so (unlike a run) it degrades by refusing, but the
    refusal must be an operator-readable signal, not a stack trace. The db
    resolution is kept OUTSIDE the try so its HTTPExceptions (503 no-DSN /
    no-db) can never be caught by a future catch-all added here — a trap
    this hoist removes (in the baseline they passed through unchanged only
    because they matched no except clause, not by design).

    Args:
        request: The current request.
        component_id: The corpus's addressing key — used verbatim as the
            corpus's Knowledge instance name (never derived or
            shape-validated; tackui owns the resolution).
        api_key: The per-call embedding key (upload), or ``None`` on the
            key-free paths — list/delete never embed, so no key is required
            and none is sent.

    Returns:
        A fresh Knowledge instance.

    Raises:
        HTTPException: 503 with an operator-readable, client-safe detail when
            ``KNOWLEDGE_EMBEDDER`` is malformed or the vector store cannot be
            initialized (unreachable; a privilege failure — #257's actionable
            detail; or a first-use table-creation failure — the cold-start
            duplicate-table race is absorbed by
            :func:`knowledge.build_knowledge`'s one retry; a persistent
            failure surfaces as 503). The malformed-env message deliberately
            does not echo the configured value (the detail reaches browsers
            via tackui).
    """
    contents_db = _contents_db(request)
    url = _db_url(request)
    try:
        return knowledge_store.build_knowledge_for(
            component_id,
            contents_db,
            api_key,
            db_url=url,
        )
    except knowledge_store.KnowledgeConfigError as e:
        log_error(f"knowledge: embedder misconfigured — {e}")
        raise HTTPException(status_code=503, detail=str(e))
    except OperationalError as e:
        log_error(f"knowledge: vector store unreachable: {type(e).__name__}")
        raise HTTPException(status_code=503, detail="knowledge storage is unreachable")
    except Exception as e:
        # Sibling DBAPI failures degrade the same way (the except above is
        # not the whole surface): a reachable store whose first-use table
        # creation failed persistently (CREATE EXTENSION permission denied,
        # a plain Postgres without pgvector — the duplicate-table race is
        # absorbed by the build layer's retry). The privilege subcase gets
        # an actionable detail (#257): the capability probe reports
        # installability, but a probe/privilege race (or a run sliding past
        # a stale capability answer) still lands here — name the remedy,
        # generically (never the DSN, the role, or the exception text).
        if knowledge_store.is_insufficient_privilege(e):
            log_error(f"knowledge: vector store setup lacks privileges: {type(e).__name__}")
            raise HTTPException(
                status_code=503,
                detail=(
                    "knowledge storage is unavailable: the database role lacks "
                    "the privileges to install the pgvector extension or create "
                    "its table"
                ),
            )
        log_error(f"knowledge: vector store failed to initialize: {type(e).__name__}")
        raise HTTPException(
            status_code=503, detail="knowledge storage failed to initialize"
        )


def _capability_payload() -> Dict[str, Any]:
    """The ``{enabled, provider, model[, reason]}`` capability payload.

    Returns:
        The payload. ``enabled`` is true only when the env is well-formed AND
        the embedder is importable AND the vector store probes usable
        (reachable + extension available + installable by the connecting
        role). A DISABLED answer additionally carries ``reason`` — a generic,
        client-safe classification (never a DSN, a role name, or error
        text): ``unreachable`` (no DSN / Postgres not reachable),
        ``extension-missing`` (pgvector not available on the server),
        ``extension-not-installable`` (the connecting role lacks the
        privilege to install it — #257), ``embedder-unavailable`` (the
        embedder module is not importable), or ``embedder-misconfigured``
        (a malformed ``KNOWLEDGE_EMBEDDER`` — provider/model come back EMPTY
        then: the configured value is never echoed, the payload reaches
        browsers through tackui's proxy, and the parse error is logged
        server-side instead). An ENABLED answer carries no ``reason``.
    """
    try:
        config = knowledge_store.parse_embedder_config()
    except knowledge_store.KnowledgeConfigError as e:
        log_error(f"knowledge: embedder misconfigured — {e}")
        return {
            "enabled": False,
            "provider": "",
            "model": "",
            "reason": "embedder-misconfigured",
        }
    probe = knowledge_store.pgvector_probe()
    if not probe.ok:
        return {
            "enabled": False,
            "provider": config.provider,
            "model": config.model,
            "reason": probe.reason,
        }
    if not knowledge_store.embedder_importable():
        return {
            "enabled": False,
            "provider": config.provider,
            "model": config.model,
            "reason": "embedder-unavailable",
        }
    return {"enabled": True, "provider": config.provider, "model": config.model}


def _public_ingest_status(content) -> Optional[str]:
    status = content.status
    if status not in (ContentStatus.FAILED, ContentStatus.PARTIAL):
        return None
    raw = (content.status_message or "").partition("Provider said:")[0]
    if "authentication (HTTP " in raw:
        return "The embedding provider rejected the API key. Check it in API keys & tokens, then upload again."
    if "rate_limit (HTTP " in raw:
        return "The embedding provider rate-limited the upload. Wait for its limit to reset, then try again."
    if "content_too_large" in raw.lower():
        return "A chunk exceeded the provider’s input limit. Try a smaller chunk size."
    if status == ContentStatus.PARTIAL:
        return "Some of this document could not be indexed. Review the file before uploading it again."
    return "This document could not be indexed. Check that the file or link opens, then try again."


def _content_entry(content) -> Dict[str, Any]:
    """One content list row in the platform payload convention (camelCase).

    Args:
        content: The agno ``Content`` (from the corpus's linked_to-scoped list).

    Returns:
        ``{id, name, description, status, statusMessage, size, createdAt,
        updatedAt}`` — epoch-second timestamps (agno-native), ``size``
        possibly null, ``status`` one of agno's ``ContentStatus`` values
        (``processing``/``completed``/``partial``/``failed``) or null when
        the row predates a status write, ``description`` agno's Content
        description (null when absent — this service's own ingest never
        sets one, but rows written through agno's other flows may carry
        it, and the UI renders it as the doc row's second line when
        present), and ``statusMessage`` agno's classified failure reason
        (``status_message`` — e.g. "authentication (HTTP 401) ... Check
        the embedder's API key and permissions"), null unless the row
        failed. Shown to the author on the failed row in the builder
        form; contains no credential material.
    """
    return {
        "id": content.id,
        "name": content.name,
        "description": (content.description or "").strip() or None,
        "status": content.status.value if content.status is not None else None,
        "statusMessage": _public_ingest_status(content),
        "size": content.size,
        "createdAt": content.created_at,
        "updatedAt": content.updated_at,
    }


def _process_content_in_background(
    knowledge,
    content: Content,
    chunker: Optional[str],
    chunk_size: Optional[int],
    chunk_overlap: Optional[int],
    db_url: str,
) -> None:
    """Run agno's stock ``process_content`` OFF the service's event loop — under the corpus write lock.

    The corpus write lock (:func:`knowledge.corpus_write_lock`) spans the
    WHOLE processing window: taken before agno's ingest starts, released
    only after it returns (every write committed). A concurrent corpus copy
    blocks on it — its under-lock re-check then sees this upload's rows and
    answers 409 instead of silently merging into them (#426 item 1; see the
    helper's docstring for why the lock is session-level and shared, given
    that agno owns the actual transactions here).

    agno's readers differ in loop discipline (docx/pptx parse in
    ``asyncio.to_thread``; the PDF reader parses synchronously), so running
    ``process_content`` on the request loop — the stock router's shape — would
    let CPU-heavy PDF/DOCX parsing stall every concurrently streaming run.
    This bridge is a SYNC callable, which Starlette executes via
    ``run_in_threadpool``; inside the worker thread it runs agno's async task
    to completion on its own loop (``asyncio.run``) — the same event-loop
    discipline the dispatcher applies with ``anyio.to_thread``.

    Args:
        knowledge: The corpus's fresh Knowledge instance (owns the per-call embedder).
        content: The upload's ``Content`` (id/hash/metadata already pinned).
        chunker: The chunking strategy name, or ``None`` (agno's own defaults).
        chunk_size: The client's chunk size, or ``None``.
        chunk_overlap: The client's chunk overlap, or ``None``.
        db_url: The vector store's Postgres DSN — the lock connection's
            (the same DSN the processing's stores live in).
    """
    with knowledge_store.corpus_write_lock(knowledge.name, db_url=db_url):
        asyncio.run(
            process_content(knowledge, content, chunker=chunker, chunk_size=chunk_size, chunk_overlap=chunk_overlap)
        )


def attach_knowledge_routes(app: FastAPI) -> None:
    """Mount the ``/platform/knowledge/*`` routes (service-token scope only).

    Mirrors the ``admin_api.attach_admin_routes`` attach pattern — NOT agno's
    stock knowledge router, which mounts a STATIC instance list at
    construction; these corpora are per-component and dynamic. Registered
    BEFORE the dynamic-corpus route: FastAPI matches in registration order,
    and ``/platform/knowledge/config`` must not be swallowed by
    ``/{component_id}`` (pinned by a test).

    Args:
        app: The FastAPI app (``build_app``'s base app, before agno's mount).
    """

    @app.get("/platform/knowledge/config", name="platform_knowledge_config")
    def get_knowledge_config(request: Request):
        """The capability signal tackui gates the builder's Knowledge section on.

        SYNC def — the pgvector probe is a blocking connect; FastAPI runs it
        on the threadpool (the same discipline as /platform/models). Never
        errors: enabled=false (pgvector unreachable, extension unavailable or
        not installable by the connecting role, embedder not importable, or a
        malformed ``KNOWLEDGE_EMBEDDER``) is answered as a normal 200 with the
        config echoed plus a generic ``reason`` naming which (#257), so tackui
        can render "the service answered, knowledge is off" differently from
        "the service is unreachable" (its own fetch failure).
        """
        return _capability_payload()

    @app.get("/platform/knowledge/{component_id}", name="platform_knowledge_list")
    def get_knowledge_contents(component_id: str, request: Request):
        """The corpus's content list — ``linked_to``-scoped by construction.

        SYNC def — the contents read is a blocking DB round-trip (threadpool,
        same discipline as the config route). The instance is built with
        ``api_key=None``: listing never embeds, so no key is required and none
        is sent. Failed/processing rows are included (the UI renders status
        chips); an unknown/empty corpus is an empty list (200, not 404 — the
        component's existence is tackui's truth to gate).
        """
        knowledge = _knowledge_for(request, component_id, None)
        contents, _count = knowledge.get_content()
        return [_content_entry(c) for c in contents]

    @app.post("/platform/knowledge/{component_id}/content", status_code=202, name="platform_knowledge_upload")
    async def upload_knowledge_content(
        request: Request,
        background_tasks: BackgroundTasks,
        component_id: str,
        file: Optional[UploadFile] = File(None),
        text_content: Optional[str] = Form(None),
        url: Optional[str] = Form(None),
        name: Optional[str] = Form(None),
        chunk_size: Optional[int] = Form(None),
        chunk_overlap: Optional[int] = Form(None),
        embedding_key: Optional[str] = Form(None),
    ):
        """Ingest one document into the component's corpus (async — 202 + id/status).

        The embedding key is the CREATOR's (BYOK, per call): required for every
        ingest, never persisted, never logged — nothing in this module logs a
        form value or request body. Processing runs as a background task
        (agno's stock shape) and holds the key only for the embedding calls;
        the task also holds the corpus WRITE LOCK (shared session-level —
        :func:`knowledge.corpus_write_lock`) across the whole processing
        window, so a concurrent corpus copy serializes against this upload's
        writes and cannot silently merge with them (#426 item 1). Writes to
        exactly ONE corpus per request: the path's ``component_id`` is the
        only corpus this route ever touches (a request naming several sources
        is a 400 above), so there is no lock-ordering concern.

        Raises:
            HTTPException: 400 for a missing/misshapen request (no source,
                multiple sources, missing key, oversized upload, rejected
                format, over-long name/filename/url, malformed URL, non-https URL,
                sitemap URL, document-format URL, invalid chunk
                params, chunk params on a URL upload); 503 for
                service-side conditions (misconfigured embedder,
                unreachable storage, URL ingest unavailable on a
                stripped install) via :func:`_knowledge_for`. Precedence
                (#306): every request-shape 400 above precedes the
                reader-construction 503 on healthy and stripped installs
                alike; the 503 fires only for an otherwise-valid request.
        """
        sources = [bool(file), bool(text_content), bool(url and url.strip())]
        if sum(sources) == 0:
            raise HTTPException(status_code=400, detail="Provide a file, text_content, or url to upload.")
        if sum(sources) > 1:
            raise HTTPException(status_code=400, detail="Provide exactly ONE of file, text_content, or url.")
        # BYOK, fail-closed: no key → no embed → no silent platform-key spend.
        # (Checked before any source-specific validation: the 400 names the
        # missing credential first, whatever else is wrong with the request.)
        if not embedding_key or not embedding_key.strip():
            raise HTTPException(
                status_code=400,
                detail="embedding_key is required — uploads are embedded with the creator's own key (BYOK).",
            )
        if name is not None and len(name) > MAX_NAME_CHARS:
            raise HTTPException(
                status_code=400,
                detail=f"name exceeds the {MAX_NAME_CHARS}-character cap.",
            )
        if chunk_size is not None and chunk_size < 1:
            raise HTTPException(status_code=400, detail="chunk_size must be at least 1.")
        if chunk_overlap is not None and chunk_overlap < 0:
            raise HTTPException(status_code=400, detail="chunk_overlap must be 0 or more.")
        if chunk_size is not None and chunk_overlap is not None and chunk_overlap >= chunk_size:
            raise HTTPException(status_code=400, detail="chunk_overlap must be smaller than chunk_size.")

        read_bytes: Optional[bytes] = None
        display_name = name
        url_reader = None
        if file is not None:
            # Reject before buffering when the multipart parser reported the
            # size; double-check after the read (a missing report must not
            # bypass the cap).
            if file.size is not None and file.size > MAX_UPLOAD_BYTES:
                raise HTTPException(
                    status_code=400,
                    detail=f"File exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MB upload cap.",
                )
            suffix = Path(file.filename or "").suffix.lower()
            if not suffix:
                raise HTTPException(
                    status_code=400,
                    detail="The uploaded file needs a filename with an extension.",
                )
            if suffix not in ALLOWED_EXTENSIONS:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Unsupported file format '{suffix}' — accepted formats: "
                        f"{', '.join(ALLOWED_EXTENSIONS)}"
                    ),
                )
            read_bytes = await file.read()
            if len(read_bytes) > MAX_UPLOAD_BYTES:
                raise HTTPException(
                    status_code=400,
                    detail=f"File exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MB upload cap.",
                )
            display_name = display_name or file.filename
        elif text_content is not None:
            text_bytes = text_content.encode("utf-8")
            if len(text_bytes) > MAX_UPLOAD_BYTES:
                raise HTTPException(
                    status_code=400,
                    detail=f"Text exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MB request cap.",
                )
            read_bytes = text_bytes
            display_name = display_name or "Pasted text"
        else:
            parsed = urlparse(url or "")
            if parsed.scheme not in ("http", "https") or not parsed.netloc:
                # Shape only — the SSRF decision (private-address refusal) is
                # the CLIENT's guard (tackui runs assertSafeUrl before
                # forwarding — #233's posture) plus the fetch transport's
                # per-hop check below.
                raise HTTPException(status_code=400, detail="url must be an absolute http(s) URL")
            if parsed.scheme != "https":
                # The hardened transport pins every redirect to the submitted
                # origin — scheme included (#251) — so an http submission that
                # redirects to https could never be fetched; requiring https
                # up front turns that dead end into a clean 400.
                raise HTTPException(
                    status_code=400,
                    detail=(
                        "URL ingest requires https — the page fetch allows only "
                        "same-origin redirects on the submitted origin."
                    ),
                )
            if is_sitemap_url(url):
                # The same predicate agno's URL path uses for its sitemap
                # auto-detection. Refused, not hardened-and-proceeded: the
                # sitemap reader's job is a site crawl (up to max_pages
                # pages), and a site crawl is exactly what the one-page
                # decision (#260) does not want — the hardened transport
                # fetches one page.
                raise HTTPException(
                    status_code=400,
                    detail=(
                        "Sitemap URLs are not supported — URL ingest fetches a "
                        "single page, not a site crawl. Add individual page URLs."
                    ),
                )
            if Path(parsed.path).suffix.lower() in ALLOWED_EXTENSIONS:
                # A document-format URL would otherwise ride agno's extension
                # path (pre-download the bytes, then the document reader).
                # The pre-download is gone (the hardened reader below owns the
                # fetch), but the document readers parse bytes, not pages —
                # refused with the remedy instead of ingesting garbage. This
                # gate is UX, not the security boundary: with the reader
                # attached, every extension rides the hardened transport, so
                # drift against agno's own extension table is cosmetic.
                raise HTTPException(
                    status_code=400,
                    detail=(
                        "URL ingest is for web pages — download the document and "
                        f"add it as a file upload instead (supported: "
                        f"{', '.join(ALLOWED_EXTENSIONS)})."
                    ),
                )
            display_name = display_name or url

        # ONE post-derivation bound for every display-name source (#265): the
        # multipart filename and the URL are client-controlled too, and the
        # derived name lands in the contents row and feeds the content hash
        # exactly like the explicit form field. 400, not truncate — a silent
        # truncation would rewrite the dedupe identity (the hash feeds on the
        # name), collapsing uploads that differ only past the cap onto one row.
        if display_name is not None and len(display_name) > MAX_NAME_CHARS:
            raise HTTPException(
                status_code=400,
                detail=f"display name exceeds the {MAX_NAME_CHARS}-character cap.",
            )

        # The RAW inputs feed the content hash too (#287): agno's hash appends
        # content.file_data.filename / content.url verbatim even when an
        # explicit short name masks them out of display_name, so the cap above
        # alone leaves the dedupe identity keyed on unbounded client input.
        # The same 400, not truncate — truncation would rewrite the dedupe
        # identity exactly as above, and for URLs it would also corrupt the
        # fetch itself (content.url is the page the hardened reader fetches).
        # The filename cap sits after the file branch's suffix/extension
        # checks on purpose: those are request-shape validation too, and an
        # unknown extension must not lose to the length cap.
        if file is not None and file.filename and len(file.filename) > MAX_NAME_CHARS:
            raise HTTPException(
                status_code=400,
                detail=f"filename exceeds the {MAX_NAME_CHARS}-character cap.",
            )
        if url is not None and len(url) > MAX_NAME_CHARS:
            raise HTTPException(
                status_code=400,
                detail=f"url exceeds the {MAX_NAME_CHARS}-character cap.",
            )

        # Chunk params + URL ingest is a REJECTED combo (#269), not a silent
        # ignore: the URL reader owns its chunking (agno's URL readers never
        # take the caller's numbers), so the author's values could never
        # apply — a 202 here would leave them believing they did. (The shape
        # validation above is source-agnostic on purpose: invalid params 400
        # whatever the source.) Derivable from the source flags alone — the
        # file/text branches below always build a FileData — so the refusal
        # answers here, BEFORE both constructions (#306 places it ahead of
        # the URL reader's 503 as well as the corpus construction): a doomed
        # URL+chunk request pays no vector-store round trips.
        if file is None and text_content is None and (chunk_size is not None or chunk_overlap is not None):
            raise HTTPException(
                status_code=400,
                detail=(
                    "chunk_size/chunk_overlap apply to file and text uploads only — "
                    "URL ingest uses the platform's page reader, which owns "
                    "its own chunking."
                ),
            )

        # The hardened reader is constructed only once the request itself is
        # valid (#306): the display-name/raw-input caps and the combo refusal
        # above are request-shape errors and win over the install-shape 503
        # on healthy AND stripped installs alike — the same invalid request
        # answers the same 400 either way, and a valid URL request still gets
        # the clean stripped-install 503, never agno's unguarded factory
        # defaults (#251). File/text ingest never constructs it.
        if file is None and text_content is None:
            url_reader = knowledge_store.url_ingest_reader()
            if url_reader is None:
                raise HTTPException(
                    status_code=503,
                    detail="URL ingest is unavailable on this deployment — file and text uploads are unaffected.",
                )

        # Fresh instance per request, off-loop (construction round-trips to the
        # vector store; the upload route is async — same discipline as the
        # dispatcher's to_thread-wrapped construction). The key is stripped
        # here: the blankness check above validates the trimmed value, so the
        # embedder must receive the same one (a pasted trailing newline would
        # otherwise reach the provider and fail auth as a FAILED row).
        knowledge = await anyio.to_thread.run_sync(
            _knowledge_for, request, component_id, embedding_key.strip()
        )

        if file is not None:
            file_data = FileData(
                content=read_bytes,
                type=file.content_type,
                filename=file.filename,
                size=len(read_bytes) if read_bytes is not None else file.size,
            )
        elif text_content is not None:
            file_data = FileData(content=read_bytes, type="manual")
        else:
            file_data = None

        # The corpus stamp makes this content's hash (and therefore its id)
        # corpus-unique — see knowledge.corpus_stamp for the shared-table
        # collisions this closes. user_id=None is the shared bucket by design:
        # these routes are admin-only (tackui's service token), and the org
        # corpus is retrievable by every runner (agno's user scope matches
        # user_id = X OR user_id IS NULL).
        content = Content(
            name=display_name,
            url=url if (file is None and text_content is None) else None,
            metadata=knowledge_store.corpus_stamp(knowledge.name),
            file_data=file_data,
            size=len(read_bytes) if read_bytes is not None else None,
            user_id=None,
        )
        # URL ingest rides the hardened reader ATTACHED (#251): a set
        # ``content.reader`` is what makes agno's URL path skip its own
        # transports — the extension pre-download (a raw unguarded fetch)
        # and the sitemap auto-detection (the factory site crawl) — and
        # read the one submitted page through ``public_fetch`` instead
        # (per-hop global-address classification, DNS pinning, same-origin
        # redirects). The sync ``process_content`` bridge runs agno's ASYNC
        # load path (``_aload_content`` → ``async_read`` →
        # ``afetch_public_page``); the sync ``read`` twin carries the same
        # ``public_only`` gate, so both are hardened by the flag.
        if url_reader is not None:
            content.reader = url_reader
        # Pinned BEFORE the background task, exactly like the stock router:
        # the id is the content hash's id — the caller's delete/list handle.
        content.content_hash = knowledge._build_content_hash(content)
        content.id = generate_id(content.content_hash)

        # Chunk params reach here only on a file/text upload — the URL combo
        # was 400'd above, so this overwrite never touches the URL reader.
        chunker = None
        if chunk_size is not None or chunk_overlap is not None:
            hint = Path(file.filename or "").suffix.lower() if file is not None else "manual"
            content.reader = ReaderFactory.get_reader_for_extension(hint)
            chunker = DEFAULT_CHUNKER

        background_tasks.add_task(
            _process_content_in_background,
            knowledge,
            content,
            chunker,
            chunk_size,
            chunk_overlap,
            _db_url(request),
        )
        return {
            "id": content.id,
            "name": display_name,
            "status": ContentStatus.PROCESSING.value,
        }

    @app.delete(
        "/platform/knowledge/{component_id}/content/{content_id}",
        name="platform_knowledge_delete",
    )
    def delete_knowledge_content(component_id: str, content_id: str, request: Request):
        """Delete one content row (and its vectors) from the component's corpus.

        SYNC def — blocking DB deletes (threadpool). Idempotent, mirroring the
        connector-registry delete posture: an unknown content id is still
        ``{ok: true}`` — the delete IS the state, and tackui's flow must not
        error on an already-gone row. A content id that EXISTS but belongs to
        ANOTHER corpus is answered 404: with corpus-unique ids this cannot
        happen through the list endpoint, so it is a confused client — and
        deleting it anyway would strip a foreign corpus's rows.
        """
        knowledge = _knowledge_for(request, component_id, None)
        content = knowledge.get_content_by_id(content_id)
        if content is not None and knowledge_store.corpus_of(content.metadata) != knowledge.name:
            raise HTTPException(status_code=404, detail="Content not found in this corpus.")
        if not knowledge.remove_content_by_id(content_id):
            # agno keeps the row (and logs) when the vector delete or a page
            # cascade failed — the row is the retry anchor; answering ok would
            # lie about state the UI shows.
            raise HTTPException(status_code=503, detail="Delete failed — the content row was kept; retry.")
        return {"ok": True}

    @app.delete(
        "/platform/knowledge/{component_id}",
        name="platform_knowledge_delete_corpus",
    )
    def delete_knowledge_corpus(component_id: str, request: Request):
        """Delete the ENTIRE corpus — every content row (and its vectors).

        SYNC def — blocking DB deletes (threadpool). The KB delete cascade's
        service-side step: tackui detaches every referencing agent's config
        FIRST (its own two-phase publish machinery) and calls this only once
        no config names the corpus anymore, so the delete cannot strand a
        live ref. Idempotent like the per-row delete: an unknown/empty corpus
        constructs its (empty) instance — the shared table's lazy first-use
        creation — and removes nothing, answering ``{ok: true}``; a 503 means
        some rows were kept as retry anchors (agno's ``remove_all_content``
        keeps every row whose vector delete or page cascade failed — the rows
        are the retry's work list). Scoping is the instance's own
        ``linked_to`` filter (same construction as the list route): no other
        corpus's row is reachable here.
        """
        knowledge = _knowledge_for(request, component_id, None)
        if not knowledge.remove_all_content():
            raise HTTPException(
                status_code=503,
                detail="Delete failed — some content rows were kept; retry.",
            )
        return {"ok": True}

    @app.post("/platform/knowledge/copy", name="platform_knowledge_copy")
    def copy_knowledge_corpus(payload: CopyCorpusRequest, request: Request):
        """Copy one corpus into a fresh one — the install-time KB row-copy.

        SYNC def — blocking DB round-trips in one transaction (threadpool, the
        same discipline as the delete routes). The store-side copy
        (:func:`knowledge.copy_corpus`) moves every contents row and vector
        chunk of ``source`` into ``target`` with a fresh ``linked_to``/corpus
        stamp, chunks and embeddings verbatim, ZERO embedding calls — one
        embedder per deployment means every stored vector came from the same
        model. The caller (tackui's install flow) always picks a fresh
        ``kb-<id>`` target, so a collision is a caller bug, not a retry case.

        With ``dedupe: true`` (#436) the call is the builder-sync MERGE
        instead: ``target`` is the INSTALLER's own corpus, rows whose
        derived identity is already there skip (adds-only — nothing in the
        target is ever removed), and the same session-level advisory lock +
        enforced REPEATABLE READ discipline serializes the merge against
        every other writer. The embedder contracts are NOT verified here —
        the caller (the web sync route) gates the mismatch before calling;
        vector rows carry no model stamp this service could check.

        The response is ``{"target", "copied", "dropped"}``: ``copied`` is the
        count of vector rows moved (in merge mode: the rows that were NEW —
        the deduped ones do not count), ``dropped`` the count of source-side
        ORPHAN vector rows the copy skipped — chunks carrying the source's
        ``linked_to`` containment whose ``content_id`` matches no contents
        row (this service's own write paths never produce them, but a
        pathological source's orphans still surface in its own search, since
        agno's isolation is the containment alone). The drop is kept, never
        synthesized (no fabricated contents rows — that would surface ghost
        entries in the installer's doc list) and never aborted (a cosmetic
        anomaly must not fail an install); the caller may log ``dropped > 0``
        as an anomaly signal.

        Raises:
            HTTPException: 422 when ``source == target``; 404 when the source
                addresses no rows (a corpus exists only as its rows — see
                ``knowledge.SourceCorpusMissing``); 409 when the target
                already does in plain mode (or raced into existence
                mid-copy) — merge mode does not raise it from the checks;
                503 when the store is unreachable, when the bounded wait
                for the target's advisory write lock expired under
                contention (a retryable transient —
                ``knowledge.CorpusLockWaitTimeout``, the same disposition
                the TS keyed-lock gives bounded-wait contention), or the
                copy failed otherwise — the transaction has already rolled
                back, so a retry is safe.
        """
        import psycopg

        if payload.source == payload.target:
            raise HTTPException(status_code=422, detail="source and target must be different corpora.")
        url = _db_url(request)
        try:
            result = knowledge_store.copy_corpus(
                payload.source, payload.target, db_url=url, dedupe=payload.dedupe
            )
        except knowledge_store.SourceCorpusMissing:
            raise HTTPException(status_code=404, detail=f"Source corpus '{payload.source}' not found.")
        except knowledge_store.TargetCorpusExists:
            raise HTTPException(status_code=409, detail=f"Target corpus '{payload.target}' already exists.")
        except knowledge_store.CorpusLockWaitTimeout as e:
            log_error(f"knowledge: corpus copy lock wait timed out: {type(e).__name__}")
            raise HTTPException(
                status_code=503,
                detail="Copy timed out waiting for the corpus's write lock — nothing was written; retry.",
            )
        except psycopg.OperationalError as e:
            log_error(f"knowledge: corpus copy failed, store unreachable: {type(e).__name__}")
            raise HTTPException(status_code=503, detail="knowledge storage is unreachable")
        except Exception as e:
            log_error(f"knowledge: corpus copy failed: {type(e).__name__}")
            raise HTTPException(status_code=503, detail="Copy failed — nothing was written; retry.")
        return {"target": payload.target, "copied": result.copied, "dropped": result.dropped}

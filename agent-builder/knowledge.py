"""The knowledge store — per-component document corpora on ONE shared pgvector table.

Phase 2 of the agent builder (#233): every builder component can own a document
corpus (uploaded files, pasted text, URLs). All corpora live in ONE pgvector
table (``public.builder_knowledge`` — beside the catalog's tables in the same
``DATABASE_URL`` Postgres; this is OUR infrastructure, not agno's ``ai``
schema) and isolation between corpora is agno's ``isolate_vector_search``
mechanics:

- Every corpus is a named Knowledge instance — the name is the caller's
  addressing key, attached VERBATIM (never derived, rewritten, or
  shape-validated here; tackui resolves it — the KB row's storage key).
- Inserts stamp ``linked_to=<name>`` into each chunk's metadata
  (``Knowledge._prepare_documents_for_insert``).
- Every search injects the ``linked_to`` filter server-side
  (``Knowledge._inject_instance_scope_filter`` — callers cannot opt out),
  so corpus B's search can never return corpus A's chunks.
- Content list/delete are scoped by the same ``linked_to`` value (list) and
  by corpus-unique content ids (delete — see the corpus stamp below).

The one rule, extended to embeddings: the embedding KEY is per-call BYOK
(uploads carry the creator's key in the request; runs resolve the runner's key
per run — see ``dispatcher.plan_per_run_knowledge``), and the embedding MODEL is
platform infrastructure fixed per deployment via ``KNOWLEDGE_EMBEDDER``. A
missing key is a client-side error surfaced cleanly — never a silent
platform-key spend (this module never falls back to an env key for the
embedder).

Instances are CONSTRUCTED FRESH PER CALL (upload, list, delete, run attach):
the embedder carries a per-call API key and a shared instance would race keys
across concurrent requests — the same rule that keeps keyed toolkits fresh per
run in ``dispatcher.py``. The cost is one ``vector_db.exists()`` information-
schema round-trip per construction (``Knowledge.__post_init__`` probes and
creates the table on first use — that is also how the pgvector extension gets
loaded: ``PgVector.create()`` runs ``CREATE EXTENSION IF NOT EXISTS vector``).
If profiling ever shows the construction round-trips matter, cache ONLY the
key-free prototype with a measured, documented reason (#233) — not now.
"""
import hashlib
import os
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Dict, FrozenSet, List, Mapping, Optional, Tuple

# The isolation enum for the copy transaction's enforced level (``COPY_TXN_ISOLATION``
# below). The package import is deliberately narrow — the module's other psycopg
# uses stay function-local — because this constant must exist at module load to be
# a monkeypatchable seam.
from psycopg import IsolationLevel

from agno.db.base import BaseDb
from agno.knowledge.content import Content
from agno.knowledge.embedder.base import Embedder
from agno.knowledge.knowledge import Knowledge
from agno.utils.log import log_warning
from agno.utils.string import generate_id
from sqlalchemy.exc import IntegrityError, ProgrammingError

try:  # the website extra is in pyproject; a stripped install refuses URL ingest
    from agno.knowledge.reader.website_reader import WebsiteReader
except ImportError:  # pragma: no cover
    WebsiteReader = None  # type: ignore[assignment,misc]
    log_warning(
        "agno website reader unavailable — URL ingest is refused (503);"
        " file and text uploads are unaffected"
    )

# The shared vector table: one table, every corpus, isolation by ``linked_to``.
# Lives in the `public` schema (our infrastructure) — NOT agno's default `ai`.
KNOWLEDGE_TABLE = "builder_knowledge"
KNOWLEDGE_SCHEMA = "public"

# The contents rows' table — agno's own defaults (the service builds its
# PostgresDb with no table/schema overrides): one row per uploaded document
# (status/size/dates) beside the vector table above. ``copy_corpus`` moves
# BOTH halves of a corpus, and its SQL column lists are pinned to this agno
# version's table shapes — the service moves with its pinned agno, so an
# agno bump must re-check both shapes here.
KNOWLEDGE_CONTENTS_SCHEMA = "ai"
KNOWLEDGE_CONTENTS_TABLE = "agno_knowledge"

# The metadata key this service stamps onto every upload's Content so the
# content hash is corpus-unique. See the module docstring and
# :func:`corpus_stamp` for why this is load-bearing.
CORPUS_METADATA_KEY = "corpus"

# The embedding MODEL is platform infrastructure: "<provider>:<model>", fixed
# per deployment via env. The KEY is never configured here — it is per-call.
EMBEDDER_ENV_VAR = "KNOWLEDGE_EMBEDDER"

# The Postgres SQLSTATE for ``duplicate_table`` (42P07). The cold-start race
# guard keys on this code, not on error text or a driver class: it is
# dialect-stable across Postgres versions. PRECONDITION: the guard reads the
# code off the psycopg 3 surface (``.sqlstate``); a psycopg2-backed DSN
# carries the same code at ``.pgcode``/``.diag.sqlstate`` instead, so the
# guard would no-op there (this service's engines are psycopg 3, and a no-op
# only means the failure propagates loudly). See
# :func:`_is_duplicate_table_error`.
DUPLICATE_TABLE_SQLSTATE = "42P07"

# The catalog unique indexes a concurrent first-use construction can violate —
# the OVERLAPPING-DDL flavor of the cold-start race. When the winner's DDL is
# still uncommitted, Postgres does NOT answer the loser's ``CREATE TABLE`` with
# duplicate_table (42P07): it blocks the loser on a catalog unique index until
# the winner's statement resolves, and the loser then fails with
# unique_violation (23505). Empirically (pgvector/pgvector:pg16 — the suite's
# and the compose stacks' image) the first insert to collide is the table's
# ROW TYPE in pg_type, so the loser dies on ``pg_type_typname_nsp_index``;
# ``pg_class_relname_nsp_index`` (the (relname, relnamespace) index) is the
# same benign shape and is kept as defense across catalog paths and versions.
# The concurrent ``CREATE EXTENSION IF NOT EXISTS vector`` every cold
# construction runs races the same way and dies on
# ``pg_extension_name_index`` (the flavor set is pinned by the offline
# retry tests below; the live pg16 probe that chose the names was a
# one-off, not reproducible from the repo). Every
# name here is a unique (name, namespace) index over a system catalog, so
# these names — and ONLY these — are absorbable: a data-level unique violation
# (any other constraint name, or none reported) stays loud. See
# :func:`_is_catalog_name_conflict`.
CATALOG_NAME_CONFLICT_CONSTRAINTS = frozenset({
    "pg_class_relname_nsp_index",
    "pg_extension_name_index",
    "pg_type_typname_nsp_index",
})


@dataclass(frozen=True)
class EmbedderConfig:
    """The platform's embedding configuration, parsed from ``KNOWLEDGE_EMBEDDER``.

    Attributes:
        provider: The embedding provider slug (v1: ``"openai"`` only). Drives
            which credential the BYOK delivery uses (``<provider>_api_key``).
        model: The embedding model id (e.g. ``"text-embedding-3-small"``).
            One model for all corpora: chunk vectors and query vectors must
            share model+dimensions, and the pgvector column is typed
            ``Vector(<dimensions>)`` at table creation, so models cannot be
            mixed or rotated within a deployment without re-uploading.
    """

    provider: str
    model: str


DEFAULT_EMBEDDER = EmbedderConfig(provider="openai", model="text-embedding-3-small")

# v1 embedder providers. A second provider later is ONE branch in
# :func:`_provider_embedder` plus an entry here — not a rewrite.
SUPPORTED_EMBEDDER_PROVIDERS = ("openai",)


class KnowledgeConfigError(ValueError):
    """A malformed ``KNOWLEDGE_EMBEDDER`` — raised AT USE TIME, never at boot.

    Knowledge is optional infrastructure: a bad env must not take the whole
    service down, so nothing here is validated at import. The affected route
    surfaces this as a clean 503 with an operator-readable message (the message
    deliberately does NOT echo the configured value — the response reaches
    browsers through tackui's proxy, and a misconfigured env value could hold
    anything, including a pasted secret).
    """


def parse_embedder_config(env: Optional[Mapping[str, str]] = None) -> EmbedderConfig:
    """Parse ``KNOWLEDGE_EMBEDDER`` into an :class:`EmbedderConfig`.

    The grammar is ``<provider>:<model>`` (e.g. ``openai:text-embedding-3-small``).
    Unset or empty falls back to the default — an operator who configures
    nothing gets the platform default, not a broken deployment. A non-empty
    but malformed value raises :class:`KnowledgeConfigError` — fail-closed AT
    USE TIME (callers construct instances per request), never at boot.

    Args:
        env: The environment mapping to read (defaults to ``os.environ``;
            injectable so tests can pin values without touching the process env).

    Returns:
        The parsed provider + model.

    Raises:
        KnowledgeConfigError: The configured value is malformed (no colon, an
            empty model part, or an unsupported provider).
    """
    raw = (env.get(EMBEDDER_ENV_VAR) if env is not None else os.environ.get(EMBEDDER_ENV_VAR)) or ""
    raw = raw.strip()
    if not raw:
        return DEFAULT_EMBEDDER

    provider, sep, model = raw.partition(":")
    provider = provider.strip().lower()
    model = model.strip()
    # No echo of `raw` (or any parsed part) in any message — see
    # KnowledgeConfigError's docstring: the value could hold a pasted secret.
    if not sep or not model:
        raise KnowledgeConfigError(
            f"{EMBEDDER_ENV_VAR} must be '<provider>:<model>' — the configured value "
            f"has no model part. Example: {DEFAULT_EMBEDDER.provider}:{DEFAULT_EMBEDDER.model}"
        )
    if not provider:
        raise KnowledgeConfigError(
            f"{EMBEDDER_ENV_VAR} must be '<provider>:<model>' — the configured value "
            f"has no provider part. Example: {DEFAULT_EMBEDDER.provider}:{DEFAULT_EMBEDDER.model}"
        )
    if provider not in SUPPORTED_EMBEDDER_PROVIDERS:
        raise KnowledgeConfigError(
            f"{EMBEDDER_ENV_VAR} names an unsupported provider — this deployment supports: "
            f"{', '.join(SUPPORTED_EMBEDDER_PROVIDERS)}"
        )
    return EmbedderConfig(provider=provider, model=model)


def _provider_embedder(provider: str, model: str, api_key: Optional[str]) -> Embedder:
    """Build the embedder for one parsed provider config — the provider dispatch branch.

    v1 is OpenAI only; a second provider is one branch here (plus an entry in
    ``SUPPORTED_EMBEDDER_PROVIDERS``). The key is the CALLER's (per-call BYOK):
    ``api_key=None`` is legitimate for the key-free paths (list/delete never
    embed — ``OpenAIEmbedder`` tolerates ``None`` at construction without any
    network call, and without one its client would lazily resolve an env key,
    which only the embedding paths can trigger; none of the key-free paths
    embed, so no key is ever read or sent).

    Args:
        provider: The parsed provider slug (validated by :func:`parse_embedder_config`).
        model: The parsed embedding model id.
        api_key: The per-call embedding key, or ``None`` on key-free paths.

    Returns:
        A fresh embedder instance owned by the caller's Knowledge instance.

    Raises:
        KnowledgeConfigError: An unsupported provider reached the branch
            (unreachable through :func:`build_knowledge_for`; kept explicit —
            never an assert, asserts vanish under ``python -O``).
    """
    if provider == "openai":
        from agno.knowledge.embedder.openai import OpenAIEmbedder

        return OpenAIEmbedder(id=model, api_key=api_key)
    raise KnowledgeConfigError(
        f"{EMBEDDER_ENV_VAR} names an unsupported provider — this deployment supports: "
        f"{', '.join(SUPPORTED_EMBEDDER_PROVIDERS)}"
    )


def corpus_stamp(name: str) -> Dict[str, Any]:
    """The service-owned metadata stamp that makes a corpus's content hashes unique.

    WHY THIS EXISTS — agno's shared-table gaps this issue closes (verified
    against agno 3.1.12): content ids are ``generate_id(content_hash)`` and the
    hash covers name/description/metadata/url/bytes but NOT the Knowledge
    instance's name. On one shared table that means two corpora uploading the
    same content would (a) collide onto one content id — the contents row's
    ``linked_to`` flips to the last writer, (b) ``skip_if_exists`` would skip
    the second corpus's ingest entirely (its ``content_hash_exists`` check is
    shared-bucket-wide), and (c) ``delete_by_content_id`` is not
    ``linked_to``-filtered, so a delete through corpus A would strip corpus B's
    vectors. Stamping the corpus name into the upload's metadata appends it to
    the hash (agno hashes metadata deterministically), making ids corpus-unique
    and all three paths corpus-scoped BY CONSTRUCTION.

    Args:
        name: The corpus's Knowledge instance name (the caller's addressing
            key — opaque, attached verbatim).

    Returns:
        The metadata dict to attach to the upload's ``Content``.
    """
    return {CORPUS_METADATA_KEY: name}


class CorpusKnowledge(Knowledge):
    """The corpus ``Knowledge`` with the service-owned content-hash recipe (#307).

    The ONE ``Knowledge`` subclass this service builds — :func:`build_knowledge`
    constructs it, so both halves (the upload routes and the dispatcher's
    run-time attach) share the recipe. agno 3.1.12's ``_build_content_hash``
    derivation is payload-blind on its ``file_data`` branch: when a filename is
    present the bytes do NOT participate (only the filename does), and when
    only a type is present the bytes do not either. Consequence: two uploads
    with the same explicit ``name`` and the same filename (or two pasted texts
    under the same name) but DIFFERENT contents hash to one id, and the second
    upload silently dedupes against the first while the author believes the
    document was updated — the worst outcome for authors, and the one the
    #307 decision buys off fixing now.

    Decision (Hady-Ahmed/tackui#307): the bytes feed the file-upload hash.
    Same name + same filename + different bytes → distinct content ids; the
    second upload never silently dedupes against the first. Identical bytes →
    identical hash, so true re-upload dedupe is preserved; the same bytes
    under different names stay separate entries (agno's name input, unchanged).

    Recipe: agno's hash stays the base — owner digest, name, description,
    metadata (the corpus stamp rides there), path/url, and the file_data
    branch's own inputs (filename, or type/size when absent). The service then
    composes a payload digest AFTER that base whenever ``file_data`` carries
    content bytes::

        sha256(f"{agno_base_hash}:{sha256(payload_bytes)[:16]}")

    The inner digest is truncated to 16 hex chars to match agno's own
    embedded-digest convention (its owner digest and its filename-absent
    content fallback both use ``sha256(...)[:16]``); the outer composition is
    domain-separated by the ``":"`` join so a base hash and an inner digest
    can never blur into one input, and it stays deterministic — identical
    payloads compose identically, which is what keeps dedupe intact.

    Branch scope — deliberately narrow: ONLY ``file_data`` content
    participates. The URL branch keeps its recipe because URL ingest HAS no
    payload bytes at derivation time (the hardened reader fetches the page in
    the background task, after the hash/id are pinned) and the submitted URL
    is the identity by the one-page decision (#260). The topics, folder-path,
    and remote-content branches are untouched (not reachable through this
    service's routes). The ``FileData.type`` observation from the same review
    pass is re-shaped by construction: the type-only sub-branch (filename
    absent) is reachable here only via pasted text, whose type is the
    service-set ``"manual"`` — never client-controlled — and with the digest
    composing after the base, the type alone can no longer make two different
    payloads collide.

    Timing: knowledge run-time attach shipped Nov 27 with no traffic, so the
    id reshaping invalidates no existing rows — every id from this release
    forward is simply the new recipe's.
    """

    def _build_content_hash(self, content: Content) -> str:
        """Compose the payload digest after agno's base content hash.

        Args:
            content: The upload's ``Content`` (metadata already corpus-stamped
                by the route before this is called).

        Returns:
            The service's content hash — agno's recipe, with the file_data
            payload folded in when the content carries bytes.
        """
        base = super()._build_content_hash(content)
        file_data = content.file_data
        if file_data is None or file_data.content is None:
            return base
        # Mirror agno's str/bytes tolerance (its filename-absent fallback does
        # the same encode); this service's routes always pass bytes.
        payload = (
            file_data.content.encode("utf-8")
            if isinstance(file_data.content, str)
            else file_data.content
        )
        return hashlib.sha256(
            f"{base}:{hashlib.sha256(payload).hexdigest()[:16]}".encode()
        ).hexdigest()


def url_ingest_reader():
    """The hardened single-page URL reader, or ``None`` when unavailable.

    The one reader every URL ingest rides (the upload route attaches it to
    the ``Content``, so agno's URL auto-detection can never route a fetch
    around it). ``public_only=True`` switches ``read``/``async_read`` from
    the raw crawl loop (``httpx.get(..., follow_redirects=True)``, no
    per-hop protection) to agno's ``public_fetch`` transport, which
    resolves DNS and requires EVERY answer to be a global address per hop
    (fail-closed), pins the validated IP to the connection while Host/SNI
    carry the hostname (DNS rebinding between check and connect is dead),
    and requires redirects to stay on the submitted origin — scheme
    included, which is why the upload route requires https (an ``http://``
    submission that redirects to ``https://`` could never be fetched).
    Work is bounded: at most 4 requests (3 followed redirects), a 4 MB
    body cap, identity content-encoding, standard ports only, no userinfo
    in the URL, 30s deadline.

    ``max_links=1`` (the one-page cap, Hady-Ahmed/tackui#260) is moot on
    this path — the hardened transport fetches exactly the submitted page
    by construction — but stays pinned so a future ``public_only`` flip
    cannot silently resurrect the crawl loop. Returns ``None`` when the
    agno website reader is not importable (stripped install): the upload
    route turns that into a clean 503 for URL ingest — never a silent
    factory-default fetch.
    """
    if WebsiteReader is None:
        return None
    return WebsiteReader(max_links=1, public_only=True)


def corpus_of(metadata: Optional[Dict[str, Any]]) -> Optional[str]:
    """Read a content row's corpus stamp (the inverse of :func:`corpus_stamp`).

    Args:
        metadata: The content row's metadata dict (as stored on the contents-db row).

    Returns:
        The stamped corpus name, or ``None`` when the row carries no stamp
        (rows written outside this service's routes).
    """
    if not metadata:
        return None
    value = metadata.get(CORPUS_METADATA_KEY)
    return value if isinstance(value, str) else None


def _is_duplicate_table_error(exc: Exception) -> bool:
    """Whether ``exc`` is the Postgres ``duplicate_table`` server error (SQLSTATE 42P07).

    The COMMITTED-CONFLICT flavor of the cold-start table-creation race: two
    concurrent first-use constructions both observe the shared table absent
    (agno's ``PgVector.create`` probes then creates — a TOCTOU window) and the
    loser's ``CREATE TABLE`` is answered with DuplicateTable — which happens
    when the winner's DDL was already committed. When the two DDLs OVERLAP
    (the winner's is still uncommitted), Postgres fails the loser with a
    unique violation on a catalog index instead — see
    :func:`_is_catalog_name_conflict`. The driver error arrives wrapped in
    SQLAlchemy's ``ProgrammingError`` (this service's engines are
    psycopg-backed via agno), so the code is read off the wrapped DBAPI error
    (``exc.orig``), falling back to the exception itself for an unwrapped
    driver error.

    WHY SQLSTATE, not a driver class or message text: the code is the
    dialect-stable Postgres contract for ``duplicate_table``, independent of
    error-message wording — matching on text would be fragile and
    locale-dependent. PRECONDITION: the read is the psycopg 3 surface
    (``.sqlstate``); a psycopg2-backed DSN would carry the same code at
    ``.pgcode`` and this guard would no-op — see the note at
    ``DUPLICATE_TABLE_SQLSTATE``.

    Args:
        exc: The exception raised by the construction (a
            ``sqlalchemy.exc.ProgrammingError`` in the raced shape).

    Returns:
        True when the error is the duplicate-table server error (the table
        now exists — construction may retry), False otherwise (re-raise).
    """
    candidates = (exc, getattr(exc, "orig", None))
    return any(
        getattr(candidate, "sqlstate", None) == DUPLICATE_TABLE_SQLSTATE
        for candidate in candidates
        if candidate is not None
    )


def _is_catalog_name_conflict(exc: Exception) -> bool:
    """Whether ``exc`` is the OVERLAPPING-DDL flavor of the cold-start race.

    When the winner's DDL is still uncommitted, Postgres does not answer the
    loser's ``CREATE TABLE`` with ``duplicate_table`` (42P07) — it blocks the
    loser on a catalog unique (name, namespace) index until the winner's
    statement resolves, and the loser then fails with unique_violation (23505).
    Empirically (pgvector/pgvector:pg16) the first insert to collide is the
    table's ROW TYPE in pg_type, so the loser dies on
    ``pg_type_typname_nsp_index``; ``pg_class_relname_nsp_index`` is the same
    benign shape (kept as defense), and the concurrent
    ``CREATE EXTENSION IF NOT EXISTS vector`` dies on
    ``pg_extension_name_index``. Either way the name conflict carries the same
    good news as 42P07 — the winner created the object — so the construction
    may retry. A DATA-level unique violation (any other constraint name, or
    none reported) is NOT this flavor and must propagate untouched.

    psycopg 3 surfaces the name at ``.diag.constraint_name`` on the driver
    error, which SQLAlchemy wraps as ``IntegrityError.orig`` — so the name is
    read the same way the SQLSTATE is (off ``exc`` and ``exc.orig``), and a
    missing ``diag``/attribute degrades to False.

    This predicate is calibrated to the construction path, whose guarded
    region is DDL-only (CREATE EXTENSION/SCHEMA/TABLE) — it keys on the
    constraint name alone, which is unforgeable there. It must NOT be
    reused on a data path: a data-path guard would additionally require
    ``sqlstate == "23505"``.

    Args:
        exc: The exception raised by the construction (a
            ``sqlalchemy.exc.IntegrityError`` in this raced shape).

    Returns:
        True when the error is a unique violation on one of the pinned catalog
        name-conflict indexes (the object now exists — construction may
        retry), False otherwise (re-raise).
    """
    for candidate in (exc, getattr(exc, "orig", None)):
        if candidate is None:
            continue
        constraint = getattr(getattr(candidate, "diag", None), "constraint_name", None)
        if constraint in CATALOG_NAME_CONFLICT_CONSTRAINTS:
            return True
    return False


def build_knowledge(
    component_id: str,
    db: BaseDb,
    embedder: Embedder,
    *,
    db_url: Optional[str] = None,
    name: Optional[str] = None,
) -> Knowledge:
    """Build a corpus's Knowledge instance — the mechanical construction both halves use.

    Constructed fresh per call — never shared or cached (see the module
    docstring: per-call key isolation, and the accepted one-round-trip
    construction cost). Construction probes the vector table and creates it —
    with the pgvector extension — on first use.

    The first-use probe is a TOCTOU check-then-create (agno's
    ``PgVector.create`` runs ``table_exists()`` then an unchecked
    ``Table.create``): two concurrent first-use constructions — two
    simultaneous runs, or a run racing the first upload on a fresh
    deployment — can both observe the table absent, and the loser's DDL
    fails in one of two flavors. When the winner's DDL was ALREADY
    COMMITTED, the loser's ``CREATE TABLE`` is answered with the
    ``duplicate_table`` server error (SQLSTATE 42P07); when the two DDLs
    OVERLAP (the winner's is still uncommitted), Postgres blocks the loser
    on a catalog unique (name, namespace) index and the loser fails with a
    unique_violation — empirically on the table's row type in pg_type
    (``pg_type_typname_nsp_index``; ``pg_class_relname_nsp_index`` kept as
    defense), and the concurrent ``CREATE EXTENSION`` racing the same way
    fails on ``pg_extension_name_index``. Both flavors carry the good news (the
    winner created the object), so they are absorbed with ONE retry of the
    construction (the retry's probe now finds the table present and skips
    creation). Any other failure propagates untouched — a real
    misconfiguration (an unreachable store, missing pgvector extension,
    permission denied) AND any data-level unique violation (a constraint
    name other than those catalog indexes) must reach the callers'
    existing degrade paths (dispatcher: run without retrieval; management
    routes: 503), never be masked by a retry.

    Args:
        component_id: The corpus's addressing key — the string the caller
            addresses this corpus by (the upload routes' path key; opaque to
            this service). Used as the instance name when ``name`` is None.
        db: The service's agno ``PostgresDb`` — the CONTENTS db (the
            ``ai.agno_knowledge`` rows agno keeps status/size/dates in).
        embedder: A fresh embedder carrying the caller's key (BYOK) — its
            ``dimensions`` type the pgvector column on first table creation.
        db_url: The vector store's Postgres DSN (defaults to ``DATABASE_URL``;
            the same Postgres the catalog and agno db live in — a separate
            store would only add an operational surface).
        name: Explicit Knowledge instance name override. The run-time attach
            passes the config's STORED name here — the reference is opaque
            and attached verbatim (the corpus was uploaded and stamped
            ``linked_to`` under exactly this string, so anything else would
            address an empty or foreign corpus); ``None`` names the corpus
            with ``component_id`` itself.

    Returns:
        A fresh, isolation-isolated ``CorpusKnowledge`` instance for the
        corpus (the service subclass whose ``_build_content_hash`` carries
        the #307 recipe — file_data bytes feed the identity).

    Raises:
        RuntimeError: No DSN is available (neither argument nor env).
        KnowledgeConfigError: Not raised here (the embedder is already built);
            see :func:`build_knowledge_for` for the parse-time variant.
    """
    from agno.db.postgres.engine import create_postgres_engine
    from agno.vectordb.pgvector import PgVector

    url = db_url or os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError(
            "No Postgres DSN for the knowledge vector store — pass db_url or set DATABASE_URL"
        )
    vector_db = PgVector(
        table_name=KNOWLEDGE_TABLE,
        schema=KNOWLEDGE_SCHEMA,
        db_engine=create_postgres_engine(url),
        embedder=embedder,
    )
    # URL ingest is ONE PAGE through ONE hardened reader, by decision
    # (Hady-Ahmed/tackui#260): the crawl loop's one slot went to the
    # submitted URL so #anchor fragments were never re-fetched; the
    # public-only transport (see :func:`url_ingest_reader`) now makes the
    # single-page shape structural — it fetches exactly the submitted URL,
    # so ``max_links`` never engages. The dict entry keeps every path that
    # resolves ``self.website_reader`` on the hardened reader, and the
    # upload route attaches the same reader to the Content so agno's URL
    # auto-detection (the factory sitemap crawl, the extension
    # pre-download) can never route a fetch around it (#251). FLIP-OFF:
    # multi-page crawling would mean dropping ``public_only`` — re-read
    # #260's trade-offs and #251's transport guarantees before doing so.
    readers = None
    if WebsiteReader is not None:
        readers = {"website": url_ingest_reader()}

    def _construct() -> Knowledge:
        """One construction attempt (the table is probed/created in ``__post_init__``)."""
        # The service subclass, not stock Knowledge: its ``_build_content_hash``
        # override is the #307 recipe (file_data bytes feed the identity) —
        # every corpus instance must carry it or the recipe is per-path drift.
        return CorpusKnowledge(
            name=name or component_id,
            vector_db=vector_db,
            content_db=db,
            isolate_vector_search=True,
            readers=readers,
        )

    try:
        return _construct()
    except (ProgrammingError, IntegrityError) as e:
        # The two race flavors (see the docstring): the committed-conflict
        # duplicate_table error, and the overlapping-DDL catalog name-conflict
        # unique violation. Any other failure — including a data-level unique
        # violation — propagates untouched.
        if not (_is_duplicate_table_error(e) or _is_catalog_name_conflict(e)):
            raise
        # The race loser's object already exists (the winner created it) — the
        # one retry re-probes and skips creation. Bounded: exactly one. The
        # vector store is reused (its engine is per-instance, already built),
        # and safely so: every agno call opens its own session/connection
        # (``create()``'s scoped session, ``table_exists()``'s per-call
        # inspection, ``Table.create``'s engine connection) and the pool
        # rolls connections back on return, so the retry never reuses the
        # aborted transaction's connection.
        log_warning(
            "knowledge: cold-start table-creation race lost — retrying the "
            "construction once (the concurrent winner created the shared table)"
        )
        return _construct()


def build_knowledge_for(
    component_id: str,
    db: BaseDb,
    api_key: Optional[str] = None,
    *,
    db_url: Optional[str] = None,
    name: Optional[str] = None,
) -> Knowledge:
    """Build a corpus's Knowledge instance with the platform's configured embedder.

    The BYOK specialization of :func:`build_knowledge`: the embedding
    MODEL comes from ``KNOWLEDGE_EMBEDDER`` (platform infrastructure) and the
    embedding KEY is whatever the caller passes — the upload route passes the
    creator's per-call key; the key-free management paths (list/delete) pass
    ``None`` and never embed, so no key is ever read or sent on those paths;
    the run-time attach (``dispatcher.plan_per_run_knowledge``) passes the
    RUNNER's per-run key. There is deliberately NO env-key fallback for the
    embedder: a missing key is a client-side error surfaced cleanly, never a
    silent platform-key spend.

    Args:
        component_id: The corpus's addressing key (used as the instance name
            when ``name`` is None — opaque, never derived or shape-validated).
        db: The service's agno ``PostgresDb`` (the contents db).
        api_key: The per-call embedding key, or ``None`` on key-free paths.
        db_url: The vector store's Postgres DSN (defaults to ``DATABASE_URL``).
        name: Explicit Knowledge instance name override (the run-time attach
            threads the config's stored name verbatim; ``None`` names the
            corpus with ``component_id`` itself).

    Returns:
        A fresh Knowledge instance for the corpus.

    Raises:
        KnowledgeConfigError: ``KNOWLEDGE_EMBEDDER`` is malformed — use-time,
            operator-readable, and never echoed back verbatim.
    """
    config = parse_embedder_config()
    embedder = _provider_embedder(config.provider, config.model, api_key)
    return build_knowledge(component_id, db, embedder, db_url=db_url, name=name)


# The bounded wait (#426 item 2) for the copy's advisory target lock, applied
# session-level on the copy's dedicated connection via ``SET lock_timeout`` —
# the copy's lock is a session lock granted on an autocommit connection, where
# ``set_config(..., is_local := true)`` is a NO-OP (the local setting reverts
# at the implicit transaction's immediate commit, before any wait it should
# bound), and ``SET`` cannot take bind parameters, so the trusted module
# constant is interpolated with ``psycopg.sql`` (``sql.Literal``). The
# connection lives exactly one copy call and closes in ``finally``, so a
# session-level setting outlives the copy only as long as the connection does.
# Value: 30s, mirroring the TS keyed-lock's 30s bounded-wait default
# (``KeyedLockUnavailableError`` → the same 503-retryable disposition the route
# maps below) — short enough that a wedged holder fails a copy fast, long
# enough that normal contention never trips it: a copy's transaction is short
# (two bulk INSERT..SELECTs between the checks), and the upload side holds the
# lock only for its embedding/processing window, so legitimate queuing stays
# well under a single timeout. Not env-configured: an operator tuning this
# means editing one constant next to the statement that consumes it.
CORPUS_LOCK_TIMEOUT = "30s"

# The transaction isolation the copy is ENFORCED to (#426 item 3, mechanism
# re-pinned after the orchestrator probe falsified the in-transaction lock
# shape), set via ``conn.set_isolation_level`` before the copy's transaction
# begins — psycopg then emits ``BEGIN ISOLATION LEVEL REPEATABLE READ``, which
# OVERRIDES an operator-supplied ``default_transaction_isolation`` DSN preset
# for this transaction. A first-statement fix is NOT workable: pg16 refuses an
# isolation change once a query or DML has run (SQLSTATE 25001), and the
# in-transaction statement forms each take a snapshot first —
# ``SELECT set_config('transaction_isolation', ...)`` 25001s on its own
# SELECT — so only a bare ``SET LOCAL`` as the literal first statement would
# be honored, and any statement ordered before it silently defeats it. The
# connect-kwarg variant is equally unavailable: psycopg rejects
# ``connect(..., isolation_level=...)`` as an invalid connection option. The
# driver-level BEGIN is order-independent and strictly more robust, so
# enforcement lives there.
#
# WHY REPEATABLE READ — and why it is now the correct level rather than the
# enemy it was under the #425 in-transaction-lock shape: enforcement alone
# never made the under-lock re-check truthful. Under RR a transaction's
# snapshot is born at its FIRST read, and the probe (pgvector:pg16, psycopg,
# table truncated per case; a rival commits one row after the candidate's
# pre-statements) established that any snapshot-requiring statement —
# including the advisory-lock SELECT itself — freezes the snapshot at
# statement start, BEFORE an awaited grant. An in-transaction lock therefore
# can never let the re-check see the holder's commit: the snapshot pre-dates
# the grant, the holder's rows are invisible, and the copy merges silently.
# The re-pinned mechanism makes the ORDERING carry the correctness: the
# exclusive session lock is granted on the autocommit connection (whose
# statements take no lasting snapshot) BEFORE the transaction begins, so the
# transaction's first read — the under-lock re-check — is where the RR
# snapshot is born, post-grant, seeing the holder's just-committed rows. The
# frozen snapshot is then the copy body's guarantee: the id map and both
# INSERT..SELECTs read one instant, so a concurrent source deletion cannot
# strand the copy between statements. Module-level so the tests can break the
# enforcement (patch to ``None`` → psycopg emits a plain ``BEGIN`` and the
# session default applies) and watch the pinned behaviors fail.
COPY_TXN_ISOLATION = IsolationLevel.REPEATABLE_READ


class CorpusCopyStateError(ValueError):
    """A corpus-copy precondition the store itself answers.

    The route maps the two concrete states to 404 / 409 — they carry no
    client-safe message of their own (the route names the corpus).
    """


class SourceCorpusMissing(CorpusCopyStateError):
    """``copy_corpus``'s source addresses no rows in either store.

    A corpus exists ONLY as the rows stamped with its name — a corpus with
    none is indistinguishable from one that never existed, so "missing" and
    "empty" are one state and this is the 404. The nearest representable
    "empty corpus" copy is a source whose documents all failed to embed: its
    contents rows exist, copy over with ``copied: 0``.
    """


class TargetCorpusExists(CorpusCopyStateError):
    """``copy_corpus``'s target already addresses rows.

    Raised three ways — 409 at the route each time; the caller always picks
    a fresh name. The pre-lock fast-path check answers the sequential case.
    The under-lock re-check (#419) answers the concurrent one: copies into
    one target serialize on the target's advisory SESSION lock (granted
    before the copy's transaction begins), so whichever writer blocks
    re-checks after the winner commits and rolls back clean —
    DIFFERENT sources included (the both-commit silent merge this error
    previously could not catch). The re-check is truthful because it is the
    copy transaction's first read: the REPEATABLE READ snapshot is born
    there, post-grant, and sees the winner's rows. The unique-violation
    backstop remains as defense in depth for a same-source race whose
    writer reached the inserts anyway (the deterministic copied ids collide
    with the winner's rows).
    """


class CorpusLockWaitTimeout(Exception):
    """The copy's bounded wait for the target's advisory lock expired (#426 item 2).

    Transient contention, NOT a corpus-state answer (hence outside
    :class:`CorpusCopyStateError`): the holder was still mid-transaction when
    ``lock_timeout`` fired, so the copy rolled back with nothing written and
    may simply be retried. The route maps this to 503 with a retryable
    detail — the same disposition the TS keyed-lock gives its bounded-wait
    contention — never 409 (a caller whose target truly exists gets the
    deterministic :class:`TargetCorpusExists` instead).
    """


@dataclass(frozen=True)
class CopyCorpusResult:
    """The corpus copy's counts — the copy route's response body.

    ``copied``: vector rows moved into the target. ``dropped``: source-side
    orphan vector rows the copy SKIPPED — rows carrying the source's
    ``linked_to`` containment whose ``content_id`` matches no contents row of
    the source (their chunks still surface in the source's own search, but no
    contents row exists to join them to). The operator decision
    (Hady-Ahmed/tackui#420): the drop STAYS — synthesizing contents rows would
    fabricate name/status metadata the source never had and surface ghost
    entries in the installer's doc list, and aborting would convert a cosmetic
    anomaly into a failed install — but it is OBSERVABLE: ``dropped`` is
    computed inside the copy's own REPEATABLE READ transaction (see
    :func:`copy_corpus`'s ORPHANS paragraph for why the arithmetic is
    snapshot-exact), and the caller (tackui's install flow) may log
    ``dropped > 0`` as an anomaly signal.
    """

    copied: int
    dropped: int


def _table_exists(conn, schema: str, table: str) -> bool:
    """Whether ``schema.table`` exists (the stores are lazy first-use creations)."""
    row = conn.execute(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = %s AND table_name = %s",
        (schema, table),
    ).fetchone()
    return row is not None


def _corpus_exists(conn, corpus: str) -> bool:
    """Whether any row in either store carries ``corpus`` as its corpus name.

    The same scoping the module's own addressing uses: the contents db filters
    by the ``linked_to`` COLUMN (agno's ``get_knowledge_contents``), the vector
    table by the ``linked_to`` metadata key (agno's isolation filter is the
    JSONB containment ``meta_data @> {"linked_to": name}``).
    """
    if _table_exists(conn, KNOWLEDGE_CONTENTS_SCHEMA, KNOWLEDGE_CONTENTS_TABLE):
        row = conn.execute(
            f"SELECT EXISTS (SELECT 1 FROM {KNOWLEDGE_CONTENTS_SCHEMA}.{KNOWLEDGE_CONTENTS_TABLE}"
            " WHERE linked_to = %s)",
            (corpus,),
        ).fetchone()
        if row[0]:
            return True
    if _table_exists(conn, KNOWLEDGE_SCHEMA, KNOWLEDGE_TABLE):
        row = conn.execute(
            f"SELECT EXISTS (SELECT 1 FROM {KNOWLEDGE_SCHEMA}.{KNOWLEDGE_TABLE}"
            " WHERE meta_data @> jsonb_build_object('linked_to', %s::text))",
            (corpus,),
        ).fetchone()
        if row[0]:
            return True
    return False


def _corpus_vector_count(conn, corpus: str) -> int:
    """The corpus's vector-row count under the copy's own containment predicate.

    The SAME ``meta_data @> {"linked_to": name}`` scoping the vector copy's
    join filters by (:func:`_copy_vector_rows`) — and it is called inside the
    copy's REPEATABLE READ transaction, so it counts the same frozen snapshot
    the copy body reads. Sharing the predicate and the snapshot is what makes
    the dropped arithmetic exact: every row the predicate counts either joins
    a copied contents row (counted in ``copied``) or does not (an orphan), and
    the join is functional (the map's old ids are the contents table's primary
    key — at most one match per row), so ``dropped = total - copied`` is the
    orphan count and nothing else. No table-existence guard on purpose: this
    only runs after :func:`_corpus_exists` answered for the corpus, and any
    source row at all implies the vector table exists (uploads construct the
    Knowledge instance — table probe/creation included — before any row is
    written; a mapping-less all-orphan source exists by vector rows alone,
    which is the table's own rows).

    Args:
        conn: The copy's connection (inside its transaction).
        corpus: The corpus name (the ``linked_to`` containment value).

    Returns:
        The vector-row count.
    """
    row = conn.execute(
        f"SELECT count(*) FROM {KNOWLEDGE_SCHEMA}.{KNOWLEDGE_TABLE}"
        " WHERE meta_data @> jsonb_build_object('linked_to', %s::text)",
        (corpus,),
    ).fetchone()
    return int(row[0])


def _copied_identity(old_contents_id: str, target: str) -> Tuple[str, str]:
    """A copied row's fresh identity — ``(new contents id, new content hash)``.

    The copy MUST take a fresh content hash, not the source's true one:
    agno's upsert path deletes by content hash unfiltered by corpus, so a
    hash-shared copy's vectors would be stripped by a source-side
    re-upload — and a vectorless document has no stored hash to reuse at
    all (the contents row keeps only the hashed id; upload bytes never
    persist). So the copy derives a domain-separated digest of the source
    row's id and the target name instead. The digest is unique per
    (row, target) and deterministic across retries, and it threads BOTH
    tables so the copied vector rows join their copied contents row exactly
    the way an upload's do (contents id == ``generate_id(content_hash)``).
    """
    new_hash = hashlib.sha256(f"{old_contents_id}:{target}".encode()).hexdigest()
    return generate_id(new_hash), new_hash


def _corpus_contents_ids(conn, corpus: str) -> set:
    """The corpus's own contents-row ids (its ``ai.agno_knowledge`` half).

    The dedupe merge's presence probe: a source contents row whose DERIVED
    id (:func:`_copied_identity`) is already here was copied (or merged)
    before — its re-merge must skip it, contents row and vectors alike.
    Table-existence guarded (the stores are lazy first-use creations): a
    corpus whose table does not exist yet has no ids.
    """
    if not _table_exists(conn, KNOWLEDGE_CONTENTS_SCHEMA, KNOWLEDGE_CONTENTS_TABLE):
        return set()
    rows = conn.execute(
        f"SELECT id FROM {KNOWLEDGE_CONTENTS_SCHEMA}.{KNOWLEDGE_CONTENTS_TABLE} WHERE linked_to = %s",
        (corpus,),
    ).fetchall()
    return {row[0] for row in rows}


def _corpus_vector_hashes(conn, corpus: str) -> set:
    """The corpus's own vector rows' ``content_hash`` values.

    The dedupe merge's other presence probe — the issue's named dedupe key
    (``content_hash`` is a column on ``builder_knowledge``): a source vector
    row whose DERIVED hash (:func:`_copied_identity`) is already here was
    copied (or merged) before. Table-existence guarded like the ids probe.
    """
    if not _table_exists(conn, KNOWLEDGE_SCHEMA, KNOWLEDGE_TABLE):
        return set()
    rows = conn.execute(
        f"SELECT content_hash FROM {KNOWLEDGE_SCHEMA}.{KNOWLEDGE_TABLE}"
        " WHERE meta_data @> jsonb_build_object('linked_to', %s::text)",
        (corpus,),
    ).fetchall()
    return {row[0] for row in rows}


def _source_vector_count_for_contents(conn, source: str, old_ids: List[str]) -> int:
    """The source's vector rows whose ``content_id`` is in ``old_ids``.

    The dedupe merge's ``dropped`` correction: a merge's ``copied`` count
    only covers the KEPT rows' vectors, so the plain copy's orphan
    arithmetic (``total - copied``) would misread the DEDUPED rows — whose
    contents rows exist in the source — as orphans. This counts them
    separately so ``dropped`` stays exactly the source-side orphan count.
    Vector-table-existence is implied: nonempty ``old_ids`` means the
    source's contents query returned rows, and a contents row exists only
    where the table does.
    """
    if not old_ids:
        return 0
    row = conn.execute(
        f"SELECT count(*) FROM {KNOWLEDGE_SCHEMA}.{KNOWLEDGE_TABLE}"
        " WHERE meta_data @> jsonb_build_object('linked_to', %s::text) AND content_id = ANY(%s::text[])",
        (source, old_ids),
    ).fetchone()
    return int(row[0])


def _copy_contents_rows(
    conn, source: str, target: str, *, skip: Optional[FrozenSet[str]] = None
) -> List[Tuple[str, str, str]]:
    """Copy the source corpus's contents rows into the target; return the id map.

    Every column copies verbatim except ``linked_to`` (the target's) and the
    ``corpus`` stamp in ``metadata`` (the target's — the same corpus-ownership
    encoding the upload route stamps, and what makes the copied rows pass the
    target's own delete-route foreign-corpus check). Returns one
    ``(old_contents_id, new_contents_id, new_content_hash)`` tuple per copied
    row — the vector copy joins on it.

    ``skip`` (the dedupe merge's partition, #436): old contents ids whose
    derived identity is already in the target — their rows copy NOTHING
    (contents and vectors skip together; the mapping is the single skip
    point). ``None`` — the plain copy — is the unchanged behavior.
    """
    rows = conn.execute(
        f"SELECT id FROM {KNOWLEDGE_CONTENTS_SCHEMA}.{KNOWLEDGE_CONTENTS_TABLE} WHERE linked_to = %s",
        (source,),
    ).fetchall()
    if skip is not None:
        rows = [row for row in rows if row[0] not in skip]
    mapping = [(row[0], *_copied_identity(row[0], target)) for row in rows]
    if not mapping:
        return []
    conn.execute(
        f"""
        INSERT INTO {KNOWLEDGE_CONTENTS_SCHEMA}.{KNOWLEDGE_CONTENTS_TABLE}
            (id, name, description, metadata, type, size, linked_to, access_count,
             status, status_message, created_at, updated_at, external_id, user_id)
        SELECT m.new_id, k.name, k.description,
               COALESCE(k.metadata, '{{}}'::jsonb) || jsonb_build_object('corpus', %s::text),
               k.type, k.size, %s, k.access_count, k.status, k.status_message,
               k.created_at, k.updated_at, k.external_id, k.user_id
        FROM {KNOWLEDGE_CONTENTS_SCHEMA}.{KNOWLEDGE_CONTENTS_TABLE} k
        JOIN unnest(%s::text[], %s::text[]) AS m(old_id, new_id) ON k.id = m.old_id
        WHERE k.linked_to = %s
        """,
        (target, target, [m[0] for m in mapping], [m[1] for m in mapping], source),
    )
    return mapping


def _copy_vector_rows(conn, source: str, target: str, mapping: List[Tuple[str, str, str]]) -> int:
    """Copy the source corpus's vector rows into the target; return the copied row count.

    Chunk text, embedding, usage, name, filters and timestamps copy verbatim
    server-side (the embedding never round-trips through Python); ``linked_to``
    flips to the target. ``content_hash``/``content_id`` take the copied
    contents row's identity from the map — the join keys every later per-row
    delete and the KB cascade resolve by. Vector rows whose ``content_id``
    matches no copied contents row (source-side orphans) are not copied: the
    join is scoped BOTH by the corpus containment predicate (``meta_data @>
    {"linked_to": source}``) AND by the map's contents ids, so an orphan
    cannot leak in through a content-id collision with a foreign corpus's
    contents row either. The drop is REPORTED, not silent (#420): the copy's
    result counts these rows in ``dropped`` — :func:`copy_corpus` derives it
    snapshot-exactly as the source's containment-scoped total (the same
    predicate this join filters by, counted inside the same transaction) minus
    this helper's copied count. Their chunks still surface in the source's own
    search (agno's isolation is the ``linked_to`` containment alone); this
    service's own write paths do not produce orphans.
    """
    if not mapping:
        return 0
    cursor = conn.execute(
        f"""
        INSERT INTO {KNOWLEDGE_SCHEMA}.{KNOWLEDGE_TABLE}
            (id, name, meta_data, filters, content, embedding, usage,
             content_hash, content_id, user_id, created_at, updated_at)
        SELECT
            md5(b.id || '_' || m.new_hash),
            b.name,
            b.meta_data || jsonb_build_object('linked_to', %s::text),
            b.filters,
            b.content,
            b.embedding,
            b.usage,
            m.new_hash,
            m.new_id,
            b.user_id,
            b.created_at,
            b.updated_at
        FROM {KNOWLEDGE_SCHEMA}.{KNOWLEDGE_TABLE} b
        JOIN unnest(%s::text[], %s::text[], %s::text[]) AS m(old_id, new_id, new_hash)
            ON b.content_id = m.old_id
        WHERE b.meta_data @> jsonb_build_object('linked_to', %s::text)
        """,
        (
            target,
            [m[0] for m in mapping],
            [m[1] for m in mapping],
            [m[2] for m in mapping],
            source,
        ),
    )
    return cursor.rowcount


def copy_corpus(
    source: str, target: str, *, db_url: str, dedupe: bool = False
) -> CopyCorpusResult:
    """Row-copy the ``source`` corpus into the ``target`` corpus — no re-embedding.

    The install-time KB copy (catalog templates whose knowledge base is
    shared): the installer gets a frozen corpus they own. Every contents row
    and every vector chunk of ``source`` lands in ``target`` with a fresh
    identity (see :func:`_copied_identity`) and the target's ``linked_to``/
    ``corpus`` stamps — chunk text, embeddings, usage and dates verbatim, and
    ZERO embedding calls: one embedder per deployment means every vector in
    the shared table came from the same model, so a copy never re-embeds or
    re-chunks. The one exception is a source-side ORPHAN vector row (a chunk
    carrying the source's containment but matching no contents row): it is
    skipped and REPORTED in the result's ``dropped`` — see ORPHANS below.

    MERGE MODE — ``dedupe=True`` (#436), the builder-sync "bring in the
    author's new documents" merge. The target is NOT required to be fresh:
    it is the INSTALLER's existing corpus (their own storage key — the
    ``linked_to`` every merged row carries; no ref changes, no new KB
    entity). Rows whose derived identity (:func:`_copied_identity`, the SAME
    derivation the install copy ran with this very target name) is already
    in the target SKIP — keyed by the target contents-table id OR the
    target vector table's ``content_hash`` (the issue's dedupe key), either
    half alone being enough, so a partially-vectorless target still skips
    exactly its already-merged rows and never violates a primary key.
    Because the derivation is deterministic per (source row, target), an
    install-copied corpus and its re-merge dedupe EXACTLY: surviving source
    rows re-derive the same hashes they landed with, so only rows the
    author added since install copy. The merge is ADDS-ONLY by construction
    — nothing in the target is ever deleted or rewritten (the installer's
    own documents are untouchable; deletion propagation does not exist on
    purpose) — and re-running it converges (idempotent for present hashes).
    A target with no rows (or none at all — the empty-slot copy) merges as
    a full copy. ``dropped`` stays the source-side ORPHAN count: the
    deduped rows (whose source contents rows exist) are subtracted
    separately (:func:`_source_vector_count_for_contents`), so the plain
    arithmetic ``total - copied`` cannot misread them as orphans. The
    embedder question is deliberately NOT verified here: vector rows carry
    no model stamp (embeddings are opaque vectors; the model is
    platform-fixed per deployment and the per-corpus contracts live
    caller-side in the requirements snapshots), so this store cannot know
    what embedded either corpus — the refusal gate is the CALLER's (the web
    sync route compares the two contracts before ever calling with
    ``dedupe``), and a merge that arrives here trusts it. No heuristic is
    invented server-side.

    The lock discipline is the copy's own, unchanged: the session-level
    EXCLUSIVE advisory lock on the target name is granted BEFORE the
    transaction begins, the transaction is ENFORCED REPEATABLE READ, and in
    merge mode the dedupe presence probes are the transaction's FIRST
    reads — the RR snapshot is born there, post-grant, so a writer that
    queued behind this merge sees the just-committed rows of the winner
    exactly as the plain copy's re-check does (the same #419 ordering
    argument, re-proven for the dedupe read): two concurrent merges of one
    source into one target therefore serialize into exactly one copy's
    rows, and a merge racing a plain copy converges without corruption.

    ORPHANS — the drop is kept and made OBSERVABLE (#420's operator decision).
    The vector copy's join (:func:`_copy_vector_rows`) copies only the rows
    whose ``content_id`` matches a copied contents row, so a pathological
    source's orphan vector rows are skipped — while their chunks still surface
    in the source's own search (agno's isolation is the ``linked_to``
    containment alone), so the copy is deliberately NOT a byte-faithful
    snapshot of such a source. The alternatives are rejected: synthesizing
    contents rows would fabricate name/status metadata the source never had
    (ghost entries in the installer's doc list), and aborting would convert a
    cosmetic anomaly into a failed install. What the result reports instead is
    the skip, as ``dropped``: the source's vector-row count under the SAME
    containment predicate the join filters by (:func:`_corpus_vector_count`),
    counted INSIDE this transaction — the same frozen snapshot the copy body
    reads — minus the rows the join actually copied. The arithmetic is
    snapshot-exact: every counted row either joins (counted in ``copied``) or
    does not (an orphan); the join is functional (the id map's old ids are the
    contents table's primary key, so at most one match per row); and a source
    vector row whose contents row exists but was not copied cannot exist — the
    contents copy takes EVERY contents row of the source from the same
    snapshot (:func:`_copy_contents_rows` selects all of them to build the
    map). ``dropped: 0`` is the common case — this service's own write paths
    produce no orphans (uploads create the contents row first; deletes keep
    it as the retry anchor when the vector delete fails).

    ONE transaction covers the copy body: both inserts and the under-lock
    re-check share the connection and commit together — any failure rolls
    back and leaves no partial target reachable. The transaction is ENFORCED
    REPEATABLE READ (#426 item 3, mechanism re-pinned after the orchestrator
    probe falsified the first shape): ``conn.set_isolation_level`` before
    the transaction begins makes psycopg emit ``BEGIN ISOLATION LEVEL
    REPEATABLE READ``, overriding an operator-supplied
    ``default_transaction_isolation`` DSN preset. (A first-statement
    ``SET LOCAL transaction_isolation`` is not a workable enforcement: pg16
    refuses an isolation change once a query or DML has run, and the
    in-transaction statement forms each take a snapshot first —
    ``SELECT set_config(...)`` 25001s on its own SELECT — leaving only a
    bare ``SET LOCAL`` as the literal first statement, which any statement
    ordered before it would silently defeat. The driver-level BEGIN is
    order-independent.)

    CONCURRENCY — the lock is a SESSION-LEVEL EXCLUSIVE advisory lock on the
    target name, granted BEFORE the transaction begins (#419, mechanism
    re-pinned). The order is load-bearing and is why REPEATABLE READ is the
    enforced level rather than the enemy it was under the in-transaction
    lock: under RR a transaction's snapshot is born at its FIRST read, and
    the probe (pgvector:pg16, psycopg; table truncated per case; a rival
    commits one row after the candidate's pre-statements) established that
    any snapshot-requiring statement — including the advisory-lock SELECT
    itself — freezes the snapshot at statement start, BEFORE an awaited
    grant. An in-transaction lock could therefore never let the re-check
    see the holder's commit: the snapshot would pre-date the grant, the
    holder's rows would be invisible, and the copy would merge silently
    (the #425 hole). Granting the lock on the autocommit connection first —
    whose statements take no lasting snapshot — and only then beginning the
    transaction makes the re-check the transaction's first read: the RR
    snapshot is born there, POST-GRANT, so it sees the previous holder's
    just-committed rows and answers :class:`TargetCorpusExists` truthfully
    ("was created concurrently" — genuinely accurate now, since the pre-lock
    fast path already answered the sequential case). The same frozen
    snapshot is the copy body's guarantee: the id map and both
    INSERT..SELECTs read ONE instant, so a source row deleted mid-copy
    cannot strand the copy between statements — every row the snapshot saw
    copies, consistently, or nothing does. The lock serializes concurrent
    copies into one target, mutual exclusion against the upload path's
    session-level shared twin (:func:`corpus_write_lock`) on the same
    ``hashtext`` key included — one advisory tag namespace across session
    and transaction scopes, so session-exclusive, transaction-exclusive and
    shared shapes all conflict on it as their modes dictate. The copied ids
    are deterministic (source-row-id + target digest), so a same-source
    race whose writer somehow reached the inserts anyway would collide as a
    unique violation on the loser — the backstop below still raises it as
    :class:`TargetCorpusExists` (post-lock this is defense in depth: the
    lock resolves the race before the inserts).

    EVERY writer to a corpus name serializes on that same lock (#426 item 1):
    the upload path takes the lock's session-level shared twin
    (:func:`corpus_write_lock`) across its whole processing window, so a copy
    racing an upload blocks until the upload's rows are committed and the
    re-check answers :class:`TargetCorpusExists` — the copy-vs-upload
    silent-merge window is closed the same way copy-vs-copy was.

    The sequential 404/409 fast paths run BEFORE any lock round-trip
    (#418's zero-lock-round-trip discipline): the source-exists check
    answers :class:`SourceCorpusMissing` and the target-exists check
    :class:`TargetCorpusExists` in autocommit on this same connection, so
    the sequential cases never wait on a lock. They are fast paths only —
    the authoritative target check is the under-lock re-check above, and
    404-before-409 precedence is unchanged.

    The lock wait is BOUNDED (#426 item 2): ``SET lock_timeout`` applies
    :data:`CORPUS_LOCK_TIMEOUT` to this dedicated connection — the
    advisory-lock wait and any in-transaction lock wait the inserts
    encounter alike — so a wedged holder fails the copy with
    :class:`CorpusLockWaitTimeout` (the route maps it to a retryable 503)
    instead of hanging the request. The setting is session-level on
    purpose: ``set_config(..., is_local := true)`` is a NO-OP on the
    autocommit connection the lock is granted on (the local setting reverts
    at the implicit transaction's immediate commit — #426's own docstring
    documented that trap), and this connection lives exactly one copy call,
    closed in ``finally`` — the setting cannot leak to any other user.

    Release is explicit and ordered: the transaction commits, THEN
    ``pg_advisory_unlock`` releases the session lock (best-effort — an
    unlock failure never masks the copy result, mirroring
    :func:`corpus_write_lock`'s swallow hygiene; a session lock also dies
    with its connection, so a close without a clean unlock still releases),
    and ``conn.close()`` runs in ``finally`` on every path — an exception
    inside the transaction rolls it back first (``conn.transaction()``
    owns the BEGIN/COMMIT/ROLLBACK), then unwinds through the same
    best-effort unlock and close.

    Args:
        source: The corpus to copy (addressed verbatim, as everywhere here).
        target: The corpus to copy INTO. Plain mode requires it to be FRESH
            (the caller always picks a never-used name); merge mode
            (``dedupe``) allows — and usually requires — it to be the
            INSTALLER's own, already-populated corpus.
        db_url: The Postgres DSN (the route resolves it via ``_db_url`` — the
            same DSN the vector store and contents db live in).
        dedupe: Merge mode (#436) — skip rows whose derived identity is
            already in the target, never remove anything, and allow an
            existing (or empty-slot) target. Default ``False``: the plain
            copy's behavior is byte-for-byte unchanged.

    Returns:
        :class:`CopyCorpusResult` — ``copied`` (the vector rows moved) and
        ``dropped`` (the source-side orphan vector rows skipped; see ORPHANS
        above). The copy route reports both in its response body; nothing
        consumes them critically.

    Raises:
        SourceCorpusMissing: The source addresses no rows (404 at the route).
        TargetCorpusExists: Plain mode — the target already does, or raced
            into existence mid-copy (409 at the route). Merge mode never
            raises it from the checks (the target may exist); the unique-
            violation backstop remains defense in depth for a writer that
            never took the lock.
        CorpusLockWaitTimeout: The bounded advisory-lock wait expired (503
            retryable at the route).
        psycopg errors: Propagate untouched (the route degrades 503; the
            transaction has already rolled back).
    """
    import psycopg
    from psycopg import sql

    conn = psycopg.connect(db_url, autocommit=True)
    lock_held = False
    try:
        # Sequential fast paths, PRE-LOCK, in autocommit on this dedicated
        # connection (#418's zero-lock-round-trip discipline preserved): the
        # source check answers 404 with no lock round-trip at all. In merge
        # mode the TARGET check is skipped — the target may (and usually
        # does) exist; that is the merge. Autocommit statements take no
        # lasting snapshot, so nothing here constrains the transaction's
        # REPEATABLE READ snapshot below. Fast paths only — the plain
        # mode's authoritative target check remains the under-lock
        # re-check, and 404-before-409 precedence is unchanged.
        if not _corpus_exists(conn, source):
            raise SourceCorpusMissing(f"corpus {source!r} addresses no rows")
        if not dedupe and _corpus_exists(conn, target):
            raise TargetCorpusExists(f"corpus {target!r} already addresses rows")
        # Bounded wait (#426 item 2), SESSION-level: ``SET`` is a utility
        # statement — it takes no snapshot and cannot take bind parameters,
        # so the trusted module constant is interpolated with ``sql.Literal``
        # (monkeypatchable: the constant is read at call time). Session-level
        # on purpose: ``set_config(..., is_local := true)`` is a NO-OP on an
        # autocommit connection, and this setting must reach the advisory
        # wait below AND any in-transaction lock wait (a wedged holder fails
        # the copy fast instead of hanging the request).
        conn.execute(sql.SQL("SET lock_timeout = {}").format(sql.Literal(CORPUS_LOCK_TIMEOUT)))
        # The session-EXCLUSIVE advisory lock on the TARGET name (#419,
        # mechanism re-pinned): granted BEFORE the transaction begins, so the
        # RR snapshot it precedes is born post-grant (see COPY_TXN_ISOLATION
        # for the probe evidence and copy_corpus's docstring for the order's
        # load-bearing role). Blocks until granted; lock_timeout bounds the
        # wait. The key is hashtext(target) — a text-keyed int4 lock (one
        # advisory tag namespace shared with corpus_write_lock's session
        # SHARED twin and every transaction-scoped form on the same key, so
        # the modes conflict exactly as their shapes dictate), and the
        # re-check, not the key's uniqueness, is what decides existence:
        # even a hash collision with some future lock could only cost a
        # wait, never a wrong answer.
        conn.execute("SELECT pg_advisory_lock(hashtext(%s))", (target,))
        lock_held = True
        # ENFORCED isolation (REPEATABLE READ), set BEFORE the transaction
        # begins — set_isolation_level refuses an in-progress transaction
        # (a loud psycopg ProgrammingError, so the enforcement cannot be
        # silently skipped by a misplaced refactor), and no transaction is
        # in progress here: the connection is autocommit and the statements
        # above each committed on execution. psycopg's BEGIN then carries
        # the level explicitly, overriding the session/DSN default for this
        # transaction. See COPY_TXN_ISOLATION for why the value is RR and
        # why the lock-first order is what makes the re-check truthful.
        if COPY_TXN_ISOLATION is not None:
            conn.set_isolation_level(COPY_TXN_ISOLATION)
        # ONE transaction for the copy body: ``conn.transaction()`` on the
        # autocommit connection opens the explicit transaction (its BEGIN
        # carries the enforced isolation level), commits on clean exit and
        # rolls back on any exception — and the connection itself stays in
        # autocommit mode, so the unlock below runs outside any transaction.
        with conn.transaction():
            # The transaction's FIRST read (including the information-schema
            # probes inside the helpers) — the REPEATABLE READ snapshot is
            # born HERE, post-grant, so it sees the previous lock holder's
            # just-committed rows. In plain mode that first read is the
            # under-lock target re-check, which exits as
            # TargetCorpusExists with nothing written when a concurrent
            # creator won. In MERGE mode it is the dedupe presence probes
            # below — the same post-grant truthfulness applies: a writer
            # that queued behind this merge reads its committed rows and
            # skips them (no double-copy under any isolation). Every later
            # statement (the id map, the vector-row count, both
            # INSERT..SELECTs) reads the same frozen snapshot — a source
            # row deleted mid-copy cannot strand the copy.
            if dedupe:
                # MERGE (#436): the presence probes are the snapshot's birth
                # point. A row skips when EITHER half of its derived
                # identity is present — the contents id (the copied row's
                # join key) or the vector table's content_hash (the issue's
                # named dedupe key) — so a prior merge's rows skip as a
                # whole and a primary-key collision is impossible by
                # construction.
                target_contents_ids = _corpus_contents_ids(conn, target)
                target_vector_hashes = _corpus_vector_hashes(conn, target)
            else:
                if _corpus_exists(conn, target):
                    raise TargetCorpusExists(f"corpus {target!r} was created concurrently")
            # The dedupe partition (merge mode only): each source row's
            # derived identity (old id → new id, new hash — the SAME
            # derivation the install copy ran with this target name) is
            # checked against the target's presence sets. Plain mode skips
            # nothing and the call below stays the bare shape — unchanged
            # behavior, and the test monkeypatches that wrap the contents
            # helper keep their signature.
            skip_ids: Optional[FrozenSet[str]] = None
            if dedupe:
                skip_ids = frozenset(
                    old_id
                    for old_id, new_id, new_hash in (
                        (old_id, *_copied_identity(old_id, target))
                        for old_id in (
                            row[0]
                            for row in conn.execute(
                                f"SELECT id FROM {KNOWLEDGE_CONTENTS_SCHEMA}.{KNOWLEDGE_CONTENTS_TABLE} WHERE linked_to = %s",
                                (source,),
                            ).fetchall()
                        )
                    )
                    if new_id in target_contents_ids or new_hash in target_vector_hashes
                )
            if skip_ids is None:
                mapping = _copy_contents_rows(conn, source, target)
            else:
                mapping = _copy_contents_rows(conn, source, target, skip=skip_ids)
            # The dropped arithmetic (#420) reads the SAME frozen snapshot the
            # copy body reads: the source's containment-scoped vector rows,
            # counted here, minus the rows the join below copies — see the
            # ORPHANS paragraph in the docstring for why that is exact. In
            # merge mode the DEDUPED rows (whose source contents rows exist
            # — they are not orphans) are subtracted separately, so
            # ``dropped`` stays the orphan count exactly.
            source_vector_total = _corpus_vector_count(conn, source)
            copied = _copy_vector_rows(conn, source, target, mapping)
            deduped = (
                _source_vector_count_for_contents(conn, source, sorted(skip_ids))
                if skip_ids is not None
                else 0
            )
            dropped = source_vector_total - copied - deduped
        # The transaction committed; the result rides past the release below.
        return CopyCorpusResult(copied=copied, dropped=dropped)
    except psycopg.errors.IntegrityError as e:
        # A unique violation (23505) is the concurrent-copy race: the
        # winner's rows committed, the loser's deterministic ids collide —
        # the target exists either way, 409. Any other integrity failure is
        # a data error, not a concurrent creation — re-raise it for the
        # route's 503 instead of misreporting it as a collision. Post-lock
        # (#419) same-target copies resolve at the re-check before the
        # inserts, so this backstop is defense in depth for a writer that
        # never took the lock.
        if e.sqlstate == "23505":
            raise TargetCorpusExists(f"corpus {target!r} was created concurrently") from e
        raise
    except psycopg.errors.LockNotAvailable as e:
        # The bounded wait expired (#426 item 2): the holder was still
        # holding when CORPUS_LOCK_TIMEOUT fired — the session-lock wait
        # itself, or an in-transaction lock wait it also arms — transient
        # contention, a clean retry case, translated OFF psycopg's error
        # hierarchy so the route's OperationalError branch (which
        # LockNotAvailable subclasses) cannot misreport it as "storage is
        # unreachable". The transaction (if one was open) has already been
        # rolled back by the conn.transaction() exit unwinding this
        # exception.
        raise CorpusLockWaitTimeout(
            f"corpus {target!r} is busy — the write-lock wait timed out "
            f"after {CORPUS_LOCK_TIMEOUT}; nothing was written"
        ) from e
    finally:
        # Release and close on EVERY path, in order: the transaction has
        # already committed (success) or rolled back (any exception exit of
        # conn.transaction()), so the session lock outliving it is the only
        # thing left to release — explicitly, best-effort, mirroring
        # corpus_write_lock's hygiene: never let a dead-connection unlock
        # error mask the copy's own failure (or its result). The lock is
        # only requested after the fast paths, so a fast-path refusal has
        # nothing to release. The close is the real safety net regardless:
        # a session lock dies with its connection.
        if lock_held:
            try:
                conn.execute("SELECT pg_advisory_unlock(hashtext(%s))", (target,))
            except Exception:
                pass
        conn.close()


@contextmanager
def corpus_write_lock(corpus: str, *, db_url: str):
    """The upload side's half of the corpus write lock (#426 item 1).

    Held across the ENTIRE processing window of an upload (the background
    task wraps agno's ``process_content`` in this), on a DEDICATED
    AUTOCOMMIT connection, as a SESSION-level SHARED advisory lock on the
    same ``hashtext(corpus)`` key the copy's session-level exclusive
    ``pg_advisory_lock`` uses. This is the shape the copy-vs-upload
    serialization takes, and it deviates from the issue's literal fix shape
    ("the same transaction as the inserts") for a reason the code forces:

    - The upload route performs NO inserts itself. The writes land inside
      the background task, in agno's ``process_content`` → the contents-db
      row upsert and the vector-chunk inserts, EACH in agno's own
      sessions/transactions. There is no service-controlled transaction to
      take a transaction-scoped lock inside — reimplementing agno's ingest
      pipeline to get one is not on the table. What the copy's re-check
      actually needs is that the upload's write PHASE is atomic to it: the
      lock's WALL-CLOCK SPAN substitutes for the shared transaction. The
      lock is taken before processing starts and released only after
      ``process_content`` returns — every write committed — so a copy that
      blocks on this lock cannot observe, decide, or insert between the
      upload's first and last write; its re-check then sees the upload's
      rows and answers 409.

    - SHARED mode, because uploads APPEND (#413's pinned semantics: an
      upload into an existing corpus is how documents land — no existence
      re-check, no refusal). Concurrent uploads write disjoint rows
      (corpus-unique content ids) and never conflict, so they must not
      serialize each other: shared + shared coexists (verified against
      pg16), while shared still excludes — both directions — the copy's
      exclusive session lock on the same key (and any transaction-scoped
      exclusive on it — one advisory tag namespace across session and
      transaction scopes). An exclusive upload lock
      would serialize uploads for zero correctness gain, each holding
      through its whole embedding/processing window.

    - NO bounded wait on this acquisition, deliberately: the only holders
      an upload can wait for are copies, whose WAIT is bounded
      (``CORPUS_LOCK_TIMEOUT``) once #426 item 2 landed — so the wait is
      bounded in practice, and a timeout here would only add a
      spurious-failure mode (an upload arriving behind a queue of
      legitimate copies would be dropped). HONEST RESIDUALS, both accepted
      and documented rather than solved: (a) a copy's HOLD is its
      INSERT..SELECT duration — an assumption, not a bound; a
      pathologically large corpus copy holds the exclusive lock for that
      duration and a same-corpus upload waits at acquisition with no
      timeout. (b) The span itself has no hold deadline either: a wedged
      upload (an embedder call that never returns) holds the shared lock
      for the wedge's whole duration — copies of that corpus then fail
      fast (retryable 503 after the 30s bound) rather than hang, and the
      bounds that eventually release the hold are external (embedder/URL-
      reader timeouts, process death); an operator-visible hold-duration
      log line is the natural future improvement, deliberately not built
      here. Should this acquisition ever need a timeout, note the trap the
      probes caught: ``set_config(..., is_local := true)`` is a NO-OP on an
      autocommit connection (the local setting reverts at the implicit
      transaction's immediate commit) — the value must be set session-level
      (``is_local := false``) on this connection.

    The lock connection's lifetime is the context's: closed in ``finally``
    (a session lock dies with its connection, so even an exception path
    releases); the explicit ``pg_advisory_unlock_shared`` before close is
    hygiene, not the release mechanism. Multi-corpus requests: this
    service's upload route writes EXACTLY ONE corpus per request (one
    ``component_id`` path param; a request naming multiple sources is 400'd
    at the route), so there is no lock-ordering choice to make here — a
    future multi-corpus writer must take its locks in one sorted order to
    stay deadlock-free.

    Args:
        corpus: The corpus name being written (the upload's Knowledge
            instance name — the same string the copy's target lock keys on).
        db_url: The Postgres DSN (the same one the vector store lives in).

    Yields:
        Nothing — the processing runs inside the ``with`` block.
    """
    import psycopg

    conn = psycopg.connect(db_url, autocommit=True)
    try:
        conn.execute("SELECT pg_advisory_lock_shared(hashtext(%s))", (corpus,))
        try:
            yield
        finally:
            try:
                conn.execute("SELECT pg_advisory_unlock_shared(hashtext(%s))", (corpus,))
            except Exception:
                # The unlock is hygiene — the session lock dies with the
                # connection (closed immediately below), and Postgres
                # cleans up on socket close. Never let a dead-connection
                # unlock error mask the processing failure it unwinds
                # (agno's own failure-marking follows the same rule).
                pass
    finally:
        conn.close()


# The probe's reason classification (client-safe: generic keys, no DSN, no
# role names, no exception text — the capability payload ships them to
# browsers through tackui's proxy).
PGVECTOR_UNREACHABLE = "unreachable"
PGVECTOR_EXTENSION_MISSING = "extension-missing"
PGVECTOR_EXTENSION_NOT_INSTALLABLE = "extension-not-installable"


@dataclass(frozen=True)
class PgVectorProbe:
    """The capability probe's answer about the vector store.

    ``ok`` is true only when the Postgres is reachable AND the pgvector
    extension is available AND the connecting role could install it.
    ``reason`` is ``None`` when ok, else one of the ``PGVECTOR_*`` keys
    (never raw error text — the reason reaches browsers).
    """

    ok: bool
    reason: Optional[str] = None


def pgvector_probe(db_url: Optional[str] = None, connect_timeout: int = 5) -> PgVectorProbe:
    """The capability probe behind ``GET /platform/knowledge/config``'s ``enabled``.

    Beyond reachability and AVAILABILITY (``pg_available_extensions`` — the
    extension loads lazily by ``PgVector.create()`` at first use, so before
    any upload it is available-but-not-installed; probing ``pg_extension``
    instead would report a healthy fresh deployment as disabled and
    permanently hide the capability), the probe answers INSTALLABILITY
    (#257): it executes ``CREATE EXTENSION IF NOT EXISTS vector`` and rolls
    the transaction back. Already-installed, the CREATE is a no-op needing
    no privilege; not-installed-and-privileged it would succeed (rolled
    back — a capability GET must never persist DDL as a side effect; the
    lazy first-use install keeps that job); not-installed-and-unprivileged
    it raises ``InsufficientPrivilege`` — the self-hosted non-superuser
    deployment shape that availability alone reported as enabled and then
    500'd every route.

    Args:
        db_url: The DSN to probe (defaults to ``DATABASE_URL``).
        connect_timeout: The libpq connect timeout in seconds — the probe runs
            per capability request and must fail fast on an unreachable host.

    Returns:
        The probe result, ``ok`` when knowledge storage is usable. Never
        raises: the probe feeds a capability signal, and a probe exception IS
        the answer "not usable" (with the ``unreachable`` reason — the only
        realistic failure outside the classified cases is the connect).
    """
    import psycopg

    url = db_url or os.environ.get("DATABASE_URL")
    if not url:
        return PgVectorProbe(ok=False, reason=PGVECTOR_UNREACHABLE)
    try:
        with psycopg.connect(url, connect_timeout=connect_timeout) as conn:
            row = conn.execute(
                "SELECT count(*) FROM pg_available_extensions WHERE name = 'vector'"
            ).fetchone()
            if not (row and row[0]):
                return PgVectorProbe(ok=False, reason=PGVECTOR_EXTENSION_MISSING)
            try:
                # The privilege check fires at execution, so the rolled-back
                # attempt still answers installability.
                conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
            except psycopg.errors.InsufficientPrivilege:
                # Clear the aborted transaction so the context manager's
                # clean-exit commit commits nothing.
                conn.rollback()
                return PgVectorProbe(
                    ok=False, reason=PGVECTOR_EXTENSION_NOT_INSTALLABLE
                )
            # psycopg's connection context manager COMMITS on a clean exit —
            # the explicit rollback is what keeps the success path read-only.
            conn.rollback()
            return PgVectorProbe(ok=True)
    except Exception as e:
        log_warning(f"knowledge: pgvector capability probe failed: {type(e).__name__}")
        return PgVectorProbe(ok=False, reason=PGVECTOR_UNREACHABLE)


def is_insufficient_privilege(e: BaseException) -> bool:
    """Whether the exception is, or wraps, a DBAPI ``InsufficientPrivilege``.

    Construction failures arrive SQLAlchemy-wrapped (agno's
    ``PgVector.create()`` runs ``CREATE EXTENSION`` through a session): the
    DBAPI error is reachable via ``.orig`` (and ``__cause__`` — the wrap
    carries both). The walk is bounded so a pathological chain cannot loop.

    Args:
        e: The raised exception.

    Returns:
        True when the chain contains psycopg's ``InsufficientPrivilege``
        (SQLSTATE 42501) — the role-lacks-privilege construction failure.
    """
    import psycopg

    current: Optional[BaseException] = e
    for _ in range(5):
        if isinstance(current, psycopg.errors.InsufficientPrivilege):
            return True
        nxt = getattr(current, "orig", None) or current.__cause__
        if not isinstance(nxt, BaseException):
            return False
        current = nxt
    return False


def embedder_importable() -> bool:
    """Whether the configured embedder's module is importable on this deployment.

    Part of the capability signal (``enabled = pgvector_probe().ok AND this``).
    agno and the OpenAI SDK are hard dependencies today, so this is belt-and-
    braces — but it is the spec'd contract: the capability endpoint must be
    the single source of the distinction between "knowledge disabled" and
    "knowledge would work if the deployment had its dependency".

    Returns:
        True when the v1 embedder module imports cleanly, False otherwise.
    """
    try:
        # The import IS the probe: agno and the OpenAI SDK are hard deps today,
        # so this is belt-and-braces — but the spec'd contract is that the
        # capability endpoint is the single source of "knowledge would work if
        # the deployment had its dependency".
        import agno.knowledge.embedder.openai

        return True
    except Exception as e:  # pragma: no cover — hard deps make this unreachable today
        log_warning(f"knowledge: embedder module not importable: {type(e).__name__}")
        return False

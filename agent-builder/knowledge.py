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
from dataclasses import dataclass
from typing import Any, Dict, List, Mapping, Optional, Tuple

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
    from agno.vectordb.pgvector import PgVector

    url = db_url or os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError(
            "No Postgres DSN for the knowledge vector store — pass db_url or set DATABASE_URL"
        )
    vector_db = PgVector(
        table_name=KNOWLEDGE_TABLE,
        schema=KNOWLEDGE_SCHEMA,
        db_url=url,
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
    a fresh name. The pre-insert check answers the sequential case. The
    under-lock re-check (#419) answers the concurrent one: copies into one
    target serialize on the target's advisory transaction lock, so whichever
    writer blocks re-checks after the winner commits and rolls back clean —
    DIFFERENT sources included (the both-commit silent merge this error
    previously could not catch). The unique-violation backstop remains as
    defense in depth for a same-source race whose writer reached the inserts
    anyway (the deterministic copied ids collide with the winner's rows).
    """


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


def _copy_contents_rows(conn, source: str, target: str) -> List[Tuple[str, str, str]]:
    """Copy the source corpus's contents rows into the target; return the id map.

    Every column copies verbatim except ``linked_to`` (the target's) and the
    ``corpus`` stamp in ``metadata`` (the target's — the same corpus-ownership
    encoding the upload route stamps, and what makes the copied rows pass the
    target's own delete-route foreign-corpus check). Returns one
    ``(old_contents_id, new_contents_id, new_content_hash)`` tuple per copied
    row — the vector copy joins on it.
    """
    rows = conn.execute(
        f"SELECT id FROM {KNOWLEDGE_CONTENTS_SCHEMA}.{KNOWLEDGE_CONTENTS_TABLE} WHERE linked_to = %s",
        (source,),
    ).fetchall()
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
    """Copy the source corpus's vector rows into the target; return the row count.

    Chunk text, embedding, usage, name, filters and timestamps copy verbatim
    server-side (the embedding never round-trips through Python); ``linked_to``
    flips to the target. ``content_hash``/``content_id`` take the copied
    contents row's identity from the map — the join keys every later per-row
    delete and the KB cascade resolve by. Vector rows whose ``content_id``
    matches no copied contents row (source-side orphans) are not copied —
    and their chunks WOULD still surface in the source's own search (agno's
    isolation is the ``linked_to`` containment alone), so this is not a
    byte-faithful snapshot of a pathological source. This service's own
    write paths do not produce orphans.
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


def copy_corpus(source: str, target: str, *, db_url: str) -> int:
    """Row-copy the ``source`` corpus into the ``target`` corpus — no re-embedding.

    The install-time KB copy (catalog templates whose knowledge base is
    shared): the installer gets a frozen corpus they own. Every contents row
    and every vector chunk of ``source`` lands in ``target`` with a fresh
    identity (see :func:`_copied_identity`) and the target's ``linked_to``/
    ``corpus`` stamps — chunk text, embeddings, usage and dates verbatim, and
    ZERO embedding calls: one embedder per deployment means every vector in
    the shared table came from the same model, so a copy never re-embeds or
    re-chunks.

    ONE transaction: both inserts plus their precondition checks share a
    connection and commit together — any failure rolls back and leaves no
    partial target reachable. Existence is decided under an ADVISORY
    TRANSACTION LOCK on the target name (#419): the lock serializes
    concurrent copies into one target, and whichever writer blocks re-checks
    under the lock after the winner commits, rolling back clean — so two
    DIFFERENT sources copied concurrently into one target can no longer both
    commit a silent merge. The copied ids are deterministic (source-row-id +
    target digest), so a same-source race whose writer somehow reached the
    inserts anyway would collide as a unique violation on the loser — the
    backstop below still raises it as :class:`TargetCorpusExists` (post-lock
    this is defense in depth: the lock resolves the race before the inserts).
    A copy racing a plain UPLOAD into the same name stays outside the lock —
    uploads do not take it — and resolves 409 only when the upload's rows
    are already committed at check time; the silent-merge window for that
    pairing remains (unreachable through the install flow, which always
    picks a fresh ``kb-<id>`` name).

    Args:
        source: The corpus to copy (addressed verbatim, as everywhere here).
        target: The fresh corpus to create (must not exist; the caller always
            picks a never-used name).
        db_url: The Postgres DSN (the route resolves it via ``_db_url`` — the
            same DSN the vector store and contents db live in).

    Returns:
        The number of vector rows copied (for logs/tests; nothing consumes it
        critically).

    Raises:
        SourceCorpusMissing: The source addresses no rows (404 at the route).
        TargetCorpusExists: The target already does — or raced into existence
            mid-copy (409 at the route).
        psycopg errors: Propagate untouched (the route degrades 503; the
            transaction has already rolled back).
    """
    import psycopg

    try:
        # One connection, one transaction (psycopg commits on clean context
        # exit, rolls back on the exception path) — one connection per copy,
        # a rare management operation, not a per-run cost. The advisory lock
        # below is therefore scoped exactly right: taken on THIS connection
        # inside THIS transaction (the same one the inserts run in), held
        # until the context exit's commit/rollback — pg_advisory_xact_lock
        # is transaction-scoped, released automatically, no leak.
        with psycopg.connect(db_url) as conn:
            if not _corpus_exists(conn, source):
                raise SourceCorpusMissing(f"corpus {source!r} addresses no rows")
            if _corpus_exists(conn, target):
                raise TargetCorpusExists(f"corpus {target!r} already addresses rows")
            # The different-source concurrency closure (#419): an advisory
            # xact lock on the TARGET name. The deterministic-id backstop
            # only resolves a concurrent copy that derives the SAME ids (the
            # same source); two different sources — or any two writers whose
            # ids are disjoint — violate nothing and would both commit a
            # silent merge of the target. The lock serializes them: the
            # second writer blocks on this statement until the first
            # commits/rolls back, and the re-check under the lock then sees
            # the winner's rows (READ COMMITTED, psycopg's default — the
            # re-check statement takes a fresh snapshot after the wait) and
            # exits as TargetCorpusExists with nothing written. Placement:
            # AFTER the two checks above (the sequential 404/409 fast paths
            # answer before any lock round-trip), immediately before the
            # inserts (the window it closes). The key is hashtext(target) —
            # a text-keyed bigint lock whose namespace this service shares
            # with nothing (no other pg_advisory_* callers), and the
            # re-check, not the key's uniqueness, is what decides existence:
            # even a hash collision with some future lock could only cost a
            # wait, never a wrong answer.
            conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (target,))
            if _corpus_exists(conn, target):
                raise TargetCorpusExists(f"corpus {target!r} was created concurrently")
            mapping = _copy_contents_rows(conn, source, target)
            return _copy_vector_rows(conn, source, target, mapping)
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

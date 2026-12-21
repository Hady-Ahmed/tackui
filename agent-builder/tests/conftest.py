"""Test fixtures: the REAL platform-os app against a throwaway Postgres.

The platform-os tests exercise the real machinery: component CRUD, the
dynamic AG-UI dispatcher, and per-run credential resolution. Model HTTP
calls are cut off by a RecordingModel whose stub client records the
resolved API key and raises — proving the credential path without network
access.

Storage: a session-scoped testcontainers Postgres serves BOTH the agno db
(components/sessions, `ai` schema) and the catalog (`public` schema). The
function-scoped fixtures dispose their Agno engines after each test so idle
connections do not accumulate in the shared database.

The suite needs a running Docker daemon: locally, an unavailable daemon skips
the real-Postgres tests cleanly with a note (mirroring the Node side's
`lib/db/test-postgres.ts` convention); on CI (the `CI` env the Python
workflow runs under) nothing may skip — any container-start failure fails
the job, so a skip never masks a broken probe.
"""
import os
import re
import sys
from pathlib import Path

AG_DIR = Path(__file__).resolve().parent.parent
TESTS_DIR = Path(__file__).resolve().parent
# The tests dir goes on sys.path so `import helpers` binds to THIS suite's
# helpers (all agents' tests dirs are namespace packages named "tests" — a
# relative import would bind to whichever suite pytest loaded first).
for p in (TESTS_DIR, AG_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

# Env BEFORE importing the service modules: model construction and build_app
# read these at import/boot time.
os.environ.setdefault("OPENAI_API_KEY", "test-dummy-openai-key")
os.environ.setdefault("JWT_SECRET", "test-secret-32-chars-min-please-xx")

import psycopg
import pytest
from fastapi.testclient import TestClient

from catalog import CatalogDB, ModelRow

import knowledge as knowledge_store

# Default test catalog mirroring the pre-DB offering: both model providers
# enabled with today's ids, plus the two keyless toolkits. Keyed toolkits
# are never registry members (per-run delivery), so only keyless ones are
# enabled here. Catalog tests that need a different state build their own
# app via `bare_app`.
DEFAULT_PROVIDERS = [("openai-chat", True), ("openrouter", True)]
DEFAULT_MODELS = [
    ModelRow(provider_slug="openai-chat", id="gpt-4o-mini", attrs={}, tier=False),
    ModelRow(
        provider_slug="openrouter",
        id="z-ai/glm-5.3-flash",
        attrs={"max_tokens": 8192},
        tier=False,
    ),
]
DEFAULT_TOOLS = ["calculator", "duckduckgo"]


def seed_catalog(app, providers=DEFAULT_PROVIDERS, models=DEFAULT_MODELS, tools=DEFAULT_TOOLS):
    state = app.state.catalog
    state.db.replace_providers_and_models(providers, models)
    state.db.replace_tools(tools)
    state.ensure_current(app.state.agent_os)
    return state


def is_docker_unavailable(err: BaseException) -> bool:
    r"""Does this error mean "this environment can't run containers" — the
    only condition allowed to skip the real-Postgres fixture locally
    (#229)? Deliberately narrow, mirroring the Node side's *contract* (its
    ``lib/db/test-postgres.ts`` ``isDockerUnavailable``): docker
    unavailability only — connection errors, Docker-socket permission
    errors, and daemon-level errors — rendered in Python's formats for the
    same conditions (Python ``str(OSError)`` shows ``[Errno 111]``, not the
    errno token, so the set carries 6 patterns Node's lacks).

    The "permission denied" text is scoped to Docker-socket contexts
    (#326): it only counts with the socket path co-occurring. A bare
    "permission denied" match (as #325 shipped it) also caught local,
    non-Docker failures — a tmp/cache-dir ``[Errno 13] Permission denied``
    — and skipped with a false "no socket permission" note. Real socket
    texts carry the path either side of the phrase: ``str(OSError)`` with
    a filename renders it after ("Permission denied: '/var/run/docker.sock'"),
    the daemon's message renders it before ("permission denied while
    trying to connect to the Docker daemon socket at
    unix:///var/run/docker.sock"). Daemon-side denials whose text carries
    no socket path still fire on the pre-existing "error response from
    daemon" pattern. Residual: a bare "Permission denied" with neither
    the socket path nor refused/aborted wording (e.g. a wrapper surfacing
    only "Error while fetching server API version: [Errno 13] Permission
    denied") no longer classifies — locally that environment fails loudly
    instead of skipping, the safe direction (a skip can never mask a
    healthy-daemon failure); CI re-raises unconditionally either way. A
    Windows named-pipe permission failure (`\\.\pipe\docker_engine`)
    names no .sock path either and str(OSError) renders no errno token,
    so it fails loudly too — accepted for this Linux-targeted suite.

    Anything else — a failed container start on a HEALTHY daemon (port
    clash, bad image), a library crash, a bug — is NOT docker
    unavailability and must surface, so a skip can never mask a broken
    probe (the #90 cautionary tale on the Node side applies here too).
    """
    messages = []
    seen = set()
    # BFS over BOTH the __cause__ and __context__ links of every node
    # (#327): requests and docker-py raise their wrappers without `from`,
    # so the raw socket error sits in __context__, not __cause__ — but a
    # single spine (`e = e.__cause__ or e.__context__`) never returns to
    # an abandoned branch. Mixed chaining (`raise Wrapper(...) from
    # Inner(...)` inside `except RootError`) leaves the root in
    # __context__ while a dead-end __cause__ is followed first — the
    # spine misses it. Branching to both links from each node covers
    # every route; ONE shared `seen` set (checked before visiting)
    # dedupes nodes reachable by both routes and keeps the walk
    # cycle-guarded on all of them. `str(e)` is collected per visited
    # node and joined into the same regex text, so ordering doesn't
    # matter for correctness (any match classifies True).
    queue = [err]
    while queue:
        e = queue.pop(0)
        if e is None or id(e) in seen:
            continue
        seen.add(id(e))
        messages.append(str(e))
        queue.append(e.__cause__)
        queue.append(e.__context__)
    text = "\n".join(messages)
    return bool(
        re.search(
            r"\bECONNREFUSED\b"  # daemon not listening
            r"|\bEACCES\b|\bEPERM\b"  # no permission on the socket
            # Path-bearing socket-permission texts are covered by
            # `docker\.sock` below. The bare `permission denied`
            # alternative #325 shipped was dropped in #326: it also
            # caught local, non-Docker [Errno 13] failures (e.g. a
            # tmp/cache dir) and skipped with a false "no socket
            # permission" note.
            r"|\bENOENT\b"  # docker socket missing
            r"|no such file or directory"
            r"|connection refused|connection aborted"
            r"|docker\.sock"
            r"|cannot connect to the docker daemon"
            r"|is the docker daemon running"
            r"|error response from daemon"
            r"|error during connect",
            text,
            re.IGNORECASE,
        )
    )


@pytest.fixture(scope="session")
def postgres_dsn():
    """A throwaway Postgres for the whole session (agno db + catalog)."""
    try:  # testcontainers >= 4.13 moved community modules under .community
        from testcontainers.community.postgres import PostgresContainer
    except ImportError:
        from testcontainers.postgres import PostgresContainer

    try:
        # The pgvector image, NOT plain postgres (alpine Postgres has no
        # pgvector extension to install at runtime — the knowledge tests
        # build the shared `builder_knowledge` vector table, whose
        # `CREATE EXTENSION vector` must succeed at first use, #233).
        container = PostgresContainer("pgvector/pgvector:pg16")
        container.start()
    except Exception as e:
        # CI provisions Docker — a failure there is always a bug or an
        # environment break, never a legitimate skip (keyed off the `CI`
        # env the Python workflow runs under, mirroring the Node side's
        # `process.env.CI` keying in lib/db/test-postgres.ts). Locally,
        # only genuine docker-unavailability (daemon down, socket
        # missing/unreachable) skips with a note; anything else — a
        # container start failure on a HEALTHY daemon, a library crash —
        # still raises, so a skip never masks a broken probe.
        if os.environ.get("CI") or not is_docker_unavailable(e):
            raise
        pytest.skip(
            "Docker unavailable or unreachable (down, not installed, or no "
            "socket permission) — start Docker and rerun to run the "
            "real-Postgres tests "
            f"(testcontainers: {type(e).__name__}: {(str(e).splitlines() or ['(no message)'])[0]})"
        )
    try:
        # Plain libpq URL (no sqlalchemy dialect suffix): works for psycopg
        # directly and for agno's create_engine (agno rewrites postgresql://
        # to the psycopg3 `postgresql+psycopg` dialect).
        host = container.get_container_host_ip()
        port = container.get_exposed_port(5432)
        user = container.username
        password = container.password
        dbname = container.dbname
        yield f"postgresql://{user}:{password}@{host}:{port}/{dbname}"
    finally:
        container.stop()


@pytest.fixture(autouse=True)
def hermetic_embedder_env(monkeypatch):
    """Scrub the ambient ``KNOWLEDGE_EMBEDDER`` for every test (#240).

    The embedder config is parsed AT CALL TIME from ``os.environ`` — by the
    capability payload, ``build_knowledge_for``, and the dispatcher's per-run
    attach — so a developer shell exporting a malformed value (or a valid
    non-default one) flips every default-config knowledge test onto the
    documented degradation paths (503 / run-without-retrieval) instead of the
    successes they pin. Scrubbing here makes the suite hermetic against the
    developer's shell in one place. Nothing is masked: tests that pin a
    specific value ``setenv`` it explicitly (that runs after this scrub —
    same ``monkeypatch`` instance), and the parse contract's own tests pass
    explicit mappings.

    Args:
        monkeypatch: pytest's patcher (the ambient value is restored after
            the test).
    """
    monkeypatch.delenv(knowledge_store.EMBEDDER_ENV_VAR, raising=False)


@pytest.fixture(autouse=True)
def clean_database(postgres_dsn):
    """Hermetic per-test state: truncate every user table in `public` (the
    catalog + the knowledge vector table) and `ai` (agno
    components/sessions/knowledge contents) before each test. Tables that do
    not exist yet (first use) are simply absent from the list."""
    with psycopg.connect(postgres_dsn) as conn:
        tables = [
            f'"{schema}"."{name}"'
            for schema, name in conn.execute(
                """
                SELECT table_schema, table_name FROM information_schema.tables
                WHERE table_schema IN ('public', 'ai') AND table_type = 'BASE TABLE'
                """
            ).fetchall()
        ]
        if tables:
            conn.execute(f"TRUNCATE TABLE {', '.join(tables)} RESTART IDENTITY CASCADE")
        conn.commit()
    yield


@pytest.fixture(scope="session")
def platform_main(postgres_dsn):
    """The service module, imported once DATABASE_URL points at the container
    (the env must be set before the first import — build_app reads env at
    build time; the module deliberately builds nothing at import)."""
    os.environ["DATABASE_URL"] = postgres_dsn
    # Re-assert our agent dir at the front of sys.path and evict a foreign
    # cached `main`: other suites' test modules prepend their own agent dir
    # to sys.path at collection time, which would make `import main` bind
    # to the WRONG agent's module.
    sys.path.insert(0, str(AG_DIR))
    stale = sys.modules.get("main")
    if stale is not None and Path(getattr(stale, "__file__", "")).resolve() != (AG_DIR / "main.py").resolve():
        del sys.modules["main"]
    import main as platform_main

    return platform_main


@pytest.fixture
def app(platform_main, clean_database):
    application = platform_main.build_app(db_url=os.environ["DATABASE_URL"])
    try:
        seed_catalog(application)
        yield application
    finally:
        application.state.agent_os.db.db_engine.dispose()


@pytest.fixture
def bare_app(platform_main, clean_database):
    """An app with EMPTY catalog tables — no enabled models or tools."""
    application = platform_main.build_app(db_url=os.environ["DATABASE_URL"])
    try:
        yield application
    finally:
        application.state.agent_os.db.db_engine.dispose()


@pytest.fixture
def agno_db(postgres_dsn):
    """A fresh agno PostgresDb over the throwaway container.

    The knowledge store's CONTENTS db (the `ai.agno_knowledge` rows agno keeps
    status/size/dates in) — what the knowledge-layer tests hand to
    ``build_knowledge``/``build_fake_knowledge`` so they exercise the same
    construction the routes perform, without booting the whole app.
    """
    from agno.db.postgres import PostgresDb
    from agno.db.postgres.engine import create_postgres_engine

    engine = create_postgres_engine(postgres_dsn)
    try:
        yield PostgresDb(id="test-agno-db", db_engine=engine)
    finally:
        engine.dispose()


@pytest.fixture
def client(app):
    return TestClient(app, raise_server_exceptions=False)


@pytest.fixture
def bare_client(bare_app):
    return TestClient(bare_app, raise_server_exceptions=False)

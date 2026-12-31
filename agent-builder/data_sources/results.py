import json
from datetime import datetime, timedelta
from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException, Response
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field
from sqlalchemy import text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.exc import SQLAlchemyError

MAX_SAVED_ROWS = 500
MAX_SAVED_BYTES = 256_000
PAGE_SIZE = 50

_SCHEMA = """
CREATE TABLE IF NOT EXISTS data_source_result (
    id uuid PRIMARY KEY,
    org_id text NOT NULL,
    user_id text NOT NULL,
    thread_id text NOT NULL,
    run_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    pending boolean NOT NULL DEFAULT true,
    metadata jsonb,
    UNIQUE (org_id, user_id, thread_id, run_id)
);
CREATE INDEX IF NOT EXISTS data_source_result_expiry ON data_source_result (expires_at);
ALTER TABLE data_source_result ADD COLUMN IF NOT EXISTS card_id uuid;
CREATE INDEX IF NOT EXISTS data_source_result_card ON data_source_result (card_id);
CREATE TABLE IF NOT EXISTS data_source_result_row (
    result_id uuid NOT NULL REFERENCES data_source_result (id) ON DELETE CASCADE,
    position integer NOT NULL,
    cells jsonb NOT NULL,
    PRIMARY KEY (result_id, position)
);
CREATE TABLE IF NOT EXISTS data_source_query_sql (
    id uuid PRIMARY KEY,
    org_id text NOT NULL,
    user_id text NOT NULL,
    thread_id text NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
    sql_text text NOT NULL,
    byte_size integer NOT NULL CHECK (byte_size > 0)
);
CREATE INDEX IF NOT EXISTS data_source_query_sql_expiry ON data_source_query_sql (expires_at);
ALTER TABLE data_source_query_sql ADD COLUMN IF NOT EXISTS saved_result_id uuid
    REFERENCES data_source_result (id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS data_source_query_sql_saved_result ON data_source_query_sql (saved_result_id)
    WHERE saved_result_id IS NOT NULL;
UPDATE data_source_query_sql AS sql_file
SET saved_result_id = result.id, expires_at = result.expires_at
FROM data_source_result AS result
WHERE sql_file.saved_result_id IS NULL
  AND sql_file.id::text = result.metadata #>> '{query_details,sql_unavailable,download,id}'
  AND sql_file.org_id = result.org_id AND sql_file.user_id = result.user_id AND sql_file.thread_id = result.thread_id;
CREATE TABLE IF NOT EXISTS data_source_result_timestamps (
    card_id uuid NOT NULL,
    org_id text NOT NULL,
    user_id text NOT NULL,
    thread_id text NOT NULL,
    queried_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (card_id, org_id, user_id, thread_id)
);
INSERT INTO data_source_result_timestamps (card_id, org_id, user_id, thread_id, queried_at, expires_at)
SELECT DISTINCT ON (COALESCE(card_id, id), org_id, user_id, thread_id)
       COALESCE(card_id, id), org_id, user_id, thread_id,
       COALESCE((metadata ->> 'queried_at')::timestamptz, expires_at - interval '24 hours'), expires_at
FROM data_source_result
WHERE metadata IS NOT NULL
ORDER BY COALESCE(card_id, id), org_id, user_id, thread_id, created_at DESC
ON CONFLICT (card_id, org_id, user_id, thread_id) DO UPDATE
SET queried_at = EXCLUDED.queried_at, expires_at = EXCLUDED.expires_at
WHERE data_source_result_timestamps.expires_at < EXCLUDED.expires_at;
"""


class ResultScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    org_id: str = Field(min_length=1, max_length=200)
    user_id: str = Field(min_length=1, max_length=200)
    thread_id: str = Field(min_length=1, max_length=200)


class ResultRead(ResultScope):
    page: int = Field(default=1, ge=1, le=MAX_SAVED_ROWS // PAGE_SIZE)
    include_chart: bool = False
    export: bool = False
    expected_expires_at: AwareDatetime | None = None


class ResultVersionChanged(Exception):
    pass


_ACTIVE_RESULT = """
    SELECT id, metadata, expires_at FROM data_source_result
    WHERE (id = :id OR card_id = :id)
      AND org_id = :org_id AND user_id = :user_id AND thread_id = :thread_id
      AND metadata IS NOT NULL AND expires_at > now()
    ORDER BY created_at DESC LIMIT 1
"""


def _snapshot_metadata(metadata: dict, expires_at: datetime) -> dict:
    queried_at = metadata.get("queried_at") or (expires_at - timedelta(hours=24)).isoformat()
    return {**metadata, "queried_at": queried_at, "expires_at": expires_at.isoformat()}


def set_sql_download(metadata: dict, query_id: UUID | None, thread_id: str):
    unavailable = metadata["query_details"]["sql_unavailable"]
    if query_id is None:
        unavailable["download_unavailable"] = True
    else:
        unavailable["download"] = {"id": str(query_id), "thread_id": thread_id}


class DataSourceResults:
    def __init__(self, engine: Engine):
        self.engine = engine
        with engine.begin() as connection:
            connection.execute(text("SELECT pg_advisory_xact_lock(45283, 1)"))
            connection.exec_driver_sql(_SCHEMA)

    def reserve(self, scope: ResultScope, run_id: str, card_id: UUID | None = None,
                expected_expires_at: datetime | None = None) -> UUID | None:
        with self.engine.begin() as connection:
            # Serialize admission across replicas and release the lock before connecting to the source.
            if not connection.execute(text("SELECT pg_try_advisory_xact_lock(45283, 2)")).scalar_one():
                return None
            connection.execute(text("""
                DELETE FROM data_source_result WHERE id IN (
                    SELECT id FROM data_source_result WHERE expires_at <= now()
                    ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
                )
            """))
            params = {**scope.model_dump(), "run_id": run_id, "id": uuid4(), "card_id": card_id}
            replacing = False
            if card_id:
                current = connection.execute(text("""
                    SELECT pending, expires_at FROM data_source_result
                    WHERE (id = :card_id OR card_id = :card_id)
                      AND org_id = :org_id AND user_id = :user_id AND thread_id = :thread_id
                      AND expires_at > now() AND (pending OR metadata IS NOT NULL)
                """), params).mappings().all()
                if any(row["pending"] or row["expires_at"] != expected_expires_at for row in current):
                    return None
                replacing = bool(current)
            limits = connection.execute(text("""
                SELECT count(*) AS stored,
                       count(*) FILTER (WHERE pending) AS running,
                       count(*) FILTER (WHERE pending AND org_id = :org_id) AS workspace_running,
                       count(*) FILTER (WHERE pending AND user_id = :user_id) AS user_running,
                       count(*) FILTER (WHERE org_id = :org_id AND metadata IS NOT NULL) AS workspace_saved,
                       count(*) FILTER (WHERE user_id = :user_id AND metadata IS NOT NULL) AS user_saved,
                       count(*) FILTER (WHERE created_at > now() - interval '1 minute') AS recent,
                       count(*) FILTER (WHERE org_id = :org_id AND created_at > now() - interval '1 minute') AS workspace_recent,
                       count(*) FILTER (WHERE user_id = :user_id AND created_at > now() - interval '1 minute') AS user_recent
                FROM data_source_result WHERE expires_at > now()
            """), params).mappings().one()
            if (
                limits["stored"] >= 2000 or limits["running"] >= 8
                or limits["workspace_running"] >= 3 or limits["user_running"] >= 1
                or (not replacing and (limits["workspace_saved"] >= 200 or limits["user_saved"] >= 30))
                or limits["recent"] >= 60 or limits["workspace_recent"] >= 15 or limits["user_recent"] >= 3
            ):
                return None
            return connection.execute(text("""
                INSERT INTO data_source_result (id, org_id, user_id, thread_id, run_id, expires_at, card_id)
                VALUES (:id, :org_id, :user_id, :thread_id, :run_id, now() + interval '2 minutes', :card_id)
                ON CONFLICT DO NOTHING RETURNING id
            """), params).scalar_one_or_none()

    def save(self, result_id: UUID, metadata: dict, rows: list[dict], *, download_sql: str | None = None) -> datetime | None:
        with self.engine.begin() as connection:
            saved = connection.execute(text("""
                UPDATE data_source_result
                SET metadata = CAST(:metadata AS jsonb), pending = false, expires_at = now() + interval '24 hours'
                WHERE id = :id AND pending AND expires_at > now()
                RETURNING expires_at, card_id, org_id, user_id, thread_id
            """), {"id": result_id, "metadata": json.dumps(metadata)}).mappings().one_or_none()
            if not saved:
                return None
            connection.execute(text("""
                INSERT INTO data_source_result_row (result_id, position, cells)
                SELECT :id, ordinal, cells
                FROM jsonb_array_elements(CAST(:rows AS jsonb)) WITH ORDINALITY AS data(cells, ordinal)
            """), {"id": result_id, "rows": json.dumps(rows)})
            if saved["card_id"] is not None:
                # Retire the previous rows in the same transaction. Keep its attempt in the rate window.
                connection.execute(text("""
                    WITH retired AS (
                        UPDATE data_source_result AS previous
                        SET metadata = NULL,
                            expires_at = LEAST(previous.expires_at, previous.created_at + interval '2 minutes')
                        FROM data_source_result AS fresh
                        WHERE fresh.id = :id AND previous.id <> fresh.id AND previous.metadata IS NOT NULL
                          AND (previous.id = fresh.card_id OR previous.card_id = fresh.card_id)
                          AND previous.org_id = fresh.org_id AND previous.user_id = fresh.user_id
                          AND previous.thread_id = fresh.thread_id
                        RETURNING previous.id
                    ), retired_sql AS (
                        DELETE FROM data_source_query_sql WHERE saved_result_id IN (SELECT id FROM retired)
                    )
                    DELETE FROM data_source_result_row WHERE result_id IN (SELECT id FROM retired)
                """), {"id": result_id})
            if download_sql is not None:
                scope = ResultScope(org_id=saved["org_id"], user_id=saved["user_id"], thread_id=saved["thread_id"])
                try:
                    with connection.begin_nested():
                        query_id = self._save_query_sql(connection, scope, download_sql,
                                                        saved_result_id=result_id, expires_at=saved["expires_at"])
                except SQLAlchemyError:
                    query_id = None
                set_sql_download(metadata, query_id, scope.thread_id)
                connection.execute(text("""
                    UPDATE data_source_result SET metadata = CAST(:metadata AS jsonb) WHERE id = :id
                """), {"id": result_id, "metadata": json.dumps(metadata)})
            connection.execute(text("""
                INSERT INTO data_source_result_timestamps (card_id, org_id, user_id, thread_id, queried_at, expires_at)
                SELECT COALESCE(card_id, id), org_id, user_id, thread_id,
                       COALESCE((metadata ->> 'queried_at')::timestamptz, expires_at - interval '24 hours'), expires_at
                FROM data_source_result WHERE id = :id
                ON CONFLICT (card_id, org_id, user_id, thread_id) DO UPDATE
                SET queried_at = EXCLUDED.queried_at, expires_at = EXCLUDED.expires_at
                WHERE data_source_result_timestamps.expires_at < EXCLUDED.expires_at
            """), {"id": result_id})
            return saved["expires_at"]

    def release(self, result_id: UUID):
        with self.engine.begin() as connection:
            connection.execute(text("""
                UPDATE data_source_result SET pending = false
                WHERE id = :id AND pending
            """), {"id": result_id})

    def save_query_sql(self, scope: ResultScope, sql: str) -> UUID | None:
        with self.engine.begin() as connection:
            return self._save_query_sql(connection, scope, sql)

    def _save_query_sql(self, connection: Connection, scope: ResultScope, sql: str, *,
                        saved_result_id: UUID | None = None, expires_at: datetime | None = None) -> UUID | None:
        byte_size = len(sql.encode("utf-8"))
        if not 0 < byte_size <= 20_000_000:
            return None
        if not connection.execute(text("SELECT pg_try_advisory_xact_lock(45283, 3)")).scalar_one():
            return None
        connection.execute(text("""
            DELETE FROM data_source_query_sql WHERE id IN (
                SELECT id FROM data_source_query_sql WHERE expires_at <= now()
                ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
            )
        """))
        params = {**scope.model_dump(), "id": uuid4(), "sql": sql, "byte_size": byte_size,
                  "saved_result_id": saved_result_id, "expires_at": expires_at}
        usage = connection.execute(text("""
            SELECT count(*) AS stored, COALESCE(sum(byte_size), 0) AS bytes,
                   count(*) FILTER (WHERE org_id = :org_id) AS workspace_stored,
                   COALESCE(sum(byte_size) FILTER (WHERE org_id = :org_id), 0) AS workspace_bytes,
                   count(*) FILTER (WHERE user_id = :user_id) AS user_stored,
                   COALESCE(sum(byte_size) FILTER (WHERE user_id = :user_id), 0) AS user_bytes
            FROM data_source_query_sql WHERE expires_at > now()
        """), params).mappings().one()
        if (
            usage["stored"] >= 2_000 or usage["bytes"] + byte_size > 200_000_000
            or usage["workspace_stored"] >= 200 or usage["workspace_bytes"] + byte_size > 50_000_000
            or usage["user_stored"] >= 30 or usage["user_bytes"] + byte_size > 20_000_000
        ):
            return None
        return connection.execute(text("""
            INSERT INTO data_source_query_sql (id, org_id, user_id, thread_id, sql_text, byte_size, saved_result_id, expires_at)
            VALUES (:id, :org_id, :user_id, :thread_id, :sql, :byte_size, :saved_result_id,
                    COALESCE(:expires_at, now() + interval '24 hours')) RETURNING id
        """), params).scalar_one()

    def read_query_sql(self, query_id: UUID, scope: ResultScope) -> str | None:
        with self.engine.connect() as connection:
            return connection.execute(text("""
                SELECT sql_file.sql_text FROM data_source_query_sql AS sql_file
                LEFT JOIN data_source_result AS result ON result.id = sql_file.saved_result_id
                WHERE sql_file.id = :id AND sql_file.org_id = :org_id AND sql_file.user_id = :user_id
                  AND sql_file.thread_id = :thread_id
                  AND (CASE WHEN sql_file.saved_result_id IS NULL THEN sql_file.expires_at > now()
                            ELSE result.metadata IS NOT NULL AND result.expires_at > now() END)
            """), {**scope.model_dump(), "id": query_id}).scalar_one_or_none()

    def reference(self, card_id: UUID, scope: ResultScope) -> dict | None:
        with self.engine.connect() as connection:
            saved = connection.execute(text(_ACTIVE_RESULT), {**scope.model_dump(), "id": card_id}).mappings().one_or_none()
            if saved is None:
                return None
            return {**_snapshot_metadata(saved["metadata"], saved["expires_at"]),
                    "result_id": str(card_id), "thread_id": scope.thread_id}

    def read(self, result_id: UUID, request: ResultRead) -> dict | None:
        # The metadata, page and chart must stay on one snapshot during a concurrent refresh.
        with self.engine.connect().execution_options(isolation_level="REPEATABLE READ") as connection:
            saved = connection.execute(text(_ACTIVE_RESULT),
                                       {**request.model_dump(), "id": result_id}).mappings().one_or_none()
            if saved is None:
                if request.export:
                    return None
                expired = connection.execute(text("""
                    SELECT queried_at, expires_at FROM data_source_result_timestamps
                    WHERE card_id = :id AND org_id = :org_id AND user_id = :user_id AND thread_id = :thread_id
                      AND expires_at <= now()
                """), {**request.model_dump(), "id": result_id}).mappings().one_or_none()
                if expired is None:
                    return None
                return {"status": "expired", "queried_at": expired["queried_at"].isoformat(),
                        "expires_at": expired["expires_at"].isoformat()}
            if request.expected_expires_at is not None and saved["expires_at"] != request.expected_expires_at:
                raise ResultVersionChanged
            metadata, snapshot_id = saved["metadata"], saved["id"]
            start = 0 if request.export else (request.page - 1) * PAGE_SIZE
            limit = MAX_SAVED_ROWS if request.export else PAGE_SIZE
            rows = list(connection.execute(text("""
                SELECT cells FROM data_source_result_row
                WHERE result_id = :id AND position > :start AND position <= :end
                ORDER BY position
            """), {"id": snapshot_id, "start": start, "end": start + limit}).scalars())
            response = {**_snapshot_metadata(metadata, saved["expires_at"]), "rows": rows}
            chart = metadata.get("chart")
            if request.include_chart and not request.export and chart:
                keys = [chart["x"], *chart["series"]]
                # Read only the plotted columns for the chart. Table pages carry the remaining cells.
                projected = connection.execute(text("""
                    SELECT cells -> CAST(:category AS text),
                           ARRAY(SELECT cells -> key FROM unnest(CAST(:series AS text[])) AS key)
                    FROM data_source_result_row WHERE result_id = :id ORDER BY position
                """), {"id": snapshot_id, "category": chart["x"], "series": chart["series"]})
                response["chart_rows"] = [dict(zip(keys, [category, *values])) for category, values in projected]
            return response


def attach_data_source_result_routes(app: FastAPI, store: DataSourceResults):
    @app.post("/platform/data-source-results/{result_id}")
    def read_result(result_id: UUID, request: ResultRead):
        try:
            result = store.read(result_id, request)
        except ResultVersionChanged:
            raise HTTPException(status_code=409, detail="This query result has been refreshed.") from None
        if result is None:
            raise HTTPException(status_code=404, detail="This query result is unavailable or has expired.")
        return result

    @app.post("/platform/data-source-sql/{query_id}")
    def download_query_sql(query_id: UUID, scope: ResultScope):
        sql = store.read_query_sql(query_id, scope)
        if sql is None:
            raise HTTPException(status_code=404, detail="This SQL download is unavailable or has expired.")
        return Response(sql, media_type="application/sql; charset=utf-8", headers={"Cache-Control": "private, no-store"})

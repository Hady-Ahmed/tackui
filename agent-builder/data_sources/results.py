import json
from datetime import datetime
from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text
from sqlalchemy.engine import Engine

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


_ACTIVE_RESULT = """
    SELECT id, metadata, expires_at FROM data_source_result
    WHERE (id = :id OR card_id = :id)
      AND org_id = :org_id AND user_id = :user_id AND thread_id = :thread_id
      AND metadata IS NOT NULL AND expires_at > now()
    ORDER BY created_at DESC LIMIT 1
"""


class DataSourceResults:
    def __init__(self, engine: Engine):
        self.engine = engine
        with engine.begin() as connection:
            connection.execute(text("SELECT pg_advisory_xact_lock(45283, 1)"))
            connection.exec_driver_sql(_SCHEMA)

    def reserve(self, scope: ResultScope, run_id: str, card_id: UUID | None = None) -> UUID | None:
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
            if card_id and connection.execute(text("""
                SELECT 1 FROM data_source_result
                WHERE (id = :card_id OR card_id = :card_id)
                  AND expires_at > now() AND (pending OR metadata IS NOT NULL)
                LIMIT 1
            """), params).scalar_one_or_none():
                return None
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
                or limits["workspace_saved"] >= 200 or limits["user_saved"] >= 30
                or limits["recent"] >= 60 or limits["workspace_recent"] >= 15 or limits["user_recent"] >= 3
            ):
                return None
            return connection.execute(text("""
                INSERT INTO data_source_result (id, org_id, user_id, thread_id, run_id, expires_at, card_id)
                VALUES (:id, :org_id, :user_id, :thread_id, :run_id, now() + interval '2 minutes', :card_id)
                ON CONFLICT DO NOTHING RETURNING id
            """), params).scalar_one_or_none()

    def save(self, result_id: UUID, metadata: dict, rows: list[dict]) -> datetime | None:
        with self.engine.begin() as connection:
            saved = connection.execute(text("""
                UPDATE data_source_result
                SET metadata = CAST(:metadata AS jsonb), pending = false, expires_at = now() + interval '24 hours'
                WHERE id = :id AND pending AND expires_at > now() RETURNING expires_at
            """), {"id": result_id, "metadata": json.dumps(metadata)}).scalar_one_or_none()
            if not saved:
                return None
            connection.execute(text("""
                INSERT INTO data_source_result_row (result_id, position, cells)
                SELECT :id, ordinal, cells
                FROM jsonb_array_elements(CAST(:rows AS jsonb)) WITH ORDINALITY AS data(cells, ordinal)
            """), {"id": result_id, "rows": json.dumps(rows)})
            return saved

    def release(self, result_id: UUID):
        with self.engine.begin() as connection:
            connection.execute(text("""
                UPDATE data_source_result SET pending = false
                WHERE id = :id AND pending
            """), {"id": result_id})

    def reference(self, card_id: UUID, scope: ResultScope) -> dict | None:
        with self.engine.connect() as connection:
            saved = connection.execute(text(_ACTIVE_RESULT), {**scope.model_dump(), "id": card_id}).mappings().one_or_none()
            if saved is None:
                return None
            return {**saved["metadata"], "expires_at": saved["expires_at"].isoformat(),
                    "result_id": str(card_id), "thread_id": scope.thread_id}

    def read(self, result_id: UUID, request: ResultRead) -> dict | None:
        with self.engine.begin() as connection:
            saved = connection.execute(text(_ACTIVE_RESULT + " FOR SHARE"),
                                       {**request.model_dump(), "id": result_id}).mappings().one_or_none()
            if saved is None:
                return None
            metadata, snapshot_id = saved["metadata"], saved["id"]
            start = 0 if request.export else (request.page - 1) * PAGE_SIZE
            limit = MAX_SAVED_ROWS if request.export else PAGE_SIZE
            rows = list(connection.execute(text("""
                SELECT cells FROM data_source_result_row
                WHERE result_id = :id AND position > :start AND position <= :end
                ORDER BY position
            """), {"id": snapshot_id, "start": start, "end": start + limit}).scalars())
            response = {**metadata, "expires_at": saved["expires_at"].isoformat(), "rows": rows}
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
        result = store.read(result_id, request)
        if result is None:
            raise HTTPException(status_code=404, detail="This query result is unavailable or has expired.")
        return result

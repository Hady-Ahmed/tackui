import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta

import pytest
from sqlalchemy import String, create_engine, text

from data_sources import toolkit
from data_sources.connections import AttachedSource
from data_sources.results import DataSourceResults, ResultScope
from data_sources.toolkit import suggested_saved_chart
from platform_test_helpers import admin_headers, user_headers


def scope(user="runner", workspace="work", thread="chat"):
    return ResultScope(org_id=workspace, user_id=user, thread_id=thread)

def test_saved_result_suggests_a_chart_when_the_request_only_asks_for_rows():
    chart = suggested_saved_chart("Reporting", ["oil", "well", "note"], [
        {"oil": "10.25", "well": "A", "note": "First"},
        {"oil": None, "well": "B", "note": "Second"},
    ])
    assert chart.model_dump() == {"kind": "bar", "title": "Reporting", "x_index": 1, "series_indices": [0]}
    assert suggested_saved_chart("Reporting", ["well"], [{"well": "A"}]) is None


def test_result_pages_chart_and_export_share_the_saved_rows(app, client):
    store = app.state.data_source_results
    actor = scope()
    result_id = store.reserve(actor, "run")
    chart = {"kind": "bar", "title": "Production", "x": "well", "series": ["oil", "gas"]}
    truncation = {"reason": "row_limit", "limit": 500}
    query_details = {"sql": "SELECT well, oil, gas, note FROM production LIMIT 500;", "row_limit": 500}
    rows = [{"well": f"Well {i:03}", "oil": i, "gas": i * 2, "note": "production"} for i in range(1, 501)]
    assert store.save(result_id, {
        "source": "Reporting", "row_count": len(rows), "chart": chart,
        "columns": ["well", "oil", "gas", "note"], "truncated": True,
        "truncation": truncation, "query_details": query_details,
    }, rows)
    url = f"/platform/data-source-results/{result_id}"

    first = client.post(url, headers=admin_headers(), json={**actor.model_dump(), "include_chart": True})
    assert first.status_code == 200, first.text
    page = first.json()
    assert datetime.fromisoformat(page["expires_at"]) - datetime.fromisoformat(page["queried_at"]) == timedelta(hours=24)
    assert page["truncation"] == truncation
    assert page["query_details"] == query_details
    assert page["rows"] == rows[:50]
    assert page["chart_rows"] == [
        {key: row[key] for key in ("well", "oil", "gas")} for row in rows
    ]
    last = client.post(url, headers=admin_headers(), json={**actor.model_dump(), "page": 10})
    assert last.json()["rows"] == rows[-50:]
    assert "chart_rows" not in last.json()
    exported = client.post(url, headers=admin_headers(), json={**actor.model_dump(), "export": True})
    assert exported.json()["rows"] == rows

    for other in [scope(user="someone-else"), scope(workspace="other"), scope(thread="other-chat")]:
        assert client.post(url, headers=admin_headers(), json=other.model_dump()).status_code == 404
    assert client.post(url, headers=user_headers("runner"), json=actor.model_dump()).status_code in (401, 403)
    assert client.post(url, headers=admin_headers(), json={**actor.model_dump(), "page": 11}).status_code == 422

    with store.engine.begin() as connection:
        connection.execute(text("UPDATE data_source_result SET expires_at = now() WHERE id = :id"), {"id": result_id})
    assert client.post(url, headers=admin_headers(), json=actor.model_dump()).status_code == 404
    assert store.reserve(actor, "second-run")
    with store.engine.connect() as connection:
        assert connection.execute(text("SELECT count(*) FROM data_source_result_row")).scalar_one() == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("saved", [False, True])
async def test_download_keeps_the_complete_query_from_the_original_read(app, client, tmp_path, monkeypatch, saved):
    store, actor = app.state.data_source_results, scope()
    source_payload = {"id": "source", "name": "Reporting", "secret": "test-password", "settings": {
        "engine": "postgres", "host": "db.example.com", "port": 5432, "database": "reporting", "username": "reader",
    }}
    source = AttachedSource.model_validate(source_payload)
    source_db = create_engine(f"sqlite:///{tmp_path / 'source.db'}")
    with source_db.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE production (well TEXT)")
        connection.exec_driver_sql("INSERT INTO production VALUES ('A')")
    columns = [{"name": "well", "type": String()}]
    monkeypatch.setattr(toolkit, "relation_columns", lambda *_: columns)
    connections = []

    @contextmanager
    def open_source(_source):
        connections.append(_source.id)
        with source_db.connect() as connection:
            yield connection

    monkeypatch.setattr(toolkit, "source_connection", open_source)
    stored_statements = []
    save_sql = store._save_query_sql

    def record_sql(connection, scope, sql, **options):
        stored_statements.append(sql)
        return save_sql(connection, scope, sql, **options)

    monkeypatch.setattr(store, "_save_query_sql", record_sql)
    run = toolkit.SavedResultRun(store, actor, "run")
    tools = toolkit.DataSourcesToolkit([source], saved_run=run)
    values = [f"{'é' * 1_800}{index}" for index in range(5)]
    limit = 500 if saved else 25
    spec = (toolkit.SavedQuerySpec if saved else toolkit.QuerySpec)(
        table={"schema_name": "main", "name": "production"},
        select=[{"column": {"column": "well"}}],
        filters=[{"column": {"column": "well"}, "operator": "ne", "value": value} for value in values],
        limit=limit,
    )
    handler = tools.save_data_source_result if saved else tools.query_data_source
    with store.engine.connect() as connection:
        started = connection.execute(text("SELECT clock_timestamp()")).scalar_one()
    raw = await handler(source.id, spec)
    assert len(raw.encode()) < 16_000
    result = json.loads(raw)
    details = result["query_details"]
    assert details["sql"] is None
    download = details["sql_unavailable"]["download"]
    assert download["thread_id"] == actor.thread_id
    url = f"/platform/data-source-sql/{download['id']}"
    with store.engine.connect() as connection:
        file = connection.execute(text("""
            SELECT saved_result_id, expires_at FROM data_source_query_sql WHERE id = :id
        """), {"id": download["id"]}).mappings().one()
        finished = connection.execute(text("SELECT clock_timestamp()")).scalar_one()
    if saved:
        assert str(file["saved_result_id"]) == result["result_id"]
        assert "expires_at" not in result and "queried_at" not in result
    else:
        assert file["saved_result_id"] is None
        assert started + timedelta(hours=24) <= file["expires_at"] <= finished + timedelta(hours=24)
    response = client.post(url, headers=admin_headers(), json=actor.model_dump())
    expected = ('SELECT source_0."well" AS c0_well\nFROM "main"."production" AS source_0\nWHERE '
                + " AND ".join(f"source_0.\"well\" != '{value}'" for value in values)
                + f"\n LIMIT {limit} OFFSET 0;")
    assert response.status_code == 200, response.text
    assert len(stored_statements) == 1
    assert response.content == stored_statements[0].encode("utf-8")
    assert response.text.split() == expected.split()
    assert response.headers["cache-control"] == "private, no-store"
    assert len(response.content) > 16_000
    for other in [scope(user="someone-else"), scope(workspace="other"), scope(thread="other-chat")]:
        assert client.post(url, headers=admin_headers(), json=other.model_dump()).status_code == 404
    assert client.post(url, headers=user_headers("runner"), json=actor.model_dump()).status_code in (401, 403)
    assert client.post(url, headers=admin_headers(), json={"thread_id": actor.thread_id}).status_code == 422
    if saved:
        result_url = f"/platform/data-source-results/{result['result_id']}"
        initial = client.post(result_url, headers=admin_headers(), json=actor.model_dump())
        assert initial.status_code == 200, initial.text
        original = initial.json()
        assert file["expires_at"] == datetime.fromisoformat(original["expires_at"])
        rerun = client.post(f"{result_url}/rerun", headers=admin_headers(), json={
            **actor.model_dump(), "source": source_payload, "query": spec.model_dump(),
            "expected_expires_at": original["expires_at"],
        })
        assert rerun.status_code == 200, rerun.text
        fresh = rerun.json()
        assert fresh["result_id"] == result["result_id"]
        fresh_expiry = datetime.fromisoformat(fresh["expires_at"])
        assert fresh_expiry > file["expires_at"]
        fresh_id = fresh["query_details"]["sql_unavailable"]["download"]["id"]
        assert fresh_id != download["id"]
        fresh_url = f"/platform/data-source-sql/{fresh_id}"
        assert client.post(url, headers=admin_headers(), json=actor.model_dump()).status_code == 404
        assert client.post(fresh_url, headers=admin_headers(), json=actor.model_dump()).content == response.content
        with store.engine.begin() as connection:
            fresh_file = connection.execute(text("""
                SELECT saved_result_id, expires_at FROM data_source_query_sql WHERE id = :id
            """), {"id": fresh_id}).mappings().one()
            assert fresh_file["expires_at"] == fresh_expiry
            deadline = connection.execute(text("""
                UPDATE data_source_result SET expires_at = now() WHERE id = :id RETURNING expires_at
            """), {"id": fresh_file["saved_result_id"]}).scalar_one()
            connection.execute(text("""
                UPDATE data_source_result_timestamps SET expires_at = :deadline WHERE card_id = :id
            """), {"deadline": deadline, "id": fresh["result_id"]})
        assert store.reserve(scope(user="cleanup"), "run")
        assert store.reference(fresh["result_id"], actor) is None
        with store.engine.connect() as connection:
            assert connection.execute(text("SELECT count(*) FROM data_source_result_row")).scalar_one() == 0
        reopened = client.post(result_url, headers=admin_headers(), json={**actor.model_dump(), "include_chart": True})
        assert reopened.status_code == 200
        history = reopened.json()
        assert history.keys() == {"status", "queried_at", "expires_at"}
        assert history["status"] == "expired"
        assert datetime.fromisoformat(history["expires_at"]) == deadline
        assert datetime.fromisoformat(history["queried_at"]) == datetime.fromisoformat(fresh["queried_at"])
        assert datetime.fromisoformat(history["queried_at"]) > datetime.fromisoformat(original["queried_at"])
        assert client.post(result_url, headers=admin_headers(), json=scope(user="other").model_dump()).status_code == 404
        assert client.post(result_url, headers=admin_headers(), json={**actor.model_dump(), "export": True}).status_code == 404
        assert client.post(fresh_url, headers=admin_headers(), json=actor.model_dump()).status_code == 404
    else:
        with store.engine.begin() as connection:
            connection.execute(text("UPDATE data_source_query_sql SET expires_at = now() WHERE id = :id"),
                               {"id": download["id"]})
        assert client.post(url, headers=admin_headers(), json=actor.model_dump()).status_code == 404
    assert connections == [source.id] * (2 if saved else 1)
    source_db.dispose()


def test_existing_saved_downloads_adopt_their_result_expiry(app):
    store, actor = app.state.data_source_results, scope()
    sql = "SELECT '" + "a" * 16_000 + "';"
    legacy_id = store.save_query_sql(actor, sql)
    assert legacy_id
    quick_id = store.save_query_sql(actor, sql)
    assert quick_id
    result_id = store.reserve(actor, "run")
    assert result_id
    metadata = {"query_details": {"sql_unavailable": {"download": {"id": str(legacy_id)}}}}
    expires = store.save(result_id, metadata, [])
    with store.engine.begin() as connection:
        legacy_expiry = connection.execute(text("SELECT expires_at FROM data_source_query_sql WHERE id = :id"),
                                           {"id": legacy_id}).scalar_one()
        assert legacy_expiry < expires
        quick_expiry = connection.execute(text("SELECT expires_at FROM data_source_query_sql WHERE id = :id"),
                                          {"id": quick_id}).scalar_one()

    DataSourceResults(store.engine)

    with store.engine.connect() as connection:
        query_file = text("SELECT saved_result_id, expires_at FROM data_source_query_sql WHERE id = :id")
        assert connection.execute(query_file, {"id": legacy_id}).one() == (result_id, expires)
        assert connection.execute(query_file, {"id": quick_id}).one() == (None, quick_expiry)


@pytest.mark.parametrize("older_history", [False, True])
def test_backfills_timestamps_from_existing_expired_snapshots(app, client, older_history):
    store, actor = app.state.data_source_results, scope()
    result_id = store.reserve(actor, "old-result")
    assert store.save(result_id, {"row_count": 0}, [])
    with store.engine.begin() as connection:
        if older_history:
            connection.execute(text("""
                UPDATE data_source_result_timestamps
                SET queried_at = queried_at - interval '2 days', expires_at = expires_at - interval '2 days'
                WHERE card_id = :id
            """), {"id": result_id})
        else:
            connection.execute(text("DELETE FROM data_source_result_timestamps WHERE card_id = :id"), {"id": result_id})
        deadline = connection.execute(text("""
            UPDATE data_source_result SET expires_at = now() WHERE id = :id RETURNING expires_at
        """), {"id": result_id}).scalar_one()
    DataSourceResults(store.engine)
    assert store.reserve(scope(user="cleanup"), "run")
    response = client.post(f"/platform/data-source-results/{result_id}", headers=admin_headers(), json=actor.model_dump())
    assert response.status_code == 200
    assert response.json() == {
        "status": "expired", "queried_at": (deadline - timedelta(hours=24)).isoformat(), "expires_at": deadline.isoformat(),
    }


def test_a_sql_storage_error_keeps_the_saved_rows_available(app, client, monkeypatch):
    store, actor = app.state.data_source_results, scope()
    result_id = store.reserve(actor, "run")
    details = {"sql": None, "row_limit": 500, "sql_unavailable": {"reason": "size_limit", "max_bytes": 16_000}}

    def fail_storage(connection, *_args, **_options):
        connection.execute(text("SELECT 1 / 0"))

    monkeypatch.setattr(store, "_save_query_sql", fail_storage)
    expiry = store.save(result_id, {"query_details": details}, [{"well": "A"}], download_sql="SELECT 'A';")
    assert expiry
    result = client.post(f"/platform/data-source-results/{result_id}", headers=admin_headers(), json=actor.model_dump())
    assert result.status_code == 200
    assert result.json()["rows"] == [{"well": "A"}]
    assert result.json()["query_details"]["sql_unavailable"]["download_unavailable"] is True


def test_query_sql_storage_caps_artifacts_per_user_and_prunes_expired_files(app):
    store, actor = app.state.data_source_results, scope()
    sql = "SELECT '" + "a" * 16_000 + "';"
    for _ in range(30):
        assert store.save_query_sql(actor, sql)
    assert store.save_query_sql(scope(workspace="other"), sql) is None
    assert store.save_query_sql(scope(user="other"), sql)
    with store.engine.begin() as connection:
        connection.execute(text("UPDATE data_source_query_sql SET expires_at = now()"))
    assert store.save_query_sql(actor, sql)
    with store.engine.connect() as connection:
        assert connection.execute(text("SELECT count(*) FROM data_source_query_sql")).scalar_one() == 1


def test_simultaneous_requests_share_the_user_slot_and_failed_reads_count_toward_rate(app):
    store = app.state.data_source_results
    actor = scope()
    with ThreadPoolExecutor(max_workers=5) as pool:
        reservations = list(pool.map(lambda index: store.reserve(actor, f"concurrent-{index}"), range(5)))
    running = [reservation for reservation in reservations if reservation]
    assert len(running) == 1
    assert store.reserve(scope(workspace="other"), "while-running") is None

    store.release(running[0])
    for index in range(2):
        reservation = store.reserve(actor, f"sequential-{index}")
        assert reservation
        store.release(reservation)
    assert store.reserve(scope(workspace="other"), "rate-limit") is None
    assert store.reserve(scope(user="another-user"), "allowed")


def test_workspace_and_global_concurrency_caps(app):
    store = app.state.data_source_results
    workspace = [store.reserve(scope(user=f"runner-{index}"), "run") for index in range(3)]
    assert all(workspace)
    assert store.reserve(scope(user="fourth"), "run") is None
    for index in range(5):
        assert store.reserve(scope(user=f"extra-{index}", workspace=f"workspace-{index}"), "run")
    assert store.reserve(scope(user="ninth", workspace="empty"), "run") is None
    store.release(workspace[0])
    assert store.reserve(scope(user="ninth", workspace="empty"), "run")


def test_global_throughput_cap_counts_completed_attempts(app):
    store = app.state.data_source_results
    for index in range(60):
        result = store.reserve(scope(user=f"runner-{index}", workspace=f"workspace-{index}"), "run")
        assert result
        store.release(result)
    assert store.reserve(scope(user="runner-after-cap", workspace="new"), "run") is None


def test_rerun_uses_same_card_after_cleanup_with_fresh_rows_and_expiration(app, client, monkeypatch):
    from contextlib import nullcontext

    store = app.state.data_source_results
    actor = scope()
    card = store.reserve(actor, "run")
    old_expiry = store.save(card, {
        "source": "Reporting", "columns": ["well", "oil"], "row_count": 1, "truncated": False,
    }, [{"well": "A", "oil": 1}])
    assert old_expiry
    with store.engine.begin() as connection:
        connection.execute(text("UPDATE data_source_result SET expires_at = now() WHERE id = :id"), {"id": card})
    assert store.reserve(scope(user="other", workspace="other"), "cleanup")
    assert store.reference(card, actor) is None

    reads = []

    def read(connection, query, max_bytes, *, capture_sql=None):
        reads.append(query.model_dump())
        return {"columns": ["well", "oil"], "rows": [{"well": "A", "oil": 99}], "truncated": False}

    monkeypatch.setattr(toolkit, "source_connection", lambda source: nullcontext(None))
    monkeypatch.setattr(toolkit, "run_read_query", read)
    payload = {
        **actor.model_dump(),
        "source": {"id": "source", "name": "Reporting", "secret": "current-key",
                   "settings": {"engine": "postgres", "host": "db.example.com", "port": 5432, "database": "reporting", "username": "reader"}},
        "query": {"table": {"schema_name": "reporting", "name": "production"},
                  "select": [{"column": {"column": "well"}}, {"column": {"column": "oil"}}], "limit": 500},
    }
    url = f"/platform/data-source-results/{card}"
    assert client.post(f"{url}/rerun", headers=user_headers("runner"), json=payload).status_code in (401, 403)
    response = client.post(f"{url}/rerun", headers=admin_headers(), json=payload)
    assert response.status_code == 200, response.text
    revived = response.json()
    assert revived["result_id"] == str(card)
    assert revived["expires_at"] > old_expiry.isoformat()
    assert reads[0]["table"]["name"] == "production"
    assert reads[0]["limit"] == 500
    assert client.post(f"{url}/rerun", headers=admin_headers(), json=payload).json() == revived
    assert len(reads) == 1
    page = client.post(url, headers=admin_headers(), json={**actor.model_dump(), "include_chart": True}).json()
    assert page["rows"] == [{"well": "A", "oil": 99}]
    assert page["chart_rows"] == page["rows"]
    assert page["expires_at"] == revived["expires_at"]
    assert page["queried_at"] == revived["queried_at"]
    assert datetime.fromisoformat(revived["queried_at"]) >= old_expiry - timedelta(hours=24)
    assert client.post(url, headers=admin_headers(), json=scope(user="other").model_dump()).status_code == 404


def test_active_rerun_replaces_rows_atomically_and_keeps_each_attempt_in_the_limit(app, client, monkeypatch):
    from contextlib import nullcontext

    store, actor = app.state.data_source_results, scope()
    card = store.reserve(actor, "original")
    metadata = {"source": "Reporting", "columns": ["oil"], "row_count": 1, "truncated": False}
    previous = store.save(card, metadata, [{"oil": 1}])
    url = f"/platform/data-source-results/{card}"
    calls = []

    def read(connection, query, max_bytes, *, capture_sql=None):
        calls.append(query)
        assert store.reference(card, actor)["expires_at"] == previous.isoformat()
        if len(calls) == 1:
            raise toolkit.QueryError("Source unavailable")
        return {"columns": ["oil"], "rows": [{"oil": 99}], "truncated": False}

    monkeypatch.setattr(toolkit, "source_connection", lambda source: nullcontext(None))
    monkeypatch.setattr(toolkit, "run_read_query", read)
    payload = {
        **actor.model_dump(),
        "expected_expires_at": previous.isoformat(),
        "source": {"id": "source", "name": "Reporting", "secret": "current-key",
                   "settings": {"engine": "postgres", "host": "db.example.com", "port": 5432, "database": "reporting", "username": "reader"}},
        "query": {"table": {"schema_name": "reporting", "name": "production"},
                  "select": [{"column": {"column": "oil"}}], "limit": 500},
    }
    assert client.post(f"{url}/rerun", headers=admin_headers(), json=payload).status_code == 422
    assert client.post(url, headers=admin_headers(), json=actor.model_dump()).json()["rows"] == [{"oil": 1}]
    assert datetime.fromisoformat(store.reference(card, actor)["queried_at"]) == previous - timedelta(hours=24)
    response = client.post(f"{url}/rerun", headers=admin_headers(), json=payload)
    assert response.status_code == 200, response.text
    fresh = response.json()
    assert fresh["expires_at"] != previous.isoformat()
    assert client.post(url, headers=admin_headers(), json=actor.model_dump()).json()["rows"] == [{"oil": 99}]
    stale = client.post(url, headers=admin_headers(), json={
        **actor.model_dump(), "expected_expires_at": previous.isoformat(), "export": True,
    })
    assert stale.status_code == 409
    assert client.post(f"{url}/rerun", headers=admin_headers(), json=payload).json() == fresh
    assert client.post(f"{url}/rerun", headers=admin_headers(), json={
        **payload, "expected_expires_at": fresh["expires_at"],
    }).status_code == 429
    assert len(calls) == 2
    with store.engine.connect() as connection:
        assert connection.execute(text("SELECT count(*) FROM data_source_result_row")).scalar_one() == 1


def test_only_one_request_can_refresh_the_same_active_snapshot(app):
    store, actor = app.state.data_source_results, scope()
    card = store.reserve(actor, "original")
    previous = store.save(card, {"row_count": 0}, [])
    with ThreadPoolExecutor(max_workers=5) as pool:
        attempts = list(pool.map(lambda i: store.reserve(actor, f"refresh-{i}", card, previous), range(5)))
    assert sum(attempt is not None for attempt in attempts) == 1
    assert store.reference(card, actor)["expires_at"] == previous.isoformat()

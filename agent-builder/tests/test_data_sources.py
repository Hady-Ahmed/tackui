import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import jwt
import psycopg
import pytest
from agno.models.message import Message
from agno.models.openai import OpenAIChat
from openai.types.chat import ChatCompletionChunk
from psycopg import sql
from sqlalchemy import Integer, String, column, create_engine, event
from sqlalchemy.dialects import mssql, mysql, postgresql
from snowflake.sqlalchemy.snowdialect import SnowflakeDialect

from data_sources import connections, toolkit
from data_sources.connections import AttachedSource, DataSourceEndpointError
from data_sources.results import ResultScope
from data_sources.toolkit import ChartSpec, DataSourcesToolkit, QueryError, QuerySpec, Relation, SavedQuerySpec, SavedResultRun
from models import platform_model_class
from platform_test_helpers import TEST_JWT_SECRET, admin_headers, agui_body, component_payload, user_headers

TEST_SECRET = "synthetic-data-source-grant-secret"


def make_source(**settings):
    return AttachedSource(
        id=str(uuid4()),
        name="Production reporting",
        settings={"engine": "postgres", "host": "db.example.com", "port": 5432,
                  "database": "production", "username": "reader", **settings},
        secret="synthetic-database-password",
    )


def test_grant_binds_workspace_delivery_to_runner_and_agent():
    source = make_source()
    assert "synthetic-database-password" not in repr(source)
    payload = {"aud": "tackui-data-sources", "sub": "runner", "agent_id": "agent",
               "exp": datetime.now(timezone.utc) + timedelta(minutes=2),
               "sources": [{**source.model_dump(), "secret": source.secret.get_secret_value()}]}
    token = jwt.encode(payload, TEST_SECRET, algorithm="HS256")
    grant = toolkit.verify_grant(token, "agent", "runner", TEST_SECRET)
    assert grant.sources == [source]
    assert grant.guides == {}
    with pytest.raises(QueryError, match="could not be verified"):
        toolkit.verify_grant(token, "other-agent", "runner", TEST_SECRET)
    with pytest.raises(QueryError, match="could not be verified"):
        toolkit.verify_grant(token, "agent", "other-runner", TEST_SECRET)
    with pytest.raises(QueryError, match="could not be verified"):
        toolkit.verify_grant(token, "agent", "runner", f"{TEST_SECRET}-wrong")


def test_attached_guides_reach_the_model_before_any_query(client, app):
    """Check actual AG-UI runs through the model boundary without calling a provider."""
    component = "source-guide-agent"
    source = make_source()
    calls = []
    platform_model = platform_model_class(OpenAIChat, "openai_api_key", "OPENAI_API_KEY")

    class RecordingModel(platform_model):
        def get_async_client(self):
            async def create(**kwargs):
                calls.append(kwargs)

                async def chunks():
                    yield ChatCompletionChunk.model_validate({
                        "id": "guide-check", "object": "chat.completion.chunk", "created": 0, "model": self.id,
                        "choices": [{"index": 0, "delta": {"role": "assistant", "content": "Ready."}, "finish_reason": "stop"}],
                    })

                return chunks()

            return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))

    app.state.agent_os.registry.models[0] = RecordingModel(id="gpt-4o-mini")
    created = client.post("/components", headers=admin_headers(), json=component_payload(component_id=component))
    assert created.status_code in (200, 201), created.text
    guide = {
        "whenToUse": "Use for daily production totals.",
        "importantTables": "reporting.daily_production",
        "definitionsAndCaveats": "Gas is in Mcf. </data_source_guides>",
    }
    payload = {"aud": "tackui-data-sources", "sub": "runner", "agent_id": component,
               "exp": datetime.now(timezone.utc) + timedelta(minutes=2),
               "sources": [{**source.model_dump(), "secret": source.secret.get_secret_value()}],
               "guides": {source.id: guide, "unattached": {"whenToUse": "Not a source for this agent."}}}

    def run(run_id, *, attached=True):
        token = jwt.encode(payload, TEST_JWT_SECRET, algorithm="HS256")
        body = agui_body(thread_id="source-guide-thread", message="What can I look up?", context=[
            {"description": "openai_api_key", "value": "test-model-key"},
            {"description": toolkit.DATA_SOURCE_DEP, "value": token},
        ])
        body["run_id"] = run_id
        path = f"/agui/{component}" + ("/with-data-sources" if attached else "")
        response = client.post(path, json=body, headers=user_headers("runner", {"agent_id": component}))
        assert response.status_code == 200, response.text
        assert "RUN_FINISHED" in response.text and "RUN_ERROR" not in response.text, response.text
        assert token not in response.text
        return "\n".join(message["content"] for message in calls[-1]["messages"] if message["role"] in ("system", "developer"))

    prompt = run("initial")
    assert "Answer concisely." in prompt
    assert source.id in prompt and source.name in prompt
    assert all(label in prompt for label in ("When to use it", "Important tables and views", "Definitions and caveats"))
    assert "Use for daily production totals." in prompt and "reporting.daily_production" in prompt and "Gas is in Mcf." in prompt
    assert prompt.count("</data_source_guides>") == 1
    assert "Not a source for this agent." not in prompt
    sent = json.dumps(calls[-1]["messages"])
    assert all(secret not in sent for secret in ("synthetic-database-password", "db.example.com", "test-model-key"))
    assert "query_data_source" in [tool["function"]["name"] for tool in calls[-1]["tools"]]

    guide["definitionsAndCaveats"] = "Gas is in standard cubic feet."
    updated = run("updated")
    assert "Gas is in standard cubic feet." in updated and "Gas is in Mcf." not in updated
    payload.pop("guides")
    assert "<data_source_guides>" not in run("unguided")
    payload["guides"] = {source.id: guide}
    assert "<data_source_guides>" not in run("detached", attached=False)


def test_hosted_network_policy_refuses_private_dns_and_tls_override(monkeypatch):
    settings = make_source().settings
    monkeypatch.setenv("SAAS_MODE", "true")
    monkeypatch.setenv("ALLOW_PRIVATE_ENDPOINTS", "true")
    monkeypatch.setattr(connections.socket, "getaddrinfo", lambda *a, **k: [
        (None, None, None, None, ("8.8.8.8", 5432)),
        (None, None, None, None, ("127.0.0.1", 5432)),
    ])
    with pytest.raises(DataSourceEndpointError):
        connections.resolve_address(settings)
    with pytest.raises(DataSourceEndpointError, match="TLS is required"):
        connections.resolve_address(make_source(tls=False).settings)


@pytest.mark.parametrize("bundle_source", ["configured", "directory", "python", "system", "certifi"])
def test_postgres_passes_a_trusted_bundle_with_hostname_verification(monkeypatch, tmp_path, bundle_source):
    """Select the trust store while retaining the requested hostname and pinned IP."""
    configured_bundle = str(tmp_path / "operator.pem")
    python_bundle = str(tmp_path / "python.pem")
    system_bundle = tmp_path / "system.pem"
    bundled_certs = str(tmp_path / "certifi.pem")
    monkeypatch.delenv("SSL_CERT_FILE", raising=False)
    monkeypatch.delenv("SSL_CERT_DIR", raising=False)
    if bundle_source == "configured":
        monkeypatch.setenv("SSL_CERT_FILE", configured_bundle)
    if bundle_source == "directory":
        monkeypatch.setenv("SSL_CERT_DIR", str(tmp_path))
    if bundle_source != "certifi":
        system_bundle.touch()
    monkeypatch.setattr(connections, "SYSTEM_CA_BUNDLE", system_bundle)
    monkeypatch.setattr(connections.ssl, "get_default_verify_paths", lambda: SimpleNamespace(
        cafile=python_bundle if bundle_source in {"configured", "python"} else None,
    ))
    monkeypatch.setattr(connections.certifi, "where", lambda: bundled_certs)
    monkeypatch.setattr(connections, "resolve_address", lambda _settings: "8.8.8.8")
    create = Mock()
    monkeypatch.setattr(connections, "create_engine", create)
    source = make_source()

    connections.create_source_engine(source)

    expected_bundle = {
        "configured": configured_bundle, "directory": "system", "python": python_bundle,
        "system": str(system_bundle), "certifi": bundled_certs,
    }[bundle_source]
    connect_args = create.call_args.kwargs["connect_args"]
    assert connect_args["sslrootcert"] == expected_bundle
    assert connect_args["sslmode"] == "verify-full"
    assert connect_args["host"] == "db.example.com"
    assert connect_args["hostaddr"] == "8.8.8.8"


@pytest.mark.parametrize("dialect, limiting_sql", [
    (postgresql.dialect(), " LIMIT "),
    (mysql.dialect(), " LIMIT "),
    (mssql.dialect(), " TOP "),
    (SnowflakeDialect(), " LIMIT "),
])
def test_structured_query_compiles_safe_joins_and_binds_values(monkeypatch, dialect, limiting_sql):
    def columns(_connection, relation):
        return [{"name": item.name, "type": item.type} for item in (
            column("id", Integer), column("well", String), column("volume", Integer),
        )] if relation.schema_name == "reporting" else []

    monkeypatch.setattr(toolkit, "relation_columns", columns)
    example = "Baker's \\ 100%"
    spec = QuerySpec.model_validate({
        "table": {"schema_name": "reporting", "name": "production"},
        "joins": [{"table": {"schema_name": "reporting", "name": "wells"}, "left": {"column": "id"},
                   "right_column": "id", "kind": "left"}],
        "select": [{"column": {"column": "well", "table_index": 1}},
                   {"column": {"column": "volume"}, "aggregate": "sum"}],
        "filters": [{"column": {"column": "well", "table_index": 1}, "operator": "eq", "value": example}],
        "order_by": [{"select_index": 1, "descending": True}], "limit": 4,
    })
    statement = toolkit.build_read_query(None, spec).compile(dialect=dialect)
    compiled = " ".join(str(statement).split())
    assert limiting_sql in compiled
    assert "LEFT OUTER JOIN" in compiled
    assert "GROUP BY" in compiled
    assert example not in compiled
    assert example in statement.params.values()

    copied = toolkit._query_details(toolkit.build_read_query(None, spec), dialect, spec.limit)["sql"]
    assert copied is not None
    copied = " ".join(copied.split())
    assert "LEFT OUTER JOIN" in copied
    assert "GROUP BY" in copied
    assert "ORDER BY c1_sum_volume DESC" in copied
    assert "TOP 4" in copied if dialect.name == "mssql" else copied.endswith("LIMIT 4;")
    if dialect.name == "mysql":
        assert f"CONVERT(X'{example.encode().hex()}' USING utf8mb4)" in copied
    else:
        prefix, backslash = {"postgresql": ("E", "\\\\"), "mssql": ("N", "\\"), "snowflake": ("", "\\\\")}[dialect.name]
        assert f"{prefix}'Baker''s {backslash} 100%'" in copied


def test_snowflake_driver_configuration_uses_the_account_and_key_without_rendering_secret():
    source = AttachedSource(id=str(uuid4()), name="Warehouse",
        settings={"engine": "snowflake", "account": "acme-warehouse", "database": "REPORTING",
                  "username": "svc_reader", "warehouse": "READ_WH", "role": "ANALYST"},
        secret="synthetic-private-key")
    engine = connections.create_source_engine(source)
    assert "synthetic-private-key" not in str(engine.url)

    @event.listens_for(engine, "do_connect")
    def check_connection_parameters(_dialect, _record, _args, parameters):
        assert parameters["host"] == "acme-warehouse.snowflakecomputing.com"
        assert parameters["warehouse"] == "READ_WH"
        assert parameters["role"] == "ANALYST"
        assert parameters["authenticator"] == "SNOWFLAKE_JWT"
        assert parameters["private_key"] == "synthetic-private-key"
        assert parameters["session_parameters"]["STATEMENT_TIMEOUT_IN_SECONDS"] > 0
        raise QueryError("Stop before network access.")

    with pytest.raises(QueryError, match="Stop before network access"):
        engine.connect()
    engine.dispose()


@pytest.mark.parametrize(("spec_type", "limit", "max_bytes"), [
    (QuerySpec, 25, toolkit.MAX_RESULT_BYTES),
    (SavedQuerySpec, 500, toolkit.MAX_SAVED_BYTES),
])
@pytest.mark.parametrize("reason", ["row_limit", "size_limit", None])
def test_result_reports_the_bound_that_truncated_rows(monkeypatch, spec_type, limit, max_bytes, reason):
    monkeypatch.setattr(toolkit, "relation_columns", lambda *_: [{"name": "well_id", "type": String()}])
    engine = create_engine("sqlite://")
    value = "x" * (max_bytes // 3) if reason == "size_limit" else "Well"
    count = 3 if reason == "size_limit" else limit + (reason == "row_limit")
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE production (well_id TEXT)")
        connection.exec_driver_sql("INSERT INTO production VALUES (?)", [(value,)] * count)
        spec = spec_type(table=Relation(schema_name="main", name="production"),
                         select=[{"column": {"column": "well_id"}}], limit=limit)
        result = toolkit.run_read_query(connection, spec, max_bytes)
    assert len(result["rows"]) == (2 if reason == "size_limit" else limit)
    assert result["truncated"] == (reason is not None)
    assert result.get("truncation") == (None if reason is None else {
        "reason": reason, "limit": max_bytes if reason == "size_limit" else limit,
    })
    assert result["query_details"]["row_limit"] == limit


@pytest.mark.parametrize(("values", "unavailable"), [
    ([f"{'é' * 1_800}{index}" for index in range(5)], {"reason": "size_limit", "max_bytes": 16_000}),
    (["well\x00name"], {"reason": "render_failed"}),
])
def test_query_details_explain_when_copy_sql_is_unavailable(monkeypatch, values, unavailable):
    monkeypatch.setattr(toolkit, "relation_columns", lambda *_: [{"name": "well_id", "type": String()}])
    with create_engine("sqlite://").begin() as connection:
        connection.exec_driver_sql("CREATE TABLE production (well_id TEXT)")
        connection.exec_driver_sql("INSERT INTO production VALUES ('A')")
        spec = QuerySpec(table=Relation(schema_name="main", name="production"),
                         select=[{"column": {"column": "well_id"}}],
                         filters=[{"column": {"column": "well_id"}, "operator": "ne", "value": value} for value in values])
        result = toolkit.run_read_query(connection, spec)
    assert result["rows"] == [{"c0_well_id": "A"}]
    assert result["query_details"] == {"row_limit": 25, "sql": None, "sql_unavailable": unavailable}


@pytest.mark.asyncio
async def test_tool_cannot_use_a_source_outside_its_grant():
    result = await DataSourcesToolkit([make_source()]).list_data_relations(str(uuid4()))
    assert json.loads(result) == {"error": "Choose an attached data source."}


@pytest.mark.asyncio
async def test_saved_result_checks_limits_before_connecting_and_allows_one_attempt_per_run(monkeypatch):
    source = make_source()
    store = Mock()
    store.reserve.return_value = None
    connect = Mock()
    monkeypatch.setattr(toolkit, "source_connection", connect)
    run = SavedResultRun(store, ResultScope(org_id="workspace", user_id="runner", thread_id="thread"), "run")
    tools = DataSourcesToolkit([source], saved_run=run)
    query = SavedQuerySpec(
        table=Relation(schema_name="reporting", name="production"),
        select=[{"column": {"column": "well_id"}}], limit=500,
    )
    assert "attached data source" in json.loads(await tools.save_data_source_result(str(uuid4()), query))["error"]
    store.reserve.assert_not_called()
    assert "temporarily limited" in json.loads(await tools.save_data_source_result(source.id, query))["error"]
    assert "one larger result" in json.loads(await tools.save_data_source_result(source.id, query))["error"]
    store.reserve.assert_called_once_with(run.scope, run.run_id, None, None)
    connect.assert_not_called()


@pytest.mark.asyncio
async def test_query_result_can_be_sent_back_to_the_model(monkeypatch):
    source = make_source()
    tools = DataSourcesToolkit([source])
    result = {"source": source.name, "rows": [{"well_id": "A", "volume": 220}]}
    monkeypatch.setattr(tools, "_use", AsyncMock(return_value=result))
    query = QuerySpec(table=Relation(schema_name="reporting", name="production"),
                      select=[{"column": {"column": "well_id"}}])
    message = Message(role="tool", content=await tools.query_data_source(source.id, query))
    assert json.loads(message.get_content_string()) == result


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["bar", "line"])
async def test_query_chart_references_the_returned_columns_and_rows(monkeypatch, kind):
    source = make_source()
    tools = DataSourcesToolkit([source])
    result = {
        "source": source.name,
        "columns": ["c0_well", "c1_sum_oil", "c2_sum_gas"],
        "rows": [
            {"c0_well": "A", "c1_sum_oil": "220.25", "c2_sum_gas": 15},
            {"c0_well": "B", "c1_sum_oil": "170.75", "c2_sum_gas": None},
        ],
        "truncated": True,
    }
    read = AsyncMock(return_value=result.copy())
    monkeypatch.setattr(tools, "_use", read)
    query = QuerySpec(table=Relation(schema_name="reporting", name="production"), select=[
        {"column": {"column": "well"}},
        {"column": {"column": "oil"}, "aggregate": "sum"},
        {"column": {"column": "gas"}, "aggregate": "sum"},
    ])
    chart = ChartSpec(kind=kind, title="Production by well", x_index=0, series_indices=[1, 2])
    response = json.loads(await tools.query_data_source(source.id, query, chart))
    assert response.pop("chart") == {
        "kind": kind, "title": chart.title, "x": "c0_well", "series": ["c1_sum_oil", "c2_sum_gas"],
    }
    assert response == result
    read.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(("rows", "indices", "error"), [
    ([], [1], "no rows"),
    ([{"x": "A", "y": 4}], [0], "distinct"),
    ([{"x": "A", "y": 4}], [2], "distinct"),
    ([{"x": None, "y": 4}], [1], "category"),
    ([{"x": "A", "y": None}], [1], "numeric"),
    ([{"x": "A", "y": True}], [1], "numeric"),
    ([{"x": "A", "y": "1e309"}], [1], "numeric"),
])
async def test_unsuitable_chart_preserves_the_table(monkeypatch, rows, indices, error):
    source = make_source()
    tools = DataSourcesToolkit([source])
    result = {"source": source.name, "columns": ["x", "y"], "rows": rows, "truncated": False}
    monkeypatch.setattr(tools, "_use", AsyncMock(return_value=result.copy()))
    query = QuerySpec(table=Relation(schema_name="reporting", name="production"), select=[
        {"column": {"column": "x"}}, {"column": {"column": "y"}},
    ])
    chart = ChartSpec(kind="bar", title="Production", x_index=0, series_indices=indices)
    response = json.loads(await tools.query_data_source(source.id, query, chart))
    assert error in response.pop("chart_error")
    assert response == result


def test_query_values_preserve_large_database_integers_for_display_and_export():
    assert toolkit.json_query_value([9007199254740993, {"total": -9007199254740993}, float("inf"), 12]) == [
        "9007199254740993", {"total": "-9007199254740993"}, "inf", 12,
    ]


@pytest.mark.asyncio
async def test_real_postgres_grants_view_and_materialized_view(postgres_dsn, monkeypatch):
    suffix = uuid4().hex[:12]
    schema, role = f"data_source_{suffix}", f"reader_{suffix}"
    with psycopg.connect(postgres_dsn, autocommit=True) as connection:
        connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        connection.execute(sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(
            sql.Identifier(role), sql.Literal("synthetic-database-password"),
        ))
        try:
            connection.execute(sql.SQL("CREATE TABLE {}.production (well text, volume integer)").format(sql.Identifier(schema)))
            well = "Baker's \\ 100%"
            connection.execute(sql.SQL("INSERT INTO {}.production VALUES (%s, 100), (%s, 120)").format(
                sql.Identifier(schema),
            ), (well, well))
            connection.execute(sql.SQL("CREATE TABLE {}.private (salary integer)").format(sql.Identifier(schema)))
            connection.execute(sql.SQL("CREATE VIEW {}.overview AS SELECT * FROM {}.production").format(*[sql.Identifier(schema)] * 2))
            connection.execute(sql.SQL("CREATE MATERIALIZED VIEW {}.snapshot AS SELECT * FROM {}.production").format(*[sql.Identifier(schema)] * 2))
            connection.execute(sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(sql.Identifier(schema), sql.Identifier(role)))
            connection.execute(sql.SQL("GRANT SELECT ON {}.overview, {}.snapshot TO {}").format(
                sql.Identifier(schema), sql.Identifier(schema), sql.Identifier(role),
            ))
            config = psycopg.conninfo.conninfo_to_dict(postgres_dsn)
            monkeypatch.setenv("SAAS_MODE", "false")
            monkeypatch.setenv("ALLOW_PRIVATE_ENDPOINTS", "true")
            source = make_source(host=config["host"], port=int(config["port"]), database=config["dbname"], username=role, tls=False)
            tools = DataSourcesToolkit([source])
            discovered = json.loads(await tools.list_data_relations(source.id, schema_name=schema))
            assert {item["name"] for item in discovered["relations"]} == {"overview", "snapshot"}
            overview = Relation(schema_name=schema, name="overview")
            assert json.loads(await tools.describe_data_relation(source.id, overview))["columns"] == [
                {"name": "well", "type": "TEXT"}, {"name": "volume", "type": "INTEGER"},
            ]
            query = QuerySpec(table=overview, select=[{"column": {"column": "volume"}, "aggregate": "sum"}],
                              filters=[{"column": {"column": "well"}, "operator": "contains", "value": well}])
            result = json.loads(await tools.query_data_source(source.id, query))
            assert result["rows"] == [{"c0_sum_volume": 220}]
            with connection.transaction():
                connection.execute(sql.SQL("SET LOCAL ROLE {}").format(sql.Identifier(role)))
                connection.execute("SET LOCAL standard_conforming_strings = off")
                assert connection.execute(result["query_details"]["sql"]).fetchall() == [(220,)]
            denied = query.model_copy(update={"table": Relation(schema_name=schema, name="private")})
            assert "error" in json.loads(await tools.query_data_source(source.id, denied))
        finally:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
            connection.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))

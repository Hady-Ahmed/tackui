import json
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock
from uuid import uuid4

from agno.models.message import Message

import jwt
import psycopg
import pytest
from psycopg import sql
from sqlalchemy import Integer, String, column, create_engine, event
from sqlalchemy.dialects import mssql, mysql, postgresql
from snowflake.sqlalchemy.snowdialect import SnowflakeDialect

from data_sources import connections, toolkit
from data_sources.connections import AttachedSource, DataSourceEndpointError
from data_sources.toolkit import DataSourcesToolkit, QueryError, QuerySpec, Relation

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
    assert toolkit.verify_grant(token, "agent", "runner", TEST_SECRET) == [source]
    with pytest.raises(QueryError, match="could not be verified"):
        toolkit.verify_grant(token, "other-agent", "runner", TEST_SECRET)
    with pytest.raises(QueryError, match="could not be verified"):
        toolkit.verify_grant(token, "agent", "other-runner", TEST_SECRET)
    with pytest.raises(QueryError, match="could not be verified"):
        toolkit.verify_grant(token, "agent", "runner", f"{TEST_SECRET}-wrong")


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
    example = "a quoted well name 'A'"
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


def test_hard_output_limit_marks_truncation(monkeypatch):
    monkeypatch.setattr(toolkit, "relation_columns", lambda *_: [{"name": "well_id", "type": String()}])
    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE production (well_id TEXT)")
        connection.exec_driver_sql("INSERT INTO production VALUES ('A'), ('B'), ('C')")
        spec = QuerySpec(table=Relation(schema_name="main", name="production"),
                         select=[{"column": {"column": "well_id"}}], limit=2)
        result = toolkit.run_read_query(connection, spec)
    assert len(result["rows"]) == 2
    assert result["truncated"] is True


@pytest.mark.asyncio
async def test_tool_cannot_use_a_source_outside_its_grant():
    result = await DataSourcesToolkit([make_source()]).list_data_relations(str(uuid4()))
    assert json.loads(result) == {"error": "Choose an attached data source."}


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
            connection.execute(sql.SQL("INSERT INTO {}.production VALUES ('A', 100), ('A', 120)").format(sql.Identifier(schema)))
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
            query = QuerySpec(table=overview, select=[{"column": {"column": "volume"}, "aggregate": "sum"}])
            result = json.loads(await tools.query_data_source(source.id, query))
            assert result["rows"] == [{"c0_sum_volume": 220}]
            denied = query.model_copy(update={"table": Relation(schema_name=schema, name="private")})
            assert "error" in json.loads(await tools.query_data_source(source.id, denied))
        finally:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
            connection.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))

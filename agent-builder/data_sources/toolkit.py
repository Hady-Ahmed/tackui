import json
import math
import os
import re
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

import anyio
import jwt
from agno.tools.function import Function
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Date, DateTime, Numeric, String, and_, column, func, inspect, literal, select, table, text
from sqlalchemy.engine import Connection, Dialect
from sqlalchemy.exc import CompileError, SQLAlchemyError
from sqlalchemy.sql import Select
from sqlalchemy.sql import quoted_name

from data_sources.connections import AttachedSource, DataSourceEndpointError, Source, create_source_engine
from data_sources.results import MAX_SAVED_BYTES, MAX_SAVED_ROWS, DataSourceResults, ResultScope

DATA_SOURCE_DEP = "data_source_grant"
MAX_TABLES = 80
MAX_ROWS = 100
MAX_RESULT_BYTES = 40_000
MAX_COPY_SQL_BYTES = 16_000
DECIMAL_VALUE = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")


class QueryError(ValueError):
    pass


class SavedResultLimited(QueryError):
    pass


class QueryPart(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Relation(QueryPart):
    schema_name: str = Field(min_length=1, max_length=255)
    name: str = Field(min_length=1, max_length=255)


class ColumnRef(QueryPart):
    column: str = Field(min_length=1, max_length=255)
    table_index: int = Field(default=0, ge=0, le=3)


class Projection(QueryPart):
    column: ColumnRef | None = None
    aggregate: Literal["count", "sum", "avg", "min", "max"] | None = None


class Join(QueryPart):
    table: Relation
    left: ColumnRef
    right_column: str = Field(min_length=1, max_length=255)
    kind: Literal["inner", "left"] = "inner"


Value = str | int | float | bool | None


class Filter(QueryPart):
    column: ColumnRef
    operator: Literal["eq", "ne", "lt", "lte", "gt", "gte", "in", "contains", "is_null", "is_not_null"]
    value: Value | list[Value] = None


class Order(QueryPart):
    select_index: int = Field(ge=0, le=19)
    descending: bool = False


class QuerySpec(QueryPart):
    table: Relation
    select: list[Projection] = Field(min_length=1, max_length=20)
    joins: list[Join] = Field(default_factory=list, max_length=3)
    filters: list[Filter] = Field(default_factory=list, max_length=20)
    order_by: list[Order] = Field(default_factory=list, max_length=5)
    limit: int = Field(default=25, ge=1, le=MAX_ROWS)


class SavedQuerySpec(QuerySpec):
    limit: int = Field(ge=MAX_ROWS + 1, le=MAX_SAVED_ROWS)


ChartIndex = Annotated[int, Field(strict=True, ge=0, le=19)]


class ChartSpec(QueryPart):
    model_config = ConfigDict(str_strip_whitespace=True)
    kind: Literal["bar", "line"]
    title: str = Field(min_length=1, max_length=120)
    x_index: ChartIndex
    series_indices: list[ChartIndex] = Field(min_length=1, max_length=6)


def chart_columns(chart: ChartSpec, columns: list[str], rows: list[dict]):
    indices = [chart.x_index, *chart.series_indices]
    if len(set(indices)) != len(indices) or any(index < 0 or index >= len(columns) for index in indices):
        raise QueryError("Choose distinct chart columns from the query's select list.")
    x, *series = [columns[index] for index in indices]
    if not rows:
        raise QueryError("The query returned no rows to chart.")
    if any(not isinstance(row[x], (str, int, float, bool)) for row in rows):
        raise QueryError("Choose a category column with a value in every row.")
    for column_name in series:
        values = [row[column_name] for row in rows if row[column_name] is not None]
        if not values or not all(is_chart_number(value) for value in values):
            raise QueryError("Each chart series needs numeric values. Nulls are shown as gaps.")
    return {"kind": chart.kind, "title": chart.title, "x": x, "series": series}


def is_chart_number(value: object) -> bool:
    if type(value) in (int, float):
        return math.isfinite(value)
    return isinstance(value, str) and bool(DECIMAL_VALUE.fullmatch(value)) and math.isfinite(float(value))


def json_query_value(value):
    if (type(value) is int and abs(value) > 2**53 - 1) or (type(value) is float and not math.isfinite(value)):
        return str(value)
    if isinstance(value, dict):
        return {key: json_query_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_query_value(item) for item in value]
    return value


@contextmanager
def source_connection(source: Source):
    engine = create_source_engine(source)
    try:
        with engine.connect() as connection:
            if connection.dialect.name == "mysql":
                connection.exec_driver_sql("START TRANSACTION READ ONLY")
            yield connection
    finally:
        engine.dispose()


def list_relations(connection: Connection, search: str = "", schema_name: str | None = None):
    if connection.dialect.name == "postgresql":
        rows = connection.execute(text("""
            SELECT n.nspname AS schema_name, c.relname AS name,
                   CASE c.relkind WHEN 'm' THEN 'materialized view' WHEN 'v' THEN 'view' ELSE 'table' END AS kind
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
              AND (CAST(:schema_name AS text) IS NULL OR n.nspname = :schema_name)
              AND (strpos(lower(n.nspname || '.' || c.relname), lower(:search)) > 0 OR :search = '')
              AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
              AND pg_catalog.has_any_column_privilege(c.oid, 'SELECT')
            ORDER BY n.nspname, c.relname LIMIT :maximum
        """), {"schema_name": schema_name, "search": search, "maximum": MAX_TABLES + 1})
        return [dict(row) for row in rows.mappings()]
    return inspect_relations(connection, search, schema_name)


def inspect_relations(connection: Connection, search: str, schema_name: str | None):
    objects = table(
        "tables", column("table_schema"), column("table_name"), column("table_type"),
        schema="information_schema",
    )
    if connection.dialect.name == "snowflake":
        # Snowflake stores unquoted INFORMATION_SCHEMA identifiers uppercase.
        objects = table(
            "TABLES", column("TABLE_SCHEMA"), column("TABLE_NAME"), column("TABLE_TYPE"),
            schema="INFORMATION_SCHEMA",
        )
    schema, name, kind = list(objects.c)
    statement = (select(schema.label("schema_name"), name.label("name"), kind.label("kind"))
                 .where(func.lower(schema).not_in(["information_schema", "sys", "mysql", "performance_schema"]))
                 .where(kind.in_(["BASE TABLE", "VIEW", "MATERIALIZED VIEW", "EXTERNAL TABLE"]))
                 .order_by(schema, name)
                 .limit(MAX_TABLES + 1))
    if connection.dialect.name == "mysql":
        statement = statement.where(schema == connection.engine.url.database)
    if schema_name:
        statement = statement.where(schema == schema_name)
    if search:
        statement = statement.where(func.lower(schema + literal(".") + name).contains(search.lower(), autoescape=True))
    return [dict(row) for row in connection.execute(statement).mappings()]


def relation_columns(connection: Connection, relation: Relation):
    if connection.dialect.name == "postgresql":
        names = set(connection.execute(text("""
            SELECT a.attname
            FROM pg_catalog.pg_attribute a
            JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = :schema AND c.relname = :name
              AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
              AND a.attnum > 0 AND NOT a.attisdropped
              AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
              AND pg_catalog.has_column_privilege(c.oid, a.attname, 'SELECT')
        """), {"schema": relation.schema_name, "name": relation.name}).scalars())
        if not names:
            raise QueryError("That relation is unavailable through this connection.")
        columns = inspect(connection).get_columns(relation.name, schema=relation.schema_name)
        return [item for item in columns if item["name"] in names]

    relations = list_relations(connection, f"{relation.schema_name}.{relation.name}", relation.schema_name)
    if not any(row["name"] == relation.name for row in relations):
        raise QueryError("That relation is unavailable through this connection.")
    # Reflection can require extra metadata grants (for example SHOW VIEW
    # on MySQL). Read the catalog that is visible to the connection instead.
    rows = connection.execute(text("""
        SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = :schema AND TABLE_NAME = :name
        ORDER BY ORDINAL_POSITION
    """), {"schema": relation.schema_name, "name": relation.name})
    return [{"name": name, "type": _catalog_type(data_type), "data_type": data_type} for name, data_type in rows]


def _catalog_type(data_type: str):
    data_type = data_type.lower()
    if data_type == "date":
        return Date()
    if data_type.startswith(("datetime", "timestamp")):
        return DateTime()
    if data_type in {"decimal", "numeric", "number"}:
        return Numeric()
    # Unknown types stay untyped for bound values. The engine still reads
    # the column in its native type, including in aggregates.
    return String() if data_type in {"text", "varchar", "nvarchar", "char", "string"} else None


def _filter_value(term, value):
    if isinstance(value, str):
        if len(value) > 2_000:
            raise QueryError("A filter value is too long.")
        try:
            python_type = term.type.python_type
            if python_type in (date, datetime):
                return python_type.fromisoformat(value)
            if python_type is Decimal:
                return Decimal(value)
        except NotImplementedError:
            pass
        except (ValueError, ArithmeticError):
            raise QueryError("A filter value does not match the column type.") from None
    return value


def _condition(term, item: Filter):
    if item.operator in ("is_null", "is_not_null"):
        return term.is_(None) if item.operator == "is_null" else term.is_not(None)
    if item.operator == "contains" and isinstance(item.value, str) and len(item.value) <= 2_000:
        return term.contains(item.value, autoescape=True)
    if item.operator == "in" and isinstance(item.value, list) and 0 < len(item.value) <= 50:
        return term.in_([_filter_value(term, value) for value in item.value])
    comparisons = {
        "eq": term.__eq__, "ne": term.__ne__, "lt": term.__lt__,
        "lte": term.__le__, "gt": term.__gt__, "gte": term.__ge__,
    }
    if item.operator not in comparisons or isinstance(item.value, list):
        raise QueryError("Use a value that matches the selected filter operator.")
    if item.value is None and item.operator not in ("eq", "ne"):
        raise QueryError("Choose a non-null value for this comparison.")
    return comparisons[item.operator](_filter_value(term, item.value))


def build_read_query(connection: Connection, request: QuerySpec):
    relations = [request.table, *(join.table for join in request.joins)]
    tables = [
        table(
            quoted_name(relation.name, True),
            *(column(quoted_name(item["name"], True), item["type"]) for item in relation_columns(connection, relation)),
            schema=quoted_name(relation.schema_name, True),
        ).alias(f"source_{index}")
        for index, relation in enumerate(relations)
    ]

    def resolve(ref: ColumnRef, before: int = len(tables)):
        if ref.table_index >= before or ref.column not in tables[ref.table_index].c:
            raise QueryError("A column is unavailable. Describe the relation to see its columns.")
        return tables[ref.table_index].c[ref.column]

    from_clause = tables[0]
    for index, join in enumerate(request.joins, start=1):
        right = resolve(ColumnRef(column=join.right_column, table_index=index))
        from_clause = from_clause.join(tables[index], resolve(join.left, before=index) == right, isouter=join.kind == "left")

    expressions = []
    group_by = []
    for index, projection in enumerate(request.select):
        term = resolve(projection.column) if projection.column else None
        if projection.aggregate:
            if term is None and projection.aggregate != "count":
                raise QueryError("Select a column for this aggregate.")
            expression = getattr(func, projection.aggregate)(term) if term is not None else func.count()
            label = f"{projection.aggregate}_{term.name}" if term is not None else "count"
        elif term is not None:
            expression = term
            group_by.append(term)
            label = str(term.name)
        else:
            raise QueryError("Select a column or count rows.")
        # Prefixes keep duplicate names from joins distinct in every dialect.
        expressions.append(expression.label(f"c{index}_{label[:48]}"))

    statement = select(*expressions).select_from(from_clause)
    if request.filters:
        statement = statement.where(and_(*(_condition(resolve(item.column), item) for item in request.filters)))
    if group_by and any(item.aggregate for item in request.select):
        statement = statement.group_by(*group_by)
    for item in request.order_by:
        if item.select_index >= len(expressions):
            raise QueryError("Sort by a column in the select list.")
        term = expressions[item.select_index]
        statement = statement.order_by(term.desc() if item.descending else term.asc())
    return statement.limit(request.limit + 1)


def _query_details(statement: Select, dialect: Dialect, row_limit: int,
                   capture_sql: Callable[[str], None] | None = None) -> dict:
    # A DBAPI placeholder style can double literal percent signs. The copied
    # statement goes directly into a SQL client instead of through the DBAPI.
    display_dialect = type(dialect)(paramstyle="named")

    class CopyCompiler(display_dialect.statement_compiler):
        def render_literal_value(self, value, type_):
            if isinstance(value, str):
                if "\x00" in value:
                    raise CompileError("Cannot copy a string containing a null character.")
                quoted = value.replace("'", "''")
                if dialect.name == "mssql":
                    return f"N'{quoted}'"
                if "\\" in value:
                    if dialect.name == "mysql":
                        # Keep the same value with or without NO_BACKSLASH_ESCAPES.
                        return f"CONVERT(X'{value.encode('utf-8').hex()}' USING utf8mb4)"
                    if dialect.name in {"postgresql", "snowflake"}:
                        quoted = quoted.replace("\\", "\\\\")
                        prefix = "E" if dialect.name == "postgresql" else ""
                        return f"{prefix}'{quoted}'"
                return f"'{quoted}'"
            if (isinstance(value, float) and not math.isfinite(value)) or (
                isinstance(value, Decimal) and not value.is_finite()
            ):
                raise CompileError("Cannot copy a non-finite number as a SQL literal.")
            return super().render_literal_value(value, type_)

    try:
        compiler = CopyCompiler(display_dialect, statement.limit(row_limit), compile_kwargs={"literal_binds": True})
        sql = str(compiler) + ";"
        sql_bytes = len(sql.encode("utf-8"))
    except (CompileError, UnicodeError):
        return {"row_limit": row_limit, "sql": None, "sql_unavailable": {"reason": "render_failed"}}
    if sql_bytes > MAX_COPY_SQL_BYTES:
        if capture_sql is not None:
            capture_sql(sql)
        return {"row_limit": row_limit, "sql": None,
                "sql_unavailable": {"reason": "size_limit", "max_bytes": MAX_COPY_SQL_BYTES}}
    return {"row_limit": row_limit, "sql": sql}


def run_read_query(connection: Connection, request: QuerySpec, max_bytes: int = MAX_RESULT_BYTES,
                   *, capture_sql: Callable[[str], None] | None = None):
    statement = build_read_query(connection, request)
    if request.limit > MAX_ROWS and connection.dialect.supports_server_side_cursors:
        statement = statement.execution_options(stream_results=True, max_row_buffer=16)
    rows = []
    size = 0
    truncation = None
    with connection.execute(statement) as result:
        for row in result.mappings():
            if len(rows) == request.limit:
                truncation = {"reason": "row_limit", "limit": request.limit}
                break
            encoded = json.dumps(json_query_value(dict(row)), default=str)
            size += len(encoded.encode("utf-8"))
            if size > max_bytes:
                truncation = {"reason": "size_limit", "limit": max_bytes}
                break
            rows.append(json.loads(encoded))
        columns = list(result.keys())
    response = {"columns": columns, "rows": rows, "truncated": truncation is not None,
                "query_details": _query_details(statement, connection.dialect, request.limit, capture_sql)}
    if truncation:
        response["truncation"] = truncation
    return response


def test_data_source(source: Source):
    try:
        with source_connection(source) as connection:
            connection.execute(select(1)).scalar_one()
            objects = [f"{row['schema_name']}.{row['name']}" for row in list_relations(connection)[:5]]
            return {"connected": True, "objects": objects}
    except DataSourceEndpointError:
        return {"connected": False, "reason": "endpoint"}
    except ImportError:
        return {"connected": False, "reason": "driver"}
    except Exception:
        # Some drivers raise authentication/transport exceptions outside
        # DBAPI's hierarchy. Never return or log the driver error or DSN.
        return {"connected": False, "reason": "connection"}


class SourceGuide(BaseModel):
    """Workspace-authored reference text, kept separate from source permissions."""

    model_config = ConfigDict(extra="forbid")
    when_to_use: str = Field(default="", alias="whenToUse", max_length=600)
    important_tables: str = Field(default="", alias="importantTables", max_length=800)
    definitions_and_caveats: str = Field(default="", alias="definitionsAndCaveats", max_length=1200)


class SourceGrant(BaseModel):
    """Validated fields from the signed run grant."""

    sources: list[AttachedSource] = Field(min_length=1, max_length=5)
    guides: dict[str, SourceGuide] = Field(default_factory=dict, max_length=5)
    org_id: str | None = Field(default=None, min_length=1, max_length=200)


def verify_grant(token: str, agent_id: str, user_id: str, secret: str) -> SourceGrant:
    if not secret or not user_id:
        raise QueryError("Data source access could not be verified.")
    try:
        payload = jwt.decode(token, secret, algorithms=["HS256"], audience="tackui-data-sources",
                             subject=user_id, options={"require": ["exp", "aud", "sub"]})
        if payload.get("agent_id") != agent_id:
            raise ValueError
        return SourceGrant.model_validate(payload)
    except (jwt.InvalidTokenError, ValueError):
        raise QueryError("Data source access could not be verified.") from None


def add_chart(result: dict, chart: ChartSpec | None):
    if chart is not None and "error" not in result:
        try:
            result["chart"] = chart_columns(chart, result["columns"], result["rows"])
        except QueryError as error:
            result["chart_error"] = str(error)


def suggested_saved_chart(title: str, columns: list[str], rows: list[dict]) -> ChartSpec | None:
    numeric = []
    categories = []
    for index, column_name in enumerate(columns):
        values = [row[column_name] for row in rows if row[column_name] is not None]
        if not values:
            continue
        if all(is_chart_number(value) for value in values):
            numeric.append(index)
        if len(values) == len(rows) and all(isinstance(value, (str, int, float, bool)) for value in values):
            categories.append(index)
    # Prefer a category or date. If every column is numeric, retain select-list order for the two axes.
    categories.sort(key=lambda index: index in numeric)
    for category in categories:
        measure = next((index for index in numeric if index != category), None)
        if measure is not None:
            return ChartSpec(kind="bar", title=title, x_index=category, series_indices=[measure])
    return None


@dataclass(frozen=True)
class SavedResultRun:
    store: DataSourceResults
    scope: ResultScope
    run_id: str


def _attach_sql_download(result: dict, run: SavedResultRun, sql: str):
    unavailable = result["query_details"]["sql_unavailable"]
    try:
        query_id = run.store.save_query_sql(run.scope, sql)
    except SQLAlchemyError:
        query_id = None
    if query_id is None:
        unavailable["download_unavailable"] = True
    else:
        unavailable["download"] = {"id": str(query_id), "thread_id": run.scope.thread_id}


def save_query_result(run: SavedResultRun, source: AttachedSource, query: SavedQuerySpec,
                      chart: ChartSpec | None, card_id: UUID | None = None,
                      expected_expires_at: datetime | None = None) -> dict:
    result_id = run.store.reserve(run.scope, run.run_id, card_id, expected_expires_at)
    if result_id is None:
        if card_id and (current := run.store.reference(card_id, run.scope)):
            if datetime.fromisoformat(current["expires_at"]) != expected_expires_at:
                return current
        raise SavedResultLimited("Larger query results are temporarily limited. Use a smaller query or try again later.")
    expires_at = None
    try:
        oversized_sql = []
        with source_connection(source) as connection:
            result = run_read_query(connection, query, MAX_SAVED_BYTES, capture_sql=oversized_sql.append)
            queried_at = datetime.now(timezone.utc).isoformat()
        if oversized_sql:
            _attach_sql_download(result, run, oversized_sql[0])
        chart_spec = chart or suggested_saved_chart(source.name, result["columns"], result["rows"])
        add_chart(result, chart_spec)
        if not chart_spec:
            result["chart_error"] = "Select a category and a numeric measure to chart these rows."
        rows = result.pop("rows")
        metadata = {"source": source.name, "row_count": len(rows), "queried_at": queried_at, **result}
        expires_at = run.store.save(result_id, metadata, rows)
        if expires_at is None:
            raise QueryError("The result took too long to save. Try a smaller query.")
        return {**metadata, "expires_at": expires_at.isoformat(),
                "result_id": str(card_id or result_id), "thread_id": run.scope.thread_id}
    finally:
        if expires_at is None:
            run.store.release(result_id)


class DataSourcesToolkit:
    def __init__(self, sources: list[AttachedSource], guides: dict[str, SourceGuide] | None = None,
                 saved_run: SavedResultRun | None = None):
        self.sources = {source.id: source for source in sources}
        self.guides = guides or {}
        self.limiter = anyio.CapacityLimiter(2)
        self.saved_run = saved_run
        self.saved_result_attempted = False

    def guide_context(self) -> str:
        """Build model-facing reference text from the verified attachments only."""
        entries = []
        for source_id, source in self.sources.items():
            guide = self.guides.get(source_id)
            if guide is None:
                continue
            fields = {
                "When to use it": guide.when_to_use,
                "Important tables and views": guide.important_tables,
                "Definitions and caveats": guide.definitions_and_caveats,
            }
            notes = {label: value for label, value in fields.items() if value}
            if notes:
                entries.append({"source_id": source_id, "source_name": source.name, **notes})
        if not entries:
            return ""
        reference = json.dumps(entries, ensure_ascii=False, indent=2).replace("<", "\\u003c").replace(">", "\\u003e")
        return (
            "Use these workspace-authored data source guides as reference for choosing a source, finding tables, "
            "and interpreting results. Follow the agent instructions and available tools. "
            "Verify table and column names with the database tools.\n"
            f"<data_source_guides>\n{reference}\n</data_source_guides>"
        )

    async def _use(self, source_id, operation):
        source = self.sources.get(source_id)
        if source is None:
            return {"error": "Choose an attached data source."}

        def execute():
            with source_connection(source) as connection:
                return operation(connection)

        try:
            return {"source": source.name, **await anyio.to_thread.run_sync(execute, limiter=self.limiter)}
        except QueryError as error:
            return {"error": str(error)}
        except Exception:
            return {"error": "The database could not complete this read. Check the source or try a narrower query."}

    async def list_data_relations(self, source_id: str, search: str = "", schema_name: str | None = None) -> str:
        """Find readable tables and views in an attached source. Search by object or schema name."""
        def discover(connection):
            rows = list_relations(connection, search[:255], schema_name)
            return {"relations": rows[:MAX_TABLES], "truncated": len(rows) > MAX_TABLES}
        return json.dumps(await self._use(source_id, discover))

    async def describe_data_relation(self, source_id: str, relation: Relation) -> str:
        """Describe columns before building a query. Use exactly the schema and relation from discovery."""
        def describe(connection):
            columns = relation_columns(connection, relation)
            return {"columns": [{"name": item["name"], "type": item.get("data_type") or str(item["type"])} for item in columns]}
        return json.dumps(await self._use(source_id, describe))

    async def query_data_source(self, source_id: str, query: QuerySpec, chart: ChartSpec | None = None) -> str:
        """Read data using a structured query. The base table index is 0, joins are numbered in order starting at 1.
        Sort by zero-based select index. Include filters and use aggregates for totals; result rows may be truncated.
        This tool returns up to 100 rows. If the user explicitly requests 101 to 500 rows and
        save_data_source_result is available, use that tool for a single paged result.
        For chart requests, pass chart with kind (bar or line), a title, x_index for the category or date,
        and series_indices for the numeric measures. Use zero-based select indices and sort in display order.
        One query with chart displays its table and chart together in chat. Summarize the results without
        recreating the table or chart. If chart_error is returned, explain it or retry with suitable columns.
        If truncated, report the kept row count and the reason in truncation. Chat displays query_details.
        Report the source, relevant filters and units when known, and never assume missing rows are zero."""
        oversized_sql = []
        result = await self._use(source_id, lambda connection: run_read_query(connection, query, capture_sql=oversized_sql.append))
        if oversized_sql and self.saved_run is not None and "error" not in result:
            await anyio.to_thread.run_sync(_attach_sql_download, result, self.saved_run, oversized_sql[0], limiter=self.limiter)
        add_chart(result, chart)
        return json.dumps(result)

    async def save_data_source_result(self, source_id: str, query: SavedQuerySpec, chart: ChartSpec | None = None) -> str:
        """Save one query result when the user asks for 101 to 500 rows, with a paged table and CSV in chat.
        Set query.limit to the requested row count. Use the structured select, filters and order_by
        just as in query_data_source. Pass chart with kind (bar or line), title, x_index and
        series_indices for the chart the user wants. Otherwise a chart is added when the columns support one.
        The tool returns a row count and a result reference.
        If truncated, report the kept row count and the reason in truncation. The UI displays the rows,
        chart, CSV and query details."""
        run = self.saved_run
        source = self.sources.get(source_id)
        if run is None or source is None:
            return json.dumps({"error": "Choose an attached data source in this chat."})
        if self.saved_result_attempted:
            return json.dumps({"error": "Only one larger result can be created per reply. Send a new message to try again."})
        self.saved_result_attempted = True

        try:
            result = await anyio.to_thread.run_sync(save_query_result, run, source, query, chart, limiter=self.limiter)
            return json.dumps({**result, "run_id": run.run_id})
        except QueryError as error:
            return json.dumps({"error": str(error)})
        except Exception:
            return json.dumps({"error": "The larger result could not be saved. Check the source or try a narrower query."})

    def functions(self) -> list[Function]:
        discover = Function.from_callable(self.list_data_relations)
        discover.description = f"{discover.description}\nAttached sources: " + ", ".join(
            f"{source.name} ({source.id})" for source in self.sources.values()
        )
        functions = [discover, Function.from_callable(self.describe_data_relation), Function.from_callable(self.query_data_source)]
        if self.saved_run:
            functions.append(Function.from_callable(self.save_data_source_result))
        return functions


def toolkit_for_run(token: str, agent_id: str, user_id: str, store: DataSourceResults,
                    thread_id: str, run_id: str) -> DataSourcesToolkit:
    grant = verify_grant(token, agent_id, user_id, os.getenv("JWT_SECRET", ""))
    saved_run = None
    if grant.org_id and 0 < len(thread_id) <= 200 and 0 < len(run_id) <= 200:
        saved_run = SavedResultRun(store, ResultScope(org_id=grant.org_id, user_id=user_id, thread_id=thread_id), run_id)
    return DataSourcesToolkit(grant.sources, grant.guides, saved_run)

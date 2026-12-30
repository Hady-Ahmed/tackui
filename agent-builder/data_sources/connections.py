import os
import socket
import ssl
from pathlib import Path
from typing import Annotated, Literal

import certifi
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StringConstraints
from sqlalchemy import create_engine
from sqlalchemy.engine import Engine, URL
from sqlalchemy.pool import NullPool

from connector_network import _is_public

CONNECT_TIMEOUT = 4
QUERY_TIMEOUT = 6
SYSTEM_CA_BUNDLE = Path("/etc/ssl/certs/ca-certificates.crt")

Name = Annotated[str, StringConstraints(min_length=1, max_length=255, pattern=r"^[^\x00-\x1f\x7f]+$")]


class DataSourceEndpointError(ValueError):
    pass


class NetworkSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    engine: Literal["postgres", "mysql", "mssql"]
    host: Annotated[str, StringConstraints(max_length=253, pattern=r"(?i)^(?:[a-z0-9][a-z0-9.-]*|[0-9a-f:]+)$")]
    port: int = Field(ge=1, le=65535)
    database: Name
    username: Name
    tls: bool = True


class SnowflakeSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    engine: Literal["snowflake"]
    account: Annotated[str, StringConstraints(max_length=120, pattern=r"(?i)^[a-z0-9_]+-[a-z0-9_]+$")]
    database: Name
    username: Name
    warehouse: Name
    role: Name | Literal[""] = ""


class Source(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Annotated[str, StringConstraints(min_length=1, max_length=100)]
    settings: NetworkSettings | SnowflakeSettings
    secret: SecretStr = Field(min_length=1, max_length=12_000)


class AttachedSource(Source):
    id: str


def resolve_address(settings: NetworkSettings) -> str:
    allow_private = os.getenv("SAAS_MODE") != "true" and os.getenv("ALLOW_PRIVATE_ENDPOINTS") == "true"
    if not settings.tls and not allow_private:
        raise DataSourceEndpointError("TLS is required.")
    try:
        addresses = socket.getaddrinfo(settings.host, settings.port, type=socket.SOCK_STREAM)
    except OSError:
        raise DataSourceEndpointError("Database host could not be resolved.") from None
    ips = [entry[4][0] for entry in addresses]
    if not ips or (not allow_private and any(not _is_public(ip) for ip in ips)):
        raise DataSourceEndpointError("Database address is unavailable.")
    return ips[0]


def _postgres_ca_bundle() -> str:
    """Resolve a PEM bundle without relying on bundled libpq's CA search path."""
    if os.getenv("SSL_CERT_DIR"):
        # Explicit directories require libpq's system mode, which also honors SSL_CERT_FILE.
        return "system"
    bundle = os.getenv("SSL_CERT_FILE") or ssl.get_default_verify_paths().cafile
    if bundle:
        return bundle
    if SYSTEM_CA_BUNDLE.is_file():
        return str(SYSTEM_CA_BUNDLE)
    return certifi.where()


def postgres_engine(settings: NetworkSettings, password: str) -> Engine:
    address = resolve_address(settings)
    return create_engine(
        URL.create("postgresql+psycopg"),
        connect_args={
            "host": settings.host,
            "hostaddr": address,
            "port": settings.port,
            "dbname": settings.database,
            "user": settings.username,
            "password": password,
            "connect_timeout": CONNECT_TIMEOUT,
            "sslmode": "verify-full" if settings.tls else "disable",
            **({"sslrootcert": _postgres_ca_bundle()} if settings.tls else {}),
            "options": f"-c default_transaction_read_only=on -c statement_timeout={QUERY_TIMEOUT * 1000}",
        },
        poolclass=NullPool,
        hide_parameters=True,
    )


def mysql_engine(settings: NetworkSettings, password: str) -> Engine:
    import pymysql

    def connect():
        address = resolve_address(settings)
        connection = pymysql.Connection(
            host=settings.host, port=settings.port, user=settings.username, password=password,
            database=settings.database, defer_connect=True,
            ssl=ssl.create_default_context() if settings.tls else None, ssl_disabled=not settings.tls,
            connect_timeout=CONNECT_TIMEOUT, read_timeout=QUERY_TIMEOUT, write_timeout=QUERY_TIMEOUT,
        )
        with_handle = socket.create_connection((address, settings.port), CONNECT_TIMEOUT)
        try:
            connection.connect(with_handle)
            with connection.cursor() as cursor:
                if "mariadb" in connection.get_server_info().lower():
                    cursor.execute("SET SESSION max_statement_time = %s", (QUERY_TIMEOUT,))
                else:
                    cursor.execute("SET SESSION max_execution_time = %s", (QUERY_TIMEOUT * 1000,))
            return connection
        except BaseException:
            with_handle.close()
            raise

    return create_engine(
        URL.create("mysql+pymysql", database=settings.database),
        creator=connect, poolclass=NullPool, hide_parameters=True,
    )


def mssql_engine(settings: NetworkSettings, password: str) -> Engine:
    from data_sources.mssql import connect_mssql

    return create_engine(
        URL.create("mssql+pytds", database=settings.database),
        creator=lambda: connect_mssql(settings, password, resolve_address(settings)),
        poolclass=NullPool, hide_parameters=True,
    )


def snowflake_engine(settings: SnowflakeSettings, key: str) -> Engine:
    from snowflake.sqlalchemy import URL as snowflake_url

    url_fields = {
        "account": settings.account,
        "user": settings.username,
        "database": settings.database,
        "warehouse": settings.warehouse,
    }
    if settings.role:
        url_fields["role"] = settings.role
    return create_engine(
        snowflake_url(**url_fields),
        connect_args={
            "authenticator": "SNOWFLAKE_JWT",
            "private_key": key.strip(),
            "login_timeout": CONNECT_TIMEOUT,
            "network_timeout": QUERY_TIMEOUT,
            "session_parameters": {
                "STATEMENT_TIMEOUT_IN_SECONDS": QUERY_TIMEOUT,
                "STATEMENT_QUEUED_TIMEOUT_IN_SECONDS": QUERY_TIMEOUT,
            },
        },
        poolclass=NullPool, hide_parameters=True,
    )


def create_source_engine(source: Source) -> Engine:
    settings = source.settings
    password = source.secret.get_secret_value()
    if isinstance(settings, SnowflakeSettings):
        return snowflake_engine(settings, password)
    drivers = {"postgres": postgres_engine, "mysql": mysql_engine, "mssql": mssql_engine}
    return drivers[settings.engine](settings, password)

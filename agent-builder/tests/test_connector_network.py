import socket
from unittest.mock import AsyncMock

import anyio
import httpcore2
import httpx2
import pytest

from connector_network import PublicConnectorBackend, create_connector_toolkit


def _answer(address):
    return (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, 443))


async def test_backend_connects_to_the_validated_numeric_address(monkeypatch):
    resolve = AsyncMock(return_value=[_answer("93.184.216.34")])
    connect = AsyncMock()
    monkeypatch.setattr(anyio, "getaddrinfo", resolve)
    monkeypatch.setattr(httpcore2.AnyIOBackend, "connect_tcp", connect)

    await PublicConnectorBackend().connect_tcp("mcp.example.test", 443)

    resolve.assert_awaited_once_with("mcp.example.test", 443, type=socket.SOCK_STREAM)
    connect.assert_awaited_once_with("93.184.216.34", 443, timeout=None, local_address=None, socket_options=None)


async def test_backend_can_fall_back_to_another_verified_address(monkeypatch):
    resolve = AsyncMock(return_value=[_answer("93.184.216.34"), _answer("93.184.216.35")])
    connect = AsyncMock(side_effect=[httpcore2.ConnectTimeout(), object()])
    monkeypatch.setattr(anyio, "getaddrinfo", resolve)
    monkeypatch.setattr(httpcore2.AnyIOBackend, "connect_tcp", connect)

    await PublicConnectorBackend().connect_tcp("mcp.example.test", 443)

    assert [call.args[0] for call in connect.await_args_list] == ["93.184.216.34", "93.184.216.35"]


@pytest.mark.parametrize("destination", ["127.0.0.1", "100.64.0.1", "::ffff:127.0.0.1", "64:ff9b::7f00:1"])
async def test_backend_rejects_any_non_public_address_before_connecting(monkeypatch, destination):
    resolve = AsyncMock(return_value=[_answer("93.184.216.34"), _answer(destination)])
    connect = AsyncMock()
    monkeypatch.setattr(anyio, "getaddrinfo", resolve)
    monkeypatch.setattr(httpcore2.AnyIOBackend, "connect_tcp", connect)

    with pytest.raises(httpcore2.ConnectError, match="public addresses"):
        await PublicConnectorBackend().connect_tcp("mcp.example.test", 443)

    connect.assert_not_awaited()


async def test_saas_connector_keeps_transport_guard_when_private_opt_in_is_set(monkeypatch):
    monkeypatch.setenv("SAAS_MODE", "true")
    monkeypatch.setenv("ALLOW_PRIVATE_ENDPOINTS", "true")
    connect = AsyncMock()
    monkeypatch.setattr(httpcore2.AnyIOBackend, "connect_tcp", connect)

    toolkit = create_connector_toolkit("http://127.0.0.1/mcp", None)
    try:
        with pytest.raises(Exception) as error:
            await toolkit.__aenter__()
        # FastMCP may wrap the underlying HTTP transport exception.
        cause = error.value
        while cause.__cause__ is not None and not isinstance(cause, httpx2.ConnectError):
            cause = cause.__cause__
        assert isinstance(cause, httpx2.ConnectError)
        assert "public addresses" in str(cause)
    finally:
        await toolkit.__aexit__(None, None, None)

    connect.assert_not_awaited()

"""Public-only transport for organization MCP connectors."""

import ipaddress
import os
import socket

import anyio
import httpcore2
import httpx2
from agno.tools.mcp import MCPTools
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport


_GLOBAL_V6 = ipaddress.IPv6Network("2000::/3")
_NAT64 = ipaddress.IPv6Network("64:ff9b::/96")
_SPECIAL_V4 = (ipaddress.IPv4Network("192.0.0.0/24"), ipaddress.IPv4Network("192.88.99.0/24"))
_SPECIAL_V6 = tuple(ipaddress.IPv6Network(prefix) for prefix in (
    "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
))


def _is_public(address: str) -> bool:
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip in _NAT64:
            ip = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        elif ip not in _GLOBAL_V6 or any(ip in network for network in _SPECIAL_V6):
            return False
    if isinstance(ip, ipaddress.IPv4Address) and any(ip in network for network in _SPECIAL_V4):
        return False
    return ip.is_global and not ip.is_multicast and not ip.is_reserved


class PublicConnectorBackend(httpcore2.AnyIOBackend):
    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        try:
            with anyio.fail_after(timeout):
                answers = await anyio.getaddrinfo(host, port, type=socket.SOCK_STREAM)
                addresses = list(dict.fromkeys(answer[4][0] for answer in answers))
                if not addresses or not all(_is_public(address) for address in addresses):
                    raise httpcore2.ConnectError("MCP endpoint must resolve to public addresses")

                # HTTP Core keeps the origin and TLS server name. Only the TCP
                # destination changes to a numeric address from this lookup.
                for index, address in enumerate(addresses):
                    # Leave time for a later address if the first family has
                    # a blackholed route. The entire operation is still bounded.
                    attempt_timeout = 2.0 if index < len(addresses) - 1 else None
                    try:
                        return await super().connect_tcp(
                            address, port, timeout=attempt_timeout,
                            local_address=local_address, socket_options=socket_options,
                        )
                    except (httpcore2.ConnectError, httpcore2.ConnectTimeout):
                        continue
                raise httpcore2.ConnectError("MCP endpoint could not be reached")
        except TimeoutError as error:
            raise httpcore2.ConnectTimeout("MCP connection timed out") from error
        except (OSError, ValueError) as error:
            raise httpcore2.ConnectError("MCP endpoint could not be resolved") from error


class _PublicConnectorTransport(httpx2.AsyncHTTPTransport):
    def __init__(self):
        # HTTPX owns the HTTP request/response adapter. Substitute the pool
        # because its transport constructor doesn't expose network_backend.
        self._pool = httpcore2.AsyncConnectionPool(
            ssl_context=httpx2.create_ssl_context(), network_backend=PublicConnectorBackend(),
        )


def _public_http_client(*, headers=None, auth=None, **_):
    return httpx2.AsyncClient(
        transport=_PublicConnectorTransport(), headers=headers, auth=auth,
        timeout=httpx2.Timeout(30.0, read=300.0),
        trust_env=False, follow_redirects=False,
    )


class _PublicMCPTools(MCPTools):
    def __init__(self, url: str, headers: dict[str, str] | None):
        transport = StreamableHttpTransport(url, headers=headers, httpx_client_factory=_public_http_client)
        self._connector_client = Client(transport, timeout=10.0, mode="legacy")
        self._connector_open = False
        super().__init__(url=url, transport="streamable-http", session=self._connector_client)

    async def __aenter__(self):
        await self._connector_client.__aenter__()
        self._connector_open = True
        return await super().__aenter__()

    async def __aexit__(self, *exc):
        try:
            await super().__aexit__(*exc)
        finally:
            if self._connector_open:
                self._connector_open = False
                await self._connector_client.__aexit__(*exc)


def create_connector_toolkit(url: str, headers: dict[str, str] | None) -> MCPTools:
    if os.environ.get("SAAS_MODE") != "true" and os.environ.get("ALLOW_PRIVATE_ENDPOINTS") == "true":
        return MCPTools(url=url, transport="streamable-http", headers=headers)
    return _PublicMCPTools(url, headers)

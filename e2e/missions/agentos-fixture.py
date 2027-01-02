"""Run the real AgentOS with loopback routes for SDKs with fixed base URLs."""
import os
import runpy
import sys
from pathlib import Path

import httpx
import httpx2
from ddgs.engines.duckduckgo import Duckduckgo

root = Path.cwd()
sys.path.insert(0, str(root))
fixture = httpx.URL(os.environ["E2E_PROVIDER_URL"])
Duckduckgo.search_url = f"{fixture}/duckduckgo"
prefixes = {"openrouter.ai": b"/openrouter", "api.deepseek.com": b"/deepseek"}
def route_provider(send):
    async def fixture_send(self, request, *args, **kwargs):
        prefix = prefixes.get(request.url.host)
        if prefix is not None:
            base = type(request.url)(str(fixture))
            request.url = base.copy_with(raw_path=prefix + request.url.raw_path)
            request.headers["host"] = base.netloc.decode()
        return await send(self, request, *args, **kwargs)

    return fixture_send


httpx.AsyncClient.send = route_provider(httpx.AsyncClient.send)
httpx2.AsyncClient.send = route_provider(httpx2.AsyncClient.send)
runpy.run_path(str(root / "main.py"), run_name="__main__")

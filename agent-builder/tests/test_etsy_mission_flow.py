"""Etsy mission flow: five drafts, five images, one report — no real network.

This is the integration seam the mission actually uses: the real toolkit
turns each cycle's model intent into Etsy's wire contract, fetches saved
artifacts by mission token, and reports the cycle through the real
``mission_report`` Function. Only two boundaries are mocked, exactly where
the plan allows: Etsy HTTP is a ``MockTransport``, and the callback service
is the same transport under a different origin (it stands in for tackui's
internal routes).

The test also arms the real toolkit the way the dispatcher does, pinning
that a mission in ``ask_before_risky`` pauses ``update_listing`` while the
draft-create path (the phase-1 write this mission is allowed to do without
confirmation) stays unguarded.
"""
from types import SimpleNamespace
from urllib.parse import parse_qs

import httpx
import pytest

import mission_tools
import toolkits.etsy as etsy_module
from credentials import reset_run_credentials, set_run_credentials
from toolkits.etsy import EtsyTools

ETSY_API_BASE = "https://etsy.test/v3/application"
CALLBACK_BASE = "https://tackui.test"
ACCESS_TOKEN = "777.etsy-access-token-value"
KEYSTRING = "app-keystring-value"
SHARED_SECRET = "app-shared-secret-value"
SHOP_ID = "321"
MISSION_ID = "mission-etsy-flow"
CYCLE_ID = "cycle-1"
MISSION_TOKEN = "mission-callback-token-value"

IMAGE_BYTES = b"\x89PNG\r\n\x1a\n" + b"pixels" * 8


@pytest.fixture(autouse=True)
def etsy_env(monkeypatch):
    """Hermetic env and per-run credentials for one connected mission."""
    monkeypatch.setenv("ETSY_API_BASE_URL", ETSY_API_BASE)
    monkeypatch.setenv(mission_tools.MISSION_CALLBACK_BASE_URL_ENV, CALLBACK_BASE)
    monkeypatch.delenv("ETSY_KEYSTRING", raising=False)
    monkeypatch.delenv("ETSY_SHARED_SECRET", raising=False)
    token = set_run_credentials(
        {
            "etsy_access_token": ACCESS_TOKEN,
            "etsy_shop_id": SHOP_ID,
            "mission_callback_token": MISSION_TOKEN,
        }
    )
    yield
    reset_run_credentials(token)


def _mission_deps():
    """The reserved deps a mission cycle carries for report/artifact calls."""
    return {
        mission_tools.MISSION_CONTEXT_KEY: {
            "mission_id": MISSION_ID,
            "cycle_id": CYCLE_ID,
            "approval_mode": "ask_before_risky",
            "risk_tools": ["update_listing"],
        },
        mission_tools.MISSION_CALLBACK_TOKEN_KEY: MISSION_TOKEN,
    }


class FakeMissionBoundary:
    """Routes Etsy API + tackui callback requests, recording every one."""

    def __init__(self):
        self.drafts = []
        self.images = []
        self.artifact_fetches = []
        self.reports = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        if url.host == "etsy.test":
            return self._etsy(request)
        if url.host == "tackui.test":
            return self._tackui(request)
        raise AssertionError(f"unexpected origin {url.host}")

    def _etsy(self, request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and url_path(request) == f"/v3/application/shops/{SHOP_ID}/listings":
            form = parse_qs(request.content.decode())
            listing_id = 100 + len(self.drafts)
            self.drafts.append({"form": form, "request": request})
            return httpx.Response(
                201,
                json={
                    "listing_id": listing_id,
                    "state": "draft",
                    "title": form["title"][0],
                    "url": f"https://www.etsy.com/listing/{listing_id}",
                },
            )
        if request.method == "POST" and url_path(request).endswith("/images"):
            listing_id = int(url_path(request).split("/listings/")[1].split("/")[0])
            image_id = 500 + len(self.images)
            self.images.append({"request": request, "listing_id": listing_id})
            return httpx.Response(
                201,
                json={
                    "listing_id": listing_id,
                    "listing_image_id": image_id,
                    "rank": 1,
                },
            )
        raise AssertionError(f"unexpected Etsy request {request.method} {request.url}")

    def _tackui(self, request: httpx.Request) -> httpx.Response:
        path = url_path(request)
        if request.method == "GET" and path.startswith("/api/artifacts/"):
            artifact_id = path.rsplit("/", 1)[-1]
            self.artifact_fetches.append(
                {"artifact_id": artifact_id, "request": request}
            )
            return httpx.Response(
                200,
                content=IMAGE_BYTES,
                headers={"content-type": "image/png"},
            )
        if request.method == "POST" and path == f"/api/internal/missions/{MISSION_ID}/report":
            self.reports.append(request)
            return httpx.Response(200, json={"ok": True, "cycle_id": CYCLE_ID})
        raise AssertionError(f"unexpected callback request {request.method} {request.url}")


def url_path(request: httpx.Request) -> str:
    """The request path, keeping this test independent of URL internals."""
    return request.url.path


async def test_five_drafts_and_images_then_one_done_report(monkeypatch):
    """A mocked Etsy mission drafts five listings and reports completion."""
    boundary = FakeMissionBoundary()
    transport = httpx.MockTransport(boundary)
    monkeypatch.setattr(etsy_module, "_HTTP_TRANSPORT", transport)
    monkeypatch.setattr(mission_tools, "_HTTP_TRANSPORT", transport)

    tools = EtsyTools(keystring=KEYSTRING, shared_secret=SHARED_SECRET)

    listing_ids = []
    for index in range(1, 6):
        result = tools.create_draft_listing(
            title=f"Printable poster {index}",
            description=f"High-resolution printable poster number {index}.",
            price=12.5 + index,
            taxonomy_id=2078,
            tags=["printable", "poster"],
        )
        listing_ids.append(result["listing_id"])
        assert result["state"] == "draft"

        uploaded = tools.upload_listing_image(
            result["listing_id"], f"artifact-{index}"
        )
        assert uploaded["listing_id"] == result["listing_id"]
        assert uploaded["image_id"] == 500 + index - 1

    assert len(set(listing_ids)) == 5
    assert len(boundary.drafts) == 5
    assert len(boundary.images) == 5
    # Every draft carries Etsy's mandatory digital-download type and the
    # per-run bearer token never appears in a form/url.
    for draft in boundary.drafts:
        assert draft["form"]["type"] == ["download"]
        assert MISSION_TOKEN not in str(draft["request"].url)
    # Every image fetch is by artifact id with the mission token, never an
    # agent-supplied URL.
    for fetch in boundary.artifact_fetches:
        assert fetch["request"].headers["authorization"] == f"Bearer {MISSION_TOKEN}"
        assert fetch["request"].url.host == "tackui.test"

    # The cycle's final tool call is the real mission_report Function.
    report = next(
        fn
        for fn in mission_tools.build_mission_tools(_mission_deps())
        if fn.name == mission_tools.MISSION_REPORT_TOOL_NAME
    )
    response = await report.entrypoint(
        run_context=mission_tools.RunContext(
            run_id="run-1",
            session_id="thread-1",
            dependencies=_mission_deps(),
        ),
        status="done",
        summary="Created and illustrated five draft listings.",
        result="Five drafts are ready for review in Etsy.",
        plan=[{
            "id": 1,
            "step": "Create five draft listings with images",
            "status": "done",
            "priority": "high",
        }],
        state={"created": 5},
    )
    assert response == {"ok": True, "cycle_id": CYCLE_ID}
    assert len(boundary.reports) == 1
    assert boundary.reports[0].headers["authorization"] == f"Bearer {MISSION_TOKEN}"

    # The dispatcher's arming pass sees the real Toolkit: the risky update is
    # confirmation-gated, the safe draft-create path is not.
    armed = mission_tools.arm_mission_risk_tools(
        SimpleNamespace(tools=[tools]), _mission_deps()
    )
    assert armed == 1
    functions = tools.get_functions()
    assert functions["update_listing"].requires_confirmation is True
    assert functions["create_draft_listing"].requires_confirmation in (None, False)
    assert functions["upload_listing_image"].requires_confirmation in (None, False)

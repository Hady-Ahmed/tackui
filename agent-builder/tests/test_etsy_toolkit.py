"""Etsy toolkit coverage — no real network.

Every request goes through ``httpx.MockTransport`` installed on the toolkit
module's ``_HTTP_TRANSPORT`` seam, so these tests pin the WIRE CONTRACT:

- both app halves are required BEFORE any request (never ``None:<secret>``),
- draft/update writes are ``application/x-www-form-urlencoded`` and carry
  ``type=download``,
- the auth headers carry the app halves and the per-run token,
- 401 maps to ``EtsyTokenExpired`` with no retry, 429 retries bounded and
  honors ``Retry-After``,
- image upload fetches the artifact by id with the mission token, enforces
  PNG/JPEG/GIF + the 1 MB budget, and posts multipart,
- error strings never contain the credentials.
"""
from typing import Any, List
from urllib.parse import parse_qs

import httpx
import pytest

import toolkits.etsy as etsy_module
from credentials import reset_run_credentials, set_run_credentials
from toolkits.etsy import (
    MAX_IMAGE_BYTES,
    EtsyApiError,
    EtsyArtifactError,
    EtsyCredentialsMissing,
    EtsyTokenExpired,
    EtsyTools,
)

API_BASE = "https://etsy.test/v3/application"
CALLBACK_BASE = "https://tackui.test"
ACCESS_TOKEN = "777.etsy-access-token-value"
KEYSTRING = "app-keystring-value"
SHARED_SECRET = "app-shared-secret-value"
SHOP_ID = "321"
MISSION_TOKEN = "mission-callback-token-value"

IMAGE_BYTES = b"\x89PNG\r\n\x1a\n" + b"pixels" * 8


@pytest.fixture(autouse=True)
def etsy_env(monkeypatch):
    """Hermetic env: a fake Etsy origin, no ambient app credentials."""
    monkeypatch.setenv("ETSY_API_BASE_URL", API_BASE)
    monkeypatch.setenv("MISSION_CALLBACK_BASE_URL", CALLBACK_BASE)
    monkeypatch.delenv("ETSY_KEYSTRING", raising=False)
    monkeypatch.delenv("ETSY_SHARED_SECRET", raising=False)


@pytest.fixture
def run_deps():
    """The connection resolver's per-run delivery for a connected shop."""
    token = set_run_credentials(
        {
            "etsy_access_token": ACCESS_TOKEN,
            "etsy_shop_id": SHOP_ID,
            "mission_callback_token": MISSION_TOKEN,
        }
    )
    yield
    reset_run_credentials(token)


@pytest.fixture
def install_transport(monkeypatch):
    """Install a MockTransport handler as the toolkit's HTTP seam."""

    def install(handler) -> List[httpx.Request]:
        seen: List[httpx.Request] = []

        def record(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            return handler(request)

        monkeypatch.setattr(
            etsy_module, "_HTTP_TRANSPORT", httpx.MockTransport(record)
        )
        return seen

    return install


def make_tools(**kwargs: Any) -> EtsyTools:
    return EtsyTools(
        keystring=kwargs.pop("keystring", KEYSTRING),
        shared_secret=kwargs.pop("shared_secret", SHARED_SECRET),
        **kwargs,
    )


# ---------------------------------------------------------------------------
# Preflight — no request without both app halves and a token
# ---------------------------------------------------------------------------


def test_missing_app_credentials_refused_before_request(install_transport):
    seen = install_transport(lambda request: httpx.Response(200, json={}))
    tools = EtsyTools(keystring=None, shared_secret=None)

    with pytest.raises(EtsyCredentialsMissing) as exc:
        tools.get_listing(1)

    message = str(exc.value)
    assert "ETSY_KEYSTRING" in message
    assert "ETSY_SHARED_SECRET" in message
    # The refusal happens before the transport sees anything.
    assert seen == []


def test_missing_access_token_refused_before_request(install_transport):
    seen = install_transport(lambda request: httpx.Response(200, json={}))
    tools = make_tools()

    with pytest.raises(EtsyCredentialsMissing) as exc:
        tools.get_listing(1)

    message = str(exc.value)
    assert "etsy_access_token" in message
    assert "None:" not in message
    assert seen == []


# ---------------------------------------------------------------------------
# Draft writes are form-encoded and carry both auth headers
# ---------------------------------------------------------------------------


def test_create_draft_listing_is_form_encoded_with_type_download(
    install_transport, run_deps
):
    seen = install_transport(
        lambda request: httpx.Response(
            200,
            json={
                "listing_id": 9001,
                "state": "draft",
                "url": "https://www.etsy.com/listing/9001",
            },
        )
    )
    tools = make_tools()

    result = tools.create_draft_listing(
        title="Sunset digital print",
        description="An AI-assisted digital print.",
        price=12.5,
        taxonomy_id=1234,
        quantity=3,
        tags=["ai art", "sunset"],
        materials=["paper", "ink"],
        should_auto_renew=True,
    )

    assert result["listing_id"] == 9001
    assert len(seen) == 1
    request = seen[0]
    assert request.method == "POST"
    assert request.url.scheme == "https"
    assert request.url.host == "etsy.test"
    assert request.url.path == "/v3/application/shops/321/listings"
    assert request.headers["x-api-key"] == f"{KEYSTRING}:{SHARED_SECRET}"
    assert request.headers["authorization"] == f"Bearer {ACCESS_TOKEN}"
    assert request.headers["content-type"] == "application/x-www-form-urlencoded"

    form = parse_qs(request.content.decode())
    assert form["type"] == ["download"]
    assert form["quantity"] == ["3"]
    assert form["title"] == ["Sunset digital print"]
    assert form["description"] == ["An AI-assisted digital print."]
    assert form["price"] == ["12.50"]
    assert form["who_made"] == ["i_did"]
    assert form["when_made"] == ["made_to_order"]
    assert form["taxonomy_id"] == ["1234"]
    # Etsy serializes form array params as comma-separated strings; repeated
    # keys collapse to the last value (the live draft lost 12 of 13 tags).
    assert form["tags"] == ["ai art,sunset"]
    assert form["materials"] == ["paper,ink"]
    assert request.content.decode().count("tags=") == 1
    assert request.content.decode().count("materials=") == 1
    assert form["is_supply"] == ["false"]
    assert form["should_auto_renew"] == ["true"]


def test_update_listing_is_form_encoded(install_transport, run_deps):
    seen = install_transport(
        lambda request: httpx.Response(
            200,
            json={"listing_id": 55, "state": "draft", "title": "New title"},
        )
    )
    tools = make_tools()

    result = tools.update_listing(
        listing_id=55,
        title="New title",
        description="Updated copy.",
        tags=["one", "two"],
        price=9.99,
    )

    assert result == {"listing_id": 55, "state": "draft", "title": "New title"}
    request = seen[0]
    assert request.method == "PATCH"
    assert request.url.path == "/v3/application/shops/321/listings/55"
    assert request.headers["content-type"] == "application/x-www-form-urlencoded"
    form = parse_qs(request.content.decode())
    assert form["title"] == ["New title"]
    assert form["description"] == ["Updated copy."]
    assert form["tags"] == ["one,two"]
    assert request.content.decode().count("tags=") == 1
    assert form["price"] == ["9.99"]


def test_update_listing_requires_a_change(install_transport, run_deps):
    seen = install_transport(lambda request: httpx.Response(200, json={}))
    tools = make_tools()

    with pytest.raises(EtsyApiError) as exc:
        tools.update_listing(listing_id=55)

    assert "at least one change" in str(exc.value)
    assert seen == []


@pytest.mark.parametrize(
    "call",
    [
        lambda tools: tools.get_listing("not-a-number"),
        lambda tools: tools.update_listing(listing_id="not-a-number", title="New"),
        lambda tools: tools.list_listings(limit="not-a-number"),
        lambda tools: tools.upload_listing_image("not-a-number", "artifact-1"),
        lambda tools: tools.upload_listing_image(55, "artifact-1", rank="first"),
    ],
)
def test_non_numeric_ids_raise_a_readable_error(install_transport, run_deps, call):
    seen = install_transport(lambda request: httpx.Response(200, json={}))
    tools = make_tools()

    with pytest.raises(EtsyApiError) as exc:
        call(tools)

    assert "whole number" in str(exc.value)
    assert seen == []


# ---------------------------------------------------------------------------
# Error mapping
# ---------------------------------------------------------------------------


def test_401_maps_to_token_expired_without_retry(install_transport, run_deps):
    seen = install_transport(
        lambda request: httpx.Response(401, json={"error": "invalid_token"})
    )
    tools = make_tools()

    with pytest.raises(EtsyTokenExpired) as exc:
        tools.get_listing(9001)

    message = str(exc.value)
    assert "continue" in message
    assert "401" in message
    assert len(seen) == 1  # never retried with the same token
    assert ACCESS_TOKEN not in message
    assert SHARED_SECRET not in message
    assert KEYSTRING not in message


def test_429_retries_bounded_and_honors_retry_after(install_transport, run_deps):
    attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            return httpx.Response(
                429,
                headers={"Retry-After": "0"},
                json={"error": "rate limit exceeded"},
            )
        return httpx.Response(200, json={"listing_id": 9001, "state": "draft"})

    seen = install_transport(handler)
    tools = make_tools()

    assert tools.get_listing(9001)["listing_id"] == 9001
    assert len(seen) == 3


def test_429_exhausted_is_readable(install_transport, run_deps):
    seen = install_transport(
        lambda request: httpx.Response(
            429, headers={"Retry-After": "0"}, json={"error": "rate limit exceeded"}
        )
    )
    tools = make_tools()

    with pytest.raises(EtsyApiError) as exc:
        tools.get_listing(9001)

    message = str(exc.value)
    assert "429" in message
    assert len(seen) == 3  # MAX_ATTEMPTS
    assert ACCESS_TOKEN not in message


def test_api_error_is_readable_and_secret_free(install_transport, run_deps):
    install_transport(
        lambda request: httpx.Response(
            400, json={"error": "Invalid taxonomy_id for this shop."}
        )
    )
    tools = make_tools()

    with pytest.raises(EtsyApiError) as exc:
        tools.create_draft_listing(
            title="Print",
            description="Digital print.",
            price=5.0,
            taxonomy_id=1,
        )

    message = str(exc.value)
    assert "Invalid taxonomy_id for this shop." in message
    assert "400" in message
    for secret in (ACCESS_TOKEN, KEYSTRING, SHARED_SECRET):
        assert secret not in message


def test_transport_failure_is_readable(install_transport, run_deps):
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("boom", request=request)

    install_transport(handler)
    tools = make_tools()

    with pytest.raises(EtsyApiError) as exc:
        tools.get_listing(9001)

    message = str(exc.value)
    assert "could not be reached" in message
    assert ACCESS_TOKEN not in message


# ---------------------------------------------------------------------------
# Shop resolution
# ---------------------------------------------------------------------------


def test_get_shop_uses_the_stored_shop_id(install_transport, run_deps):
    seen = install_transport(
        lambda request: httpx.Response(
            200,
            json={
                "shop_id": 321,
                "shop_name": "Print Shop",
                "currency_code": "USD",
                "url": "https://www.etsy.com/shop/PrintShop",
            },
        )
    )
    tools = make_tools()

    assert tools.get_shop() == {
        "shop_id": 321,
        "shop_name": "Print Shop",
        "currency_code": "USD",
        "url": "https://www.etsy.com/shop/PrintShop",
    }
    assert len(seen) == 1
    assert seen[0].url.path == "/v3/application/shops/321"


def test_get_shop_accepts_a_json_decoded_numeric_shop_id(install_transport, caplog):
    """The platform delivers etsy_shop_id as a string, but agno's AG-UI
    context json-decode turns all-digit strings into ints. The stored id must
    still be used directly — no fallback /users lookup and no type warning."""
    token = set_run_credentials(
        {"etsy_access_token": ACCESS_TOKEN, "etsy_shop_id": 321}
    )
    try:
        seen = install_transport(
            lambda request: httpx.Response(
                200,
                json={
                    "shop_id": 321,
                    "shop_name": "Print Shop",
                    "currency_code": "USD",
                    "url": "https://www.etsy.com/shop/PrintShop",
                },
            )
        )
        tools = make_tools()

        assert tools.get_shop()["shop_id"] == 321
        assert [request.url.path for request in seen] == [
            "/v3/application/shops/321"
        ]
        assert not any("etsy_shop_id" in record.message for record in caplog.records)
    finally:
        reset_run_credentials(token)


def test_get_shop_resolves_direct_single_object_from_the_access_token(
    install_transport,
):
    token = set_run_credentials({"etsy_access_token": "777.some-secret"})
    try:
        seen = install_transport(
            lambda request: httpx.Response(
                200,
                json={
                    "shop_id": 88,
                    "user_id": 777,
                    "shop_name": "Direct Shop",
                    "currency_code": "EUR",
                    "url": "https://www.etsy.com/shop/DirectShop",
                },
            )
        )
        tools = make_tools()

        assert tools.get_shop() == {
            "shop_id": 88,
            "shop_name": "Direct Shop",
            "currency_code": "EUR",
            "url": "https://www.etsy.com/shop/DirectShop",
        }
        assert len(seen) == 1
        assert seen[0].url.path == "/v3/application/users/777/shops"
    finally:
        reset_run_credentials(token)


def test_get_shop_resolves_from_the_access_token(install_transport):
    token = set_run_credentials({"etsy_access_token": "777.some-secret"})
    try:
        seen = install_transport(
            lambda request: httpx.Response(
                200,
                json={
                    "count": 1,
                    "results": [
                        {
                            "shop_id": 88,
                            "shop_name": "Fallback Shop",
                            "currency_code": "EUR",
                            "url": "https://www.etsy.com/shop/FallbackShop",
                        }
                    ],
                },
            )
        )
        tools = make_tools()

        assert tools.get_shop() == {
            "shop_id": 88,
            "shop_name": "Fallback Shop",
            "currency_code": "EUR",
            "url": "https://www.etsy.com/shop/FallbackShop",
        }
        assert len(seen) == 1
        assert seen[0].url.path == "/v3/application/users/777/shops"
    finally:
        reset_run_credentials(token)


# ---------------------------------------------------------------------------
# Taxonomy
# ---------------------------------------------------------------------------


def test_get_taxonomy_can_filter_by_name(install_transport, run_deps):
    install_transport(
        lambda request: httpx.Response(
            200,
            json={
                "count": 2,
                "results": [
                    {
                        "id": 1,
                        "name": "Art & Collectibles",
                        "children": [
                            {
                                "id": 2,
                                "name": "Prints",
                                "children": [
                                    {
                                        "id": 3,
                                        "name": "Digital Prints",
                                        "children": [],
                                    }
                                ],
                            }
                        ],
                    },
                    {"id": 4, "name": "Home & Living", "children": []},
                ],
            },
        )
    )
    tools = make_tools()

    result = tools.get_taxonomy(query="digital")

    assert result["count"] == 1
    assert result["truncated"] is False
    assert result["results"] == [
        {
            "taxonomy_id": 3,
            "name": "Digital Prints",
            "path": "Art & Collectibles > Prints > Digital Prints",
        }
    ]


# ---------------------------------------------------------------------------
# Image upload: artifact fetch + Etsy multipart
# ---------------------------------------------------------------------------


def _artifact_then_etsy(
    artifact_response: httpx.Response,
) -> Any:
    """A handler routing the internal artifact fetch and the Etsy upload."""

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "tackui.test":
            return artifact_response
        assert request.url.host == "etsy.test"
        return httpx.Response(
            200,
            json={"listing_id": 55, "listing_image_id": 4242, "rank": 1},
        )

    return handler


def test_upload_listing_image_fetches_artifact_and_posts_multipart(
    install_transport, run_deps
):
    seen = install_transport(
        _artifact_then_etsy(
            httpx.Response(
                200, content=IMAGE_BYTES, headers={"Content-Type": "image/png"}
            )
        )
    )
    tools = make_tools()

    result = tools.upload_listing_image(55, "artifact-1", rank=1)

    assert result == {"listing_id": 55, "image_id": 4242, "rank": 1}
    assert len(seen) == 2
    artifact_request, etsy_request = seen
    assert artifact_request.url.path == "/api/artifacts/artifact-1"
    assert artifact_request.headers["authorization"] == f"Bearer {MISSION_TOKEN}"

    assert etsy_request.method == "POST"
    assert etsy_request.url.path == "/v3/application/shops/321/listings/55/images"
    assert etsy_request.headers["content-type"].startswith("multipart/form-data; boundary=")
    body = etsy_request.read()
    assert b'name="image"' in body
    assert b'filename="listing-image.png"' in body
    assert b"Content-Type: image/png" in body
    assert b'name="rank"' in body
    assert IMAGE_BYTES in body


def test_image_upload_requires_a_mission_token(install_transport):
    token = set_run_credentials(
        {"etsy_access_token": ACCESS_TOKEN, "etsy_shop_id": SHOP_ID}
    )
    try:
        seen = install_transport(lambda request: httpx.Response(200, json={}))
        tools = make_tools()

        with pytest.raises(EtsyArtifactError) as exc:
            tools.upload_listing_image(55, "artifact-1")

        message = str(exc.value)
        assert "missions" in message
        assert seen == []
    finally:
        reset_run_credentials(token)


def test_image_upload_rejects_a_malformed_artifact_id(install_transport, run_deps):
    seen = install_transport(lambda request: httpx.Response(200, json={}))
    tools = make_tools()

    with pytest.raises(EtsyArtifactError) as exc:
        tools.upload_listing_image(55, "../api/other")

    assert "artifact id" in str(exc.value)
    assert seen == []


def test_image_upload_rejects_unsupported_mime(install_transport, run_deps):
    seen = install_transport(
        _artifact_then_etsy(
            httpx.Response(
                200, content=b"RIFF....WEBP", headers={"Content-Type": "image/webp"}
            )
        )
    )
    tools = make_tools()

    with pytest.raises(EtsyArtifactError) as exc:
        tools.upload_listing_image(55, "artifact-1")

    message = str(exc.value)
    assert "PNG" in message and "JPEG" in message and "GIF" in message
    assert all(request.url.host == "tackui.test" for request in seen)  # Etsy never called


def test_image_upload_rejects_oversized_artifact(install_transport, run_deps):
    oversized = b"\x89PNG" + b"x" * MAX_IMAGE_BYTES
    assert len(oversized) > MAX_IMAGE_BYTES
    seen = install_transport(
        _artifact_then_etsy(
            httpx.Response(
                200, content=oversized, headers={"Content-Type": "image/png"}
            )
        )
    )
    tools = make_tools()

    with pytest.raises(EtsyArtifactError) as exc:
        tools.upload_listing_image(55, "artifact-1")

    message = str(exc.value)
    assert "smaller" in message
    assert "1 MB" in message
    assert all(request.url.host == "tackui.test" for request in seen)  # Etsy never called

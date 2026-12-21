"""Discovery coverage for the local ``toolkits`` package.

The scan historically walked ``agno.tools.*`` only. It now walks the local
``toolkits`` package with the SAME class/credential derivation, using the
module leaf as the provider slug — so the Etsy toolkit's dep keys are
``etsy_keystring`` / ``etsy_shared_secret``, not ``toolkits.etsy_*``. These
tests pin that contract, the new ``ToolEntry.connection`` marker, and its
pass-through to the builder-facing platform payload.
"""
from catalog_state import CatalogState, platform_tools_payload
from discovery import _CRED_ENV_RE, discover


def test_local_etsy_toolkit_is_discovered_with_provider_slug():
    disc = discover()
    etsy = disc.tool("etsy")
    assert etsy is not None
    assert etsy.class_name == "EtsyTools"
    assert etsy.module == "etsy"  # module leaf, never "toolkits.etsy"
    assert etsy.toolkit_name == "etsy"
    assert etsy.connection == "etsy"
    assert etsy.keyed and etsy.deliverable
    assert etsy.undeliverable_envs == []
    # BOTH app halves derive; a regex that missed KEYSTRING would silently
    # send ``None:<secret>`` at call time.
    assert [(c.env, c.arg, c.dep_key) for c in etsy.credentials] == [
        ("ETSY_KEYSTRING", "keystring", "etsy_keystring"),
        ("ETSY_SHARED_SECRET", "shared_secret", "etsy_shared_secret"),
    ]
    assert {
        "get_shop",
        "get_taxonomy",
        "get_seller_taxonomy",
        "list_listings",
        "get_listing",
        "create_draft_listing",
        "upload_listing_image",
        "update_listing",
    } <= {fn["name"] for fn in etsy.functions}
    # Explicit tool descriptions (not just docstrings) reach the palette.
    draft = next(fn for fn in etsy.functions if fn["name"] == "create_draft_listing")
    assert draft["description"] and "DRAFT" in draft["description"]
    assert draft["parameters"]["properties"]["taxonomy_id"]["type"] == "integer"
    assert not any("etsy" in line.lower() for line in disc.skipped)


def test_local_dalle_toolkit_replaces_stale_agno_toolkit_under_same_slug():
    """Local toolkits win a duplicate function set under the same provider slug.

    agno's stock DalleTools targets the retired dall-e-3/dall-e-2 API; the
    local toolkits.dalle.DalleTools keeps the same ``dalle`` slug and
    ``dalle_api_key`` credential contract so existing agent requirements and
    saved credentials keep working against current GPT Image models.
    """
    disc = discover()
    dalle = disc.tool("dalle")
    assert dalle is not None
    assert dalle.class_name == "DalleTools"
    assert dalle.module == "dalle"
    assert dalle.cls.__module__ == "toolkits.dalle"
    assert [fn["name"] for fn in dalle.functions] == ["create_image"]
    assert [(c.env, c.arg, c.dep_key) for c in dalle.credentials] == [
        ("OPENAI_API_KEY", "api_key", "dalle_api_key"),
    ]
    assert "toolkits.dalle" in disc.tool("dalle").cls.__module__
    assert any(
        "duplicates an already-scanned function set" in line
        and "dalle" in line
        for line in disc.skipped
    )


def test_credential_env_re_learns_keystring():
    """The credential regex must treat KEYSTRING as a credential family."""
    assert _CRED_ENV_RE.search("ETSY_KEYSTRING")
    # The established families are unchanged.
    assert _CRED_ENV_RE.search("TAVILY_API_KEY")
    assert _CRED_ENV_RE.search("WEBEX_ACCESS_TOKEN")
    assert _CRED_ENV_RE.search("ZENDESK_PASSWORD")
    # Configuration, not a credential.
    assert not _CRED_ENV_RE.search("ETSY_API_BASE_URL")


def test_agno_toolkits_have_no_connection_marker():
    disc = discover()
    tavily = disc.tool("tavily")
    assert tavily is not None and tavily.connection is None


def test_platform_payload_carries_connection(postgres_dsn):
    from catalog import CatalogDB

    db = CatalogDB(postgres_dsn)
    state = CatalogState(discover(), db)
    db.replace_tools(["etsy"])
    state.refresh()

    payload = platform_tools_payload(state, {})
    rows = {tool["name"]: tool for tool in payload["tools"]}
    assert set(rows) == {
        "get_shop",
        "get_taxonomy",
        "get_seller_taxonomy",
        "list_listings",
        "get_listing",
        "create_draft_listing",
        "upload_listing_image",
        "update_listing",
    }
    for row in rows.values():
        assert row["toolkit"] == "etsy"
        assert row["connection"] == "etsy"

    draft = rows["create_draft_listing"]
    assert draft["requires_key"] == "etsy_keystring"
    assert draft["fallback_env"] == "ETSY_KEYSTRING"
    assert draft["credentials"] == [
        {"dep_key": "etsy_keystring", "label": "Keystring"},
        {"dep_key": "etsy_shared_secret", "label": "Shared secret"},
    ]
    # With no app keys on this deployment, the platform fallback is off.
    assert draft["platform_fallback"] is False

import { describe, expect, it } from "vitest";
import {
  CONNECTION_ADAPTERS,
  CONNECTION_PROVIDERS,
  CONNECTION_PROVIDER_SLUGS,
  connectionProviderMeta,
  getConnectionProvider,
  isConnectionProvider,
} from "./index";

describe("connection provider registry", () => {
  it("registers Etsy as the first adapter", () => {
    expect(CONNECTION_PROVIDER_SLUGS[0]).toBe("etsy");
    expect(CONNECTION_PROVIDER_SLUGS).toContain("etsy");
    expect(Object.keys(CONNECTION_ADAPTERS)).toContain("etsy");
    expect(CONNECTION_PROVIDERS.etsy).toMatchObject({
      label: "Etsy",
      appLabel: "Seller App",
      accountNoun: "shop",
      authorizePath: "/api/connections/etsy/authorize",
      requiredScopes: ["listings_r", "listings_w", "shops_r"],
    });
  });

  it("dispatches only registered provider slugs", () => {
    expect(isConnectionProvider("etsy")).toBe(true);
    expect(getConnectionProvider("etsy")?.provider).toBe("etsy");

    // Object.hasOwn: prototype names are not providers.
    for (const value of ["github", "toString", "__proto__", "", "ETSY"]) {
      expect(isConnectionProvider(value)).toBe(false);
      expect(getConnectionProvider(value)).toBeNull();
    }
  });

  it("exposes the same metadata through both entry points", () => {
    expect(connectionProviderMeta("etsy")).toBe(CONNECTION_PROVIDERS.etsy);
  });

  it("maps the provider form onto the generic app pair", () => {
    const adapter = getConnectionProvider("etsy");
    expect(adapter).not.toBeNull();
    if (!adapter) return;

    const parsed = adapter.parseAppCredentials({
      keystring: "  key-1 ",
      sharedSecret: " secret-1 ",
      appName: "My Seller App",
    });
    expect(parsed).toMatchObject({
      success: true,
      data: {
        appKey: "key-1",
        appSecret: "secret-1",
        appName: "My Seller App",
      },
    });

    expect(adapter.parseAppCredentials({ keystring: "key-1" })).toMatchObject(
      { success: false },
    );
    expect(
      adapter.parseAppCredentials({ keystring: "", sharedSecret: "s" }),
    ).toMatchObject({ success: false });
  });

  it("keeps the Etsy toolkit's run-time dep keys stable", () => {
    const adapter = getConnectionProvider("etsy");
    expect(adapter).not.toBeNull();
    if (!adapter) return;

    const deps = adapter.buildRunDeps({
      provider: "etsy",
      appKey: "key-1",
      appSecret: "secret-1",
      accessToken: "token-1",
      accountId: "shop-1",
    });
    expect(deps.contextItems).toEqual([
      { description: "etsy_keystring", value: "key-1" },
      { description: "etsy_shared_secret", value: "secret-1" },
      { description: "etsy_access_token", value: "token-1" },
      { description: "etsy_shop_id", value: "shop-1", secret: false },
    ]);
    expect(deps.reservedDepKeys).toEqual([
      "etsy_keystring",
      "etsy_shared_secret",
      "etsy_access_token",
      "etsy_shop_id",
    ]);
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";
import {
  MISSION_CALLBACK_AUDIENCE,
  MISSION_TOKEN_TYP,
  MissionTokenInvalidError,
  MissionTokenNotConfiguredError,
  createMissionCallbackToken,
  missionCallbackBaseUrl,
  missionCallbackConfigured,
  verifyMissionCallbackToken,
} from "./token";

const SECRET = "test-mission-callback-secret-at-least-32-chars!!";
const OTHER_SECRET = "a-different-mission-callback-secret-32-chars!!";

const CLAIMS = {
  missionId: "mission-1",
  cycleId: "cycle-1",
  orgId: "org-1",
  userId: "user-1",
};

/** Assert a rejection is the typed invalid-token error and return it. */
function expectInvalid(fn: () => unknown): MissionTokenInvalidError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(MissionTokenInvalidError);
    expect((err as MissionTokenInvalidError).code).toBe("MISSION_TOKEN_INVALID");
    return err as MissionTokenInvalidError;
  }
  throw new Error("expected the token to be rejected");
}

/** Sign a token directly so tests can violate one property at a time. */
function signRaw(
  payload: Record<string, unknown>,
  options: jwt.SignOptions = {},
): string {
  return jwt.sign(payload, SECRET, {
    algorithm: "HS256",
    audience: MISSION_CALLBACK_AUDIENCE,
    expiresIn: 60,
    header: { alg: "HS256", typ: MISSION_TOKEN_TYP },
    ...options,
  });
}

beforeEach(() => {
  process.env.MISSION_CALLBACK_SECRET = SECRET;
});

afterEach(() => {
  delete process.env.MISSION_CALLBACK_SECRET;
  delete process.env.MISSION_CALLBACK_BASE_URL;
});

describe("mission callback token", () => {
  it("round-trips the bound claims and carries typ/aud/exp — and no URL", () => {
    const token = createMissionCallbackToken({ ...CLAIMS, ttlSeconds: 120 });
    expect(verifyMissionCallbackToken(token)).toEqual(CLAIMS);

    const decoded = jwt.verify(token, SECRET, {
      algorithms: ["HS256"],
      audience: MISSION_CALLBACK_AUDIENCE,
      complete: true,
    });
    expect(decoded.header.alg).toBe("HS256");
    expect(decoded.header.typ).toBe("mission");
    if (typeof decoded.payload === "string") throw new Error("unexpected string payload");
    expect(decoded.payload.aud).toBe(MISSION_CALLBACK_AUDIENCE);
    expect(decoded.payload.exp! - decoded.payload.iat!).toBe(120);
    // Exactly the four binding claims + registered claims. The callback URL
    // comes from server config, never the token.
    expect(Object.keys(decoded.payload).sort()).toEqual(
      ["aud", "cycleId", "exp", "iat", "missionId", "orgId", "userId"].sort(),
    );
    expect(JSON.stringify(decoded.payload)).not.toMatch(/https?:\/\//);
  });

  it("rejects a token signed with a different secret", () => {
    const token = createMissionCallbackToken({ ...CLAIMS, ttlSeconds: 60 });
    process.env.MISSION_CALLBACK_SECRET = OTHER_SECRET;
    expectInvalid(() => verifyMissionCallbackToken(token));
  });

  it("rejects a token whose header typ is not \"mission\"", () => {
    const token = signRaw(CLAIMS, { header: { alg: "HS256", typ: "JWT" } });
    expectInvalid(() => verifyMissionCallbackToken(token));
  });

  it("rejects a token signed with a different algorithm", () => {
    const token = signRaw(CLAIMS, {
      algorithm: "HS512",
      header: { alg: "HS512", typ: MISSION_TOKEN_TYP },
    });
    expectInvalid(() => verifyMissionCallbackToken(token));
  });

  it("rejects an unsigned alg:none token", () => {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = [
      encode({ alg: "none", typ: MISSION_TOKEN_TYP }),
      encode({
        ...CLAIMS,
        aud: MISSION_CALLBACK_AUDIENCE,
        iat: now,
        exp: now + 60,
      }),
      "",
    ].join(".");
    expectInvalid(() => verifyMissionCallbackToken(token));
  });

  it("rejects a token minted for another audience", () => {
    const token = signRaw(CLAIMS, { audience: "some-other-audience" });
    expectInvalid(() => verifyMissionCallbackToken(token));
  });

  it("rejects an expired token", () => {
    const token = signRaw(CLAIMS, { expiresIn: -10 });
    const err = expectInvalid(() => verifyMissionCallbackToken(token));
    expect(err.message).toMatch(/expired/i);
  });

  it("rejects a token with no exp claim", () => {
    const token = jwt.sign(CLAIMS, SECRET, {
      algorithm: "HS256",
      audience: MISSION_CALLBACK_AUDIENCE,
      noTimestamp: true,
      header: { alg: "HS256", typ: MISSION_TOKEN_TYP },
    });
    expectInvalid(() => verifyMissionCallbackToken(token));
  });

  it("rejects a token missing a binding claim", () => {
    const withoutCycle: Record<string, unknown> = { ...CLAIMS };
    delete withoutCycle.cycleId;
    const token = signRaw(withoutCycle);
    expectInvalid(() => verifyMissionCallbackToken(token));
  });

  it("rejects a claim with the wrong type", () => {
    const token = signRaw({ ...CLAIMS, missionId: 42 });
    expectInvalid(() => verifyMissionCallbackToken(token));
  });

  it("rejects an empty or overlong token without throwing a raw library error", () => {
    expectInvalid(() => verifyMissionCallbackToken(""));
    expectInvalid(() => verifyMissionCallbackToken("x".repeat(5000)));
  });
});

describe("mission callback configuration", () => {
  it("treats a short secret as not configured", () => {
    process.env.MISSION_CALLBACK_SECRET = "too-short";
    expect(missionCallbackConfigured()).toBe(false);
    try {
      createMissionCallbackToken({ ...CLAIMS, ttlSeconds: 60 });
      throw new Error("expected sign to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionTokenNotConfiguredError);
      expect((err as MissionTokenNotConfiguredError).code).toBe(
        "MISSIONS_NOT_CONFIGURED",
      );
    }
  });

  it("reports the weak secret on verification too", () => {
    process.env.MISSION_CALLBACK_SECRET = "too-short";
    try {
      verifyMissionCallbackToken(signRaw(CLAIMS));
      throw new Error("expected verify to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionTokenNotConfiguredError);
      expect((err as MissionTokenNotConfiguredError).code).toBe(
        "MISSIONS_NOT_CONFIGURED",
      );
    }
  });

  it("bounds the token lifetime to the protocol window", () => {
    expect(() =>
      createMissionCallbackToken({ ...CLAIMS, ttlSeconds: 30 }),
    ).toThrow(RangeError);
    expect(() =>
      createMissionCallbackToken({ ...CLAIMS, ttlSeconds: 135 * 60 + 1 }),
    ).toThrow(RangeError);
    expect(() =>
      createMissionCallbackToken({ ...CLAIMS, ttlSeconds: 60.5 }),
    ).toThrow(RangeError);
  });

  it("throws the typed not-configured error for sign/verify when the secret is unset", () => {
    delete process.env.MISSION_CALLBACK_SECRET;
    expect(missionCallbackConfigured()).toBe(false);
    try {
      createMissionCallbackToken({ ...CLAIMS, ttlSeconds: 60 });
      throw new Error("expected sign to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionTokenNotConfiguredError);
      expect((err as MissionTokenNotConfiguredError).code).toBe(
        "MISSIONS_NOT_CONFIGURED",
      );
    }
    try {
      verifyMissionCallbackToken("anything");
      throw new Error("expected verify to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(MissionTokenNotConfiguredError);
      expect((err as MissionTokenNotConfiguredError).code).toBe(
        "MISSIONS_NOT_CONFIGURED",
      );
    }
  });

  it("reports configured when the secret is set", () => {
    expect(missionCallbackConfigured()).toBe(true);
  });

  it("derives the base URL from env and trims trailing slashes", () => {
    delete process.env.MISSION_CALLBACK_BASE_URL;
    expect(missionCallbackBaseUrl()).toBeNull();

    process.env.MISSION_CALLBACK_BASE_URL = "   ";
    expect(missionCallbackBaseUrl()).toBeNull();

    process.env.MISSION_CALLBACK_BASE_URL = "https://tackui.example/";
    expect(missionCallbackBaseUrl()).toBe("https://tackui.example");

    process.env.MISSION_CALLBACK_BASE_URL = "https://tackui.example/base///";
    expect(missionCallbackBaseUrl()).toBe("https://tackui.example/base");
  });
});

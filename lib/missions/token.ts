/**
 * Mission callback tokens — the bearer credential a mission cycle's
 * dispatcher presents to post a report (and, later, artifacts) back to the
 * app without a browser session.
 *
 * Shape (plan §14): HS256 signed with `MISSION_CALLBACK_SECRET`, JOSE
 * header `typ: "mission"`, audience `mission-callback`, payload bound to
 * `{ missionId, cycleId, orgId, userId }`, and an expiry the worker sets to
 * the cycle timeout plus a grace window. The callback URL is NEVER part of
 * the token — it is derived server-side from `MISSION_CALLBACK_BASE_URL`
 * (query strings end up in access logs; a URL in the token would leak it
 * into the run's dependency context too).
 *
 * The secret is read at CALL time, not module load: the app must boot
 * without it (missions are optional), and the report route answers 503
 * `MISSIONS_NOT_CONFIGURED` instead of crashing the server.
 */

import jwt from "jsonwebtoken";
import type { Jwt, JwtPayload } from "jsonwebtoken";

/** Audience every mission callback token carries. */
export const MISSION_CALLBACK_AUDIENCE = "mission-callback";
/** JOSE `typ` header value. Anything else is not a mission token. */
export const MISSION_TOKEN_TYP = "mission";

/** Callback depth guard — a real token is a few hundred bytes. */
const MAX_TOKEN_LENGTH = 4096;

export type MissionTokenErrorCode =
  | "MISSIONS_NOT_CONFIGURED"
  | "MISSION_TOKEN_INVALID";

/** Base class so callers can catch one type and switch on `code`. */
export class MissionTokenError extends Error {
  readonly code: MissionTokenErrorCode;

  constructor(message: string, code: MissionTokenErrorCode) {
    super(message);
    this.name = "MissionTokenError";
    this.code = code;
  }
}

/** `MISSION_CALLBACK_SECRET` is not set — the callback channel is off. */
export class MissionTokenNotConfiguredError extends MissionTokenError {
  constructor(
    message = "MISSION_CALLBACK_SECRET is not configured — mission callbacks are disabled.",
  ) {
    super(message, "MISSIONS_NOT_CONFIGURED");
    this.name = "MissionTokenNotConfiguredError";
  }
}

/** The token failed verification (signature, typ, audience, expiry, claims). */
export class MissionTokenInvalidError extends MissionTokenError {
  constructor(reason: string) {
    super(`Mission callback token rejected: ${reason}`, "MISSION_TOKEN_INVALID");
    this.name = "MissionTokenInvalidError";
  }
}

/** The claims a mission callback token is bound to. */
export interface MissionCallbackClaims {
  missionId: string;
  cycleId: string;
  /** Old tokens remain valid for existing callbacks. Alerts require a run id. */
  runId?: string;
  allowMissionTools?: true;
  orgId: string;
  userId: string;
}

export interface CreateMissionCallbackTokenInput extends MissionCallbackClaims {
  /** Lifetime in seconds (the worker uses cycle timeout + 15 min). */
  ttlSeconds: number;
}

/** The callback secret must be a real random key, not an operator typo.
 *  32 bytes is the HS256 minimum this code will sign with (plan §8.6:
 *  "strong random; empty must throw"). */
const MIN_SECRET_BYTES = 32;
/** Plan §8.3 step 8: TTL = cycle timeout + 15 min, max 135 min. */
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 135 * 60;

/** Read the secret at call time (never a module-level const). */
function callbackSecret(): string {
  const secret = process.env.MISSION_CALLBACK_SECRET;
  if (!secret) throw new MissionTokenNotConfiguredError();
  if (new TextEncoder().encode(secret).length < MIN_SECRET_BYTES) {
    throw new MissionTokenNotConfiguredError(
      `MISSION_CALLBACK_SECRET must be at least ${MIN_SECRET_BYTES} bytes.`,
    );
  }
  return secret;
}

/** Whether this deployment can run missions at all (a usable callback
 *  secret). Routes answer 503 so the UI can hide the surface instead of
 *  showing a list that can never receive a report. */
export function isMissionCallbackConfigured(): boolean {
  try {
    callbackSecret();
    return true;
  } catch {
    return false;
  }
}

/** Sign a mission callback token. */
export function createMissionCallbackToken(
  input: CreateMissionCallbackTokenInput,
): string {
  const secret = callbackSecret();
  if (
    !Number.isInteger(input.ttlSeconds) ||
    input.ttlSeconds < MIN_TTL_SECONDS ||
    input.ttlSeconds > MAX_TTL_SECONDS
  ) {
    // A programmer error building the run, not a token rejection: caller
    // code must supply a real lifetime within the protocol bound.
    throw new RangeError(
      `Mission callback token ttlSeconds must be an integer between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}.`,
    );
  }
  return jwt.sign(
    {
      missionId: input.missionId,
      cycleId: input.cycleId,
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.allowMissionTools ? { allowMissionTools: true } : {}),
      orgId: input.orgId,
      userId: input.userId,
    },
    secret,
    {
      algorithm: "HS256",
      audience: MISSION_CALLBACK_AUDIENCE,
      expiresIn: input.ttlSeconds,
      header: { alg: "HS256", typ: MISSION_TOKEN_TYP },
    },
  );
}

function requireStringClaim(
  payload: JwtPayload,
  name: string,
): string {
  const value: unknown = payload[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new MissionTokenInvalidError(`missing or invalid "${name}" claim`);
  }
  return value;
}

/**
 * Verify a mission callback token and return its claims. Throws
 * `MissionTokenNotConfiguredError` when the secret is unset and
 * `MissionTokenInvalidError` for every verification failure: bad
 * signature/algorithm, wrong `typ`, wrong audience, expiry, missing exp,
 * or a missing/wrongly typed binding claim.
 */
export function verifyMissionCallbackToken(
  token: string,
): MissionCallbackClaims {
  const secret = callbackSecret();
  if (typeof token !== "string" || token.length === 0) {
    throw new MissionTokenInvalidError("empty token");
  }
  if (token.length > MAX_TOKEN_LENGTH) {
    throw new MissionTokenInvalidError("token is too long");
  }

  let decoded: Jwt;
  try {
    decoded = jwt.verify(token, secret, {
      algorithms: ["HS256"],
      audience: MISSION_CALLBACK_AUDIENCE,
      complete: true,
    });
  } catch (err) {
    if (err instanceof MissionTokenError) throw err;
    if (err instanceof jwt.JsonWebTokenError) {
      // Covers TokenExpiredError/NotBeforeError (both subclasses) plus
      // signature, audience, algorithm and malformed-token failures.
      throw new MissionTokenInvalidError(err.message);
    }
    throw err;
  }

  if (decoded.header.typ !== MISSION_TOKEN_TYP) {
    throw new MissionTokenInvalidError('header typ is not "mission"');
  }
  const payload = decoded.payload;
  if (typeof payload === "string") {
    throw new MissionTokenInvalidError("payload is not an object");
  }
  if (typeof payload.exp !== "number") {
    throw new MissionTokenInvalidError('missing "exp" claim');
  }

  return {
    missionId: requireStringClaim(payload, "missionId"),
    cycleId: requireStringClaim(payload, "cycleId"),
    ...(payload.runId === undefined ? {} : { runId: requireStringClaim(payload, "runId") }),
    ...(payload.allowMissionTools === true ? { allowMissionTools: true } : {}),
    orgId: requireStringClaim(payload, "orgId"),
    userId: requireStringClaim(payload, "userId"),
  };
}

/** True when the callback secret is configured. */
export function missionCallbackConfigured(): boolean {
  const secret = process.env.MISSION_CALLBACK_SECRET;
  return Boolean(secret && new TextEncoder().encode(secret).length >= MIN_SECRET_BYTES);
}

/**
 * The dispatcher's callback target: tackui's own origin
 * (`MISSION_CALLBACK_BASE_URL`), with any trailing slash trimmed so callers
 * can append `/api/internal/...` directly. Returns null when unset/blank.
 * Server-side derived only — never accepted from a request body or query
 * string.
 */
export function missionCallbackBaseUrl(): string | null {
  const raw = process.env.MISSION_CALLBACK_BASE_URL?.trim();
  if (!raw) return null;
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

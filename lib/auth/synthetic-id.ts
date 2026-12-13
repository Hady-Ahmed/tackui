/**
 * The solo-mode sentinel user id. Kept in a dependency-free module because
 * processes that must not construct Better Auth — the mission worker boots
 * without `BETTER_AUTH_SECRET` in auth mode — still need the same sentinel.
 * `lib/auth/context.ts` re-exports it for existing callers.
 */
export const SYNTHETIC_ID = "local";

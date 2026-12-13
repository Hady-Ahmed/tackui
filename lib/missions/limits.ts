/**
 * Mission budget limits shared by the API, the zod boundary, and the
 * supervision UI. This module is deliberately dependency-free so a client
 * component can import it without pulling in the Postgres store.
 */
export const MISSION_MAX_BUDGET_STEP = 500;
export const MISSION_LIFETIME_BUDGET_CAP = 2_000;

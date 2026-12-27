export const PROVIDER_PORT = Number(process.env.E2E_MISSION_PROVIDER_PORT || 3997);
export const AGENTOS_PORT = Number(process.env.E2E_AGENTOS_PORT || 3996);
export const PROVIDER_URL = `http://127.0.0.1:${PROVIDER_PORT}`;
export const AGENTOS_URL = `http://127.0.0.1:${AGENTOS_PORT}`;

export const MODEL_ID = "e2e-mission-model";
export const CLAUDE_MODEL_ID = "claude-sonnet-e2e";
export const SHOP_ID = 501;
export const LISTING_ID = 702;
export const REJECTED_MODEL_KEY = "sk-fixture-rejected-audit-key";
export const PRIVATE_PROVIDER_ERROR = "synthetic-provider-internal-body";
export const MODEL_KEY = "e2e-mission-model-key";
export const ETSY_ACCESS_TOKEN = "e2e-shop-access-token";
export const DRAFT_TITLE = "E2E listing revision";
export const REVIEW_NOTE = "Verified the saved title in the shop. Do not repeat the update.";
export const HANDOFF_NOTE = "I reviewed the draft in the shop. Continue with the final check.";
export const RESULT = "The reviewed draft is ready for the next check-in.";

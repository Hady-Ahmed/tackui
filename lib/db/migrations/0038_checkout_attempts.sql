-- One current Checkout attempt per workspace. Persist the exact create
-- parameters before calling Stripe so a retry can use the same idempotency key.
CREATE TABLE checkout_attempts (
  org_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  params JSONB NOT NULL,
  stripe_session_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

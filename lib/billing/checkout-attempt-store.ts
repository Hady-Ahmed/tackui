import { query } from "@/lib/db/pg";
import type { Stripe } from "./stripe";

interface CheckoutAttempt {
  attempt_id: string;
  params: Stripe.Checkout.SessionCreateParams;
  stripe_session_id: string | null;
  created_at: Date;
}

export async function getCheckoutAttempt(orgId: string): Promise<CheckoutAttempt | null> {
  const { rows } = await query<CheckoutAttempt>(
    "SELECT attempt_id, params, stripe_session_id, created_at FROM checkout_attempts WHERE org_id = $1",
    [orgId],
  );
  return rows[0] ?? null;
}

/** Reserve a first attempt or replace exactly the previous attempt we verified. */
export async function reserveCheckoutAttempt(
  orgId: string,
  attemptId: string,
  params: Stripe.Checkout.SessionCreateParams,
  previousId: string | null,
): Promise<CheckoutAttempt | null> {
  const { rows } = previousId
    ? await query<CheckoutAttempt>(
      `UPDATE checkout_attempts
          SET attempt_id = $2, params = $3, stripe_session_id = NULL, created_at = now()
        WHERE org_id = $1 AND attempt_id = $4
        RETURNING attempt_id, params, stripe_session_id, created_at`,
      [orgId, attemptId, params, previousId],
    )
    : await query<CheckoutAttempt>(
      `INSERT INTO checkout_attempts (org_id, attempt_id, params)
        VALUES ($1, $2, $3) ON CONFLICT (org_id) DO NOTHING
        RETURNING attempt_id, params, stripe_session_id, created_at`,
      [orgId, attemptId, params],
    );
  return rows[0] ?? null;
}

/** Keep a late response from overwriting a newer attempt. */
export async function recordCheckoutSession(orgId: string, attemptId: string, sessionId: string): Promise<void> {
  await query(
    `UPDATE checkout_attempts SET stripe_session_id = $3
      WHERE org_id = $1 AND attempt_id = $2 AND stripe_session_id IS NULL`,
    [orgId, attemptId, sessionId],
  );
}

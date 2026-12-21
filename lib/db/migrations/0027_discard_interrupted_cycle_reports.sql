-- 0027_discard_interrupted_cycle_reports — when the user explicitly stops or
-- interrupts a running cycle, a report that already landed (or arrives late)
-- must not be reconciled at the next claim: the user ended that cycle, and an
-- interrupt is requeued specifically so the queued steer runs immediately.
-- Without this flag a stored `wait` report would turn the immediate wake back
-- into a long wait and strand the steer until the original wake time.
ALTER TABLE mission_cycles
  ADD COLUMN IF NOT EXISTS report_discarded BOOLEAN NOT NULL DEFAULT FALSE;

-- Per-step timings and token usage for each Communicator chat
-- (CommunicatorChat.diagnostics). Additive and nullable: existing rows and the
-- running build are unaffected, so apply it before deploying the code that
-- writes it. Safe to re-run.
ALTER TABLE "CommunicatorChat" ADD COLUMN IF NOT EXISTS "diagnostics" JSONB;

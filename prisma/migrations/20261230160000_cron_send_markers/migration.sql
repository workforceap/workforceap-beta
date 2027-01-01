-- Per-Friday claim so the admin weekly recap email cannot send twice.
-- Additive only: code that does not know the table is unaffected by it.
CREATE TABLE IF NOT EXISTS "cron_send_markers" (
  "job_name" TEXT NOT NULL,
  "period_key" TEXT NOT NULL,
  "claimed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cron_send_markers_pkey" PRIMARY KEY ("job_name", "period_key")
);
-- Server access only: RLS on with no policies.
ALTER TABLE "cron_send_markers" ENABLE ROW LEVEL SECURITY;

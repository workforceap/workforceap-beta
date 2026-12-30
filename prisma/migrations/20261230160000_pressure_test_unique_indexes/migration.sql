-- Pressure-test hardening: one open/acknowledged at-risk alert per member,
-- and a per-Friday claim so the admin weekly recap email cannot send twice.
-- Deduplicate existing open/acknowledged alerts before the unique index.
BEGIN;

DELETE FROM "at_risk_alerts" AS older
USING "at_risk_alerts" AS newer
WHERE older.user_id = newer.user_id
  AND older.status IN ('open', 'acknowledged')
  AND newer.status IN ('open', 'acknowledged')
  AND (
    older.created_at < newer.created_at
    OR (older.created_at = newer.created_at AND older.id < newer.id)
  );

CREATE UNIQUE INDEX IF NOT EXISTS "at_risk_alerts_one_open_per_user_idx"
  ON "at_risk_alerts" ("user_id")
  WHERE status IN ('open', 'acknowledged');

CREATE TABLE IF NOT EXISTS "cron_send_markers" (
  "job_name" TEXT NOT NULL,
  "period_key" TEXT NOT NULL,
  "claimed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cron_send_markers_pkey" PRIMARY KEY ("job_name", "period_key")
);

COMMIT;

-- Additive. One cumulative Coursera learning-hours reading per member, course
-- and Central-time day, so the student sign-in timesheet can show daily study
-- minutes (the difference between consecutive days). No existing table changes.
-- Members only: no Coursera email is stored, and a reading cannot outlive its
-- member (ON DELETE CASCADE). The writer also refuses a user from another
-- organization, which a plain foreign key cannot express without touching users.
-- Service-role access only: RLS on with no policies, like email_failure_snapshots.
BEGIN;
SELECT pg_advisory_xact_lock(612251200);
CREATE TABLE "coursera_learning_hours_snapshots" (
  "id" TEXT PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "coursera_course_id" TEXT NOT NULL CHECK (btrim("coursera_course_id") <> ''),
  "snapshot_date" DATE NOT NULL,
  "learning_hours" DECIMAL(8,2) NOT NULL CHECK ("learning_hours" >= 0),
  "source" TEXT NOT NULL,
  "first_captured_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_captured_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Leads with user_id, so it also serves per-member reads and the cascade from users.
-- That makes a separate (user_id, snapshot_date) index redundant.
CREATE UNIQUE INDEX "coursera_learning_hours_snapshots_user_course_day_key"
  ON "coursera_learning_hours_snapshots"("user_id", "coursera_course_id", "snapshot_date");
CREATE INDEX "coursera_learning_hours_snapshots_org_day_idx"
  ON "coursera_learning_hours_snapshots"("organization_id", "snapshot_date");
ALTER TABLE "coursera_learning_hours_snapshots" ENABLE ROW LEVEL SECURITY;
COMMIT;

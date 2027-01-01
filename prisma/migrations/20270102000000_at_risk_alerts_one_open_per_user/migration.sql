-- One open at-risk alert per member.
--
-- Apply only after the code that handles the unique violation is live: every
-- alert writer and the member merge must already tolerate this index.
--
-- Only `open` is unique. Every writer creates alerts as `open`, so that is the
-- state concurrent creates race on. Staff may still acknowledge an escalated
-- case while a newer case is open.
--
-- Rollback: DROP INDEX IF EXISTS "at_risk_alerts_one_open_per_user_idx";
-- The code works with or without the index.
BEGIN;

-- Hold off alert writers between the cleanup and the unique index.
LOCK TABLE "at_risk_alerts" IN SHARE ROW EXCLUSIVE MODE;

-- Keep the newest open alert. Carry over what a member reported on an older
-- duplicate, with its score floor, so a counselor still sees it.
WITH open_alerts AS (
  SELECT id, score, factors, created_at,
         first_value(id) OVER (PARTITION BY user_id ORDER BY created_at DESC, id DESC) AS keep_id
  FROM "at_risk_alerts"
  WHERE status = 'open'
), reported AS (
  SELECT DISTINCT ON (o.keep_id, f.value ->> 'name') o.keep_id, o.score, f.value AS factor
  FROM open_alerts o
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(o.factors) = 'array' THEN o.factors ELSE '[]'::jsonb END
  ) AS f(value)
  WHERE o.id <> o.keep_id
    AND f.value ->> 'name' IN ('first90_trouble_reported', 'placement_survey_job_loss_reported')
  ORDER BY o.keep_id, f.value ->> 'name', o.score DESC, o.created_at DESC
), carried AS (
  SELECT r.keep_id, max(r.score) AS score,
         COALESCE(jsonb_agg(r.factor) FILTER (
           WHERE NOT k.factors @> jsonb_build_array(jsonb_build_object('name', r.factor ->> 'name'))
         ), '[]'::jsonb) AS factors
  FROM reported r
  JOIN "at_risk_alerts" k ON k.id = r.keep_id
  GROUP BY r.keep_id
)
UPDATE "at_risk_alerts" AS keep
SET score = GREATEST(keep.score, carried.score),
    factors = CASE WHEN jsonb_typeof(keep.factors) = 'array' THEN keep.factors ELSE '[]'::jsonb END || carried.factors
FROM carried
WHERE keep.id = carried.keep_id;

-- Close the older duplicates. Nothing is deleted.
UPDATE "at_risk_alerts" AS older
SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP
FROM "at_risk_alerts" AS newer
WHERE older.user_id = newer.user_id
  AND older.status = 'open'
  AND newer.status = 'open'
  AND (older.created_at, older.id) < (newer.created_at, newer.id);

CREATE UNIQUE INDEX IF NOT EXISTS "at_risk_alerts_one_open_per_user_idx"
  ON "at_risk_alerts" ("user_id")
  WHERE status = 'open';

COMMIT;

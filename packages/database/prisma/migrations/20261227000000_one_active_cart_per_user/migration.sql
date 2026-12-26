-- Enforce at most one ACTIVE cart per user at the PostgreSQL database level.
-- Any pre-existing duplicate ACTIVE carts (keeping the most recently updated row)
-- are preserved with status='ABANDONED' so no historical data is discarded.
WITH ranked_active AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY user_id
      ORDER BY updated_at DESC, created_at DESC, id DESC
    ) AS rn
  FROM "carts"
  WHERE "status" = 'ACTIVE'
)
UPDATE "carts"
SET "status" = 'ABANDONED', "updated_at" = NOW()
WHERE id IN (SELECT id FROM ranked_active WHERE rn > 1);

CREATE UNIQUE INDEX IF NOT EXISTS "carts_one_active_per_user_idx"
  ON "carts" ("user_id")
  WHERE "status" = 'ACTIVE';

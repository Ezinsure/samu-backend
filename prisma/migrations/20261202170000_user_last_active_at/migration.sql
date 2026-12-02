-- AlterTable
ALTER TABLE "users" ADD COLUMN "last_active_at" TIMESTAMP(3);

-- Backfill from last login so existing rows have a reasonable baseline.
UPDATE "users"
SET "last_active_at" = "last_login_at"
WHERE "last_login_at" IS NOT NULL;

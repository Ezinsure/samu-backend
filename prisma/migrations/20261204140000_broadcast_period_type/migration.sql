-- Extend broadcast campaigns with month/week period selection.
ALTER TABLE "broadcast_campaigns"
  ADD COLUMN "period_type" TEXT NOT NULL DEFAULT 'month',
  ADD COLUMN "week" TEXT;

CREATE INDEX "broadcast_campaigns_period_type_idx" ON "broadcast_campaigns"("period_type");

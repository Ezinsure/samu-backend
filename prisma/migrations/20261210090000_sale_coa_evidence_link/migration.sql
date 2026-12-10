-- Link sales to COA performance evidence (variant fields + entry/client ids).
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "variant_key" TEXT;
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "evidence_data" JSONB;
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "performance_entry_id" TEXT;
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "evidence_client_id" TEXT;

CREATE INDEX IF NOT EXISTS "sales_performance_entry_id_idx" ON "sales"("performance_entry_id");
CREATE INDEX IF NOT EXISTS "sales_evidence_client_id_idx" ON "sales"("evidence_client_id");

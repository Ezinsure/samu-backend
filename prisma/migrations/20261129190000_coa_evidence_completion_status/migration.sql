-- CreateEnum
CREATE TYPE "CoaEvidenceCompletionStatus" AS ENUM ('complete', 'incomplete');

-- AlterTable
ALTER TABLE "coa_evidence_clients"
ADD COLUMN "completion_status" "CoaEvidenceCompletionStatus" NOT NULL DEFAULT 'complete';

-- Backfill BK (and any rows missing account_ref on bk_accounts entries) as incomplete
UPDATE "coa_evidence_clients" AS c
SET "completion_status" = 'incomplete'
FROM "coa_performance_entries" AS e
JOIN "coa_metrics" AS m ON m.id = e.metric_id
WHERE c.entry_id = e.id
  AND m.key = 'bk_accounts'
  AND (c.account_ref IS NULL OR BTRIM(c.account_ref) = '');

CREATE INDEX "coa_evidence_clients_completion_status_idx"
ON "coa_evidence_clients"("completion_status");

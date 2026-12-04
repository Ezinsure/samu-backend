-- Deduplicate any legacy BK account refs (keep earliest row; clear later copies).
WITH ranked AS (
  SELECT id,
    ROW_NUMBER() OVER (
      PARTITION BY account_ref
      ORDER BY created_at ASC, id ASC
    ) AS rn
  FROM coa_evidence_clients
  WHERE account_ref IS NOT NULL
)
UPDATE coa_evidence_clients AS c
SET
  account_ref = NULL,
  completion_status = CASE
    WHEN c.completion_status = 'complete' THEN 'incomplete'::"CoaEvidenceCompletionStatus"
    ELSE c.completion_status
  END
FROM ranked AS r
WHERE c.id = r.id
  AND r.rn > 1;

-- Global uniqueness for non-null BK (and similar) account references.
CREATE UNIQUE INDEX "coa_evidence_clients_account_ref_uidx"
ON "coa_evidence_clients" ("account_ref")
WHERE "account_ref" IS NOT NULL;

-- Copy replacements made before device_replacements existed.
--
-- They are rebuilt from the ledger, not from stock_units.replacement_id, which
-- is overwritten when a replacement device is itself replaced. Each old swap
-- left two "replacement" movements:
--   outbound: new device, from a holder to the client
--   inbound:  old device, from the client to that holder, noted "Replaced by <serial>"
--
-- Only adds rows to device_replacements; no stock, sale or client is changed.
WITH outbound AS (
  SELECT m.*, u."serial", u."replacement_id"
  FROM "stock_movements" m
  JOIN "stock_units" u ON u."id" = m."unit_id"
  WHERE m."type" = 'replacement' AND m."from_holder_id" IS NOT NULL
),
inbound AS (
  SELECT m.*, u."replacement_id"
  FROM "stock_movements" m
  JOIN "stock_units" u ON u."id" = m."unit_id"
  WHERE m."type" = 'replacement'
    AND m."from_holder_id" IS NULL
    AND m."to_holder_id" IS NOT NULL
),
-- Both movements were written in one transaction, so they share the actor and
-- holder and sit moments apart. Take the closest match for each new device.
swaps AS (
  SELECT DISTINCT ON (o."id")
    'repl_' || o."id" AS "id",
    o."unit_id" AS "new_unit_id",
    i."unit_id" AS "old_unit_id",
    o."from_holder_id" AS "holder_id",
    o."actor_user_id",
    o."ref_type",
    o."ref_id",
    NULLIF(o."note", 'Replacement outbound to customer') AS "note",
    o."created_at"
  FROM outbound o
  JOIN inbound i
    ON i."actor_user_id" = o."actor_user_id"
   AND i."to_holder_id" = o."from_holder_id"
   AND i."unit_id" <> o."unit_id"
   AND i."created_at" BETWEEN o."created_at" - INTERVAL '1 minute'
                          AND o."created_at" + INTERVAL '1 minute'
   -- The id covers a serial corrected after the swap.
   AND (i."note" = 'Replaced by ' || o."serial"
        OR i."replacement_id" = o."replacement_id")
  ORDER BY o."id", ABS(EXTRACT(EPOCH FROM i."created_at" - o."created_at"))
)
INSERT INTO "device_replacements" (
  "id", "new_unit_id", "old_unit_id", "old_unit_prior_status",
  "client_name", "client_phone", "sale_id", "evidence_client_id",
  "previous_replacement_id", "note",
  "performed_by_user_id", "issued_from_user_id", "sold_by_user_id",
  "created_at", "updated_at"
)
SELECT
  s."id",
  s."new_unit_id",
  s."old_unit_id",
  -- Old swaps accepted only sold devices or serials unknown to SAMU.
  CASE WHEN handover."id" IS NOT NULL THEN 'sold'::"StockUnitStatus" END,
  COALESCE(sale."customer_name", evidence."full_name"),
  COALESCE(sale."customer_phone", evidence."phone"),
  sale."id",
  evidence."id",
  previous."id",
  s."note",
  s."actor_user_id",
  issuer."id",
  seller."id",
  s."created_at",
  s."created_at"
FROM swaps s
-- How the client got the old device: a sale, or an earlier replacement.
LEFT JOIN LATERAL (
  SELECT m."id", m."from_holder_id"
  FROM "stock_movements" m
  WHERE m."unit_id" = s."old_unit_id"
    AND m."type" IN ('sale', 'replacement')
    AND m."from_holder_id" IS NOT NULL
    AND m."created_at" < s."created_at"
  ORDER BY m."created_at" DESC
  LIMIT 1
) handover ON TRUE
LEFT JOIN swaps previous ON previous."id" = 'repl_' || handover."id"
-- Ledger references are plain text, so keep only those that still exist.
LEFT JOIN LATERAL (
  SELECT x.*
  FROM "sales" x
  WHERE (s."ref_type" = 'sale' AND x."id" = s."ref_id")
     OR (s."ref_type" = 'coa_evidence_client' AND x."evidence_client_id" = s."ref_id")
  ORDER BY x."created_at"
  LIMIT 1
) sale ON TRUE
LEFT JOIN "coa_evidence_clients" evidence
  ON evidence."id" = CASE
    WHEN s."ref_type" = 'coa_evidence_client' THEN s."ref_id"
    ELSE sale."evidence_client_id"
  END
LEFT JOIN "users" issuer ON issuer."id" = s."holder_id"
LEFT JOIN "users" seller ON seller."id" = handover."from_holder_id"
ON CONFLICT ("id") DO NOTHING;

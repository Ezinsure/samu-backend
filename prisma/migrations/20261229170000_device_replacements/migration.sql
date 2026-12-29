-- CreateEnum
CREATE TYPE "DeviceReplacementReason" AS ENUM ('no_power', 'no_signal', 'physical_damage', 'other');

-- CreateTable
CREATE TABLE "device_replacements" (
    "id" TEXT NOT NULL,
    "new_unit_id" TEXT NOT NULL,
    "old_unit_id" TEXT NOT NULL,
    "old_unit_prior_status" "StockUnitStatus",
    "old_unit_prior_holder_id" TEXT,
    "new_sim_unit_id" TEXT,
    "old_sim_serial" TEXT,
    "client_name" TEXT,
    "client_phone" TEXT,
    "sale_id" TEXT,
    "evidence_client_id" TEXT,
    "previous_replacement_id" TEXT,
    "reason" "DeviceReplacementReason",
    "note" TEXT,
    "performed_by_user_id" TEXT NOT NULL,
    "issued_from_user_id" TEXT,
    "sold_by_user_id" TEXT,
    "idempotency_key" TEXT,
    "reversed_at" TIMESTAMP(3),
    "reversed_by_user_id" TEXT,
    "reversal_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "device_replacements_pkey" PRIMARY KEY ("id"),
    -- Prisma cannot express these two rules, so they exist only here.
    CONSTRAINT "device_replacements_units_differ_check" CHECK ("new_unit_id" <> "old_unit_id"),
    CONSTRAINT "device_replacements_reversal_complete_check" CHECK (("reversed_at" IS NULL) = ("reversed_by_user_id" IS NULL))
);

-- CreateIndex
CREATE INDEX "device_replacements_new_unit_id_idx" ON "device_replacements"("new_unit_id");

-- CreateIndex
CREATE INDEX "device_replacements_old_unit_id_idx" ON "device_replacements"("old_unit_id");

-- CreateIndex
CREATE INDEX "device_replacements_sale_id_idx" ON "device_replacements"("sale_id");

-- CreateIndex
CREATE INDEX "device_replacements_evidence_client_id_idx" ON "device_replacements"("evidence_client_id");

-- CreateIndex
CREATE INDEX "device_replacements_previous_replacement_id_idx" ON "device_replacements"("previous_replacement_id");

-- CreateIndex
CREATE INDEX "device_replacements_created_at_idx" ON "device_replacements"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "device_replacements_performed_by_user_id_idempotency_key_key" ON "device_replacements"("performed_by_user_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_new_unit_id_fkey" FOREIGN KEY ("new_unit_id") REFERENCES "stock_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_old_unit_id_fkey" FOREIGN KEY ("old_unit_id") REFERENCES "stock_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_new_sim_unit_id_fkey" FOREIGN KEY ("new_sim_unit_id") REFERENCES "stock_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_old_unit_prior_holder_id_fkey" FOREIGN KEY ("old_unit_prior_holder_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sales"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_evidence_client_id_fkey" FOREIGN KEY ("evidence_client_id") REFERENCES "coa_evidence_clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_previous_replacement_id_fkey" FOREIGN KEY ("previous_replacement_id") REFERENCES "device_replacements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_performed_by_user_id_fkey" FOREIGN KEY ("performed_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_issued_from_user_id_fkey" FOREIGN KEY ("issued_from_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_sold_by_user_id_fkey" FOREIGN KEY ("sold_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_replacements" ADD CONSTRAINT "device_replacements_reversed_by_user_id_fkey" FOREIGN KEY ("reversed_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

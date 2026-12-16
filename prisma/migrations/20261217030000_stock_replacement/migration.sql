-- AlterEnum
ALTER TYPE "StockUnitStatus" ADD VALUE 'replaced_out';
ALTER TYPE "StockMovementType" ADD VALUE 'replacement';

-- AlterTable
ALTER TABLE "stock_units" ADD COLUMN "replacement_id" TEXT;

-- CreateIndex
CREATE INDEX "stock_units_replacement_id_idx" ON "stock_units"("replacement_id");

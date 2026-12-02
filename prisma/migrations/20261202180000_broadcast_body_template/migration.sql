-- AlterTable
ALTER TABLE "broadcast_campaigns"
ADD COLUMN "body_template" TEXT NOT NULL DEFAULT '';

-- DropDefault after backfill-friendly add
ALTER TABLE "broadcast_campaigns"
ALTER COLUMN "body_template" DROP DEFAULT;

-- AlterTable
ALTER TABLE "broadcast_campaigns"
ALTER COLUMN "template_key" SET DEFAULT 'custom_draft';

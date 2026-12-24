-- Optional inline header image on broadcast campaigns (holiday banner or custom upload).
ALTER TABLE "broadcast_campaigns" ADD COLUMN "header_image_mode" TEXT;
ALTER TABLE "broadcast_campaigns" ADD COLUMN "header_image_attachment_id" TEXT;

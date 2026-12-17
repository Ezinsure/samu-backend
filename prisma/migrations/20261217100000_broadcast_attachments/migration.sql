-- CreateTable
CREATE TABLE "broadcast_attachments" (
    "id" TEXT NOT NULL,
    "campaign_id" TEXT,
    "uploaded_by_user_id" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "broadcast_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "broadcast_attachments_campaign_id_idx" ON "broadcast_attachments"("campaign_id");

-- CreateIndex
CREATE INDEX "broadcast_attachments_uploaded_by_user_id_idx" ON "broadcast_attachments"("uploaded_by_user_id");

-- AddForeignKey
ALTER TABLE "broadcast_attachments" ADD CONSTRAINT "broadcast_attachments_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "broadcast_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "broadcast_attachments" ADD CONSTRAINT "broadcast_attachments_uploaded_by_user_id_fkey" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

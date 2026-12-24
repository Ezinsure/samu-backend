-- CC addresses copied on every recipient email in a broadcast campaign.
ALTER TABLE "broadcast_campaigns" ADD COLUMN "cc_emails_json" JSONB NOT NULL DEFAULT '[]';

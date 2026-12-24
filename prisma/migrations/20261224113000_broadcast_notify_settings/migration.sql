-- Broadcast alert recipients: extra emails plus optional admin-account copies.
ALTER TABLE "system_settings" ADD COLUMN "broadcast_notify_emails_json" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "system_settings" ADD COLUMN "broadcast_email_admin_accounts" BOOLEAN NOT NULL DEFAULT false;

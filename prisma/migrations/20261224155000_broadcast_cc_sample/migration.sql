-- Track the first CC sample and the later campaign summary for broadcast CC addresses.
ALTER TABLE "broadcast_campaigns" ADD COLUMN "cc_sample_sent_at" TIMESTAMP(3);
ALTER TABLE "broadcast_campaigns" ADD COLUMN "cc_summary_sent_at" TIMESTAMP(3);

-- CreateEnum
CREATE TYPE "EvaluationCampaignStatus" AS ENUM ('draft', 'open', 'closed');

-- CreateTable
CREATE TABLE "evaluation_campaigns" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "template_version_id" TEXT NOT NULL,
    "status" "EvaluationCampaignStatus" NOT NULL DEFAULT 'draft',
    "external_link" TEXT,
    "opens_at" TIMESTAMP(3),
    "closes_at" TIMESTAMP(3),
    "published_at" TIMESTAMP(3),
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "evaluation_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evaluation_submissions" (
    "id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "agent_user_id" TEXT NOT NULL,
    "agent_id" TEXT,
    "form_response_id" TEXT NOT NULL,
    "score_correct" INTEGER NOT NULL,
    "score_total" INTEGER NOT NULL,
    "percent" DOUBLE PRECISION NOT NULL,
    "submitted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evaluation_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "evaluation_campaigns_status_published_at_idx" ON "evaluation_campaigns"("status", "published_at");

-- CreateIndex
CREATE INDEX "evaluation_campaigns_template_version_id_idx" ON "evaluation_campaigns"("template_version_id");

-- CreateIndex
CREATE INDEX "evaluation_campaigns_created_by_user_id_idx" ON "evaluation_campaigns"("created_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_submissions_form_response_id_key" ON "evaluation_submissions"("form_response_id");

-- CreateIndex
CREATE INDEX "evaluation_submissions_campaign_id_percent_idx" ON "evaluation_submissions"("campaign_id", "percent");

-- CreateIndex
CREATE INDEX "evaluation_submissions_agent_user_id_idx" ON "evaluation_submissions"("agent_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_submissions_campaign_id_agent_user_id_key" ON "evaluation_submissions"("campaign_id", "agent_user_id");

-- AddForeignKey
ALTER TABLE "evaluation_campaigns" ADD CONSTRAINT "evaluation_campaigns_template_version_id_fkey" FOREIGN KEY ("template_version_id") REFERENCES "form_template_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_campaigns" ADD CONSTRAINT "evaluation_campaigns_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_submissions" ADD CONSTRAINT "evaluation_submissions_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "evaluation_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_submissions" ADD CONSTRAINT "evaluation_submissions_agent_user_id_fkey" FOREIGN KEY ("agent_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_submissions" ADD CONSTRAINT "evaluation_submissions_form_response_id_fkey" FOREIGN KEY ("form_response_id") REFERENCES "form_responses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

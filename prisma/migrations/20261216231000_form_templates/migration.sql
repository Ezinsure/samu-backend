-- CreateEnum
CREATE TYPE "FormTemplatePurpose" AS ENUM ('visit', 'evaluation', 'attendance_meta');

-- CreateEnum
CREATE TYPE "FormTemplateStatus" AS ENUM ('draft', 'published', 'archived');

-- CreateTable
CREATE TABLE "form_templates" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "purpose" "FormTemplatePurpose" NOT NULL,
    "owner_role" "UserRole" NOT NULL,
    "status" "FormTemplateStatus" NOT NULL DEFAULT 'draft',
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "form_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "form_template_versions" (
    "id" TEXT NOT NULL,
    "template_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "tabs_json" JSONB NOT NULL,
    "published_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "form_template_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "form_responses" (
    "id" TEXT NOT NULL,
    "template_version_id" TEXT NOT NULL,
    "subject_type" TEXT NOT NULL,
    "subject_id" TEXT NOT NULL,
    "submitted_by_user_id" TEXT NOT NULL,
    "answers_json" JSONB NOT NULL,
    "submitted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "form_responses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "form_templates_key_key" ON "form_templates"("key");

-- CreateIndex
CREATE INDEX "form_templates_purpose_status_idx" ON "form_templates"("purpose", "status");

-- CreateIndex
CREATE INDEX "form_templates_owner_role_idx" ON "form_templates"("owner_role");

-- CreateIndex
CREATE INDEX "form_template_versions_template_id_published_at_idx" ON "form_template_versions"("template_id", "published_at");

-- CreateIndex
CREATE UNIQUE INDEX "form_template_versions_template_id_version_key" ON "form_template_versions"("template_id", "version");

-- CreateIndex
CREATE INDEX "form_responses_subject_type_subject_id_idx" ON "form_responses"("subject_type", "subject_id");

-- CreateIndex
CREATE INDEX "form_responses_template_version_id_idx" ON "form_responses"("template_version_id");

-- CreateIndex
CREATE INDEX "form_responses_submitted_by_user_id_idx" ON "form_responses"("submitted_by_user_id");

-- AddForeignKey
ALTER TABLE "form_templates" ADD CONSTRAINT "form_templates_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "form_template_versions" ADD CONSTRAINT "form_template_versions_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "form_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "form_responses" ADD CONSTRAINT "form_responses_template_version_id_fkey" FOREIGN KEY ("template_version_id") REFERENCES "form_template_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "form_responses" ADD CONSTRAINT "form_responses_submitted_by_user_id_fkey" FOREIGN KEY ("submitted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

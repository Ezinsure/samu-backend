-- CreateEnum
CREATE TYPE "StaffFeedbackCategory" AS ENUM ('issue', 'suggestion', 'other');

-- CreateEnum
CREATE TYPE "StaffFeedbackStatus" AS ENUM ('open', 'acknowledged', 'closed');

-- CreateTable
CREATE TABLE "staff_feedback" (
    "id" TEXT NOT NULL,
    "author_user_id" TEXT NOT NULL,
    "category" "StaffFeedbackCategory" NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "StaffFeedbackStatus" NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_feedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "staff_feedback_author_user_id_idx" ON "staff_feedback"("author_user_id");

-- CreateIndex
CREATE INDEX "staff_feedback_category_idx" ON "staff_feedback"("category");

-- CreateIndex
CREATE INDEX "staff_feedback_status_idx" ON "staff_feedback"("status");

-- CreateIndex
CREATE INDEX "staff_feedback_created_at_idx" ON "staff_feedback"("created_at");

-- AddForeignKey
ALTER TABLE "staff_feedback" ADD CONSTRAINT "staff_feedback_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

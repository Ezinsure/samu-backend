-- AlterTable
ALTER TABLE "training_sessions" ADD COLUMN "attendance_token" TEXT;
ALTER TABLE "training_sessions" ADD COLUMN "attendance_open" BOOLEAN NOT NULL DEFAULT true;

-- CreateIndex
CREATE UNIQUE INDEX "training_sessions_attendance_token_key" ON "training_sessions"("attendance_token");

-- AlterTable
ALTER TABLE "training_attendance" ADD COLUMN "checked_in_at" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "training_attendance_session_id_agent_id_key" ON "training_attendance"("session_id", "agent_id");

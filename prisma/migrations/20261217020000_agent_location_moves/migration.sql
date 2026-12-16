-- CreateEnum
CREATE TYPE "LocationChangeStatus" AS ENUM ('pending', 'approved', 'rejected', 'cancelled');

-- CreateTable
CREATE TABLE "agent_location_change_requests" (
    "id" TEXT NOT NULL,
    "agent_id" TEXT NOT NULL,
    "requested_by_user_id" TEXT NOT NULL,
    "status" "LocationChangeStatus" NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "from_province" TEXT NOT NULL,
    "from_district" TEXT NOT NULL,
    "from_sector" TEXT NOT NULL,
    "from_cell" TEXT NOT NULL,
    "from_village" TEXT,
    "from_lat" DOUBLE PRECISION NOT NULL,
    "from_lng" DOUBLE PRECISION NOT NULL,
    "from_tc_user_id" TEXT,
    "to_province" TEXT NOT NULL,
    "to_district" TEXT NOT NULL,
    "to_sector" TEXT NOT NULL,
    "to_cell" TEXT NOT NULL,
    "to_village" TEXT,
    "to_lat" DOUBLE PRECISION,
    "to_lng" DOUBLE PRECISION,
    "decided_by_user_id" TEXT,
    "decided_at" TIMESTAMP(3),
    "decision_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_location_change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "agent_location_change_requests_agent_id_status_idx" ON "agent_location_change_requests"("agent_id", "status");

-- CreateIndex
CREATE INDEX "agent_location_change_requests_status_created_at_idx" ON "agent_location_change_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "agent_location_change_requests_to_district_status_idx" ON "agent_location_change_requests"("to_district", "status");

-- CreateIndex
CREATE INDEX "agent_location_change_requests_requested_by_user_id_idx" ON "agent_location_change_requests"("requested_by_user_id");

-- AddForeignKey
ALTER TABLE "agent_location_change_requests" ADD CONSTRAINT "agent_location_change_requests_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_location_change_requests" ADD CONSTRAINT "agent_location_change_requests_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_location_change_requests" ADD CONSTRAINT "agent_location_change_requests_decided_by_user_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

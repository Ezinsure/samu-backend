-- Backfill legacy pending rows into the TC stage (must run after enum values exist).
UPDATE "agent_location_change_requests"
SET "status" = 'pending_tc'
WHERE "status" = 'pending';

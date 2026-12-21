-- Do not backfill legacy sessions with the migration time. It could mask
-- genuine uninstalls that are already in flight.
ALTER TABLE "Session" ADD COLUMN "lastAuthenticatedAt" TIMESTAMP(3);
ALTER TABLE "Session" ALTER COLUMN "lastAuthenticatedAt" SET DEFAULT CURRENT_TIMESTAMP;

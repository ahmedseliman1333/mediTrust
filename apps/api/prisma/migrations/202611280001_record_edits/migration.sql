ALTER TABLE "MedicalEntry"
  ADD COLUMN "editedAt" timestamptz(3),
  ADD COLUMN "archivedAt" timestamptz(3),
  ADD COLUMN version integer NOT NULL DEFAULT 0;

ALTER TABLE "EmergencyProfile"
  ADD COLUMN "sourceEntryIds" uuid[] NOT NULL DEFAULT '{}';

GRANT UPDATE (title, details, "occurredOn", "editedAt", "archivedAt", version) ON "MedicalEntry" TO medical_runtime;

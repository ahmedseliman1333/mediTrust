ALTER TABLE "User"
  ADD COLUMN "displayName" text,
  ADD COLUMN "sessionsValidAfter" timestamptz(3);

GRANT UPDATE ("displayName", "disabledAt", "sessionsValidAfter") ON "User" TO medical_runtime;

CREATE TYPE "SupportKind" AS ENUM ('HELP', 'CORRECTION', 'DELETION');
CREATE TYPE "SupportStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED');
CREATE TABLE "SupportRequest" (
  id uuid PRIMARY KEY,
  "userId" uuid NOT NULL REFERENCES "User"(id) ON DELETE NO ACTION ON UPDATE CASCADE,
  kind "SupportKind" NOT NULL,
  message text NOT NULL,
  status "SupportStatus" NOT NULL DEFAULT 'OPEN',
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT support_message_length CHECK (char_length(message) BETWEEN 1 AND 1000)
);
CREATE INDEX "SupportRequest_userId_createdAt_idx" ON "SupportRequest" ("userId", "createdAt");
CREATE INDEX "SupportRequest_status_createdAt_idx" ON "SupportRequest" (status, "createdAt");

ALTER TABLE "SupportRequest" ENABLE ROW LEVEL SECURITY;
CREATE POLICY support_owner_read ON "SupportRequest" FOR SELECT TO medical_runtime
  USING ("userId"::text = current_setting('medical.support_user_id', true));
CREATE POLICY support_owner_create ON "SupportRequest" FOR INSERT TO medical_runtime
  WITH CHECK ("userId"::text = current_setting('medical.support_user_id', true));
CREATE POLICY support_operator_read ON "SupportRequest" FOR SELECT TO medical_runtime
  USING (current_setting('medical.support_operator', true) = 'yes');
CREATE POLICY support_operator_reply ON "SupportRequest" FOR UPDATE TO medical_runtime
  USING (current_setting('medical.support_operator', true) = 'yes');
GRANT SELECT, INSERT, UPDATE (status) ON "SupportRequest" TO medical_runtime;

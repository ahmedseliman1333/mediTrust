CREATE TABLE "DoctorMessage" (
  id uuid PRIMARY KEY,
  "doctorId" uuid NOT NULL,
  "patientId" uuid NOT NULL,
  message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("doctorId", "patientId") REFERENCES "DoctorAssignment" ("doctorId", "patientId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "DoctorMessage_patientId_createdAt_idx" ON "DoctorMessage" ("patientId", "createdAt");
ALTER TABLE "DoctorMessage" ENABLE ROW LEVEL SECURITY;
CREATE POLICY doctor_message_owner ON "DoctorMessage" FOR SELECT TO medical_runtime
  USING ("patientId"::text = current_setting('medical.patient_id', true));
CREATE POLICY doctor_message_sender_read ON "DoctorMessage" FOR SELECT TO medical_runtime
  USING ("doctorId"::text = current_setting('medical.doctor_user_id', true)
    AND EXISTS (SELECT 1 FROM "DoctorAssignment" a WHERE a."doctorId" = "DoctorMessage"."doctorId" AND a."patientId" = "DoctorMessage"."patientId" AND a."revokedAt" IS NULL));
CREATE POLICY doctor_message_sender_write ON "DoctorMessage" FOR INSERT TO medical_runtime
  WITH CHECK ("doctorId"::text = current_setting('medical.doctor_user_id', true)
    AND EXISTS (SELECT 1 FROM "DoctorAssignment" a WHERE a."doctorId" = "DoctorMessage"."doctorId" AND a."patientId" = "DoctorMessage"."patientId" AND a."revokedAt" IS NULL));
GRANT SELECT, INSERT ON "DoctorMessage" TO medical_runtime;

CREATE TABLE "SupportMessage" (
  id uuid PRIMARY KEY,
  "requestId" uuid NOT NULL REFERENCES "SupportRequest"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "authorId" uuid NOT NULL,
  message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SupportMessage_requestId_createdAt_idx" ON "SupportMessage" ("requestId", "createdAt");
ALTER TABLE "SupportMessage" ENABLE ROW LEVEL SECURITY;
CREATE POLICY support_message_read ON "SupportMessage" FOR SELECT TO medical_runtime
  USING (EXISTS (SELECT 1 FROM "SupportRequest" r WHERE r.id = "requestId"));
CREATE POLICY support_message_operator_write ON "SupportMessage" FOR INSERT TO medical_runtime
  WITH CHECK (current_setting('medical.support_operator', true) = 'yes' AND EXISTS (SELECT 1 FROM "SupportRequest" r WHERE r.id = "requestId"));
GRANT SELECT, INSERT ON "SupportMessage" TO medical_runtime;

CREATE TABLE "DoctorProfile" (
  "userId" uuid PRIMARY KEY REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE "DoctorAssignment" (
  "doctorId" uuid NOT NULL REFERENCES "DoctorProfile"("userId") ON DELETE CASCADE ON UPDATE CASCADE,
  "patientId" uuid NOT NULL REFERENCES "PatientProfile"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "assignedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" timestamp(3),
  PRIMARY KEY ("doctorId", "patientId")
);
CREATE INDEX "DoctorAssignment_patientId_revokedAt_idx" ON "DoctorAssignment" ("patientId", "revokedAt");

ALTER TABLE "DoctorProfile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DoctorAssignment" ENABLE ROW LEVEL SECURITY;
CREATE POLICY doctor_profile_operator ON "DoctorProfile" TO medical_runtime
  USING (current_setting('medical.doctor_operator', true) = 'yes')
  WITH CHECK (current_setting('medical.doctor_operator', true) = 'yes');
CREATE POLICY doctor_profile_self ON "DoctorProfile" FOR SELECT TO medical_runtime
  USING ("userId"::text = current_setting('medical.doctor_user_id', true));
CREATE POLICY doctor_assignment_operator ON "DoctorAssignment" TO medical_runtime
  USING (current_setting('medical.doctor_operator', true) = 'yes')
  WITH CHECK (current_setting('medical.doctor_operator', true) = 'yes');
CREATE POLICY doctor_assignment_self ON "DoctorAssignment" FOR SELECT TO medical_runtime
  USING ("doctorId"::text = current_setting('medical.doctor_user_id', true) AND "revokedAt" IS NULL
    AND EXISTS (SELECT 1 FROM "DoctorProfile" d WHERE d."userId" = "doctorId" AND d.enabled));

GRANT SELECT, INSERT, UPDATE (enabled) ON "DoctorProfile" TO medical_runtime;
GRANT SELECT, INSERT, UPDATE ("assignedAt", "revokedAt") ON "DoctorAssignment" TO medical_runtime;

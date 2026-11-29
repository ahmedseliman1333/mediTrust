-- Limit the extraction role to the columns it reads to claim, process and complete jobs.
REVOKE SELECT ON "Document" FROM medical_worker;
GRANT SELECT (id, kind, status, "objectKey", sha256, attempts, "availableAt", "leaseId", "leaseUntil", version)
  ON "Document" TO medical_worker;

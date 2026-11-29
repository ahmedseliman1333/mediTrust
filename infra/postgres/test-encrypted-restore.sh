#!/usr/bin/env bash
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true ]]; then
  echo 'Run this drill in the disposable GitHub Actions database.' >&2
  exit 1
fi

umask 077
archive=$(mktemp -d)
trap 'rm -rf -- "$archive"' EXIT

postgres() {
  docker compose -f compose.yaml exec -T postgres "$@"
}

sql() {
  postgres psql -X -q -v ON_ERROR_STOP=1 -U medical_owner -d "$1" -At
}

sql medical_portal <<'SQL'
INSERT INTO "User" (id, subject, email)
VALUES ('074e33d7-4905-42d9-b9d7-2638092f0296', 'restore-drill', 'restore-drill@example.test');
INSERT INTO "PatientProfile" (id, "userId")
VALUES ('27f2b6e3-c316-42ab-a5e9-ec53858d34b2', '074e33d7-4905-42d9-b9d7-2638092f0296');
INSERT INTO "MedicalEntry" (id, "patientId", kind, title, details, "reviewedBy")
VALUES ('ad757359-50c0-40b9-8482-9755d5c5e61f', '27f2b6e3-c316-42ab-a5e9-ec53858d34b2',
  'ALLERGY', 'Synthetic restore fixture', '{}', '074e33d7-4905-42d9-b9d7-2638092f0296');
INSERT INTO "EmergencyProfile" ("patientId", summary, "publishedAt", "tokenHash", "tokenEncrypted")
VALUES ('27f2b6e3-c316-42ab-a5e9-ec53858d34b2', '{}', now(), repeat('a', 64), 'synthetic');
SQL

openssl req -x509 -newkey rsa:3072 -noenc -days 1 -subj '/CN=mediTrust restore drill' \
  -keyout "$archive/recipient.key" -out "$archive/recipient.pem" 2>"$archive/openssl.log"
postgres pg_dump -U medical_owner -Fc medical_portal |
  openssl cms -encrypt -aes-256-gcm -binary -outform DER -out "$archive/backup.cms" "$archive/recipient.pem"

# Revoke a card after the backup point. A restored snapshot must apply the revocation before it serves lookups.
sql medical_portal <<'SQL'
UPDATE "EmergencyProfile" SET "tokenHash" = NULL, "tokenEncrypted" = NULL
WHERE "patientId" = '27f2b6e3-c316-42ab-a5e9-ec53858d34b2';
SQL

# Authenticate the encrypted archive before feeding its synthetic data to PostgreSQL.
openssl cms -decrypt -binary -inform DER -in "$archive/backup.cms" -recip "$archive/recipient.pem" \
  -inkey "$archive/recipient.key" -out "$archive/verified.dump"
postgres createdb -U medical_owner portal_restore_drill
postgres pg_restore --exit-on-error -U medical_owner -d portal_restore_drill < "$archive/verified.dump"

restored=$(sql portal_restore_drill <<'SQL'
SELECT count(*) FROM public.lookup_emergency(repeat('a', 64));
UPDATE "EmergencyProfile" SET "tokenHash" = NULL, "tokenEncrypted" = NULL
WHERE "patientId" = '27f2b6e3-c316-42ab-a5e9-ec53858d34b2';
SET ROLE medical_runtime;
SELECT count(*) FROM public.lookup_emergency(repeat('a', 64));
SELECT count(*) FROM "MedicalEntry" WHERE id = 'ad757359-50c0-40b9-8482-9755d5c5e61f';
SET medical.patient_id = '27f2b6e3-c316-42ab-a5e9-ec53858d34b2';
SELECT count(*) FROM "MedicalEntry" WHERE id = 'ad757359-50c0-40b9-8482-9755d5c5e61f';
SQL
)
if [[ $restored != $'1\n0\n0\n1' ]]; then
  printf 'Unexpected restore verification counts:\n%s\n' "$restored" >&2
  exit 1
fi
echo 'Encrypted backup restored, QR revocation reapplied, and patient row-level security verified.'

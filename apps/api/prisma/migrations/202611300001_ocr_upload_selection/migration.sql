CREATE TYPE "OcrProvider" AS ENUM ('manual', 'mock', 'local', 'openai', 'claude');

ALTER TABLE "Document"
    ADD COLUMN "requestedProvider" "OcrProvider",
    ADD COLUMN "externalConsentAt" TIMESTAMPTZ(3),
    ADD CONSTRAINT "Document_ocr_external_consent_check"
        CHECK (COALESCE("requestedProvider" IN ('openai', 'claude'), false) = ("externalConsentAt" IS NOT NULL));

GRANT SELECT ("requestedProvider", "externalConsentAt") ON "Document" TO medical_worker;

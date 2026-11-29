import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workerDatabase } from '../../../dist/extraction.js';

test('extraction role can read queue columns without reading stored drafts', async (context) => {
  const worker = workerDatabase();
  context.after(() => worker.$disconnect());
  const [privileges] = await worker.$queryRaw`
    SELECT has_column_privilege('public."Document"', 'objectKey', 'SELECT') AS "readQueue",
           has_column_privilege('public."Document"', 'draft', 'UPDATE') AS "writeDraft",
           has_column_privilege('public."Document"', 'draft', 'SELECT') AS "readDraft",
           has_column_privilege('public."Document"', 'patientId', 'SELECT') AS "readPatient",
           has_table_privilege('public."Document"', 'SELECT') AS "readAll"
  `;
  assert.deepEqual(privileges, { readQueue: true, writeDraft: true, readDraft: false, readPatient: false, readAll: false });
});

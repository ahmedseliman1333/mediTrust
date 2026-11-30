import 'reflect-metadata';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ExtractionWorker } from '../../../dist/extraction.js';
import { availableOcrProviders, selectOcrProvider } from '../../../dist/ocr-policy.js';
import { PrivateImages, sha256 } from '../../../dist/storage.js';

function configure(context, settings) {
  const previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  Object.assign(process.env, settings);
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test('production requires an explicit eligible selection and consent for external document processing', (context) => {
  configure(context, {
    NODE_ENV: 'production', OCR_PROVIDER: 'openai', OCR_AVAILABLE_PROVIDERS: 'local,openai,claude',
    OCR_EXTERNAL_APPROVED: 'false',
  });
  assert.deepEqual(availableOcrProviders(), ['manual', 'local']);
  assert.deepEqual(selectOcrProvider(undefined, undefined), { provider: 'manual', explicit: false, externalConsentAt: null });
  assert.throws(() => selectOcrProvider('openai', '1'), { status: 400 });
  process.env.OCR_EXTERNAL_APPROVED = 'true';
  assert.deepEqual(availableOcrProviders(), ['manual', 'local', 'openai', 'claude']);
  assert.throws(() => selectOcrProvider('openai', undefined), { status: 400 });
  assert.throws(() => selectOcrProvider('claude', '0'), { status: 400 });
  assert.throws(() => selectOcrProvider('mock', undefined), { status: 400 });
  assert.equal(selectOcrProvider('local', undefined).externalConsentAt, null);
  assert.ok(selectOcrProvider('claude', '1').externalConsentAt instanceof Date);
});

test('worker handles legacy jobs manually and never switches selected providers', async (context) => {
  const dir = await mkdtemp(join(tmpdir(), 'medical-ocr-selection-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  configure(context, {
    NODE_ENV: 'test', OCR_PROVIDER: 'mock', OCR_AVAILABLE_PROVIDERS: 'local,openai', OCR_EXTERNAL_APPROVED: 'true',
    PRIVATE_S3_BUCKET: '', PRIVATE_UPLOAD_DIR: dir, OPENAI_OCR_MODEL: 'demo-vision', OPENAI_API_KEY: 'test-placeholder',
    OLLAMA_OCR_URL: 'http://ollama:11434/api/chat', OLLAMA_OCR_MODEL: 'local-vision',
  });
  const bytes = Buffer.from('synthetic verified image bytes');
  const digest = sha256(bytes);
  const folder = '21212121-2121-4121-8121-212121212121';
  const objectKey = `${folder}/PRESCRIPTION/${digest}.jpg`;
  await new PrivateImages().save(objectKey, bytes);
  const jobs = [
    { requestedProvider: null, externalConsentAt: null },
    { requestedProvider: 'openai', externalConsentAt: null },
    { requestedProvider: 'local', externalConsentAt: null },
    { requestedProvider: 'openai', externalConsentAt: new Date() },
    { requestedProvider: 'openai', externalConsentAt: new Date() },
  ];
  const updates = [];
  const db = {
    $executeRaw: async () => {},
    $queryRaw: async () => [{ ...jobs.shift(), id: folder, kind: 'PRESCRIPTION', objectKey, sha256: digest, attempts: 1 }],
    document: { updateMany: async ({ data }) => { updates.push(data); } },
  };
  const worker = new ExtractionWorker(db);
  const fetch = context.mock.method(globalThis, 'fetch', async (target) => {
    if (target === 'https://api.openai.com/v1/responses') {
      const text = JSON.stringify({ rows: [{ title: 'Synthetic example', details: {
        strength: '1 mg', dose: null, frequency: null, duration: null,
      } }] });
      return Response.json({ status: 'completed', output: [{ content: [{ type: 'output_text', text }] }] });
    }
    assert.equal(String(target), 'http://ollama:11434/api/status');
    return Response.json({ cloud: { disabled: false } });
  });
  assert.equal(await worker.tick(), true);
  assert.deepEqual(updates[0].draft.notes, ['MANUAL_REVIEW_REQUIRED']);
  assert.equal(updates[0].provider, 'manual');
  assert.equal(await worker.tick(), true);
  assert.equal(updates[1].status, 'FAILED');
  assert.equal(fetch.mock.callCount(), 0);

  assert.equal(await worker.tick(), true);
  assert.equal(updates[2].status, 'QUEUED');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await worker.tick(), true);
  assert.equal(updates[3].status, 'REVIEW');
  assert.equal(updates[3].provider, 'openai:demo-vision');
  assert.equal(fetch.mock.callCount(), 2);
  process.env.OCR_EXTERNAL_APPROVED = 'false';
  assert.equal(await worker.tick(), true);
  assert.equal(updates[4].status, 'FAILED');
  assert.equal(fetch.mock.callCount(), 2);
});

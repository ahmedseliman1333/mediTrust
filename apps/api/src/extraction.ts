import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { readBoundedBytes } from './bounded-body.js';
import { databaseConnectionString, required } from './db.js';
import { PrismaClient, type DocumentKind, type OcrProvider } from './generated/prisma/client.js';
import { claudeExtraction, localExtraction } from './ocr-adapters.js';
import { maxProviderResponseBytes, ocrInstructions, ocrOutputShape, parseOcrOutput, type OcrResult } from './ocr-output.js';
import { availableOcrProviders, needsExternalConsent, syntheticOcrEnabled } from './ocr-policy.js';
import { PrivateImages } from './storage.js';

const attemptLimit = 3;
const leaseSeconds = 120;
type Job = { id: string; kind: DocumentKind; objectKey: string; sha256: string; attempts: number;
  requestedProvider: OcrProvider | null; externalConsentAt: Date | null };
type Adapter = { label: string; extract: (job: Job, image: Buffer) => Promise<OcrResult> };
const manualResult: OcrResult = { rows: [], notes: ['MANUAL_REVIEW_REQUIRED'] };

export function workerDatabase() {
  return new PrismaClient({ adapter: new PrismaPg({
    connectionString: databaseConnectionString('WORKER_DATABASE_URL'),
    connectionTimeoutMillis: 5000,
  }) });
}

function localEndpoint() {
  const endpoint = new URL(required('OLLAMA_OCR_URL'));
  const host = endpoint.hostname;
  const ip = isIP(host.replace(/^\[|\]$/g, ''));
  const privateHost = ['localhost', 'ollama', 'host.docker.internal'].includes(host) ||
    (ip === 4 && /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) ||
    (ip === 6 && (host === '[::1]' || /^\[f[cd][0-9a-f]{2}:/i.test(host)));
  if (!privateHost || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/api/chat' ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('OLLAMA_OCR_URL must be a private Ollama endpoint ending in /api/chat');
  }
  return endpoint;
}

function extractionConfiguration() {
  const providers = new Map<OcrProvider, Adapter>([['manual', { label: 'manual', extract: async () => manualResult }]]);
  if (syntheticOcrEnabled()) {
    providers.set('mock', { label: 'mock', extract: async (job) => {
      if (job.sha256 !== process.env.OCR_MOCK_FIXTURE_SHA256) return manualResult;
      return { rows: job.kind === 'LAB_REPORT'
        ? [{ title: 'فحص تجريبي', details: { value: '12.5', unit: 'g/dL', range: null } }]
        : [{ title: 'دواء تجريبي', details: { dose: null, frequency: 'مرة يوميًا' } }], notes: ['SYNTHETIC_FIXTURE'] };
    } });
  }
  for (const provider of availableOcrProviders()) {
    if (provider === 'openai') {
      const model = required('OPENAI_OCR_MODEL');
      const apiKey = required('OPENAI_API_KEY');
      providers.set(provider, { label: `openai:${model}`, extract: (job, image) => openAiExtraction(model, apiKey, job.kind, image) });
    } else if (provider === 'claude') {
      const model = required('CLAUDE_OCR_MODEL');
      const apiKey = required('ANTHROPIC_API_KEY');
      providers.set(provider, { label: `claude:${model}`, extract: (job, image) => claudeExtraction(model, apiKey, job.kind, image) });
    } else if (provider === 'local') {
      const endpoint = localEndpoint();
      const model = required('OLLAMA_OCR_MODEL');
      providers.set(provider, { label: `local:${model}`, extract: (job, image) => localExtraction(endpoint, model, job.kind, image) });
    }
  }
  return providers;
}

export async function openAiExtraction(model: string, apiKey: string, kind: DocumentKind, image: Buffer): Promise<OcrResult> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(40_000), body: JSON.stringify({
      model, store: false, max_output_tokens: 1500,
      instructions: ocrInstructions,
      input: [{ role: 'user', content: [{ type: 'input_text', text: kind },
        { type: 'input_image', image_url: `data:image/jpeg;base64,${image.toString('base64')}`, detail: 'high' }] }],
      text: { format: { type: 'json_schema', name: 'transcribed_document', strict: true, schema: ocrOutputShape(kind) } },
    }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Provider request failed');
  }
  const body = await readBoundedBytes(response.body, maxProviderResponseBytes, 'Provider response exceeds size limit');
  const payload = JSON.parse(body.toString('utf8')) as { status?: string; output?: { content?: { type: string; text?: string }[] }[] };
  const output = payload.output?.flatMap((item) => item.content ?? []).filter((item) => item.type === 'output_text');
  if (payload.status !== 'completed' || output?.length !== 1 || !output[0].text) throw new Error('Provider output unavailable');
  return parseOcrOutput(kind, output[0].text);
}

export class ExtractionWorker {
  private readonly files = new PrivateImages();
  private readonly providers = extractionConfiguration();

  constructor(private readonly db: PrismaClient) {}

  async tick(): Promise<boolean> {
    await this.db.$executeRaw`UPDATE "Document" SET status = 'FAILED', "leaseId" = NULL, "leaseUntil" = NULL
      WHERE status = 'PROCESSING' AND "leaseUntil" <= now() AND attempts >= ${attemptLimit}`;
    const lease = randomUUID();
    const [job] = await this.db.$queryRaw<Job[]>`
      WITH candidate AS (
        SELECT id FROM "Document" WHERE attempts < ${attemptLimit} AND
          ((status = 'QUEUED' AND "availableAt" <= now()) OR (status = 'PROCESSING' AND "leaseUntil" <= now()))
        ORDER BY "availableAt", id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE "Document" AS d SET status = 'PROCESSING', attempts = d.attempts + 1,
        "leaseId" = ${lease}::uuid, "leaseUntil" = now() + ${leaseSeconds} * interval '1 second'
      FROM candidate WHERE d.id = candidate.id
      RETURNING d.id, d.kind::text, d."objectKey", d.sha256, d.attempts, d."requestedProvider"::text, d."externalConsentAt"`;
    if (!job) return false;
    const requested = job.requestedProvider ?? 'manual';
    const provider = this.providers.get(requested);
    const ineligible = needsExternalConsent(requested) && (!job.externalConsentAt || !availableOcrProviders().includes(requested));
    const where = { id: job.id, status: 'PROCESSING' as const, leaseId: lease };
    if (!provider || ineligible) {
      await this.db.document.updateMany({ where, data: { status: 'FAILED', leaseId: null, leaseUntil: null } });
      return true;
    }
    try {
      const result = await provider.extract(job, await this.files.read(job.objectKey, job.sha256));
      await this.db.document.updateMany({ where, data: {
        status: 'REVIEW', draft: JSON.parse(JSON.stringify(result)), provider: provider.label,
        version: { increment: 1 }, leaseId: null, leaseUntil: null,
      } });
    } catch {
      await this.db.document.updateMany({ where, data: {
        status: job.attempts >= attemptLimit ? 'FAILED' : 'QUEUED', leaseId: null, leaseUntil: null,
        availableAt: new Date(Date.now() + 10_000 * job.attempts),
      } });
    }
    return true;
  }
}

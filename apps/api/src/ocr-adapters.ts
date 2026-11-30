import { readBoundedBytes } from './bounded-body.js';
import type { DocumentKind } from './generated/prisma/client.js';
import { maxProviderResponseBytes, ocrInstructions, ocrOutputShape, parseOcrOutput, type OcrResult } from './ocr-output.js';

const providerTimeoutMs = 40_000;
const maxOutputTokens = 1_500;
const maxClaudeBase64Bytes = 10_000_000;

async function providerJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('OCR provider request failed');
  }
  const bytes = await readBoundedBytes(response.body, maxProviderResponseBytes, 'OCR provider response exceeds size limit');
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Invalid OCR provider response');
  }
}

export async function claudeExtraction(model: string, apiKey: string, kind: DocumentKind, image: Buffer): Promise<OcrResult> {
  if (4 * Math.ceil(image.length / 3) > maxClaudeBase64Bytes) throw new Error('Image exceeds the Claude provider limit');
  const headers = new Headers({
    authorization: `Bearer ${apiKey}`, 'anthropic-version': '2026-10-21', 'content-type': 'application/json',
  });
  const workspace = process.env.ANTHROPIC_WORKSPACE_ID?.trim();
  if (workspace) headers.set('anthropic-workspace-id', workspace);

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(providerTimeoutMs),
    body: JSON.stringify({
      model, max_tokens: maxOutputTokens, system: ocrInstructions,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image.toString('base64') } },
        { type: 'text', text: kind },
      ] }],
      output_config: { format: { type: 'json_schema', schema: ocrOutputShape(kind) } },
    }),
  });
  const payload = await providerJson(response) as { stop_reason?: unknown; content?: Array<{ type?: unknown; text?: unknown } | null> } | null;
  if (payload?.stop_reason !== 'end_turn' || !Array.isArray(payload.content)) throw new Error('Incomplete Claude OCR result');
  const blocks = payload.content.filter((block) => block?.type === 'text');
  const text = blocks[0]?.text;
  if (blocks.length !== 1 || typeof text !== 'string') throw new Error('Invalid Claude OCR result');
  return parseOcrOutput(kind, text);
}

export async function localExtraction(endpoint: URL, model: string, kind: DocumentKind, image: Buffer): Promise<OcrResult> {
  // The worker validates the operator-configured origin. Check cloud settings before sending the image.
  const signal = AbortSignal.timeout(providerTimeoutMs);
  const statusResponse = await fetch(new URL('/api/status', endpoint), { redirect: 'error', signal });
  const status = await providerJson(statusResponse) as { cloud?: { disabled?: unknown } } | null;
  if (status?.cloud?.disabled !== true) throw new Error('Ollama cloud features must be disabled');

  const response = await fetch(new URL('/api/chat', endpoint), {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', signal,
    body: JSON.stringify({
      model, stream: false, think: false, format: ocrOutputShape(kind),
      options: { temperature: 0, num_predict: maxOutputTokens },
      messages: [{ role: 'system', content: ocrInstructions }, { role: 'user', content: kind, images: [image.toString('base64')] }],
    }),
  });
  const payload = await providerJson(response) as {
    done?: unknown; done_reason?: unknown; remote_host?: unknown; remote_model?: unknown; message?: { role?: unknown; content?: unknown };
  } | null;
  if (payload?.done !== true || payload.done_reason !== 'stop' || payload.remote_host !== undefined || payload.remote_model !== undefined ||
      payload.message?.role !== 'assistant' || typeof payload.message.content !== 'string') {
    throw new Error('Invalid or incomplete Ollama OCR result');
  }
  return parseOcrOutput(kind, payload.message.content);
}

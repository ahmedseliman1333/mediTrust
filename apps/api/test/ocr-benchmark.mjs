import 'reflect-metadata';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { openAiExtraction } from '../../../dist/extraction.js';
import { safeImage } from '../../../dist/storage.js';

export const fixtures = [
  {
    id: 'ar-lab', language: 'ar', kind: 'LAB_REPORT', heading: 'نتيجة مختبر مصطنعة',
    fields: {
      title: ['الاختبار', 'تحليل المثال ألف'],
      value: ['القيمة', '١٢٫٧'],
      unit: ['الوحدة', 'غ/دل'],
      range: ['المدى المرجعي', null],
    },
  },
  {
    id: 'en-lab', language: 'en', kind: 'LAB_REPORT', heading: 'Synthetic lab report',
    fields: {
      title: ['Test', 'Demo Beta'],
      value: ['Value', '4.82'],
      unit: ['Unit', 'mmol/L'],
      range: ['Reference range', '3.5–5.0'],
    },
  },
  {
    id: 'ar-prescription', language: 'ar', kind: 'PRESCRIPTION', heading: 'روشتة مصطنعة',
    fields: {
      title: ['اسم الدواء', 'مركب المثال جيم'],
      strength: ['القوة', '٢٫٥ ملغ'],
      dose: ['الجرعة', 'نصف قرص'],
      frequency: ['التكرار', 'مرتين يوميًا'],
      duration: ['المدة', '٤ أيام'],
    },
  },
  {
    id: 'en-prescription', language: 'en', kind: 'PRESCRIPTION', heading: 'Synthetic prescription',
    fields: {
      title: ['Medicine', 'Demo Delta'],
      strength: ['Strength', '0.25 mg'],
      dose: ['Dose', 'one tablet'],
      frequency: ['Frequency', 'once daily'],
      duration: ['Duration', null],
    },
  },
];

export async function renderFixture(fixture) {
  const lines = Object.values(fixture.fields).filter(([, value]) => value !== null)
    .map(([label, value]) => `${label}: ${value}`);
  const png = await sharp({ text: {
    text: [fixture.heading, '', ...lines].join('\n'), font: 'sans-serif 32', rgba: true,
    width: 960, align: fixture.language === 'ar' ? 'right' : 'left', dpi: 120, spacing: 8,
  } }).extend({ top: 48, bottom: 48, left: 48, right: 48, background: '#fff' }).png().toBuffer();
  return safeImage(png, 'image/png');
}

export function scoreFields(fixture, rows) {
  const row = rows.length === 1 ? rows[0] : undefined;
  const fields = Object.entries(fixture.fields);
  const mismatches = fields.filter(([key, [, expected]]) =>
    (key === 'title' ? row?.title : row?.details?.[key]) !== expected).map(([key]) => key);
  return { matched: fields.length - mismatches.length, fields: fields.length, rows: rows.length, mismatches };
}

async function run() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--live')) {
    throw new Error('Usage: node apps/api/test/ocr-benchmark.mjs [--live]');
  }
  const live = args[0] === '--live';
  const model = process.env.OPENAI_OCR_MODEL?.trim();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (live && (!model || !apiKey)) throw new Error('Set OPENAI_OCR_MODEL and OPENAI_API_KEY for the live synthetic benchmark');

  const results = [];
  for (const fixture of fixtures) {
    const image = await renderFixture(fixture);
    if (!live) {
      results.push({ id: fixture.id, imageBytes: image.length, fields: Object.keys(fixture.fields).length });
      continue;
    }
    const start = performance.now();
    try {
      const { rows } = await openAiExtraction(model, apiKey, fixture.kind, image);
      results.push({ id: fixture.id, latencyMs: Math.round(performance.now() - start), ...scoreFields(fixture, rows) });
    } catch {
      results.push({ id: fixture.id, latencyMs: Math.round(performance.now() - start), status: 'provider_error' });
      process.exitCode = 1;
    }
  }
  console.log(JSON.stringify({ mode: live ? 'live_synthetic' : 'offline_fixtures', results }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch((error) => {
    process.exitCode = 1;
    const message = error instanceof Error && /^(Usage:|Set OPENAI_OCR_MODEL)/.test(error.message)
      ? error.message : 'Synthetic benchmark could not complete';
    console.error(message);
  });
}

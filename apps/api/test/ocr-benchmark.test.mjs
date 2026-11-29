import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { openAiExtraction } from '../../../dist/extraction.js';
import { fixtures, renderFixture, scoreFields } from './ocr-benchmark.mjs';

test('synthetic OCR fixtures normalize as JPEG and score exact fields with the real adapter', async (context) => {
  let rows;
  const request = context.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    const image = Buffer.from(body.input[0].content[1].image_url.split(',')[1], 'base64');
    assert.deepEqual(image.subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
    return Response.json({ status: 'completed', output: [{ content: [{ type: 'output_text', text: JSON.stringify({ rows }) }] }] });
  });
  for (const fixture of fixtures) {
    const image = await renderFixture(fixture);
    assert.equal((await sharp(image).metadata()).format, 'jpeg');
    assert.ok((await sharp(image).stats()).channels.some(({ stdev }) => stdev > 10));
    const { title, ...details } = Object.fromEntries(Object.entries(fixture.fields).map(([key, [, value]]) => [key, value]));
    rows = [{ title, details }];
    const extracted = await openAiExtraction('synthetic-fixture-model', 'fixture-key', fixture.kind, image);
    assert.deepEqual(scoreFields(fixture, extracted.rows), {
      matched: Object.keys(fixture.fields).length, fields: Object.keys(fixture.fields).length, rows: 1, mismatches: [],
    });
    assert.deepEqual(scoreFields(fixture, [{ ...rows[0], title: 'incorrect' }]).mismatches, ['title']);
    assert.equal(scoreFields(fixture, [...rows, ...rows]).matched, 0);
  }
  assert.equal(request.mock.callCount(), fixtures.length);
});

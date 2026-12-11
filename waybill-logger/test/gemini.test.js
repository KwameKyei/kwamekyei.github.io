// Gemini support: request shape, schema conversion, usage mapping, errors and model routing.
// Uses a stand-in client, so no Google API key or network is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readWithGemini, toGeminiSchema, isGeminiModel } from '../lib/gemini.js';
import { WAYBILL_SCHEMA, SYSTEM_PROMPT, missingKeys } from '../lib/extract.js';
import { estimateCost, builtInGeminiPrice } from '../lib/usage.js';

const ok = JSON.parse(fs.readFileSync(new URL('./fixtures/extraction-ok.json', import.meta.url)));
const fakeAi = (reply) => {
  const calls = [];
  return {
    calls,
    interactions: {
      create: async (params) => {
        calls.push(params);
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
};
const opts = (ai) => ({ model: 'gemini-test-flash', effort: 'low', system: SYSTEM_PROMPT, schema: WAYBILL_SCHEMA, ai });

test('the schema is converted: no type arrays left, nullable numbers become anyOf', () => {
  const g = toGeminiSchema(WAYBILL_SCHEMA);
  const json = JSON.stringify(g);
  assert.ok(!/"type":\[/.test(json), 'no type arrays');
  assert.deepEqual(g.properties.loaded_gross, { anyOf: [{ type: 'number' }, { type: 'null' }] });
  assert.deepEqual(g.properties.waybill_no, { type: 'string' });
  assert.equal(g.additionalProperties, false);
  assert.deepEqual(g.required, WAYBILL_SCHEMA.required);
  // the original schema (used for Claude) is unchanged
  assert.deepEqual(WAYBILL_SCHEMA.properties.loaded_gross, { type: ['number', 'null'] });
});

test('request: photo + prompt, JSON schema, thinking level, not stored at Google', async () => {
  const ai = fakeAi({ status: 'completed', output_text: JSON.stringify(ok), usage: { total_input_tokens: 3000, total_cached_tokens: 1000, total_output_tokens: 600, total_thought_tokens: 200 } });
  const r = await readWithGemini(Buffer.from('img'), 'image/jpeg', opts(ai));
  const p = ai.calls[0];
  assert.equal(p.model, 'gemini-test-flash');
  assert.equal(p.system_instruction, SYSTEM_PROMPT);
  assert.deepEqual(p.input[0], { type: 'image', data: Buffer.from('img').toString('base64'), mime_type: 'image/jpeg' });
  assert.equal(p.input[1].type, 'text');
  assert.equal(p.response_format.mime_type, 'application/json');
  assert.equal(p.generation_config.thinking_level, 'low');
  assert.equal(p.store, false);
  assert.equal(r.extraction.waybill_no, ok.waybill_no);
  assert.deepEqual(r.usage, { input_tokens: 2000, cache_read_input_tokens: 1000, output_tokens: 800 });
});

test('effort maps to thinking level', async () => {
  for (const [effort, level] of [['medium', 'medium'], ['high', 'high'], ['xhigh', 'high'], ['max', 'high']]) {
    const ai = fakeAi({ status: 'completed', output_text: JSON.stringify(ok), usage: {} });
    await readWithGemini(Buffer.from('x'), 'image/jpeg', { ...opts(ai), effort });
    assert.equal(ai.calls[0].generation_config.thinking_level, level);
  }
});

test('cut-off and invalid answers are errors that still carry usage for cost tracking', async () => {
  const cut = fakeAi({ status: 'incomplete', output_text: '{"waybill', usage: { total_input_tokens: 10, total_output_tokens: 5 } });
  await assert.rejects(readWithGemini(Buffer.from('x'), 'image/jpeg', opts(cut)), (e) => /cut off/.test(e.message) && e.usage.output_tokens === 5);
  const bad = fakeAi({ status: 'completed', output_text: 'not json', usage: {} });
  await assert.rejects(readWithGemini(Buffer.from('x'), 'image/jpeg', opts(bad)), /valid JSON/);
});

test('API errors become plain messages', async () => {
  const cases = [[401, /key was rejected/], [429, /rate limit or quota/], [404, /model not found/], [500, /Gemini API error/]];
  for (const [status, rx] of cases) {
    const ai = fakeAi(Object.assign(new Error('boom'), { status }));
    await assert.rejects(readWithGemini(Buffer.from('x'), 'image/jpeg', opts(ai)), rx);
  }
  const offline = fakeAi(new Error('fetch failed'));
  await assert.rejects(readWithGemini(Buffer.from('x'), 'image/jpeg', opts(offline)), /Could not reach the Gemini API/);
});

test('routing, required keys and Gemini prices from .env', () => {
  assert.equal(isGeminiModel('gemini-3.8-flash'), true);
  assert.equal(isGeminiModel('claude-opus-5-5'), false);

  const saved = { ...process.env };
  try {
    delete process.env.GEMINI_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'x';
    assert.deepEqual(missingKeys(['gemini-3.8-flash', 'claude-opus-5-5']), ['GEMINI_API_KEY']);
    process.env.GEMINI_API_KEY = 'y';
    assert.deepEqual(missingKeys(['gemini-3.8-flash']), []);

    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
    delete process.env.GEMINI_PRICE_INPUT;
    delete process.env.GEMINI_PRICE_OUTPUT;
    assert.equal(estimateCost('gemini-other-model', usage), null, 'other Gemini models are unpriced until set');
    // built-in gemini-3.8-flash prices, doubling on 1 Jan 2027
    assert.deepEqual(builtInGeminiPrice('gemini-3.8-flash', new Date('2026-12-31T12:00:00Z')), { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 });
    assert.deepEqual(builtInGeminiPrice('gemini-3.8-flash', new Date('2027-01-01T00:00:00Z')), { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 1.5 });
    assert.ok([4.5, 9].includes(estimateCost('gemini-3.8-flash', usage)));
    // .env overrides
    process.env.GEMINI_PRICE_INPUT = '0.5';
    process.env.GEMINI_PRICE_OUTPUT = '3';
    assert.equal(estimateCost('gemini-3.8-flash', usage), 3.5);
    assert.equal(estimateCost('gemini-other-model', usage), 3.5);
  } finally {
    process.env = saved;
  }
});

test('a missing Gemini key is reported plainly', async () => {
  const saved = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    await assert.rejects(
      readWithGemini(Buffer.from('x'), 'image/jpeg', { model: 'gemini-x', effort: 'low', system: 's', schema: WAYBILL_SCHEMA }),
      (e) => e.message === 'GEMINI_API_KEY is not set. Add your Gemini API key to .env.',
    );
  } finally {
    if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
  }
});

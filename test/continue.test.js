'use strict';

// The continue-or-stop verdict: silent on small sessions, never guesses on
// low confidence or errors, and says stop only when Jev is sure.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { verdict } = require('../skills/usage-limits/scripts/continue.js');

function transcript(prompts) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ul-cont-')), 't.jsonl');
  const lines = prompts.map((p) => JSON.stringify({ type: 'user', message: { role: 'user', content: p } }));
  lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function jev(choice, confidence, seen) {
  return async (url, init) => {
    if (seen) seen.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ answers: { fit: { choice, confidence } } }) };
  };
}

const big = { context: 200000, cost: 9, env: {}, key: 'k' };
const t = transcript(['fix the usage-limits warnings', 'patch the fork', 'switch the install']);

test('small session: no verdict and no call', async () => {
  let called = false;
  const out = await verdict({ prompt: 'book a flight to Goa', transcriptPath: t, context: 40000, cost: 1, env: {}, key: 'k',
    fetch: async () => { called = true; } });
  assert.strictEqual(out, null);
  assert.strictEqual(called, false);
});

test('short reply carries on without a call', async () => {
  const out = await verdict(Object.assign({ prompt: 'go', transcriptPath: t, fetch: async () => assert.fail() }, big));
  assert.match(out, /continue/);
});

test('confident stop says stop, and Jev sees earlier prompts but not tool output', async () => {
  const seen = [];
  const out = await verdict(Object.assign({ prompt: 'plan my trip to South Africa next year', transcriptPath: t,
    lastReplyCost: 4.15, fetch: jev('stop', 0.93, seen) }, big));
  assert.match(out, /stop/);
  assert.match(out, /\$4\.15/);
  assert.deepStrictEqual(seen[0].state.earlier_messages, ['fix the usage-limits warnings', 'patch the fork', 'switch the install']);
});

test('low confidence, errors and a missing key all say nothing', async () => {
  const p = { prompt: 'plan my trip to South Africa next year', transcriptPath: t };
  assert.strictEqual(await verdict(Object.assign({}, big, p, { fetch: jev('stop', 0.6) })), null);
  assert.strictEqual(await verdict(Object.assign({}, big, p, { fetch: async () => { throw new Error('down'); } })), null);
  assert.strictEqual(await verdict(Object.assign({}, big, p, { fetch: async () => ({ ok: false }) })), null);
  assert.strictEqual(await verdict(Object.assign({}, big, p, { key: null, fetch: jev('stop', 0.99) })), null);
});

test('off switch', async () => {
  const out = await verdict(Object.assign({}, big, { env: { USAGE_LIMITS_CONTINUE_GUARD: '0' }, prompt: 'go', transcriptPath: t }));
  assert.strictEqual(out, null);
});

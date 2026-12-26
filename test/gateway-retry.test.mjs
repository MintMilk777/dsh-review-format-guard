import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setImmediate as flush } from 'node:timers/promises';
import { harness, chunks, collect, deny } from '../scripts/harness-fixture.mjs';
import { orderedReviewRequest } from '../scripts/host-fixture.mjs';

const prefix = 'fixture-route API error (503): ';
const missing = '{"code":"model_not_found","message":"No available channel for model PRIVATE_ROUTE"}';
function gateway(status, message, providerRetryAfterMs, code = status === 429 ? 'RATE_LIMIT' : 'SERVER') {
  const failure = { status, message, code, providerRetryAfterMs };
  return [{ type: 'finish', reason: { kind: 'error', failure } }];
}

function fixture(t, first, options = {}) {
  const h = harness([first, chunks(deny)], options);
  t.after(() => h.dispose());
  const run = signal => collect(h.ctx.llm.stream(orderedReviewRequest({ signal })));
  return { ...h, run };
}

// Keep the attempt deadlines and the retry timer on the same simulated clock.
function clock(t) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return async ms => { now += ms; t.mock.timers.tick(ms); await flush(); };
}

test('Responses gateway labels preserve explicit routing failures without exposing the route', async t => {
  for (const [status, message, code] of [
    [503, prefix + missing, 'SERVER'],
    [503, prefix + '{"error":{"message":"No available channel for model PRIVATE_ROUTE"}}', 'SERVER'],
    [404, 'fixture-route API error (404): {"code":"model_not_found"}', 'PI_AI_ERROR'],
  ]) {
    const h = fixture(t, gateway(status, message, 2000, code));
    const out = await h.run();
    assert.equal(h.calls.length, 1);
    assert.equal(out.length, 1);
    assert.equal(out[0].reason.failure.code, 'REVIEW_UPSTREAM_MODEL_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify([out, h.logs]), /PRIVATE_ROUTE|fixture-route/);
  }
});

for (const [label, message] of [
  ['different HTTP status', prefix.replace('503', '404') + missing],
  ['quoted earlier report', 'Previous error: ' + prefix + missing],
  ['incidental text', prefix + '{"code":"server_error","message":"Previous error: No available channel for model PRIVATE_ROUTE"}'],
  ['partial payload', prefix + missing.slice(0, -1)],
]) test('a ' + label + ' cannot suppress recovery from a temporary outage', async t => {
  const h = fixture(t, gateway(503, message));
  const out = await h.run();
  assert.equal(h.calls.length, 2);
  assert.equal(out[1].text, deny);
  assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE_ROUTE/);
});

for (const status of [429, 503]) test('honor the provider delay on HTTP ' + status, async t => {
  const tick = clock(t);
  const h = fixture(t, gateway(status, 'Try later', 2000), { retryDelayMs: 500 });
  const result = h.run();
  await flush();
  await tick(1999);
  assert.equal(h.calls.length, 1);
  await tick(1);
  assert.equal(h.calls.length, 2);
  assert.equal((await result)[1].text, deny);
});

test('a short hint never shortens the local delay', async t => {
  const tick = clock(t);
  const h = fixture(t, gateway(429, 'Limit', 10), { retryDelayMs: 500 });
  const result = h.run();
  await flush();
  await tick(499);
  assert.equal(h.calls.length, 1);
  await tick(1);
  assert.equal((await result)[1].text, deny);
});

test('a delay that exhausts the deadline preserves the original failure', async t => {
  clock(t);
  const h = fixture(t, gateway(429, 'Limit', 3000), { reviewTimeoutMs: 3000 });
  assert.equal((await h.run())[0].reason.failure.code, 'REVIEW_UPSTREAM_RATE_LIMIT');
  assert.equal(h.calls.length, 1);
});

test('user cancellation interrupts a provider-directed wait', async t => {
  clock(t);
  const h = fixture(t, gateway(503, 'Busy', 2500));
  const parent = new AbortController();
  const result = h.run(parent.signal);
  await flush();
  parent.abort();
  assert.equal((await result)[0].reason.kind, 'aborted');
  assert.equal(h.calls.length, 1);
});

test('only positive safe integer delays from 429 and 503 are eligible', async t => {
  clock(t);
  for (const delay of ['60000', -1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const h = fixture(t, gateway(429, 'Limit', delay));
    assert.equal((await h.run())[1].text, deny);
  }
  const h = fixture(t, gateway(500, 'Internal', 60000));
  assert.equal((await h.run())[1].text, deny);
});

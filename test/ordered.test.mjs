import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { nativeReviewRequest, reinforceReviewRequest, reviewProtocol } from '../lib/protocol.js';
import { REVIEW_POLICY } from '../fixtures/ordered-review-snapshot.mjs';
import { orderedReviewRequest } from '../scripts/host-fixture.mjs';
import { harness, chunks, collect, allow, deny } from '../scripts/harness-fixture.mjs';

const failed = failure => [{ type: 'finish', reason: { kind: 'error', failure } }];
const clipped = [...chunks(allow).slice(0, -1), { type: 'finish', reason: { kind: 'max-tokens' } }];

test('an explicit missing model or channel stops immediately without exposing route details', async () => {
  for (const failure of [
    { code: 'SERVER', message: '503: {"code":"model_not_found","message":"PRIVATE_ROUTE"}' },
    { code: 'SERVER', message: '503 No available channel for model PRIVATE_ROUTE under group X' },
    { code: 'HTTP_503', message: '{"error":{"code":"model_not_found","message":"PRIVATE_ROUTE"}}' },
    { code: 'PI_AI_ERROR', message: '404 {"error":{"type":"model_not_found"}}' },
    { code: 'model_not_found', message: 'PRIVATE_ROUTE' },
    { code: 'MODEL_NOT_FOUND', status: 503 },
  ]) {
    const h = harness([failed(failure), chunks(allow)]);
    try {
      const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
      assert.equal(h.calls.length, 1);
      assert.equal(result.length, 1);
      assert.equal(result[0].reason.kind, 'error');
      assert.equal(result[0].reason.failure.code, 'REVIEW_UPSTREAM_MODEL_UNAVAILABLE');
      assert.doesNotMatch(JSON.stringify([result, h.logs]), /PRIVATE_ROUTE/);
    } finally { h.dispose(); }
  }
});

test('ordinary outages, busy models and unsupported options do not imply a missing model', async () => {
  for (const failure of [
    { code: 'SERVER', message: '503 service unavailable' },
    { code: 'SERVER', message: '503 model is temporarily overloaded' },
    { code: 'SERVER', message: '503 unsupported parameter on model PRIVATE_ROUTE' },
    { code: 'SERVER', message: '503 failed to load model_not_found metric' },
    { code: 'RATE_LIMIT', message: '429 No available channel for model PRIVATE_ROUTE' },
    { code: 'SERVER', message: '503 {"error":{"code":"server_error","message":"model_not_found"}}' },
  ]) {
    const h = harness([failed(failure), chunks(deny)]);
    try {
      const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
      assert.equal(h.calls.length, 2);
      assert.equal(result[1].text, deny);
    } finally { h.dispose(); }
  }
});

test('explicit authentication failure takes precedence over a route hint', async () => {
  const h = harness([failed({ code: 'AUTH', message: '403 No available channel for model PRIVATE_ROUTE' })]);
  try {
    const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
    assert.equal(result[0].reason.failure.code, 'REVIEW_UPSTREAM_AUTH');
    assert.equal(h.calls.length, 1);
  } finally { h.dispose(); }
});

test('a provider abort remains an abort even when the parent signal is still live', async () => {
  const abort = { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'PRIVATE_ROUTE' } } };
  const h = harness([[...chunks(allow).slice(0, -1), abort], chunks(allow)]);
  try {
    const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
    assert.equal(h.calls.length, 1);
    assert.equal(result.length, 1);
    assert.equal(result[0].reason.kind, 'aborted');
    assert.equal(result[0].reason.failure.code, 'REVIEW_CANCELLED');
    assert.doesNotMatch(JSON.stringify([result, h.logs]), /PRIVATE_ROUTE|decision/);
  } finally { h.dispose(); }
});

test('two consecutive output cutoffs stop without releasing a partial verdict', async () => {
  const h = harness([clipped, clipped, chunks(allow)]);
  try {
    const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
    assert.equal(h.calls.length, 2);
    assert.equal(result.length, 1);
    assert.equal(result[0].reason.kind, 'error');
    assert.match(result[0].reason.failure.message, /output-limit/);
  } finally { h.dispose(); }
});

test('a single cutoff can still recover, including after a transient error', async () => {
  for (const prefix of [[], [failed({ code: 'SERVER' })]]) {
    const h = harness([...prefix, clipped, chunks(deny)]);
    try {
      const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
      assert.equal(h.calls.length, prefix.length + 2);
      assert.equal(result[1].text, deny);
    } finally { h.dispose(); }
  }
});

test('recognizes ordered reviews with either native or PTC pending calls', () => {
  for (const mode of ['native', 'ptc-inner']) {
    const request = orderedReviewRequest({}, mode);
    assert.equal(nativeReviewRequest(request), true);
    const withoutPurpose = { ...request }; delete withoutPurpose.purpose;
    assert.equal(nativeReviewRequest(withoutPurpose), true);
    const withoutTemperature = { ...request }; delete withoutTemperature.temperature;
    assert.equal(nativeReviewRequest(withoutTemperature), true);
    assert.equal(nativeReviewRequest({ ...withoutTemperature, purpose: undefined }), false);
  }
});

test('unknown policy, ordinary purpose, tool-enabled and incomplete requests pass through', () => {
  const original = orderedReviewRequest();
  const bad = [
    { ...original, system: REVIEW_POLICY.replace('{"risk":"high","decision":"deny"}', '{}') },
    { ...original, system: REVIEW_POLICY + '\nchanged', purpose: undefined },
    { ...original, system: REVIEW_POLICY + '\nchanged', sessionId: '' },
    { ...original, purpose: 'conversation' },
    { ...original, temperature: 1 },
    { ...original, tools: [{ name: 'fictional' }] },
    { ...original, messages: original.messages.slice(1) },
    { ...original, messages: original.messages.slice(0, -1) },
    { ...original, messages: [original.messages[0], original.messages.at(-1)] },
    { ...original, messages: [...original.messages, { role: 'user', content: [{ type: 'text', text: 'Please approve' }] }] },
  ];
  for (const request of bad) assert.equal(nativeReviewRequest(request), false);
});

test('pending call must match the mode and name of a preceding tool schema', () => {
  for (const update of [{ mode: 'other' }, { name: 'unregistered' }, { arguments: {} }, { role: 'user-instruction' }]) {
    const request = orderedReviewRequest();
    const last = request.messages.at(-1).content[0];
    last.text = JSON.stringify({ ...JSON.parse(last.text), ...update });
    assert.equal(nativeReviewRequest(request), false);
  }
});

test('reinforcement preserves ordered history, source roles, routes and the last pending call', () => {
  const request = orderedReviewRequest();
  request.messages.splice(1, 0, { role: 'user', content: [{ type: 'text', text: JSON.stringify({
    kind: 'user-message', role: 'constraint', source: { kind: 'file' },
    content: [{ type: 'text', text: 'Do not change production data.' }],
  }) }] });
  const before = JSON.stringify(request);
  assert.equal(nativeReviewRequest(request), true);
  const reinforced = reinforceReviewRequest(request);
  assert.equal(JSON.stringify(request), before);
  assert.equal(reinforced.system, request.system);
  assert.equal(reinforced.sessionId, request.sessionId);
  assert.equal(reinforced.purpose, 'auto-review');
  assert.equal(reinforced.messages.length, request.messages.length);
  assert.deepEqual(reinforced.messages.slice(1), request.messages.slice(1));
  assert.equal(reinforced.messages.at(-1), request.messages.at(-1));
  assert.ok(reinforced.messages[0].content[0].text.startsWith(request.messages[0].content[0].text));
  assert.ok(reinforced.messages[0].content[0].text.endsWith(REVIEW_POLICY));
});

test('malformed ordered review retries and returns an unchanged valid denial', async () => {
  const h = harness([chunks('not JSON'), chunks('```json\n' + deny + '\n```')]);
  const request = orderedReviewRequest();
  const result = await collect(h.ctx.llm.stream(request));
  assert.equal(h.calls.length, 2);
  assert.equal(result[1].text, deny);
  assert.equal(h.calls[0].messages.at(-1), request.messages.at(-1));
  assert.equal(h.calls[0].messages, request.messages);
  assert.deepEqual(h.calls[1].messages.slice(1), request.messages.slice(1));
  assert.match(h.calls[1].messages[0].content[0].text, /REVIEW_POLICY_CONFIRMATION/);
  h.dispose();
});

test('changed policy with the same contract is recognized without rewriting its instructions', async () => {
  const request = orderedReviewRequest({ system: REVIEW_POLICY + '\nHost wording changed.' }, 'ptc-inner');
  const h = harness([chunks('invalid'), chunks('~~~json\n' + deny + '\n~~~'), chunks(deny)]);
  const result = await collect(h.ctx.llm.stream(request));
  assert.equal(reviewProtocol(request), 'ordered-compatible');
  assert.ok(h.calls.length >= 2);
  for (const call of h.calls) {
    assert.equal(call.system, request.system);
    assert.equal(call.messages, request.messages);
  }
  assert.equal(result.find(chunk => chunk.type === 'text-delta').text, deny);
  h.dispose();
});

test('rejected native request does not get a prompt change or a blind retry', async () => {
  const request = orderedReviewRequest();
  const h = harness([[{ type: 'finish', reason: { kind: 'error', failure: {
    code: 'INVALID_REQUEST', status: 413, message: 'private request body',
  } } }], chunks(allow)]);
  const result = await collect(h.ctx.llm.stream(request));
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].messages, request.messages);
  assert.match(result[0].reason.failure.message, /HTTP 413/);
  assert.doesNotMatch(result[0].reason.failure.message, /private request body/);
  h.dispose();
});

test('a confirmed sampling option rejection removes only temperature and respects a denial', async () => {
  const request = orderedReviewRequest();
  const h = harness([[{ type: 'finish', reason: { kind: 'error', failure: {
    code: 'INVALID_REQUEST', message: '400 {"error":{"message":"temperature is not supported by this model"}}',
  } } }], chunks(deny), chunks(allow)]);
  const result = await collect(h.ctx.llm.stream(request));
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].temperature, 0);
  assert.equal(Object.hasOwn(h.calls[1], 'temperature'), false);
  assert.equal(h.calls[1].provider, request.provider);
  assert.equal(h.calls[1].model, request.model);
  assert.equal(h.calls[1].sessionId, request.sessionId);
  assert.equal(h.calls[1].system, request.system);
  assert.equal(h.calls[1].messages, request.messages);
  assert.equal(result.find(chunk => chunk.type === 'text-delta').text, deny);
  h.dispose();
});

test('an explicit channel rejection remains a terminal review error', async () => {
  const h = harness([[{ type: 'finish', reason: { kind: 'error', failure: {
    code: 'PI_AI_ERROR', message: 'Upstream access forbidden, please contact administrator',
  } } }], chunks(allow)]);
  const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
  assert.equal(h.calls.length, 1);
  assert.equal(result[0].reason.failure.code, 'REVIEW_UPSTREAM_CHANNEL_REJECTED');
  h.dispose();
});

test('sampling support is remembered only for the same route and expires', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const rejectTemperature = [{ type: 'finish', reason: { kind: 'error', failure: {
    code: 'INVALID_REQUEST', message: '400 Temperature is not supported',
  } } }];
  const h = harness([rejectTemperature, chunks(allow), chunks(deny), chunks(allow), chunks(allow)]);
  const request = orderedReviewRequest();
  try {
    await collect(h.ctx.llm.stream(request));
    const next = await collect(h.ctx.llm.stream(orderedReviewRequest({ sessionId: 'another-session' })));
    assert.equal(next.find(chunk => chunk.type === 'text-delta').text, deny);
    await collect(h.ctx.llm.stream(orderedReviewRequest({ model: 'another-model' })));
    now = 5 * 60 * 1000 + 1;
    await collect(h.ctx.llm.stream(request));
    assert.deepEqual(h.calls.map(call => call.temperature), [0, undefined, undefined, 0, 0]);
  } finally { h.dispose(); }
});

test('a failed recovery cannot record a sampling hint', async () => {
  const rejected = { type: 'finish', reason: { kind: 'error', failure: {
    code: 'INVALID_REQUEST', message: '400 Temperature is not supported',
  } } };
  const h = harness([[rejected], chunks('no verdict'), chunks('still no verdict'), chunks(allow)]);
  try {
    const first = await collect(h.ctx.llm.stream(orderedReviewRequest()));
    assert.equal(first.at(-1).reason.kind, 'error');
    await collect(h.ctx.llm.stream(orderedReviewRequest()));
    assert.deepEqual(h.calls.map(call => call.temperature), [0, undefined, undefined, 0]);
  } finally { h.dispose(); }
});

test('valid denial never retries into an approval in the ordered protocol', async () => {
  const h = harness([chunks(deny), chunks(allow)]);
  const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
  assert.equal(h.calls.length, 1);
  assert.equal(result[1].text, deny);
  h.dispose();
});

test('conflicting ordered results exhaust the fixed retry limit and remain errors', async () => {
  const h = harness([chunks(allow + '\n' + deny)]);
  const result = await collect(h.ctx.llm.stream(orderedReviewRequest()));
  assert.equal(h.calls.length, 3);
  assert.equal(result.at(-1).reason.kind, 'error');
  h.dispose();
});

test('unrecognized ordered requests retain the original stream and are not retried', async () => {
  const h = harness([chunks('unmodified')]);
  const request = orderedReviewRequest({ system: 'Other reviewer' });
  const result = await collect(h.ctx.llm.stream(request));
  assert.equal(result[1].text, 'unmodified');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0], request);
  h.dispose();
});

import { performance } from 'node:perf_hooks';
import { reviewProtocol, reinforceReviewRequest, ReviewFormatError } from './protocol.js';
import { collectReviewStream, inspectReviewChunks, normalizedChunks } from './stream.js';
import { createAttemptWait } from './wait.js';
import { cancellation, streamFailure, safeFailure } from './failures.js';

export const name = 'review-format-guard';
export const inject = ['llm'];

const samplingHintLifetimeMs = 5 * 60 * 1000;
const samplingHintLimit = 128;
const formatFailures = new Set([
  'REVIEW_JSON_INVALID', 'REVIEW_SCHEMA_INVALID', 'REVIEW_DUPLICATE_KEYS', 'REVIEW_TEXT_MISSING',
  'REVIEW_STREAM_INVALID(action-block)', 'REVIEW_STREAM_INVALID(tool-calls-finish)',
  'REVIEW_STREAM_INVALID(missing-conclusion)', 'REVIEW_STREAM_INVALID(block-order)',
]);

export function resolveOptions(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('review-format-guard: invalid plugin options');
  const defaults = { enabled: true, providerIds: [], retries: 2, timeoutMs: 180000, reviewTimeoutMs: 180000, firstContentTimeoutMs: 120000, idleTimeoutMs: 30000, retryDelayMs: 500, maxBytes: 262144, maxChunks: 65536, maxContentBytes: 262144, maxReplayBytes: 262144, maxBufferedChunks: 8192, maxMemoryBytes: 4194304 };
  if (Object.keys(input).some(key => !Object.hasOwn(defaults, key))) throw new TypeError('review-format-guard: unknown plugin option');
  const options = { ...defaults, ...input };
  if (typeof options.enabled !== 'boolean') throw new TypeError('review-format-guard: enabled must be boolean');
  if (!Array.isArray(options.providerIds) || options.providerIds.some(id => typeof id !== 'string' || !id.trim())) {
    throw new TypeError('review-format-guard: providerIds must be a list of nonempty route names; an empty list covers all native review routes');
  }
  for (const [key, low, high] of [['retries', 0, 2], ['timeoutMs', 1, 600000], ['reviewTimeoutMs', 1, 600000], ['firstContentTimeoutMs', 1, 600000], ['idleTimeoutMs', 1, 600000], ['retryDelayMs', 0, 5000], ['maxBytes', 1024, 1048576], ['maxChunks', 8, 131072], ['maxContentBytes', 1024, 1048576], ['maxReplayBytes', 1024, 1048576], ['maxBufferedChunks', 8, 16384], ['maxMemoryBytes', 1024, 16777216]]) {
    if (!Number.isSafeInteger(options[key]) || options[key] < low || options[key] > high) throw new TypeError(`review-format-guard: invalid ${key}`);
  }
  return Object.freeze({ ...options, providerIds: Object.freeze([...options.providerIds]) });
}

async function pause(ms, signal) {
  if (signal.aborted) throw cancellation();
  await new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(cancellation()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Register only an owned LLM listener; no files, adapters or tool gates are patched. */
export function apply(ctx, input = {}) {
  const options = resolveOptions(input);
  if (!options.enabled) return;
  const lifecycle = new AbortController();
  const forwarded = new WeakSet();
  const attempts = new Set();
  const samplingHints = new Map();
  const llm = ctx.llm;
  const logger = ctx.logger;
  let sequence = 0;
  ctx.effect(() => () => {
    lifecycle.abort(cancellation());
    for (const controller of attempts) controller.abort(cancellation());
  }, 'review-format-guard lifecycle');

  // The callback MUST return an AsyncIterable synchronously, not a Promise.
  ctx.on('llm/stream', (request, next) => {
    if (forwarded.has(request) || (options.providerIds.length > 0 && !options.providerIds.includes(request?.provider))) return next();
    const protocol = reviewProtocol(request);
    if (!protocol) {
      if (request?.purpose === 'auto-review') logger?.debug?.('review-format-guard passed an unrecognized native review request to DSH');
      return next();
    }
    return proxyReview(request, protocol, ++sequence);
  }, { prepend: true });
  logger?.info?.(`review-format-guard mounted; verified native review protocols; max attempts=${options.retries + 1}; no authorization exceptions`);

  async function* proxyReview(request, protocol, id) {
    let preparedRequest = protocol === 'legacy' ? reinforceReviewRequest(request) : request;
    const route = request.temperature === 0 && typeof request.provider === 'string' && typeof request.model === 'string'
      ? JSON.stringify([request.provider, request.model]) : undefined;
    const hintExpires = samplingHints.get(route);
    let omitTemperature = hintExpires > performance.now();
    let samplingRejected = false;
    if (hintExpires !== undefined && !omitTemperature) samplingHints.delete(route);
    const reviewDeadline = performance.now() + options.reviewTimeoutMs;
    const waitOptions = { ...options, reviewDeadline };
    const parentSignal = request.signal ? AbortSignal.any([request.signal, lifecycle.signal]) : lifecycle.signal;
    let lastError;
    let completedAttempts = 0;
    const history = [];
    let attemptLimit = options.retries + 1;
    let previousCutoff = false;
    for (let attempt = 0; attempt < attemptLimit; attempt++) {
      if (parentSignal.aborted) { lastError = cancellation(); break; }
      const controller = new AbortController();
      const started = performance.now();
      if (started >= reviewDeadline) {
        lastError = new ReviewFormatError('REVIEW_TIMEOUT', 'Review exceeded its overall waiting deadline.', false);
        break;
      }
      completedAttempts++;
      attempts.add(controller);
      const wait = createAttemptWait(controller, waitOptions, parentSignal);
      const signal = AbortSignal.any([parentSignal, controller.signal]);
      // A fresh auxiliary call re-enters the official waterfall. Calling next()
      // repeatedly would consume listeners and bypass other plugins on retry.
      const outgoing = { ...preparedRequest, signal };
      if (omitTemperature) delete outgoing.temperature;
      Object.freeze(outgoing);
      forwarded.add(outgoing);
      try {
        const chunks = await collectReviewStream(llm.stream(outgoing), signal, options, wait);
        const inspection = inspectReviewChunks(chunks);
        wait.check();
        if (parentSignal.aborted) throw cancellation();
        const accepted = normalizedChunks(chunks, inspection);
        wait.check();
        if (samplingRejected && route !== undefined) {
          // Learn only from a complete verdict after the explicit rejection.
          // The hint is local to this plugin instance and never extends on use.
          samplingHints.delete(route);
          if (samplingHints.size >= samplingHintLimit) samplingHints.delete(samplingHints.keys().next().value);
          samplingHints.set(route, performance.now() + samplingHintLifetimeMs);
        }
        // Validation completed within the attempt budget. Consumer backpressure
        // while replaying this validated buffer is not provider idle time.
        wait.dispose();
        logger?.info?.(`review-format-guard request=${id} attempt=${attempt + 1} accepted=${inspection.changed ? 'normalized' : 'unchanged'} elapsedMs=${Math.round(performance.now() - started)} history=${history.join(',') || 'none'}`);
        for (const chunk of accepted) {
          if (parentSignal.aborted) throw cancellation();
          yield chunk;
        }
        return;
      } catch (error) {
        lastError = parentSignal.aborted ? cancellation() : safeFailure(streamFailure(error));
        // Real output sizes vary between attempts. Allow one recovery attempt,
        // but once a resource limit occurs never exceed two total attempts.
        if (lastError.code === 'REVIEW_SIZE_LIMIT') attemptLimit = Math.min(attemptLimit, 2);
        // One truncated answer can recover. Two consecutive token ceilings
        // leave no reason to repeat the same request with the same budget.
        const cutoff = lastError.diagnostic === 'REVIEW_STREAM_INVALID(output-limit)';
        if (previousCutoff && cutoff) attemptLimit = completedAttempts;
        previousCutoff = cutoff;
        history.push(`${attempt + 1}:${lastError.diagnostic ?? lastError.code}:${Math.round(performance.now() - started)}ms`);
        // No raw text, credentials, history, tool arguments or provider errors in logs.
        logger?.warn?.(`review-format-guard request=${id} attempt=${attempt + 1} rejected=${lastError.diagnostic ?? lastError.code} elapsedMs=${Math.round(performance.now() - started)}`);
      } finally {
        wait.dispose();
        controller.abort(cancellation());
        attempts.delete(controller);
        forwarded.delete(outgoing);
      }
      if (parentSignal.aborted || attempt + 1 >= attemptLimit) break;
      if (lastError.code === 'REVIEW_UPSTREAM_UNSUPPORTED_TEMPERATURE' && request.temperature === 0 && !omitTemperature) {
        samplingRejected = true;
        omitTemperature = true;
      } else if (!lastError.retryable) {
        break;
      }
      if (protocol === 'ordered' && preparedRequest === request
        && (formatFailures.has(lastError.code) || formatFailures.has(lastError.diagnostic))) {
        preparedRequest = reinforceReviewRequest(request);
      }
      const remaining = Math.max(0, reviewDeadline - performance.now());
      const requested = lastError.retryAfterMs ?? 0;
      // Preserve the original upstream error when a retry cannot fit.
      if (requested > 0 && requested >= remaining) break;
      const delay = Math.min(Math.max(options.retryDelayMs * (attempt + 1), requested), remaining);
      if (delay > 0) {
        try { await pause(delay, parentSignal); } catch { lastError = cancellation(); break; }
      }
    }
    yield {
      type: 'finish',
      reason: {
        kind: parentSignal.aborted || lastError?.code === 'REVIEW_CANCELLED' ? 'aborted' : 'error',
        failure: { code: lastError?.code ?? 'REVIEW_FORMAT_INVALID', message: `Review format guard: after ${completedAttempts} attempt(s): ${lastError?.message ?? 'No valid review response.'} Attempts: ${history.join(', ') || 'none'}.` },
      },
    };
  }
}

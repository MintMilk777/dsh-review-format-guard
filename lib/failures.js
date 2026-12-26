import { ReviewFormatError } from './protocol.js';

// Only these fixed classifications may reach logs or user-visible diagnostics.
// Never interpolate a provider's arbitrary code, message, URL or cause text.
const upstream = new Map([
  ['UNSUPPORTED_TEMPERATURE', ['REVIEW_UPSTREAM_UNSUPPORTED_TEMPERATURE', 'Review provider does not accept the explicit temperature setting.', false]],
  ['UNSUPPORTED_REASONING_EFFORT', ['REVIEW_UPSTREAM_UNSUPPORTED_REASONING_EFFORT', 'The current review channel does not support the requested reasoning effort. Adjust the call settings before retrying.', false]],
  ['CONTEXT_WINDOW_EXCEEDED', ['REVIEW_UPSTREAM_CONTEXT_WINDOW_EXCEEDED', 'Review input exceeds the provider context window. Reduce the input before retrying.', false]],
  ['QUOTA', ['REVIEW_UPSTREAM_QUOTA', 'Review provider quota is exhausted.', false]],
  ['ACCOUNT_QUOTA', ['REVIEW_UPSTREAM_ACCOUNT_QUOTA', 'Review provider account quota is exhausted.', false]],
  ['AUTH', ['REVIEW_UPSTREAM_AUTH', 'Review provider authentication failed.', false]],
  ['CHANNEL_REJECTED', ['REVIEW_UPSTREAM_CHANNEL_REJECTED', 'The gateway refused the current model route.', false]],
  ['MODEL_UNAVAILABLE', ['REVIEW_UPSTREAM_MODEL_UNAVAILABLE', 'No route is available for the requested review model. Check the model name and provider group.', false]],
  ['INVALID_CREDENTIAL', ['REVIEW_UPSTREAM_AUTH', 'Review provider authentication failed.', false]],
  ['MISSING_CREDENTIAL', ['REVIEW_UPSTREAM_AUTH', 'Review provider authentication failed.', false]],
  ['INVALID_REQUEST', ['REVIEW_UPSTREAM_INVALID_REQUEST', 'Review provider rejected the request as invalid.', false]],
  ['PAYLOAD_TOO_LARGE', ['REVIEW_UPSTREAM_REQUEST_TOO_LARGE', 'Review request exceeded the gateway size limit.', false]],
  ['RATE_LIMIT', ['REVIEW_UPSTREAM_RATE_LIMIT', 'Review provider temporarily rate-limited the request.', true]],
  ['TIMEOUT', ['REVIEW_UPSTREAM_TIMEOUT', 'Review provider reported a timeout.', true]],
  ['SERVER', ['REVIEW_UPSTREAM_SERVER', 'Review provider reported a temporary server failure.', true]],
  ['TRANSPORT', ['REVIEW_UPSTREAM_TRANSPORT', 'Review provider reported a transport failure.', true]],
  ['NETWORK', ['REVIEW_UPSTREAM_TRANSPORT', 'Review provider reported a network failure.', true]],
  ['NETWORK_ERROR', ['REVIEW_UPSTREAM_TRANSPORT', 'Review provider reported a network failure.', true]],
  ['CONNECTION_ERROR', ['REVIEW_UPSTREAM_TRANSPORT', 'Review provider reported a connection failure.', true]],
  ['EMPTY_RESPONSE', ['REVIEW_UPSTREAM_EMPTY_RESPONSE', 'Review provider returned an empty response.', true]],
]);

// Some adapters give an HTTP status but no recognized DSH code. Only the
// structured status can make an otherwise unknown failure retryable.
const codeByStatus = new Map([
  [400, 'INVALID_REQUEST'], [401, 'AUTH'], [403, 'AUTH'], [413, 'PAYLOAD_TOO_LARGE'],
  [429, 'RATE_LIMIT'], [500, 'SERVER'], [502, 'SERVER'], [503, 'SERVER'], [504, 'SERVER'],
]);

export function cancellation() {
  return new ReviewFormatError('REVIEW_CANCELLED', 'Review was cancelled.', false);
}

// DSH maps gateway 503s to SERVER, including explicit routing failures.
// Inspect only the error envelope, never an arbitrary mention in quoted input.
function missingRoute(code, status, message) {
  if (code === 'MODEL_NOT_FOUND' || code === 'model_not_found') return true;
  if (status != null && ![400, 404, 500, 502, 503].includes(status)) return false;
  if (!['SERVER', 'INVALID_REQUEST', 'PI_AI_ERROR'].includes(code)
      && !(status && (!code || code === 'HTTP_' + status))) return false;
  // DSH's Responses adapter prefixes its JSON payload with the provider ID.
  // Only unwrap the exact prefix when it agrees with the structured status.
  const label = /^[a-zA-Z0-9_.-]{1,128} API error \(([45]\d\d)\):[ \t]*/.exec(message);
  const body = label && Number(label[1]) === status
    ? message.slice(label[0].length).trim()
    : message.replace(/^\s*[45]\d\d\b\s*:?\s*/, '').trim();
  const noChannel = text => typeof text === 'string' && /^No available channel for model\b/i.test(text);
  if (!body.startsWith('{')) return noChannel(body) || /^model_not_found$/i.test(body);
  let envelope;
  try { envelope = JSON.parse(body); } catch { return false; }
  const error = envelope.error && typeof envelope.error === 'object' ? envelope.error : envelope;
  return error.code === 'model_not_found' || error.type === 'model_not_found' || noChannel(error.message);
}

export function upstreamFailure(reason) {
  if (reason?.kind === 'aborted') return cancellation();
  const failure = reason?.failure;
  const message = typeof failure?.message === 'string' ? failure.message.slice(0, 8192) : '';
  const codedStatus = typeof failure?.code === 'string' ? /^HTTP_([45]\d\d)$/.exec(failure.code)?.[1] : undefined;
  const structuredStatus = failure?.status ?? (codedStatus ? Number(codedStatus) : undefined);
  const leadingStatus = /^[45]\d\d\b/.exec(message)?.[0];
  const status = structuredStatus ?? (leadingStatus ? Number(leadingStatus) : undefined);
  // Some DSH adapters retain only a status-prefixed error message. Match only
  // explicit rejections of this named option, never a generic invalid request.
  const rejectsTemperature = failure?.code === 'INVALID_REQUEST' && status === 400
    && (/\btemperature\b[^.\n]{0,80}\b(?:not supported|unsupported|not allowed|cannot be set|only the default)\b/i.test(message)
      || /\b(?:does not support|does not accept|unsupported(?: value for)?)\b[^.\n]{0,70}\btemperature\b/i.test(message));
  const rejectsChannel = ['PI_AI_ERROR', 'INVALID_REQUEST', 'AUTH'].includes(failure?.code)
    && /\bupstream access forbidden\b|\billegal API invocation from an unapproved channel\b/i.test(message);
  const code = rejectsTemperature ? 'UNSUPPORTED_TEMPERATURE'
    : rejectsChannel ? 'CHANNEL_REJECTED'
    : missingRoute(failure?.code, status, message) ? 'MODEL_UNAVAILABLE'
    : status === 413 && failure?.code === 'INVALID_REQUEST' ? 'PAYLOAD_TOO_LARGE' : failure?.code;
  const known = upstream.get(code) ?? upstream.get(codeByStatus.get(structuredStatus));
  const error = known ? new ReviewFormatError(...known)
    : new ReviewFormatError('REVIEW_UPSTREAM_FAILURE', 'Review provider failed with an unclassified error.', false);
  if (Number.isInteger(status) && status >= 400 && status <= 599) error.upstreamStatus = status;
  if (error.retryable && (status === 429 || status === 503)
      && Number.isSafeInteger(failure?.providerRetryAfterMs) && failure.providerRetryAfterMs > 0) {
    error.retryAfterMs = failure.providerRetryAfterMs;
  }
  return error;
}

// Node socket/DNS errors and Undici connection/read errors only. In particular,
// a generic TypeError("fetch failed") or message containing "network" is not evidence.
const connectionCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT',
  'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);
const cancelCodes = new Set(['ABORT_ERR', 'ERR_CANCELED', 'ERR_CANCELLED', 'UND_ERR_ABORTED']);
const internalCodes = new Set([
  'REVIEW_TIMEOUT', 'REVIEW_CANCELLED', 'REVIEW_STREAM_INVALID', 'REVIEW_SIZE_LIMIT',
  'REVIEW_JSON_INVALID', 'REVIEW_SCHEMA_INVALID', 'REVIEW_DUPLICATE_KEYS', 'REVIEW_TEXT_MISSING',
  'REVIEW_UPSTREAM_FAILURE', 'REVIEW_CONNECTION_FAILURE', 'REVIEW_STREAM_FAILURE',
  ...[...upstream.values()].map(([code]) => code),
]);

// Only exact local validator descriptions may leave the plugin. This map is
// deliberately not parsed from provider-controlled codes or message fragments.
const streamReasons = new Map([
  ['Invalid review block index.', 'block-index'],
  ['Review response contains a non-text action block.', 'action-block'],
  ['Review block type changed.', 'block-type-change'],
  ['Invalid review stream item.', 'invalid-item'],
  ['Review emitted data after its terminal finish.', 'after-finish'],
  ['Review has an invalid terminal outcome.', 'invalid-finish'],
  ['Review did not end with a normal stop.', 'non-stop-finish'],
  ['Review ended at its output token limit.', 'output-limit'],
  ['Review ended by requesting tool calls.', 'tool-calls-finish'],
  ['Review block was started more than once or out of order.', 'block-start-order'],
  ['Review has invalid or late text deltas.', 'invalid-delta'],
  ['Review block ended more than once or has invalid text.', 'invalid-block-end'],
  ['Review deltas disagree with the completed block.', 'snapshot-conflict'],
  ['Review response contains an unsupported stream item.', 'unsupported-item'],
  ['Review stream ended without a terminal outcome.', 'missing-finish'],
  ['Review contains no meaningful text or reasoning.', 'empty-content'],
  ['Review has no final text conclusion.', 'missing-conclusion'],
  ['Review contains multiple text conclusions or text before reasoning.', 'block-order'],
  ['Review provider did not return an async stream.', 'missing-async-stream'],
  ['Review returned an invalid stream item.', 'unserializable-item'],
]);

export function streamFailure(error) {
  if (error instanceof ReviewFormatError && internalCodes.has(error.code)) return error;
  const seen = new Set();
  let connection = false;
  let current = error;
  // Bounded and cycle-safe; cancellation anywhere in the inspected cause chain
  // wins over a network code on an enclosing error.
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    let code, name, cause;
    try { ({ code, name, cause } = current); } catch { connection = false; break; }
    if (name === 'AbortError' || cancelCodes.has(code)) return cancellation();
    if (connectionCodes.has(code)) connection = true;
    current = cause;
    // Do not retry an incompletely inspected chain: a deeper cause may cancel.
    if (depth === 7 && current) connection = false;
  }
  return connection
    ? new ReviewFormatError('REVIEW_CONNECTION_FAILURE', 'Review connection failed before validation.', true)
    : new ReviewFormatError('REVIEW_STREAM_FAILURE', 'Review stream failed before validation.', false);
}

// Final diagnostics use fixed descriptions even if an adapter throws an instance
// of our exported error class with a known code but an arbitrary message.
export function safeFailure(error) {
  const known = [...upstream.values()].find(([code]) => code === error.code);
  const fixed = {
    REVIEW_TIMEOUT: 'Review attempt exceeded a waiting deadline.',
    REVIEW_CANCELLED: 'Review was cancelled.',
    REVIEW_STREAM_INVALID: 'Review stream structure or completion was invalid.',
    REVIEW_SIZE_LIMIT: 'Review exceeded a resource budget.',
    REVIEW_JSON_INVALID: 'Review did not contain valid JSON.',
    REVIEW_SCHEMA_INVALID: 'Review did not match the required decision schema.',
    REVIEW_DUPLICATE_KEYS: 'Review contained duplicate JSON keys.',
    REVIEW_TEXT_MISSING: 'Review conclusion was missing.',
    REVIEW_UPSTREAM_FAILURE: 'Review provider failed with an unclassified error.',
    REVIEW_CONNECTION_FAILURE: 'Review connection failed before validation.',
    REVIEW_STREAM_FAILURE: 'Review stream failed before validation.',
  };
  const shape = /shape=(empty|tool-markup|code-fence|json-fragment-or-multiple-objects|json-array|prose-or-other-text)(?=[,)])/.exec(error.message)?.[1];
  const detail = error.code === 'REVIEW_JSON_INVALID' && shape ? ` (shape=${shape})` : '';
  const budget = /^Review exceeded its (stream item|single item byte|content byte|replay state byte|retained byte|buffered item|retained memory) budget\.$/.exec(error.message)?.[1];
  const timeouts = new Map([
    ['Review attempt exceeded its total deadline.', 'total'],
    ['Review exceeded its overall waiting deadline.', 'review-total'],
    ['Review timed out waiting for first meaningful text or reasoning content.', 'first-content'],
    ['Review timed out without new meaningful text or reasoning content.', 'idle'],
  ]);
  const streamReason = error.code === 'REVIEW_STREAM_INVALID' ? streamReasons.get(error.message) : undefined;
  const precise = streamReason ? error.message
    : error.code === 'REVIEW_SIZE_LIMIT' && budget ? `Review exceeded its ${budget} budget.`
    : error.code === 'REVIEW_TIMEOUT' && timeouts.has(error.message) ? error.message : undefined;
  const status = error.code.startsWith('REVIEW_UPSTREAM_') && Number.isInteger(error.upstreamStatus)
    && error.upstreamStatus >= 400 && error.upstreamStatus <= 599 ? error.upstreamStatus : undefined;
  const statusDetail = status ? ` (HTTP ${status})` : '';
  const result = new ReviewFormatError(error.code, (precise ?? known?.[1] ?? fixed[error.code] ?? 'Review failed validation.') + detail + statusDetail,
    error.retryable);
  const stage = error.code === 'REVIEW_TIMEOUT' && timeouts.has(error.message)
    ? timeouts.get(error.message)
    : error.code === 'REVIEW_SIZE_LIMIT' ? budget?.replaceAll(' ', '-')
    : error.code === 'REVIEW_JSON_INVALID' ? shape : streamReason;
  const qualifier = stage ?? (status ? `http-${status}` : undefined);
  result.diagnostic = qualifier ? `${result.code}(${qualifier})` : result.code;
  if ((status === 429 || status === 503) && result.retryable
      && Number.isSafeInteger(error.retryAfterMs) && error.retryAfterMs > 0) {
    result.retryAfterMs = error.retryAfterMs;
  }
  return result;
}

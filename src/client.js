const crypto = require("node:crypto");

const REQUEST_TIMEOUT_MS = 5_000;
const MOUNT_REQUEST_TIMEOUT_MS = 35_000;
const DEFAULT_RETRY_POLICY = { retries: 2, delayMs: 150, maxDelayMs: 5_000 };
const MAX_RESPONSE_BYTES = 16 * 1024;
const ASSIGNMENT_RETRY_BUDGET_MS = MOUNT_REQUEST_TIMEOUT_MS + 15_000;
const MOUNT_RECOVERY_RETRY_BUDGET_MS = 120_000;
const ASSIGNMENT_MIN_DELAY_MS = 250;
const ASSIGNMENT_MAX_DELAY_MS = 5_000;

class StickyDiskError extends Error {}
class StickyDiskDegradedError extends StickyDiskError {}
class StickyDiskAmbiguousMountError extends StickyDiskError {}
class StickyDiskSafeFallbackError extends StickyDiskError {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const EXPLICIT_FALLBACK_CODES = new Set(["allocation_disabled", "key_disabled"]);
const SIZE_ERRORS = new Map([
  ["invalid_size", "The service rejected the disk size. Use a positive whole number such as 512MiB or 32GiB."],
  ["host_limit", "This runner cannot fit the writable disk. Request a smaller size or retry on another runner."],
  ["namespace_capacity", "The workspace lacks sticky disk capacity. Request a smaller size or free up space."],
  [
    "storage_limit",
    "The workspace storage limit leaves too little room for this disk. Free up space or request a smaller size.",
  ],
  ["storage_limit_missing", "The workspace has no storage limit configured. Contact support to enable publishing."],
]);
const MOUNT_SOURCES = new Set(["hit", "miss", "readonly", "fallback"]);

// Reads LUXOR_STICKYDISK_<name> when non-empty, else TENKI_STICKYDISK_<name>.
function stickyDiskSetting(name, environment = process.env) {
  return environment[`LUXOR_STICKYDISK_${name}`] || environment[`TENKI_STICKYDISK_${name}`];
}

function stickyDiskTokens(environment = process.env) {
  return [...new Set([environment.LUXOR_STICKYDISK_TOKEN, environment.TENKI_STICKYDISK_TOKEN].filter(Boolean))];
}

function configuration(environment = process.env) {
  const url = stickyDiskSetting("URL", environment);
  const token = stickyDiskSetting("TOKEN", environment);
  if (!url || !token) throw new StickyDiskError("Sticky disk capability is unavailable on this runner");

  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    throw new StickyDiskError("Sticky disk endpoint is invalid");
  }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new StickyDiskError("Sticky disk endpoint must be a plain HTTPS URL");
  }
  return { endpoint: endpoint.toString().replace(/\/$/, ""), token };
}

function retryable(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function retryDelay(policy, attempt, random = Math.random) {
  return Math.min(policy.maxDelayMs, policy.delayMs * 2 ** Math.min(attempt, 30)) + Math.floor(random() * 100);
}

function assignmentDelay(response, remainingBudget, random = Math.random, now = Date.now) {
  const retryAfter = response.headers.get("retry-after") || "";
  const seconds = Number(retryAfter);
  const retryAfterDate = Date.parse(retryAfter);
  const requestedDelay = Number.isFinite(seconds)
    ? seconds * 1_000
    : Number.isFinite(retryAfterDate)
      ? Math.max(0, retryAfterDate - now())
      : ASSIGNMENT_MIN_DELAY_MS;
  const boundedDelay = Math.min(ASSIGNMENT_MAX_DELAY_MS, Math.max(ASSIGNMENT_MIN_DELAY_MS, requestedDelay));
  const delayedWithJitter = Math.min(ASSIGNMENT_MAX_DELAY_MS, boundedDelay + Math.floor(random() * 100));
  return delayedWithJitter <= remainingBudget ? delayedWithJitter : null;
}

function validResponse(route, payload) {
  if (!payload || typeof payload !== "object") return false;
  if (route !== "/v1/stickydisk/mount") return true;
  if (typeof payload.mounted !== "boolean" || !MOUNT_SOURCES.has(payload.source)) return false;
  if (payload.source === "fallback") return payload.mounted === false;
  return payload.mounted && typeof payload.allocation_id === "string" && payload.allocation_id.length > 0;
}

async function request(route, body, options = {}) {
  const context = requestContext(route, body, options);
  let ambiguousMount = false;
  for (let attempt = 0; attempt <= context.retry.retries; attempt += 1) {
    const lastAttempt = attempt === context.retry.retries;
    let outcome;
    try {
      outcome = await responseOutcome(context, lastAttempt, ambiguousMount);
    } catch (error) {
      outcome = exceptionOutcome(error, context.route, lastAttempt, ambiguousMount);
    }
    if (!ambiguousMount && outcome.ambiguousMount) {
      context.mountRecoveryDeadline = context.now() + MOUNT_RECOVERY_RETRY_BUDGET_MS;
    }
    ambiguousMount ||= outcome.ambiguousMount;
    if (outcome.type === "success") return outcome.payload;
    if (outcome.type === "terminal") throw outcome.error;
    if (outcome.type === "assignment") {
      const assignmentRetryDelay = assignmentDelay(
        outcome.response,
        (ambiguousMount ? context.mountRecoveryDeadline : context.assignmentDeadline) - context.now(),
        context.random,
        context.now,
      );
      if (assignmentRetryDelay === null) throw assignmentError(ambiguousMount);
      await context.sleep(assignmentRetryDelay);
      attempt -= 1;
    } else {
      await context.sleep(retryDelay(context.retry, attempt, context.random));
    }
  }
  throw new StickyDiskError("Sticky disk request failed");
}

function requestContext(route, body, options) {
  const environment = options.environment || process.env;
  const { endpoint, token } = configuration(environment);
  const encodedBody = JSON.stringify(body);
  const now = options.now || Date.now;
  return {
    assignmentDeadline: now() + ASSIGNMENT_RETRY_BUDGET_MS,
    encodedBody,
    endpoint,
    fetchImpl: options.fetchImpl || fetch,
    idempotencyKey: crypto
      .createHash("sha256")
      .update(token + "\u0000" + route + "\u0000" + encodedBody)
      .digest("hex"),
    now,
    random: options.random || Math.random,
    retry: {
      ...DEFAULT_RETRY_POLICY,
      attemptTimeoutMs: route === "/v1/stickydisk/mount" ? MOUNT_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      ...definedFields(options.retry),
    },
    route,
    sleep: options.sleep || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))),
    token,
  };
}

async function responseOutcome(context, lastAttempt, ambiguousMount) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), context.retry.attemptTimeoutMs);
  try {
    const response = await sendRequest(context, controller.signal);
    const payload = await responseBody(response);
    if (response.ok) return successfulResponseOutcome(context.route, payload, lastAttempt);
    return failedResponseOutcome(context.route, response, payload, lastAttempt, ambiguousMount);
  } finally {
    clearTimeout(timeout);
  }
}

async function sendRequest(context, signal) {
  return context.fetchImpl(context.endpoint + context.route, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + context.token,
      "Content-Type": "application/json",
      Accept: "application/json",
      "Idempotency-Key": context.idempotencyKey,
    },
    body: context.encodedBody,
    redirect: "error",
    signal,
  });
}

function successfulResponseOutcome(route, payload, lastAttempt) {
  if (validResponse(route, payload)) return { type: "success", payload, ambiguousMount: false };
  if (route === "/v1/stickydisk/mount")
    return retryOrTerminal(
      lastAttempt,
      true,
      new StickyDiskAmbiguousMountError("Sticky disk mount outcome is unknown"),
    );
  return retryOrTerminal(lastAttempt, false, new StickyDiskError("Sticky disk response is invalid"));
}

function failedResponseOutcome(route, response, payload, lastAttempt, ambiguousMount) {
  const classified = classifiedResponseError(payload, ambiguousMount);
  if (classified) return { type: "terminal", error: classified, ambiguousMount };
  const mountPending = response.status === 425 && payload?.error === "sticky disk mount is pending";
  const uncertain =
    ambiguousMount ||
    (route === "/v1/stickydisk/mount" &&
      (mountPending || response.status === 408 || response.status === 409 || response.status >= 500));
  if (response.status === 425) return { type: "assignment", response, ambiguousMount: uncertain };
  const error = responseError(response.status, uncertain);
  return retryable(response.status)
    ? retryOrTerminal(lastAttempt, uncertain, error)
    : { type: "terminal", error, ambiguousMount: uncertain };
}

function classifiedResponseError(payload, ambiguousMount) {
  if (payload?.code === "storage_degraded") return new StickyDiskDegradedError("Sticky disk storage is degraded");
  const sizeError = SIZE_ERRORS.get(payload?.code);
  if (!sizeError && !EXPLICIT_FALLBACK_CODES.has(payload?.code)) return null;
  return ambiguousMount
    ? new StickyDiskAmbiguousMountError("Sticky disk mount outcome is unknown")
    : new StickyDiskSafeFallbackError(sizeError || "Sticky disk allocation is unavailable", payload.code);
}

function exceptionOutcome(error, route, lastAttempt, ambiguousMount) {
  if (
    error instanceof StickyDiskDegradedError ||
    error instanceof StickyDiskAmbiguousMountError ||
    error instanceof StickyDiskSafeFallbackError
  ) {
    return { type: "terminal", error, ambiguousMount };
  }
  const uncertain = ambiguousMount || route === "/v1/stickydisk/mount";
  const terminalError = uncertain
    ? new StickyDiskAmbiguousMountError("Sticky disk mount outcome is unknown")
    : error instanceof StickyDiskError
      ? error
      : new StickyDiskError("Sticky disk request failed");
  return retryOrTerminal(lastAttempt, uncertain, terminalError);
}

function retryOrTerminal(lastAttempt, ambiguousMount, error) {
  return lastAttempt ? { type: "terminal", error, ambiguousMount } : { type: "retry", ambiguousMount };
}

function definedFields(value = {}) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined && field !== null));
}

function responseError(status, ambiguousMount) {
  return ambiguousMount
    ? new StickyDiskAmbiguousMountError("Sticky disk mount outcome is unknown")
    : new StickyDiskError("Sticky disk service returned " + status);
}

function assignmentError(ambiguousMount) {
  return ambiguousMount
    ? new StickyDiskAmbiguousMountError("Sticky disk mount outcome is unknown")
    : new StickyDiskSafeFallbackError("Sticky disk assignment did not become ready");
}

async function responseBody(response) {
  const declaredLength = Number(response.headers.get("content-length") || "0");
  if (declaredLength > MAX_RESPONSE_BYTES) throw new StickyDiskError("Sticky disk response is too large");
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new StickyDiskError("Sticky disk response is too large");
    }
    chunks.push(value);
  }
  try {
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

async function mount(requestBody, options) {
  return request("/v1/stickydisk/mount", requestBody, options);
}

async function finalize(requestBody, options) {
  return request("/v1/stickydisk/finalize", requestBody, options);
}

module.exports = {
  ASSIGNMENT_MAX_DELAY_MS,
  ASSIGNMENT_MIN_DELAY_MS,
  ASSIGNMENT_RETRY_BUDGET_MS,
  MOUNT_RECOVERY_RETRY_BUDGET_MS,
  DEFAULT_RETRY_POLICY,
  EXPLICIT_FALLBACK_CODES,
  SIZE_ERRORS,
  StickyDiskAmbiguousMountError,
  StickyDiskDegradedError,
  StickyDiskError,
  StickyDiskSafeFallbackError,
  assignmentDelay,
  configuration,
  finalize,
  mount,
  request,
  responseBody,
  stickyDiskSetting,
  stickyDiskTokens,
  validResponse,
};

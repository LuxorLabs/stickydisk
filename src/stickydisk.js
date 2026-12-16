const {
  commitInput,
  booleanInput,
  durationInput,
  integerInput,
  maskSecret,
  requiredInput,
  resolveTarget,
  saveState,
  setOutput,
  summary,
  warning,
} = require("./action");
const {
  StickyDiskAmbiguousMountError,
  StickyDiskDegradedError,
  StickyDiskError,
  finalize,
  mount,
  stickyDiskTokens,
} = require("./client");

const SOURCES = new Set(["hit", "miss", "readonly", "fallback"]);

function retryInputs(environment) {
  return {
    retries: integerInput("retries", environment),
    delayMs: durationInput("retry-delay", environment),
    maxDelayMs: durationInput("retry-max-delay", environment),
    attemptTimeoutMs: durationInput("attempt-timeout", environment, { min: 1 }),
  };
}

function responseFields(response) {
  const source = SOURCES.has(response.source) ? response.source : "fallback";
  const mounted = response.mounted === true && source !== "fallback";
  return {
    mounted,
    mountState: mounted ? "mounted" : "unmounted",
    source,
    generation:
      typeof response.generation === "string" || Number.isSafeInteger(response.generation)
        ? String(response.generation)
        : "",
    allocationId: typeof response.allocation_id === "string" ? response.allocation_id : "",
    fallbackReason: typeof response.fallback_reason === "string" ? response.fallback_reason : "",
    previousOutcome: typeof response.previous_outcome === "string" ? response.previous_outcome : "",
    publication: typeof response.publication === "string" ? response.publication : "pending",
    publicationRefusal: typeof response.publication_refusal === "string" ? response.publication_refusal : "",
  };
}

function publishFields(fields, environment = process.env) {
  setOutput("mounted", fields.mounted, environment);
  setOutput("mount-state", fields.mountState, environment);
  setOutput("source", fields.source, environment);
  setOutput("generation", fields.generation, environment);
}

function mountSummary(fields, environment = process.env) {
  const lines = ["### Sticky disk", `- Mount mode: ${fields.source}`, `- Generation: ${fields.generation || "none"}`];
  if (fields.fallbackReason) lines.push(`- Fallback reason: ${fields.fallbackReason}`);
  if (fields.previousOutcome) lines.push(`- Previous candidate: ${fields.previousOutcome}`);
  const refusal = fields.publicationRefusal ? ` (${fields.publicationRefusal})` : "";
  lines.push(`- Publication: ${fields.publication}${refusal}`);
  summary(lines, environment);
}

async function runMount(options = {}) {
  const environment = options.environment || process.env;
  for (const token of stickyDiskTokens(environment)) maskSecret(token, options.write);
  const client = options.mount || mount;
  const failOnError = booleanInput("fail-on-error", environment);
  const commit = commitInput(environment);
  const retry = retryInputs(environment);
  const request = {
    key: requiredInput("key", environment),
    path: resolveTarget(requiredInput("path", environment), environment),
    commit,
    fail_on_error: failOnError,
  };
  // Sent only when set, because older cache services reject unknown fields.
  if (options.writableCopy) request.writable_copy = true;
  let fields;
  try {
    fields = responseFields(await client(request, { ...options, retry }));
  } catch (error) {
    // Mount errors run the job uncached unless fail-on-error is set, so a cache problem never fails the job.
    const unconfirmed = error instanceof StickyDiskDegradedError || error instanceof StickyDiskAmbiguousMountError;
    const mountState = unconfirmed ? "unknown" : "unmounted";
    if (failOnError) {
      setOutput("mount-state", mountState, environment);
      if (unconfirmed) {
        summary(
          ["### Sticky disk", "- Mount mode: degraded", "- Storage state: unknown", "- Publication: not requested"],
          environment,
        );
      }
      throw error;
    }
    fields = {
      mounted: false,
      mountState,
      source: "fallback",
      generation: "",
      allocationId: "",
      fallbackReason:
        error instanceof StickyDiskDegradedError
          ? "storage degraded"
          : error instanceof StickyDiskAmbiguousMountError
            ? "mount outcome unknown"
            : "storage unavailable",
      previousOutcome: "",
      publication: "not requested",
    };
  }
  if (failOnError && fields.source === "fallback") {
    setOutput("mount-state", fields.mountState, environment);
    throw new StickyDiskError("Sticky disk storage is unavailable");
  }
  publishFields(fields, environment);
  if (fields.mounted && fields.allocationId) {
    saveState("allocation_id", fields.allocationId, environment);
    saveState("commit_intent", commit === "auto" && fields.publication === "pending", environment);
  }
  if (fields.publicationRefusal) {
    warning(
      `Sticky disk ${request.key} will not publish this job's changes (${fields.publicationRefusal})`,
      options.write,
    );
  }
  mountSummary(fields, environment);
  return fields;
}

async function runFinalize(options = {}) {
  const environment = options.environment || process.env;
  for (const token of stickyDiskTokens(environment)) maskSecret(token, options.write);
  const allocationId = environment.STATE_allocation_id;
  if (!allocationId) return null;
  const commitIntent = options.commitIntent ?? environment.STATE_commit_intent === "true";
  const failOnError = booleanInput("fail-on-error", environment);
  const retry = retryInputs(environment);
  try {
    const response = await (options.finalize || finalize)(
      { allocation_id: allocationId, commit_intent: commitIntent },
      { ...options, retry },
    );
    const publication = typeof response.publication === "string" ? response.publication : "pending";
    summary(["### Sticky disk finalization", `- Publication: ${publication}`], environment);
    return response;
  } catch (error) {
    summary(
      ["### Sticky disk finalization", "- Publication: pending", "- Finalization request was not accepted"],
      environment,
    );
    if (failOnError) throw error;
    return null;
  }
}

module.exports = {
  StickyDiskAmbiguousMountError,
  StickyDiskDegradedError,
  StickyDiskError,
  mountSummary,
  publishFields,
  responseFields,
  runFinalize,
  runMount,
};

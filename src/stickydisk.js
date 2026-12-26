const fs = require("node:fs");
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
  sizeInput,
  summary,
  warning,
} = require("./action");
const {
  SIZE_ERRORS,
  StickyDiskAmbiguousMountError,
  StickyDiskDegradedError,
  StickyDiskError,
  StickyDiskSafeFallbackError,
  finalize,
  mount,
  stickyDiskTokens,
} = require("./client");

const SOURCES = new Set(["hit", "miss", "readonly", "fallback"]);
const WRITE_MODES = new Map([
  ["publisher", ["Publisher", "Sticky disk, eligible for publication after a successful job"]],
  ["overlay", ["Private overlay", "Runner-local disk, discarded after this job"]],
  ["writable_copy", ["Private writable copy", "Temporary sticky disk, discarded after this job"]],
  ["local", ["Local", "Runner-local disk, discarded after this job"]],
]);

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
    writeMode: mounted ? response.write_mode : "local",
    branchProtected: response.branch_protected === true,
    provisionedSizeBytes: response.provisioned_size_bytes,
    workspaceCapacityBytes: response.workspace_capacity_bytes,
    hostMaxDiskBytes: response.host_max_disk_bytes,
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

function formatBytes(bytes) {
  if (bytes % 2 ** 30 === 0 && bytes > 0) return `${bytes / 2 ** 30} GiB`;
  return `${Math.floor(bytes / 2 ** 20)} MiB`;
}

// A disk of many small files runs out of inodes while space is still free.
const FILES_NEARLY_USED_UP = 0.9;
const STICKY_DISK_WRITES = new Set(["publisher", "writable_copy"]);

function addFiles(lines, stats, saved) {
  const limit = Number(stats.files);
  const used = limit - Number(stats.ffree);
  if (!Number.isSafeInteger(limit) || limit <= 0 || !(used >= 0)) return;
  const share = used / limit;
  lines.push(`- Files: ${used} of ${limit} (${Math.floor(share * 100)}%)`);
  if (share >= FILES_NEARLY_USED_UP) {
    const advice = saved ? " Remove files before the job's work: a failed job's changes are not saved." : "";
    lines.push(
      `- The disk is close to its limit on the number of files. Once it is reached, writes fail with "no space left on device" even with space free.${advice}`,
    );
  }
}

function addCapacity(lines, label, bytes) {
  if (Number.isSafeInteger(bytes) && bytes > 0) lines.push(`- ${label}: ${formatBytes(bytes)}`);
}

function writeSummary(lines, fields, request, statfs) {
  const mode = WRITE_MODES.get(fields.writeMode);
  if (fields.mountState === "unknown") {
    lines.push("- Storage state: unknown", "- Writes: Use a separate directory because the mount may still complete.");
  } else if (mode) {
    lines.push(`- Mount mode: ${mode[0]}`, `- Writes: ${mode[1]}`);
  } else {
    lines.push(`- Mount mode: ${fields.source}`);
  }
  if (!fields.mounted) return;
  const label = fields.writeMode === "overlay" ? "Read-only base capacity" : "Provisioned capacity";
  addCapacity(lines, label, fields.provisionedSizeBytes);
  try {
    const stats = statfs(request.path);
    const available = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isSafeInteger(available) && available >= 0) {
      lines.push(`- Space available for writes: ${formatBytes(available)}`);
    }
    // Other modes write to the runner's own disk, whose file count says nothing about the sticky disk.
    if (STICKY_DISK_WRITES.has(fields.writeMode)) addFiles(lines, stats, fields.writeMode === "publisher");
  } catch {
    // A failed filesystem probe must leave the confirmed mount usable.
  }
}

function mountSummary(fields, environment = process.env, request = {}, statfs = fs.statfsSync) {
  const lines = ["### Sticky disk"];
  if (request.key) {
    const key = request.key.replace(/[\r\n]/g, " ");
    // Keep user-supplied Markdown inside the code span even when a key contains backticks.
    const fence = "`".repeat(1 + (key.match(/`/g) || []).length);
    lines.push(`- Key: ${fence} ${key} ${fence}`);
  }
  lines.push(`- Cache source: ${fields.source}`);
  if (request.size_bytes) lines.push(`- Requested capacity: ${formatBytes(request.size_bytes)}`);
  writeSummary(lines, fields, request, statfs);
  lines.push(`- Generation: ${fields.generation || "none"}`);
  if (fields.fallbackReason) lines.push(`- Fallback reason: ${fields.fallbackReason}`);
  if (fields.previousOutcome) lines.push(`- Previous candidate: ${fields.previousOutcome}`);
  const refusal = fields.publicationRefusal ? ` (${fields.publicationRefusal})` : "";
  const publication = fields.branchProtected ? "Disabled by Branch Protection" : fields.publication;
  lines.push(`- Publication: ${publication}${refusal}`);
  const reason = fields.publicationRefusal || fields.fallbackReason;
  if (reason === "namespace_capacity") {
    addCapacity(lines, "Workspace sticky disk capacity", fields.workspaceCapacityBytes);
  }
  if (reason === "host_limit") addCapacity(lines, "Runner disk limit", fields.hostMaxDiskBytes);
  if (
    reason === "namespace_capacity" &&
    fields.workspaceCapacityBytes > 0 &&
    request.size_bytes > fields.workspaceCapacityBytes
  ) {
    lines.push(
      "- The requested disk exceeds the entire workspace budget. Request a smaller size or contact support to raise the limit.",
    );
  } else if (SIZE_ERRORS.has(reason)) {
    lines.push(`- ${SIZE_ERRORS.get(reason)}`);
  }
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
  const size = sizeInput(environment);
  if (size !== undefined) request.size_bytes = size;
  let fields;
  let mountError;
  try {
    fields = responseFields(await client(request, { ...options, retry }));
  } catch (error) {
    const unconfirmed = error instanceof StickyDiskDegradedError || error instanceof StickyDiskAmbiguousMountError;
    const mountState = unconfirmed ? "unknown" : "unmounted";
    mountError = error;
    const sizeCode = error instanceof StickyDiskSafeFallbackError && SIZE_ERRORS.has(error.code) ? error.code : "";
    fields = {
      mounted: false,
      mountState,
      source: "fallback",
      writeMode: unconfirmed ? undefined : "local",
      generation: "",
      allocationId: "",
      fallbackReason:
        error instanceof StickyDiskDegradedError
          ? "storage degraded"
          : error instanceof StickyDiskAmbiguousMountError
            ? "mount outcome unknown"
            : sizeCode || "storage unavailable",
      previousOutcome: "",
      publication: "not requested",
    };
  }
  if (fields.source === "fallback" && (failOnError || fields.fallbackReason === "invalid_size")) {
    setOutput("mount-state", fields.mountState, environment);
    mountSummary(fields, environment, request, options.statfs);
    if (mountError) throw mountError;
    throw new StickyDiskError(SIZE_ERRORS.get(fields.fallbackReason) || "Sticky disk storage is unavailable");
  }
  publishFields(fields, environment);
  if (fields.mounted && fields.allocationId) {
    saveState("allocation_id", fields.allocationId, environment);
    saveState("commit_intent", commit === "auto" && fields.publication === "pending", environment);
  }
  if (fields.publicationRefusal) {
    const sizing = size ? " The requested capacity is not guaranteed." : "";
    warning(
      `Sticky disk ${request.key} will not publish this job's changes (${fields.publicationRefusal})${sizing}`,
      options.write,
    );
  }
  mountSummary(fields, environment, request, options.statfs);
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

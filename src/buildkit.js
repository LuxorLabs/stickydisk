const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  input,
  requiredInput,
  resolveTarget,
  saveState,
  setEnvironment,
  setOutput,
  stateDirectory,
  summary,
  warning,
} = require("./action");
const { runFinalize, runMount } = require("./stickydisk");

const DEFAULT_GC_KEEP_DURATION = "192h";
const DEFAULT_GC_KEEP_RATIO = 0.9;
const PRUNE_INODES = { above: 0.7, downTo: 0.5 };
const PRUNE_SPACE = { above: 0.8, downTo: 0.7 };
const PRUNE_MAX_ROUNDS = 5;
const PRUNE_TIMEOUT_MS = 120_000;
// Covers the 20 s grace period plus a slow kill, so a daemon still busy pruning does not fail the job.
const STOP_TIMEOUT_MS = 60_000;
const CONFIG_MOUNT = "/etc/buildkit/buildkitd.toml";
const HOST_CONFIG = "/etc/buildkit/buildkitd.toml";

function durationInput(name, environment, fallback) {
  const value = input(name, environment) || fallback;
  if (!/^[0-9]+(ns|us|ms|s|m|h)$/.test(value)) throw new Error(`Input ${name} must be a Go duration such as 192h`);
  return value;
}

function integerInput(name, environment, { min }) {
  const value = input(name, environment);
  if (!value) return null;
  if (!/^[0-9]+$/.test(value) || Number(value) < min)
    throw new Error(`Input ${name} must be an integer of at least ${min}`);
  return Number(value);
}

// BuildKit's built-in size policy is replaced once any policy is configured, so the size cap stays explicit.
function gcKeepBytes(environment, statePath, statfs) {
  const configured = integerInput("gc-keep-bytes", environment, { min: 1 });
  if (configured) return configured;
  try {
    const stats = statfs(statePath);
    const total = Number(stats.blocks) * Number(stats.bsize);
    return total > 0 ? Math.floor(total * DEFAULT_GC_KEEP_RATIO) : null;
  } catch {
    return null;
  }
}

function renderBuildkitConfig({ keepDuration, keepBytes, maxParallelism }, hostConfig = "") {
  if (/^\s*\[\[?worker\.oci(?:\.|\])/m.test(hostConfig))
    throw new Error("The runner BuildKit config already defines worker.oci; cannot merge sticky disk GC settings");
  const lines = ["[worker.oci]"];
  if (maxParallelism) lines.push(`max-parallelism = ${maxParallelism}`);
  lines.push("[[worker.oci.gcpolicy]]", "all = true", `keepDuration = "${keepDuration}"`);
  if (keepBytes) lines.push(`keepBytes = ${keepBytes}`);
  return `${hostConfig.trimEnd()}${hostConfig ? "\n\n" : ""}${lines.join("\n")}\n`;
}

function writeBuildkitConfig(environment, statePath, owner, statfs, hostConfigPath = HOST_CONFIG) {
  const directory = stateDirectory(environment);
  if (!directory) throw new Error("RUNNER_TEMP is required to write the BuildKit configuration");
  const settings = {
    keepDuration: durationInput("gc-keep-duration", environment, DEFAULT_GC_KEEP_DURATION),
    keepBytes: gcKeepBytes(environment, statePath, statfs),
    maxParallelism: integerInput("max-parallelism", environment, { min: 1 }),
  };
  const file = path.join(directory, `stickydisk-buildkitd-${owner}.toml`);
  const hostConfig = fs.existsSync(hostConfigPath) ? fs.readFileSync(hostConfigPath, "utf8") : "";
  fs.writeFileSync(file, renderBuildkitConfig(settings, hostConfig), { encoding: "utf8", mode: 0o600 });
  return { file, settings };
}

function builderName(environment = process.env) {
  const configured = input("builder-name", environment);
  const generated = `stickydisk-${environment.GITHUB_RUN_ID || process.pid}-${environment.GITHUB_ACTION || "buildkit"}`;
  const value = configured || generated;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(value)) throw new Error("BuildKit builder name is invalid");
  return value;
}

function run(command, args, options = {}) {
  const execute = options.execute || spawn;
  const operation = options.operation || "BuildKit Docker command";
  return new Promise((resolve, reject) => {
    const child = execute(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: options.environment || process.env,
    });
    let stdout = "";
    let settled = false;
    const finish = (callback) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const append = (chunk) => {
      stdout = `${stdout}${chunk}`.slice(0, 16 * 1024);
    };
    child.stdout?.on("data", (chunk) => {
      append(chunk);
    });
    child.stderr?.on("data", append);
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error(`${operation} timed out`)));
    }, options.commandTimeoutMs || 30_000);
    child.on("error", () => finish(() => reject(new Error(`${operation} could not start`))));
    child.on("close", (code, signal) => {
      if (code === 0) finish(() => resolve(stdout.trim()));
      else {
        const outcome = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
        finish(() => reject(new Error(`${operation} failed (${outcome})`)));
      }
    });
  });
}

function endpointFromPort(value) {
  const endpoint = value.trim().split(/\s+/)[0];
  if (!/^127\.0\.0\.1:\d+$/.test(endpoint)) throw new Error("BuildKit daemon did not expose a loopback port");
  return `tcp://${endpoint}`;
}

function ownershipToken() {
  return randomUUID().replaceAll("-", "");
}

async function containerOwned(container, owner, options) {
  if (!container || !owner) return false;
  const value = await run(
    "docker",
    ["inspect", "--format", '{{ index .Config.Labels "io.luxorlabs.stickydisk.owner" }}', container],
    options,
  ).catch(() => "");
  return value === owner;
}

async function builderOwned(name, endpoint, options) {
  if (!name || !endpoint) return false;
  const inspection = await run("docker", ["buildx", "inspect", name], options).catch(() => "");
  return inspection.includes(endpoint);
}

async function pruneCache(name, selection, options) {
  // Unlike a build, a prune does not wait for a daemon that is still starting.
  await run("docker", ["buildx", "inspect", "--bootstrap", name], {
    ...options,
    operation: "BuildKit daemon readiness",
  });
  await run("docker", ["buildx", "prune", "--builder", name, "--force", "--all", ...selection], {
    ...options,
    commandTimeoutMs: PRUNE_TIMEOUT_MS,
    operation: "BuildKit cache prune",
  });
}

// The share of what is in use to free, so that usage above one limit falls to the other.
function shareToFree(used, { above, downTo }) {
  return used > above ? 1 - downTo / used : 0;
}

async function pruneNearlyFullDisk(name, statePath, options) {
  const statfs = options.statfs || fs.statfsSync;
  // BuildKit prunes by bytes only, and deleting a few large files frees almost no inodes. Measure again and repeat.
  for (let round = 0; ; round++) {
    const stats = statfs(statePath);
    const inodesUsed = 1 - Number(stats.ffree) / Number(stats.files);
    const spaceUsed = 1 - Number(stats.bfree) / Number(stats.blocks);
    const share = Math.max(shareToFree(inodesUsed, PRUNE_INODES), shareToFree(spaceUsed, PRUNE_SPACE));
    if (!share) return;
    if (round === PRUNE_MAX_ROUNDS) {
      throw new Error(
        `The BuildKit cache disk is still nearly full after ${PRUNE_MAX_ROUNDS} prunes; it may need a larger size`,
      );
    }
    const percent = (used) => `${Math.round(used * 100)}%`;
    console.log(
      `Pruning the BuildKit cache: ${percent(inodesUsed)} of inodes and ${percent(spaceUsed)} of space in use`,
    );
    const freeAfterPrune = 1 - spaceUsed * (1 - share);
    const minFreeSpace = Math.round(freeAfterPrune * Number(stats.blocks) * Number(stats.bsize));
    await pruneCache(name, ["--min-free-space", String(minFreeSpace)], options);
  }
}

async function pruneBeforeSave(options) {
  const environment = options.environment || process.env;
  const name = environment.STATE_buildkit_builder;
  const statePath = resolveTarget(requiredInput("path", environment), environment);
  const builderOptions = {
    ...options,
    environment: { ...environment, BUILDX_CONFIG: environment.STATE_buildkit_buildx_config },
  };
  // Every build uploads its own copy of the build context, and no later job can reuse it.
  await pruneCache(name, ["--filter", "type=source.local"], builderOptions);
  await pruneNearlyFullDisk(name, statePath, builderOptions);
}

async function startBuilder(options = {}) {
  const environment = options.environment || process.env;
  const name = builderName(environment);
  const statePath = resolveTarget(requiredInput("path", environment), environment);
  const owner = ownershipToken();
  const container = `${name}-daemon-${owner}`;
  const image = input("image", environment) || "moby/buildkit:buildx-stable-1";
  const config = writeBuildkitConfig(
    environment,
    statePath,
    owner,
    options.statfs || fs.statfsSync,
    options.hostConfigPath,
  );
  const buildxConfig = fs.mkdtempSync(path.join(stateDirectory(environment), `stickydisk-buildx-${owner}-`), {
    mode: 0o700,
  });
  const builderOptions = { ...options, environment: { ...environment, BUILDX_CONFIG: buildxConfig } };
  saveState("buildkit_container", container, environment);
  saveState("buildkit_owner", owner, environment);
  saveState("buildkit_buildx_config", buildxConfig, environment);
  try {
    await run(
      "docker",
      [
        "run",
        "--detach",
        "--name",
        container,
        "--label",
        `io.luxorlabs.stickydisk.owner=${owner}`,
        "--privileged",
        "--publish",
        "127.0.0.1::1234",
        "--volume",
        `${statePath}:/var/lib/buildkit`,
        "--volume",
        `${config.file}:${CONFIG_MOUNT}:ro`,
        image,
        "--addr",
        "tcp://0.0.0.0:1234",
        "--config",
        CONFIG_MOUNT,
      ],
      { ...builderOptions, operation: "BuildKit daemon start" },
    );
    saveState("buildkit_container_created", "true", environment);
    const endpoint = endpointFromPort(
      await run("docker", ["port", container, "1234/tcp"], {
        ...builderOptions,
        operation: "BuildKit daemon port discovery",
      }),
    );
    await run("docker", ["buildx", "create", "--name", name, "--driver", "remote", "--use", endpoint], {
      ...builderOptions,
      operation: "BuildKit builder registration",
    });
    saveState("buildkit_builder", name, environment);
    saveState("buildkit_builder_endpoint", endpoint, environment);
    saveState("buildkit_builder_created", "true", environment);
    saveState("buildkit_ready", "true", environment);
    setEnvironment("BUILDX_CONFIG", buildxConfig, environment);
  } catch (error) {
    if (await containerOwned(container, owner, builderOptions)) {
      await run("docker", ["stop", "--time", "20", container], builderOptions).catch(() => {});
      await run("docker", ["rm", container], builderOptions)
        .then(() => saveState("buildkit_container_created", "false", environment))
        .catch(() => {});
    }
    fs.rmSync(buildxConfig, { recursive: true, force: true });
    throw error;
  }
  // A cache that cannot be pruned still works, so a failed or slow prune only warns.
  await pruneNearlyFullDisk(name, statePath, builderOptions).catch((error) => warning(error.message, options.write));
  setOutput("name", name, environment);
  summary(
    [
      "### Sticky disk BuildKit",
      `- Builder: ${name}`,
      `- GC keep duration: ${config.settings.keepDuration}`,
      `- GC keep bytes: ${config.settings.keepBytes ?? "BuildKit default"}`,
      `- Max parallelism: ${config.settings.maxParallelism ?? "BuildKit default"}`,
    ],
    environment,
  );
  return name;
}

async function stopBuilder(options = {}) {
  const environment = options.environment || process.env;
  const name = environment.STATE_buildkit_builder;
  const endpoint = environment.STATE_buildkit_builder_endpoint;
  const container = environment.STATE_buildkit_container;
  const owner = environment.STATE_buildkit_owner;
  const buildxConfig = environment.STATE_buildkit_buildx_config;
  const builderOptions = buildxConfig
    ? { ...options, environment: { ...environment, BUILDX_CONFIG: buildxConfig } }
    : options;
  const failures = [];
  const ownsContainer = await containerOwned(container, owner, builderOptions);
  const ownsBuilder =
    environment.STATE_buildkit_builder_created === "true" && (await builderOwned(name, endpoint, builderOptions));
  if (environment.STATE_buildkit_container_created === "true" && !ownsContainer) failures.push("daemon ownership");
  if (environment.STATE_buildkit_builder_created === "true" && !ownsBuilder) failures.push("builder ownership");
  if (ownsContainer)
    await run("docker", ["stop", "--time", "20", container], {
      ...builderOptions,
      commandTimeoutMs: STOP_TIMEOUT_MS,
    }).catch(() => failures.push("daemon"));
  if (ownsBuilder)
    await run("docker", ["buildx", "rm", name], builderOptions).catch(() => failures.push("builder metadata"));
  if (ownsContainer) await run("docker", ["rm", container], builderOptions).catch(() => failures.push("daemon"));
  if (buildxConfig) fs.rmSync(buildxConfig, { recursive: true, force: true });
  if (failures.length) throw new Error("BuildKit cleanup did not complete");
}

async function runBuildkitMount(options = {}) {
  const environment = options.environment || process.env;
  // BuildKit's overlayfs snapshotter cannot run on the read-only view given to a job that cannot publish.
  const fields = await runMount({ ...options, writableCopy: true });
  await startBuilder(options);
  return fields;
}

async function runBuildkitFinalize(options = {}) {
  const environment = options.environment || process.env;
  if (environment.STATE_buildkit_ready === "true" && environment.STATE_commit_intent === "true") {
    await pruneBeforeSave(options).catch((error) => warning(error.message, options.write));
  }
  try {
    await stopBuilder(options);
  } catch (error) {
    await runFinalize({ ...options, commitIntent: false });
    throw error;
  }
  return runFinalize({ ...options, commitIntent: environment.STATE_buildkit_ready === "true" && options.commitIntent });
}

module.exports = {
  DEFAULT_GC_KEEP_DURATION,
  DEFAULT_GC_KEEP_RATIO,
  builderName,
  builderOwned,
  containerOwned,
  endpointFromPort,
  ownershipToken,
  renderBuildkitConfig,
  run,
  runBuildkitFinalize,
  runBuildkitMount,
  startBuilder,
  stopBuilder,
};

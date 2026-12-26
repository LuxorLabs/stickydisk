const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const fc = require("fast-check");
const { EventEmitter } = require("node:events");
const {
  DEFAULT_GC_KEEP_DURATION,
  endpointFromPort,
  builderName,
  renderBuildkitConfig,
  run,
  runBuildkitFinalize,
  runBuildkitMount,
  startBuilder,
  stopBuilder,
} = require("../src/buildkit");
const {
  ASSIGNMENT_RETRY_BUDGET_MS,
  DEFAULT_RETRY_POLICY,
  MOUNT_RECOVERY_RETRY_BUDGET_MS,
  ASSIGNMENT_MAX_DELAY_MS,
  ASSIGNMENT_MIN_DELAY_MS,
  StickyDiskAmbiguousMountError,
  StickyDiskDegradedError,
  StickyDiskSafeFallbackError,
  StickyDiskError,
  assignmentDelay,
  configuration,
  request,
} = require("../src/client");
const { runFinalize, runMount } = require("../src/stickydisk");
const { sizeInput } = require("../src/action");
const { options: guestOptions } = require("../scripts/buildkit-guest-e2e");

const directories = new Set();
test.afterEach(() => {
  for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
  directories.clear();
});

function environment(extra = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stickydisk-test-"));
  directories.add(directory);
  return {
    INPUT_KEY: "npm-cache",
    INPUT_PATH: "/workspace/.npm",
    INPUT_COMMIT: "auto",
    "INPUT_FAIL-ON-ERROR": "false",
    HOME: "/home/runner",
    GITHUB_WORKSPACE: "/work/repository",
    GITHUB_OUTPUT: path.join(directory, "output"),
    GITHUB_ENV: path.join(directory, "env"),
    GITHUB_STATE: path.join(directory, "state"),
    GITHUB_STEP_SUMMARY: path.join(directory, "summary"),
    RUNNER_TEMP: directory,
    TENKI_STICKYDISK_URL: "https://sticky.tenki.test/",
    TENKI_STICKYDISK_TOKEN: "capability",
    ...extra,
  };
}

test("masks the runner capability in step logs before any request", async () => {
  const lines = [];
  const env = environment();
  await runMount({
    environment: env,
    write: (line) => lines.push(line),
    mount: async () => ({ mounted: true, source: "miss", publication: "pending", allocation_id: "a1" }),
  });
  await runFinalize({
    environment: { ...env, STATE_allocation_id: "a1" },
    write: (line) => lines.push(line),
    finalize: async () => ({ publication: "pending" }),
  });
  assert.deepEqual(lines, ["::add-mask::capability\n", "::add-mask::capability\n"]);
});

test("requires an HTTPS endpoint and a capability", () => {
  assert.throws(() => configuration(environment({ TENKI_STICKYDISK_URL: "http://sticky.test" })), StickyDiskError);
  assert.throws(
    () => configuration(environment({ TENKI_STICKYDISK_URL: "https://sticky.test/?token=value" })),
    StickyDiskError,
  );
  assert.throws(() => configuration(environment({ TENKI_STICKYDISK_TOKEN: "" })), StickyDiskError);
  assert.equal(configuration(environment()).endpoint, "https://sticky.tenki.test");
});

async function maskedLines(env) {
  const lines = [];
  await runMount({
    environment: env,
    write: (line) => lines.push(line),
    mount: async () => ({ mounted: true, source: "miss", publication: "pending", allocation_id: "a1" }),
  });
  await runFinalize({
    environment: { ...env, STATE_allocation_id: "a1" },
    write: (line) => lines.push(line),
    finalize: async () => ({ publication: "pending" }),
  });
  return lines;
}

test("reads LUXOR_STICKYDISK_* when only those are set", async () => {
  const env = environment({
    TENKI_STICKYDISK_URL: undefined,
    TENKI_STICKYDISK_TOKEN: undefined,
    LUXOR_STICKYDISK_URL: "https://sticky.luxor.test/",
    LUXOR_STICKYDISK_TOKEN: "luxor-capability",
  });
  assert.deepEqual(configuration(env), { endpoint: "https://sticky.luxor.test", token: "luxor-capability" });
  assert.deepEqual(await maskedLines(env), ["::add-mask::luxor-capability\n", "::add-mask::luxor-capability\n"]);
});

test("reads TENKI_STICKYDISK_* when LUXOR_STICKYDISK_* are unset or empty", async () => {
  const expected = { endpoint: "https://sticky.tenki.test", token: "capability" };
  assert.deepEqual(configuration(environment()), expected);
  const empty = environment({ LUXOR_STICKYDISK_URL: "", LUXOR_STICKYDISK_TOKEN: "" });
  assert.deepEqual(configuration(empty), expected);
  assert.deepEqual(await maskedLines(empty), ["::add-mask::capability\n", "::add-mask::capability\n"]);
});

test("prefers LUXOR_STICKYDISK_* per setting and masks both tokens", async () => {
  const env = environment({
    LUXOR_STICKYDISK_URL: "https://sticky.luxor.test/",
    LUXOR_STICKYDISK_TOKEN: "luxor-capability",
  });
  assert.deepEqual(configuration(env), { endpoint: "https://sticky.luxor.test", token: "luxor-capability" });
  assert.deepEqual(configuration(environment({ LUXOR_STICKYDISK_TOKEN: "luxor-capability" })), {
    endpoint: "https://sticky.tenki.test",
    token: "luxor-capability",
  });
  const mask = ["::add-mask::luxor-capability\n", "::add-mask::capability\n"];
  assert.deepEqual(await maskedLines(env), [...mask, ...mask]);
});

test("retries delayed assignment responses with one stable idempotency key", async () => {
  let calls = 0;
  let clock = 0;
  const delays = [];
  const idempotencyKeys = [];
  const result = await request(
    "/v1/stickydisk/mount",
    {},
    {
      environment: environment(),
      now: () => clock,
      random: () => 0,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
        clock += milliseconds;
      },
      fetchImpl: async (_url, requestOptions) => {
        calls += 1;
        idempotencyKeys.push(requestOptions.headers["Idempotency-Key"]);
        if (calls < 4) return new Response("assignment pending", { status: 425, headers: { "retry-after": "2" } });
        return Response.json({ mounted: true, source: "hit", generation: "g1", allocation_id: "allocation-1" });
      },
    },
  );
  assert.equal(calls, 4);
  assert.deepEqual(delays, [2_000, 2_000, 2_000]);
  assert.equal(idempotencyKeys[0], idempotencyKeys[1]);
  assert.equal(result.generation, "g1");
});

test("a mount that grows a disk for six seconds completes on its first request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const pending = request(
    "/v1/stickydisk/mount",
    {},
    {
      environment: environment(),
      fetchImpl: (_url, { signal }) => {
        calls += 1;
        if (calls > 1) return Promise.resolve(new Response("mount still in progress", { status: 409 }));
        return new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(Response.json({ mounted: true, source: "hit", allocation_id: "allocation-1" })),
            6_000,
          );
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("request aborted"));
            },
            { once: true },
          );
        });
      },
    },
  );
  t.mock.timers.tick(6_000);
  const result = await pending;
  assert.equal(result.source, "hit");
  assert.equal(calls, 1);
});

test("a slow pending mount retries before falling back", async () => {
  let clock = 0;
  let calls = 0;
  const fields = await runMount({
    environment: environment(),
    now: () => clock,
    random: () => 0,
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        clock += 20_000;
        return new Response("assignment pending", { status: 425, headers: { "retry-after": "2" } });
      }
      return Response.json({ mounted: true, source: "hit", generation: "g1", allocation_id: "allocation-1" });
    },
  });
  assert.equal(calls, 2);
  assert.equal(fields.source, "hit");
  assert.equal(fields.mounted, true);
});

test("exhausted assignment retries fail within their separate budget", async () => {
  let clock = 0;
  const delays = [];
  await assert.rejects(
    request(
      "/v1/stickydisk/mount",
      {},
      {
        environment: environment(),
        now: () => clock,
        random: () => 0,
        sleep: async (milliseconds) => {
          delays.push(milliseconds);
          clock += milliseconds;
        },
        fetchImpl: async () => new Response("assignment pending", { status: 425, headers: { "retry-after": "2" } }),
      },
    ),
    /did not become ready/,
  );
  assert.ok(delays.every((milliseconds) => milliseconds === 2_000));
  assert.ok(clock <= ASSIGNMENT_RETRY_BUDGET_MS);
  assert.ok(clock > ASSIGNMENT_RETRY_BUDGET_MS - 2_000);
});

test("assignment exhaustion falls back when the action is not strict", async () => {
  let clock = 0;
  const env = environment();
  const fields = await runMount({
    environment: env,
    mount: () =>
      request(
        "/v1/stickydisk/mount",
        {},
        {
          environment: env,
          now: () => clock,
          random: () => 0,
          sleep: async (milliseconds) => {
            clock += milliseconds;
          },
          fetchImpl: async () => new Response("assignment pending", { status: 425, headers: { "retry-after": "5" } }),
        },
      ),
  });
  assert.equal(fields.source, "fallback");
});

test("assignment retry delays clamp hostile Retry-After values", () => {
  const response = (retryAfter) => new Response("", { status: 425, headers: { "retry-after": retryAfter } });
  assert.equal(
    assignmentDelay(response("999999"), 10_000, () => 0),
    ASSIGNMENT_MAX_DELAY_MS,
  );
  assert.equal(
    assignmentDelay(response("-1"), 10_000, () => 0),
    ASSIGNMENT_MIN_DELAY_MS,
  );
  assert.equal(
    assignmentDelay(response("nope"), 10_000, () => 0),
    ASSIGNMENT_MIN_DELAY_MS,
  );
  assert.equal(
    assignmentDelay(response("5"), 4_999, () => 0),
    null,
  );
});

function mountThrough(env, extra) {
  return (body, options) =>
    request("/v1/stickydisk/mount", body, { ...options, environment: env, sleep: async () => {}, ...extra });
}

test("unconfirmed mounts fall back to an uncached job that never requests publication", async () => {
  const cases = [
    { reason: "storage degraded", fetchImpl: async () => Response.json({ code: "storage_degraded" }, { status: 503 }) },
    { reason: "mount outcome unknown", fetchImpl: async () => new Response("", { status: 500 }) },
  ];
  for (const { reason, fetchImpl } of cases) {
    const env = environment();
    const fields = await runMount({ environment: env, mount: mountThrough(env, { fetchImpl }) });
    assert.equal(fields.source, "fallback");
    assert.equal(fields.mounted, false);
    assert.match(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), /^mount-state=unknown$/m);
    assert.equal(fields.fallbackReason, reason);
    assert.equal(fields.publication, "not requested");
    const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
    assert.match(summary, /Use a separate directory/);
    assert.doesNotMatch(summary, /Runner-local disk/);
    assert.match(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), /source=fallback/);
    assert.equal(fs.existsSync(env.GITHUB_STATE), false);
  }
});

test("strict mode fails unconfirmed mounts without publishing fallback outputs", async () => {
  const cases = [
    {
      error: StickyDiskDegradedError,
      fetchImpl: async () => Response.json({ code: "storage_degraded" }, { status: 503 }),
    },
    { error: StickyDiskAmbiguousMountError, fetchImpl: async () => new Response("", { status: 500 }) },
  ];
  for (const { error, fetchImpl } of cases) {
    const env = environment({ "INPUT_FAIL-ON-ERROR": "true" });
    await assert.rejects(runMount({ environment: env, mount: mountThrough(env, { fetchImpl }) }), error);
    assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), "mount-state=unknown\n");
    assert.equal(fs.existsSync(env.GITHUB_STATE), false);
    assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /Storage state: unknown/);
  }
});

test("the retries input sets how many requests a failing mount makes", async () => {
  const cases = [
    { retries: undefined, want: DEFAULT_RETRY_POLICY.retries + 1 },
    { retries: "0", want: 1 },
    { retries: "4", want: 5 },
  ];
  for (const { retries, want } of cases) {
    const env = environment(retries === undefined ? {} : { INPUT_RETRIES: retries });
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response("", { status: 503 });
    };
    const fields = await runMount({ environment: env, mount: mountThrough(env, { fetchImpl }) });
    assert.equal(fields.source, "fallback");
    assert.equal(calls, want);
  }
});

test("a mount that recovers within its retries is used", async () => {
  const env = environment({ INPUT_RETRIES: "3" });
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return calls < 4
      ? new Response("", { status: 503 })
      : Response.json({ mounted: true, source: "hit", allocation_id: "allocation-1", publication: "pending" });
  };
  const fields = await runMount({ environment: env, mount: mountThrough(env, { fetchImpl }) });
  assert.equal(fields.source, "hit");
  assert.equal(fields.mounted, true);
  assert.equal(calls, 4);
});

test("retry waits start at retry-delay and double up to retry-max-delay", async () => {
  const env = environment({ INPUT_RETRIES: "4", "INPUT_RETRY-DELAY": "1s", "INPUT_RETRY-MAX-DELAY": "3s" });
  const waits = [];
  await runMount({
    environment: env,
    mount: mountThrough(env, {
      random: () => 0,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
      fetchImpl: async () => new Response("", { status: 503 }),
    }),
  });
  assert.deepEqual(waits, [1_000, 2_000, 3_000, 3_000]);
});

test("retry waits stay finite and capped however many retries are configured", async () => {
  const env = environment({ INPUT_RETRIES: "1100", "INPUT_RETRY-DELAY": "0ms", "INPUT_RETRY-MAX-DELAY": "1s" });
  const waits = [];
  await runMount({
    environment: env,
    mount: mountThrough(env, {
      random: () => 0,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
      fetchImpl: async () => new Response("", { status: 503 }),
    }),
  });
  assert.equal(waits.length, 1100);
  assert.ok(waits.every((milliseconds) => Number.isFinite(milliseconds) && milliseconds <= 1_000));
});

test("attempt-timeout aborts a request that takes too long", async () => {
  const env = environment({ INPUT_RETRIES: "0", "INPUT_ATTEMPT-TIMEOUT": "20ms" });
  const started = Date.now();
  const fields = await runMount({
    environment: env,
    mount: mountThrough(env, {
      fetchImpl: (url, init) =>
        new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    }),
  });
  assert.equal(fields.fallbackReason, "mount outcome unknown");
  assert.ok(Date.now() - started < 1_000);
});

test("finalization uses the same retry inputs", async () => {
  let received;
  await runFinalize({
    environment: environment({ STATE_allocation_id: "a1", INPUT_RETRIES: "0", "INPUT_ATTEMPT-TIMEOUT": "2s" }),
    finalize: async (body, options) => {
      received = options.retry;
      return { publication: "pending" };
    },
  });
  assert.equal(received.retries, 0);
  assert.equal(received.attemptTimeoutMs, 2_000);
});

test("invalid retry inputs fail the step even without fail-on-error", async () => {
  const cases = [
    [{ INPUT_RETRIES: "-1" }, /retries must be a non-negative integer/],
    [{ INPUT_RETRIES: "two" }, /retries must be a non-negative integer/],
    [{ "INPUT_RETRY-DELAY": "150" }, /retry-delay must be a duration/],
    [{ "INPUT_RETRY-MAX-DELAY": "1h" }, /retry-max-delay must be a duration/],
    [{ "INPUT_ATTEMPT-TIMEOUT": "fast" }, /attempt-timeout must be a duration/],
    [{ "INPUT_ATTEMPT-TIMEOUT": "0ms" }, /attempt-timeout must be a duration/],
  ];
  for (const [inputs, message] of cases) {
    await assert.rejects(
      runMount({ environment: environment(inputs), mount: async () => ({ mounted: false, source: "miss" }) }),
      message,
    );
  }
});

test("size accepts positive whole MiB or GiB and preserves an omitted workspace default", () => {
  for (const [value, expected] of [
    [undefined, undefined],
    ["", undefined],
    ["   ", undefined],
    ["512MiB", 536870912],
    [" 32GiB ", 34359738368],
    ["1MiB", 1048576],
    ["8388607GiB", 8388607 * 2 ** 30],
  ]) {
    assert.equal(sizeInput({ INPUT_SIZE: value }), expected);
  }
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 8388607 }), (gib) => {
      assert.equal(sizeInput({ INPUT_SIZE: `${gib}GiB` }), gib * 1073741824);
      assert.equal(sizeInput({ INPUT_SIZE: `${gib * 1024}MiB` }), gib * 1073741824);
    }),
  );
});

test("invalid sizes fail before contacting storage even when fallback is allowed", async () => {
  for (const size of [
    "-1GiB",
    "0MiB",
    "1.5GiB",
    "1e3MiB",
    "42",
    "32GB",
    "32 GiB",
    "MiB",
    "8388608GiB",
    "9".repeat(500) + "MiB",
  ]) {
    const env = environment({ INPUT_SIZE: size });
    let contacted = false;
    await assert.rejects(
      runMount({
        environment: env,
        mount: async () => {
          contacted = true;
        },
      }),
      /Input size must be a positive whole number in MiB or GiB/,
    );
    assert.equal(contacted, false);
    assert.equal(fs.existsSync(env.GITHUB_STATE), false);
  }
});

test("a sized publisher retries the same request and reports provisioned capacity and usable space", async () => {
  const env = environment({ INPUT_SIZE: "32GiB", INPUT_PATH: "target", INPUT_KEY: "rust-target-v1" });
  const attempts = [];
  const paths = [];
  await runMount({
    environment: env,
    sleep: async () => {},
    fetchImpl: async (_, { body, headers }) => {
      attempts.push({ body: JSON.parse(body), id: headers["Idempotency-Key"] });
      if (attempts.length === 1) throw new Error("disconnected");
      return Response.json({
        source: "hit",
        mounted: true,
        generation: 12,
        allocation_id: "a1",
        write_mode: "publisher",
        provisioned_size_bytes: 32 * 2 ** 30,
        publication: "pending",
      });
    },
    statfs: (target) => {
      paths.push(target);
      return { bavail: 974n * 256n, bsize: 4096n };
    },
  });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.deepEqual(attempts[0].body, {
    key: "rust-target-v1",
    path: "/work/repository/target",
    commit: "auto",
    fail_on_error: false,
    size_bytes: 34359738368,
  });
  assert.deepEqual(paths, ["/work/repository/target"]);
  assert.equal(fs.readFileSync(env.GITHUB_STATE, "utf8"), "allocation_id=a1\ncommit_intent=true\n");
  assert.equal(
    fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"),
    [
      "### Sticky disk",
      "- Key: ` rust-target-v1 `",
      "- Cache source: hit",
      "- Requested capacity: 32 GiB",
      "- Mount mode: Publisher",
      "- Writes: Sticky disk, eligible for publication after a successful job",
      "- Provisioned capacity: 32 GiB",
      "- Space available for writes: 974 MiB",
      "- Generation: 12",
      "- Publication: pending",
      "",
    ].join("\n"),
  );
});

test("a server size refusal gives a safe explanation and honors strict mode", async () => {
  for (const [code, explanation] of [
    ["host_limit", /This runner cannot fit/],
    ["namespace_capacity", /workspace lacks sticky disk capacity/],
    ["invalid_size", /service rejected the disk size/],
  ]) {
    for (const strict of [true, false]) {
      const env = environment({ INPUT_SIZE: "32GiB", "INPUT_FAIL-ON-ERROR": String(strict) });
      let calls = 0;
      const result = runMount({
        environment: env,
        fetchImpl: async () => {
          calls++;
          return Response.json({ code, error: "internal diagnostics" }, { status: 422 });
        },
      });
      if (strict || code === "invalid_size") {
        await assert.rejects(result, explanation);
        assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), "mount-state=unmounted\n");
      } else {
        assert.equal((await result).fallbackReason, code);
      }
      assert.equal(calls, 1);
      const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
      assert.match(summary, explanation);
      assert.match(summary, /Requested capacity: 32 GiB/);
      assert.doesNotMatch(summary, /internal diagnostics|Provisioned capacity/);
      assert.equal(fs.existsSync(env.GITHUB_STATE), false);
    }
  }
});

test("a size refusal cannot prove an earlier ambiguous mount is safe", async () => {
  for (const code of ["host_limit", "namespace_capacity", "invalid_size"]) {
    let calls = 0;
    const env = environment({ INPUT_SIZE: "32GiB" });
    const fields = await runMount({
      environment: env,
      sleep: async () => {},
      fetchImpl: async () => {
        if (++calls === 1) throw new Error("disconnected");
        return Response.json({ code }, { status: 422 });
      },
    });
    assert.equal(fields.mountState, "unknown");
    assert.doesNotMatch(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /Runner-local disk/);
  }
});

test("mount conflicts and exhausted transport failures remain ambiguous", async () => {
  const env = environment();
  await assert.rejects(
    request(
      "/v1/stickydisk/mount",
      {},
      { environment: env, sleep: async () => {}, fetchImpl: async () => new Response("", { status: 409 }) },
    ),
    StickyDiskAmbiguousMountError,
  );
  await assert.rejects(
    request(
      "/v1/stickydisk/mount",
      {},
      {
        environment: env,
        sleep: async () => {},
        fetchImpl: async () => {
          throw new Error("timeout");
        },
      },
    ),
    StickyDiskAmbiguousMountError,
  );
});

test("malformed and oversized successful mount responses remain ambiguous", async () => {
  const env = environment();
  await assert.rejects(
    request(
      "/v1/stickydisk/mount",
      {},
      { environment: env, sleep: async () => {}, fetchImpl: async () => new Response("not json", { status: 200 }) },
    ),
    StickyDiskAmbiguousMountError,
  );
  await assert.rejects(
    request(
      "/v1/stickydisk/mount",
      {},
      {
        environment: env,
        sleep: async () => {},
        fetchImpl: async () => new Response("x".repeat(16 * 1024 + 1), { status: 200 }),
      },
    ),
    StickyDiskAmbiguousMountError,
  );
});

test("invalid successful mount contracts remain ambiguous", async () => {
  const env = environment();
  const invalidResponses = [
    { mounted: true, source: "unknown", allocation_id: "allocation-1" },
    { mounted: true, source: "fallback", allocation_id: "allocation-1" },
    { mounted: true, source: "hit" },
    { mounted: false, source: "hit" },
  ];
  for (const payload of invalidResponses) {
    await assert.rejects(
      request(
        "/v1/stickydisk/mount",
        {},
        { environment: env, sleep: async () => {}, fetchImpl: async () => Response.json(payload) },
      ),
      StickyDiskAmbiguousMountError,
    );
  }
});

test("an earlier ambiguous mount remains ambiguous through a safe response", async () => {
  const env = environment();
  let calls = 0;
  await assert.rejects(
    request(
      "/v1/stickydisk/mount",
      {},
      {
        environment: env,
        sleep: async () => {},
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) throw new Error("network failure");
          return Response.json({ code: "key_disabled" }, { status: 503 });
        },
      },
    ),
    StickyDiskAmbiguousMountError,
  );
});

test("an invalid success remains ambiguous when assignment retries exhaust", async () => {
  const env = environment();
  let calls = 0;
  let clock = 0;
  await assert.rejects(
    request(
      "/v1/stickydisk/mount",
      {},
      {
        environment: env,
        now: () => clock,
        random: () => 0,
        sleep: async (milliseconds) => {
          clock += milliseconds;
        },
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) return new Response("invalid", { status: 200 });
          return new Response("pending", { status: 425, headers: { "retry-after": "5" } });
        },
      },
    ),
    StickyDiskAmbiguousMountError,
  );
});

test("a timed-out mount waits for confirmed cleanup before using local storage", async () => {
  let clock = 0;
  let calls = 0;
  const fields = await runMount({
    environment: environment(),
    mount: () =>
      request(
        "/v1/stickydisk/mount",
        { key: "go-mod", path: "/workspace/go-mod", commit: "never", fail_on_error: false },
        {
          environment: environment(),
          now: () => clock,
          random: () => 0,
          sleep: async (milliseconds) => {
            clock += milliseconds;
          },
          fetchImpl: async () => {
            calls += 1;
            if (calls === 1) {
              clock += 5_000;
              throw new Error("mount request timed out");
            }
            if (clock < 100_000) {
              return new Response("mount pending", { status: 425, headers: { "retry-after": "2" } });
            }
            return Response.json({ mounted: false, source: "fallback", fallback_reason: "storage_unavailable" });
          },
        },
      ),
  });
  assert.equal(fields.source, "fallback");
  assert.equal(fields.mounted, false);
  assert.equal(fields.mountState, "unmounted");
  assert.ok(calls > 3);
  assert.ok(clock > 95_000);
  assert.ok(clock < MOUNT_RECOVERY_RETRY_BUDGET_MS + 5_000);
});

test("a pending attachment stays unknown when its recovery budget expires", async () => {
  let clock = 0;
  const fields = await runMount({
    environment: environment(),
    now: () => clock,
    random: () => 0,
    sleep: async (delay) => {
      clock += delay;
    },
    fetchImpl: async () =>
      Response.json(
        { code: "request_failed", error: "sticky disk mount is pending" },
        {
          status: 425,
          headers: { "retry-after": "5" },
        },
      ),
  });
  assert.equal(fields.mountState, "unknown");
  assert.equal(clock, MOUNT_RECOVERY_RETRY_BUDGET_MS);
});

test("explicit pre-attachment allocation failures still fall back", async () => {
  const env = environment();
  let calls = 0;
  const fields = await runMount({
    environment: env,
    mount: () =>
      request(
        "/v1/stickydisk/mount",
        {},
        {
          environment: env,
          fetchImpl: async () => {
            calls += 1;
            return Response.json({ code: "allocation_disabled" }, { status: 503 });
          },
        },
      ),
  });
  assert.equal(fields.source, "fallback");
  assert.equal(fields.fallbackReason, "storage unavailable");
  assert.match(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), /^mount-state=unmounted$/m);
  assert.equal(calls, 1);
});

test("a publisher auto mount saves publication intent", async () => {
  const env = environment();
  let mountRequest;
  const fields = await runMount({
    environment: env,
    mount: async (requestBody) => {
      mountRequest = requestBody;
      return { mounted: true, source: "miss", allocation_id: "allocation-1", publication: "pending" };
    },
  });
  assert.equal(fields.source, "miss");
  assert.deepEqual(mountRequest, { key: "npm-cache", path: "/workspace/.npm", commit: "auto", fail_on_error: false });
  assert.match(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), /^mount-state=mounted$/m);
  const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Mount mode: miss/);
  assert.doesNotMatch(summary, /capacity:|undefined|NaN/);
  assert.equal(fs.readFileSync(env.GITHUB_STATE, "utf8"), "allocation_id=allocation-1\ncommit_intent=true\n");
});

test("the summary identifies the actual write location independently of the requested disk size", async () => {
  for (const [response, mode, writes, capacity] of [
    [
      { source: "readonly", write_mode: "overlay", provisioned_size_bytes: 2 ** 30 },
      "Private overlay",
      "Runner-local disk",
      "Read-only base capacity: 1 GiB",
    ],
    [{ source: "readonly", write_mode: "overlay" }, "Private overlay", "Runner-local disk"],
    [{ source: "miss", write_mode: "local" }, "Local", "Runner-local disk"],
    [
      { source: "hit", write_mode: "writable_copy", provisioned_size_bytes: 512 * 2 ** 20 },
      "Private writable copy",
      "Temporary sticky disk",
      "Provisioned capacity: 512 MiB",
    ],
  ]) {
    const env = environment({ INPUT_SIZE: "512MiB" });
    await runMount({
      environment: env,
      mount: async () => ({ mounted: true, allocation_id: "a1", publication: "not_requested", ...response }),
      statfs: () => {
        throw new Error("no filesystem statistics");
      },
    });
    const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
    assert.ok(summary.includes(`Mount mode: ${mode}`));
    assert.ok(summary.includes(`Writes: ${writes}, discarded after this job`));
    assert.match(summary, /Requested capacity: 512 MiB/);
    if (capacity) assert.ok(summary.includes(capacity));
    else assert.doesNotMatch(summary, /Provisioned capacity|Read-only base capacity/);
    assert.doesNotMatch(summary, /Space available for writes/);
    assert.equal(fs.readFileSync(env.GITHUB_STATE, "utf8"), "allocation_id=a1\ncommit_intent=false\n");
  }
});

test("the summary reports the files in use and says when the disk is close to its limit", async () => {
  const nearLimit = "- The disk is close to its limit on the number of files.";
  const removeFirst = "a failed job's changes are not saved";
  const full = { files: 1000, ffree: 100 };
  for (const [name, mode, stats, files, warned, advised] of [
    ["well under the limit", "publisher", { files: 1000, ffree: 600 }, "- Files: 400 of 1000 (40%)", false, false],
    ["just under 90%", "publisher", { files: 1000n, ffree: 101n }, "- Files: 899 of 1000 (89%)", false, false],
    ["at 90%", "publisher", full, "- Files: 900 of 1000 (90%)", true, true],
    ["none left", "publisher", { files: 4587520, ffree: 0 }, "- Files: 4587520 of 4587520 (100%)", true, true],
    ["a filesystem that does not count files", "publisher", { files: 0, ffree: 0 }, "", false, false],
    ["a statfs without file counts", "publisher", {}, "", false, false],
    // Its changes are never saved, so removing files first is not the advice.
    ["a private writable copy", "writable_copy", full, "- Files: 900 of 1000 (90%)", true, false],
    // statfs on an overlay reports the runner's own disk.
    ["an overlay", "overlay", full, "", false, false],
  ]) {
    const env = environment();
    await runMount({
      environment: env,
      mount: async () => ({ mounted: true, source: "hit", allocation_id: "a1", write_mode: mode }),
      statfs: () => ({ bavail: 256, bsize: 4096, ...stats }),
    });
    const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8").split("\n");
    assert.deepEqual(
      summary.filter((line) => line.startsWith("- Files:")),
      files ? [files] : [],
      name,
    );
    const note = summary.filter((line) => line.startsWith(nearLimit));
    assert.equal(note.length, warned ? 1 : 0, name);
    assert.equal(note.join().includes(removeFirst), advised, name);
  }
});

test("the workspace default still reports the provisioned disk and zero available space", async () => {
  const env = environment({ INPUT_KEY: "rust-`target`" });
  await runMount({
    environment: env,
    mount: async () => ({
      mounted: true,
      source: "miss",
      allocation_id: "a1",
      write_mode: "publisher",
      provisioned_size_bytes: 2 ** 30,
      publication: "pending",
    }),
    statfs: () => ({ bavail: 0, bsize: 4096 }),
  });
  const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Key: ``` rust-`target` ```/);
  assert.match(summary, /Provisioned capacity: 1 GiB/);
  assert.match(summary, /Space available for writes: 0 MiB/);
  assert.doesNotMatch(summary, /Requested capacity/);
});

test("a publisher the quota refuses mounts its cache and warns that it will not publish", async () => {
  const env = environment();
  const lines = [];
  const fields = await runMount({
    environment: env,
    write: (line) => lines.push(line),
    mount: async () => ({
      mounted: true,
      source: "readonly",
      generation: 7,
      allocation_id: "allocation-1",
      publication: "refused",
      publication_refusal: "storage_limit",
    }),
  });
  assert.equal(fields.publicationRefusal, "storage_limit");
  assert.deepEqual(lines, [
    "::add-mask::capability\n",
    "::warning::Sticky disk npm-cache will not publish this job's changes (storage_limit)\n",
  ]);
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /- Publication: refused \(storage_limit\)/);
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /workspace storage limit/);
  assert.equal(fs.readFileSync(env.GITHUB_STATE, "utf8"), "allocation_id=allocation-1\ncommit_intent=false\n");
});

test("a size that exceeds the workspace limit explains the refusal while preserving the restored cache", async () => {
  const env = environment({ INPUT_SIZE: "32GiB", "INPUT_FAIL-ON-ERROR": "true" });
  const lines = [];
  await runMount({
    environment: env,
    write: (line) => lines.push(line),
    mount: async () => ({
      mounted: true,
      source: "readonly",
      write_mode: "overlay",
      generation: 7,
      allocation_id: "a1",
      provisioned_size_bytes: 2 ** 30,
      workspace_capacity_bytes: 8 * 2 ** 30,
      publication: "refused",
      publication_refusal: "namespace_capacity",
    }),
  });
  assert.match(lines.join(""), /will not publish.*requested capacity is not guaranteed/);
  const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Read-only base capacity: 1 GiB/);
  assert.match(summary, /Workspace sticky disk capacity: 8 GiB/);
  assert.match(summary, /requested disk exceeds the entire workspace budget/);
  assert.equal(fs.readFileSync(env.GITHUB_STATE, "utf8"), "allocation_id=a1\ncommit_intent=false\n");
});

test("a confirmed host fallback reports the runner ceiling and omits writable capacity", async () => {
  const env = environment({ INPUT_SIZE: "32GiB" });
  await runMount({
    environment: env,
    mount: async () => ({
      mounted: false,
      source: "fallback",
      publication: "not_requested",
      fallback_reason: "host_limit",
      host_max_disk_bytes: 16 * 2 ** 30,
    }),
  });
  const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Runner disk limit: 16 GiB/);
  assert.match(summary, /This runner cannot fit/);
  assert.match(summary, /Writes: Runner-local disk/);
  assert.doesNotMatch(summary, /Provisioned capacity/);
});

test("Branch Protection consumers finalize auto mounts without publication", async () => {
  for (const response of [
    { mounted: true, source: "miss", allocation_id: "consumer-miss", publication: "not_requested" },
    {
      mounted: true,
      source: "readonly",
      generation: 1,
      allocation_id: "consumer-readonly",
      publication: "not_requested",
    },
  ]) {
    const env = environment();
    await runMount({ environment: env, mount: async () => ({ ...response, branch_protected: true }) });
    assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /Publication: Disabled by Branch Protection/);
    const state = fs
      .readFileSync(env.GITHUB_STATE, "utf8")
      .split("\n")
      .reduce((values, line) => {
        const [key, value] = line.split("=", 2);
        if (key) values[`STATE_${key}`] = value;
        return values;
      }, {});
    let body;
    await runFinalize({
      environment: { ...env, ...state },
      finalize: async (requestBody) => {
        body = requestBody;
        return { publication: "not_requested" };
      },
    });
    assert.deepEqual(body, { allocation_id: response.allocation_id, commit_intent: false });
    assert.equal(
      fs.readFileSync(env.GITHUB_STATE, "utf8"),
      `allocation_id=${response.allocation_id}\ncommit_intent=false\n`,
    );
  }
});

test("commit never finalizes a mounted allocation without publication", async () => {
  const env = environment({ INPUT_COMMIT: "never" });
  await runMount({
    environment: env,
    mount: async () => ({
      mounted: true,
      source: "miss",
      allocation_id: "allocation-1",
      publication: "not_requested",
    }),
  });
  assert.equal(fs.readFileSync(env.GITHUB_STATE, "utf8"), "allocation_id=allocation-1\ncommit_intent=false\n");
});

test("strict mount failures fail the action", async () => {
  await assert.rejects(
    runMount({
      environment: environment({ "INPUT_FAIL-ON-ERROR": "true" }),
      mount: async () => {
        throw new Error("unavailable");
      },
    }),
    /unavailable/,
  );
});

test("strict mode rejects a server fallback and resolves tilde paths", async () => {
  const env = environment({ "INPUT_FAIL-ON-ERROR": "true", INPUT_PATH: "~/.npm" });
  await assert.rejects(
    runMount({
      environment: env,
      mount: async () => ({ mounted: false, source: "fallback" }),
    }),
    /unavailable/,
  );
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), "mount-state=unmounted\n");
  assert.equal(fs.existsSync(env.GITHUB_STATE), false);
});

test("fallback responses never claim a mount or save an allocation", async () => {
  const env = environment();
  const fields = await runMount({
    environment: env,
    mount: async () => ({ mounted: true, source: "fallback", allocation_id: "allocation-1" }),
  });
  assert.equal(fields.mounted, false);
  assert.equal(fs.existsSync(env.GITHUB_STATE), false);
});

test("finalizes only a saved allocation and commits auto mode", async () => {
  const env = environment({ STATE_allocation_id: "allocation-1", STATE_commit_intent: "true" });
  let body;
  await runFinalize({
    environment: env,
    finalize: async (requestBody) => {
      body = requestBody;
      return { publication: "pending" };
    },
  });
  assert.deepEqual(body, { allocation_id: "allocation-1", commit_intent: true });
  assert.equal(await runFinalize({ environment: environment() }), null);
});

test("BuildKit names and ports are constrained before Docker executes", () => {
  assert.equal(builderName(environment({ INPUT_BUILDER_NAME: "cache.builder-1" })), "cache.builder-1");
  assert.throws(() => builderName(environment({ INPUT_BUILDER_NAME: "bad name" })), /invalid/);
  assert.equal(endpointFromPort("127.0.0.1:43210\n"), "tcp://127.0.0.1:43210");
  assert.throws(() => endpointFromPort("0.0.0.0:43210"), /loopback/);
});

test("BuildKit Docker failures identify the safe lifecycle stage", async () => {
  const execute = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stderr.emit("data", "sensitive daemon output");
      child.emit("close", 125);
    });
    return child;
  };
  let error;
  try {
    await run("docker", ["run"], { execute, operation: "BuildKit daemon start" });
  } catch (failure) {
    error = failure;
  }
  assert.ok(error);
  assert.equal(error.message, "BuildKit daemon start failed (exit code 125)");
  assert.doesNotMatch(error.message, /sensitive/);
});

// Reports a disk used to each of the given percentages in turn, then keeps reporting the last.
function diskUsage(...percentages) {
  let reading = 0;
  return (target) => {
    assert.equal(target, "/var/lib/buildkit");
    const { inodes, space } = percentages[Math.min(reading++, percentages.length - 1)];
    return { bsize: 4096, blocks: 1000, bfree: 1000 - space * 10, files: 1000, ffree: 1000 - inodes * 10 };
  };
}

// Runs the post step of a job whose builder started, and returns every command in order.
async function finalizeBuildkit({ commitIntent, pruneExitCode = 0, onStop = () => {}, write }) {
  const calls = [];
  const execute = (_command, args, options) => {
    assert.equal(options.env.BUILDX_CONFIG, "/runner/buildx-config");
    calls.push(args.join(" "));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      if (args[0] === "inspect") child.stdout.emit("data", "owner-1");
      if (args[0] === "buildx" && args[1] === "inspect") child.stdout.emit("data", "tcp://127.0.0.1:43210");
      if (args[0] === "stop") onStop();
      child.emit("close", args[1] === "prune" ? pruneExitCode : 0);
    });
    return child;
  };
  await runBuildkitFinalize({
    environment: environment({
      INPUT_PATH: "/var/lib/buildkit",
      STATE_allocation_id: "allocation-1",
      STATE_commit_intent: String(commitIntent),
      STATE_buildkit_buildx_config: "/runner/buildx-config",
      STATE_buildkit_builder: "cache",
      STATE_buildkit_builder_created: "true",
      STATE_buildkit_builder_endpoint: "tcp://127.0.0.1:43210",
      STATE_buildkit_container: "cache-daemon",
      STATE_buildkit_container_created: "true",
      STATE_buildkit_owner: "owner-1",
      STATE_buildkit_ready: "true",
    }),
    execute,
    statfs: diskUsage({ inodes: 80, space: 40 }, { inodes: 50, space: 25 }),
    write,
    finalize: async (body) => {
      calls.push(`finalize commit_intent=${body.commit_intent}`);
      return { publication: "pending" };
    },
  });
  return calls;
}

const BUILDKIT_STOP_CALLS = [
  'inspect --format {{ index .Config.Labels "io.luxorlabs.stickydisk.owner" }} cache-daemon',
  "buildx inspect cache",
  "stop --time 20 cache-daemon",
  "buildx rm cache",
  "rm cache-daemon",
];

test("BuildKit is pruned, then stops, before sticky disk finalization", async () => {
  assert.deepEqual(await finalizeBuildkit({ commitIntent: true }), [
    "buildx inspect --bootstrap cache",
    "buildx prune --builder cache --force --all --filter type=source.local",
    "buildx inspect --bootstrap cache",
    `buildx prune --builder cache --force --all --min-free-space ${750 * 4096}`,
    ...BUILDKIT_STOP_CALLS,
    "finalize commit_intent=true",
  ]);
});

test("a job that does not save its BuildKit cache skips the prune", async () => {
  assert.deepEqual(await finalizeBuildkit({ commitIntent: false }), [
    ...BUILDKIT_STOP_CALLS,
    "finalize commit_intent=false",
  ]);
});

test("a daemon that takes 59 seconds to stop does not lose the cache", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = await finalizeBuildkit({ commitIntent: true, onStop: () => t.mock.timers.tick(59_000) });
  assert.equal(calls.at(-1), "finalize commit_intent=true");
});

test("a prune that fails before saving only warns", async () => {
  const lines = [];
  const calls = await finalizeBuildkit({
    commitIntent: true,
    pruneExitCode: 1,
    write: (line) => lines.push(line),
  });
  assert.equal(calls.at(-1), "finalize commit_intent=true");
  assert.match(lines.join(""), /::warning::.*BuildKit cache prune failed \(exit code 1\)/);
});

test("a failed BuildKit cleanup finalizes without publication", async () => {
  const calls = [];
  const execute = (_command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (args[0] === "inspect") child.stdout.emit("data", "owner-1");
      if (args[0] === "buildx" && args[1] === "inspect") child.stdout.emit("data", "tcp://127.0.0.1:43210");
      child.emit("close", args[0] === "stop" ? 1 : 0);
    });
    return child;
  };
  const env = environment({
    STATE_allocation_id: "allocation-1",
    STATE_commit_intent: "true",
    STATE_buildkit_builder: "cache",
    STATE_buildkit_builder_created: "true",
    STATE_buildkit_builder_endpoint: "tcp://127.0.0.1:43210",
    STATE_buildkit_container: "cache-daemon",
    STATE_buildkit_container_created: "true",
    STATE_buildkit_owner: "owner-1",
    STATE_buildkit_ready: "true",
  });
  const buildxConfig = fs.mkdtempSync(path.join(env.RUNNER_TEMP, "stickydisk-buildx-failure-"));
  env.STATE_buildkit_buildx_config = buildxConfig;
  await assert.rejects(
    runBuildkitFinalize({
      environment: env,
      execute,
      finalize: async (body) => {
        calls.push(body);
        return { publication: "discarded" };
      },
    }),
    /cleanup/,
  );
  assert.deepEqual(calls, [{ allocation_id: "allocation-1", commit_intent: false }]);
  assert.equal(fs.existsSync(buildxConfig), false);
});

test("a builder name collision never removes user-owned Buildx metadata", async () => {
  const calls = [];
  let owner = "";
  const execute = (_command, args) => {
    calls.push(args.join(" "));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      const label = args.indexOf("--label");
      if (label >= 0) owner = args[label + 1].split("=")[1];
      if (args[0] === "port") child.stdout.emit("data", "127.0.0.1:43210\n");
      if (args[0] === "inspect") child.stdout.emit("data", owner);
      child.emit("close", args[0] === "buildx" && args[1] === "create" ? 1 : 0);
    });
    return child;
  };
  await assert.rejects(
    startBuilder({ environment: environment({ INPUT_BUILDER_NAME: "cache" }), execute }),
    /BuildKit builder registration failed \(exit code 1\)/,
  );
  assert.equal(
    calls.some((call) => call === "buildx rm cache"),
    false,
  );
  assert.equal(
    calls.some((call) => call.startsWith("rm --force")),
    false,
  );
  assert.equal(
    calls.some((call) => call.startsWith("stop --time 20")),
    true,
  );
});

test("a missing Docker daemon checks ownership without removing a container", async () => {
  const calls = [];
  const execute = (_command, args) => {
    calls.push(args.join(" "));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => child.emit("close", 1));
    return child;
  };
  await assert.rejects(
    startBuilder({ environment: environment({ INPUT_BUILDER_NAME: "cache" }), execute }),
    /BuildKit daemon start failed \(exit code 1\)/,
  );
  assert.deepEqual(calls.length, 2);
  assert.match(calls[0], /^run --detach --name cache-daemon-/);
  assert.match(calls[1], /^inspect --format/);
});

test("a timed-out Docker start cleans up its owned container", async () => {
  const calls = [];
  let owner;
  const execute = (_command, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    if (args[0] === "run") {
      owner = args[args.indexOf("--label") + 1].split("=")[1];
      return child;
    }
    queueMicrotask(() => {
      if (args[0] === "inspect") child.stdout.emit("data", owner);
      child.emit("close", 0);
    });
    return child;
  };
  await assert.rejects(startBuilder({ environment: environment(), execute, commandTimeoutMs: 10 }), /timed out/);
  assert.deepEqual(
    calls.map((args) => args[0]),
    ["run", "inspect", "stop", "rm"],
  );
});

test("post-job cleanup removes an owned container whose startup never completed", async () => {
  const calls = [];
  const execute = (_command, args) => {
    calls.push(args[0]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (args[0] === "inspect") child.stdout.emit("data", "owner-1");
      child.emit("close", 0);
    });
    return child;
  };
  await runBuildkitFinalize({
    environment: environment({
      STATE_allocation_id: "allocation-1",
      STATE_commit_intent: "true",
      STATE_buildkit_container: "cache-daemon",
      STATE_buildkit_owner: "owner-1",
    }),
    execute,
    finalize: async (body) => {
      assert.equal(body.commit_intent, false);
      calls.push("finalize");
      return { publication: "discarded" };
    },
  });
  assert.deepEqual(calls, ["inspect", "stop", "rm", "finalize"]);
});

test("a partial BuildKit start finalizes without publication", async () => {
  let body;
  await runBuildkitFinalize({
    environment: environment({ STATE_allocation_id: "allocation-1", STATE_commit_intent: "true" }),
    finalize: async (requestBody) => {
      body = requestBody;
      return { publication: "discarded" };
    },
  });
  assert.deepEqual(body, { allocation_id: "allocation-1", commit_intent: false });
});

test("guest BuildKit E2E options require trusted absolute state paths", () => {
  assert.deepEqual(guestOptions(["--state-path", "/mnt/sticky/buildkit", "--mode", "publisher", "--expect", "cold"]), {
    "state-path": "/mnt/sticky/buildkit",
    mode: "publisher",
    expect: "cold",
  });
  assert.throws(
    () => guestOptions(["--state-path", "relative", "--mode", "publisher", "--expect", "cold"]),
    /absolute/,
  );
  assert.throws(() => guestOptions(["--state-path", "/mnt/sticky", "--mode", "writer", "--expect", "cold"]), /mode/);
});

function buildkitStartExecute(calls) {
  return (_command, args) => {
    calls.push(args.join(" "));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (args[0] === "port") child.stdout.emit("data", "127.0.0.1:43210\n");
      child.emit("close", 0);
    });
    return child;
  };
}

test("a BuildKit mount asks for a writable copy", async () => {
  let mountRequest;
  await runBuildkitMount({
    environment: environment({ INPUT_BUILDER_NAME: "cache", INPUT_SIZE: "512MiB" }),
    mount: async (requestBody) => {
      mountRequest = requestBody;
      return { mounted: true, source: "hit", allocation_id: "allocation-1", publication: "not_requested" };
    },
    execute: buildkitStartExecute([]),
    statfs: () => ({ blocks: 1000n, bsize: 4096n }),
  });
  assert.equal(mountRequest.writable_copy, true);
  assert.equal(mountRequest.size_bytes, 536870912);
});

test("BuildKit config renders a time and size policy with optional parallelism", () => {
  assert.equal(
    renderBuildkitConfig({ keepDuration: "48h", keepBytes: 1024, maxParallelism: 2 }),
    '[worker.oci]\nmax-parallelism = 2\n[[worker.oci.gcpolicy]]\nall = true\nkeepDuration = "48h"\nkeepBytes = 1024\n',
  );
  assert.equal(
    renderBuildkitConfig({ keepDuration: "192h", keepBytes: null, maxParallelism: null }),
    '[worker.oci]\n[[worker.oci.gcpolicy]]\nall = true\nkeepDuration = "192h"\n',
  );
  assert.match(
    renderBuildkitConfig(
      { keepDuration: "192h", keepBytes: null, maxParallelism: null },
      '[registry."docker.io"]\nmirrors = ["192.168.21.57:6990"]\n',
    ),
    /^\[registry\."docker\.io"\]\nmirrors = \["192\.168\.21\.57:6990"\]\n\n\[worker\.oci\]/,
  );
  assert.throws(
    () => renderBuildkitConfig({ keepDuration: "192h" }, "[worker.oci]\ngc = true\n"),
    /already defines worker.oci/,
  );
});

test("remote Buildx registration uses isolated client config and preserves the runner registry mirror", async () => {
  const env = environment({ INPUT_BUILDER_NAME: "cache" });
  const hostConfigPath = path.join(env.RUNNER_TEMP, "host-buildkitd.toml");
  fs.writeFileSync(hostConfigPath, '[registry."docker.io"]\nmirrors = ["192.168.21.57:6990"]\n');
  const calls = [];
  let owner = "";
  const execute = (_command, args, options) => {
    calls.push({ args, env: options.env });
    const label = args.indexOf("--label");
    if (label >= 0) owner = args[label + 1].split("=")[1];
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (args[0] === "port") child.stdout.emit("data", "127.0.0.1:43210\n");
      if (args[0] === "inspect") child.stdout.emit("data", owner);
      if (args[0] === "buildx" && args[1] === "inspect") child.stdout.emit("data", "tcp://127.0.0.1:43210");
      child.emit("close", 0);
    });
    return child;
  };
  await startBuilder({ environment: env, execute, hostConfigPath });
  const create = calls.find(({ args }) => args[0] === "buildx" && args[1] === "create");
  assert.ok(create.env.BUILDX_CONFIG.startsWith(env.RUNNER_TEMP));
  assert.ok(fs.existsSync(create.env.BUILDX_CONFIG));
  assert.equal(fs.readFileSync(env.GITHUB_ENV, "utf8"), `BUILDX_CONFIG=${create.env.BUILDX_CONFIG}\n`);
  const runArgs = calls[0].args;
  const volume = runArgs[runArgs.lastIndexOf("--volume") + 1];
  const configPath = volume.split(":")[0];
  assert.match(fs.readFileSync(configPath, "utf8"), /mirrors = \["192\.168\.21\.57:6990"\]/);
  const state = Object.fromEntries(
    fs
      .readFileSync(env.GITHUB_STATE, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=", 2).map((value, index) => (index === 0 ? `STATE_${value}` : value))),
  );
  await stopBuilder({ environment: { ...env, ...state }, execute });
  const cleanup = calls.find(({ args }) => args[0] === "buildx" && args[1] === "rm");
  assert.equal(cleanup.env.BUILDX_CONFIG, create.env.BUILDX_CONFIG);
  assert.equal(fs.existsSync(create.env.BUILDX_CONFIG), false);
});

test("the BuildKit daemon mounts a config sized to the sticky disk by default", async () => {
  const calls = [];
  const env = environment({
    INPUT_BUILDER_NAME: "cache",
    INPUT_PATH: "/var/lib/buildkit",
    "INPUT_MAX-PARALLELISM": "3",
  });
  await startBuilder({
    environment: env,
    execute: buildkitStartExecute(calls),
    statfs: (target) => {
      assert.equal(target, "/var/lib/buildkit");
      return { blocks: 1000n, bsize: 4096n };
    },
  });
  const runCall = calls[0].split(" ");
  const configVolume = runCall[runCall.indexOf("--volume", runCall.indexOf("--volume") + 1) + 1];
  const [file, mount, mode] = configVolume.split(":");
  assert.equal(mount, "/etc/buildkit/buildkitd.toml");
  assert.equal(mode, "ro");
  assert.ok(file.startsWith(env.RUNNER_TEMP), "config lives in RUNNER_TEMP");
  assert.deepEqual(runCall.slice(runCall.indexOf("--addr")), [
    "--addr",
    "tcp://0.0.0.0:1234",
    "--config",
    "/etc/buildkit/buildkitd.toml",
  ]);
  assert.ok(
    fs
      .readFileSync(file, "utf8")
      .endsWith(
        `[worker.oci]\nmax-parallelism = 3\n[[worker.oci.gcpolicy]]\nall = true\nkeepDuration = "${DEFAULT_GC_KEEP_DURATION}"\nkeepBytes = ${Math.floor(4096000 * 0.9)}\n`,
      ),
  );
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /GC keep duration: 192h/);
});

test("explicit BuildKit GC inputs win and invalid ones fail before the daemon starts", async () => {
  const calls = [];
  const env = environment({
    INPUT_BUILDER_NAME: "cache",
    "INPUT_GC-KEEP-DURATION": "24h",
    "INPUT_GC-KEEP-BYTES": "5000",
  });
  await startBuilder({
    environment: env,
    execute: buildkitStartExecute(calls),
    statfs: () => ({ blocks: 1n, bsize: 1n }),
  });
  const runCall = calls[0].split(" ");
  const file = runCall[runCall.indexOf("--volume", runCall.indexOf("--volume") + 1) + 1].split(":")[0];
  assert.match(fs.readFileSync(file, "utf8"), /keepDuration = "24h"\nkeepBytes = 5000\n$/);
  for (const invalid of [
    { "INPUT_GC-KEEP-DURATION": "8 days" },
    { "INPUT_GC-KEEP-BYTES": "-1" },
    { "INPUT_MAX-PARALLELISM": "0" },
  ]) {
    const rejected = [];
    await assert.rejects(
      startBuilder({
        environment: environment({ INPUT_BUILDER_NAME: "cache", ...invalid }),
        execute: buildkitStartExecute(rejected),
      }),
      /Input /,
    );
    assert.deepEqual(rejected, [], "no daemon starts with an invalid GC input");
  }
});

test("a nearly full BuildKit disk is pruned before the build", async () => {
  const full = { inodes: 80, space: 40 };
  const cases = [
    { name: "inodes over 70% go down to 50%", usage: [full, { inodes: 50, space: 25 }], minFreeBlocks: [750] },
    {
      name: "space over 80% goes down to 70%",
      usage: [
        { inodes: 10, space: 90 },
        { inodes: 10, space: 70 },
      ],
      minFreeBlocks: [300],
    },
    {
      name: "the larger excess wins",
      usage: [
        { inodes: 80, space: 90 },
        { inodes: 50, space: 56 },
      ],
      minFreeBlocks: [437.5],
    },
    {
      name: "a prune that frees space but no inodes is repeated",
      usage: [full, { inodes: 80, space: 20 }, { inodes: 50, space: 12 }],
      minFreeBlocks: [750, 875],
    },
    {
      name: "a disk that stays full warns after five rounds",
      usage: [full],
      minFreeBlocks: [750, 750, 750, 750, 750],
      warnings: ["::warning::The BuildKit cache disk is still nearly full after 5 prunes; it may need a larger size\n"],
    },
    { name: "a disk at both limits is left alone", usage: [{ inodes: 70, space: 80 }], minFreeBlocks: [] },
  ];
  for (const { name, usage, minFreeBlocks, warnings = [] } of cases) {
    const calls = [];
    const lines = [];
    await startBuilder({
      environment: environment({
        INPUT_BUILDER_NAME: "cache",
        INPUT_PATH: "/var/lib/buildkit",
        "INPUT_GC-KEEP-BYTES": "1",
      }),
      execute: buildkitStartExecute(calls),
      statfs: diskUsage(...usage),
      write: (line) => lines.push(line),
    });
    const afterStart = calls.slice(calls.findIndex((call) => call.startsWith("buildx create")) + 1);
    const expected = minFreeBlocks.flatMap((blocks) => [
      "buildx inspect --bootstrap cache",
      `buildx prune --builder cache --force --all --min-free-space ${blocks * 4096}`,
    ]);
    assert.deepEqual(afterStart, expected, name);
    assert.deepEqual(lines, warnings, name);
  }
});

test("a prune that fails before the build, or runs for two minutes, only warns", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const { onPrune, warning } of [
    { onPrune: (child) => child.emit("close", 1), warning: "BuildKit cache prune failed (exit code 1)" },
    {
      onPrune: (child) => {
        t.mock.timers.tick(119_999);
        assert.equal(child.killed, false);
        t.mock.timers.tick(1);
        assert.equal(child.killed, true);
      },
      warning: "BuildKit cache prune timed out",
    },
  ]) {
    const lines = [];
    const start = buildkitStartExecute([]);
    const name = await startBuilder({
      environment: environment({ INPUT_BUILDER_NAME: "cache", INPUT_PATH: "/var/lib/buildkit" }),
      execute: (command, args) => {
        if (args[1] !== "prune") return start(command, args);
        const child = new EventEmitter();
        child.killed = false;
        child.kill = () => {
          child.killed = true;
        };
        setImmediate(onPrune, child);
        return child;
      },
      statfs: diskUsage({ inodes: 80, space: 40 }),
      write: (line) => lines.push(line),
    });
    assert.equal(name, "cache");
    assert.deepEqual(lines, [`::warning::${warning}\n`]);
  }
});

test("a disabled key is an explicit safe fallback", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: "sticky disk key is disabled", code: "key_disabled" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  const env = environment();
  const fields = await runMount({ environment: env, fetchImpl, sleep: async () => {} });
  assert.equal(fields.source, "fallback");
  assert.equal(fields.mounted, false);
  assert.match(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), /source=fallback/);
});

test("mount retries preserve ambiguity, elapsed backoff and request identity", async () => {
  const env = environment();
  const event = fc.constantFrom(408, 409, 429, 503, "disconnect", "invalid", "pending", "assignment");
  await fc.assert(
    fc.asyncProperty(fc.array(event, { maxLength: 15 }), fc.integer({ min: 0, max: 10 }), async (events, retries) => {
      let ambiguous = false;
      let attempts = 0;
      let expectedDelay = 0;
      let clock = 0;
      const keys = [];
      const queue = [...events];
      const pending = request(
        "/v1/stickydisk/mount",
        {},
        {
          environment: env,
          retry: { retries },
          now: () => clock,
          random: () => 0,
          sleep: async (ms) => {
            clock += ms;
          },
          fetchImpl: async (_, { headers }) => {
            keys.push(headers["Idempotency-Key"]);
            const next = queue.shift();
            if (next === undefined) return Response.json({ code: "allocation_disabled" }, { status: 403 });
            ambiguous ||= next !== 429 && next !== "assignment";
            if (next === "pending" || next === "assignment") {
              expectedDelay += ASSIGNMENT_MIN_DELAY_MS;
              return Response.json(
                { error: next === "pending" ? "sticky disk mount is pending" : "waiting" },
                { status: 425 },
              );
            }
            if (attempts < retries) {
              expectedDelay += Math.min(DEFAULT_RETRY_POLICY.maxDelayMs, DEFAULT_RETRY_POLICY.delayMs * 2 ** attempts);
            }
            attempts++;
            if (next === "disconnect") throw new Error("disconnected");
            if (next === "invalid") return Response.json({});
            return new Response("", { status: next });
          },
        },
      );
      await assert.rejects(pending, (error) => {
        if (ambiguous) assert.ok(error instanceof StickyDiskAmbiguousMountError);
        else if (attempts <= retries) assert.ok(error instanceof StickyDiskSafeFallbackError);
        else assert.ok(error instanceof StickyDiskError);
        return true;
      });
      assert.equal(attempts, Math.min(retries + 1, events.filter((e) => e !== "pending" && e !== "assignment").length));
      assert.equal(clock, expectedDelay);
      assert.match(keys[0], /^[a-f0-9]{64}$/);
      assert.equal(new Set(keys).size, 1);
    }),
  );
});

test("pending assignments consume only their applicable time budget", async () => {
  const env = environment();
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 12 }), async (ambiguous, seconds) => {
      let clock = 0;
      const budget = ambiguous ? MOUNT_RECOVERY_RETRY_BUDGET_MS : ASSIGNMENT_RETRY_BUDGET_MS;
      const step = Math.min(seconds * 1000, ASSIGNMENT_MAX_DELAY_MS);
      const pending = request(
        "/v1/stickydisk/mount",
        {},
        {
          environment: env,
          now: () => clock,
          random: () => 0,
          sleep: async (ms) => {
            clock += ms;
            if (clock > budget) throw new Error("assignment exceeded its deadline");
          },
          fetchImpl: async () =>
            Response.json(
              { error: ambiguous ? "sticky disk mount is pending" : "waiting" },
              { status: 425, headers: { "retry-after": String(seconds) } },
            ),
        },
      );
      await assert.rejects(pending, ambiguous ? StickyDiskAmbiguousMountError : StickyDiskSafeFallbackError);
      assert.equal(clock, Math.floor(budget / step) * step);
    }),
  );
});

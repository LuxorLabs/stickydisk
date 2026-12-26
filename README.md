# Sticky disk action

`LuxorLabs/stickydisk@v1` mounts a workspace-scoped cache path on a compatible Luxor runner.
Your workspace must have runner sticky disks enabled.
The runner supplies a session capability through its environment.
The action does not accept storage names, pool identifiers, or other storage access details.

```yaml
- uses: LuxorLabs/stickydisk@v1
  with:
    key: npm-cache
    path: ~/.npm
```

`commit` defaults to `auto` and asks the control plane to publish after a successful job.
Set it to `never` when a job should read the published cache without publishing its own writes.
Failed requests to the cache service are retried with exponential backoff.
`retries` sets how many retries follow the first attempt (default `2`), `retry-delay` the wait before the first retry (default `150ms`, doubling each time), `retry-max-delay` the longest wait (default `5s`), and `attempt-timeout` the longest a single request may take (default `35s` for the mount, `5s` for finalization).
When the retries run out, or the service reports degraded storage, the job continues uncached with `source=fallback` unless `fail-on-error` is `true`.
An unconfirmed mount is never finalized, so the service cannot publish it.

```yaml
- uses: LuxorLabs/stickydisk@v1
  with:
    key: npm-cache
    path: ~/.npm
    retries: 1
    attempt-timeout: 4s
```

Storage loss after attachment can cancel the owning job to prevent publication of damaged cache data.

The action writes `mounted`, `mount-state`, `source`, and `generation` outputs.
When a mount request fails with `fail-on-error: true`, only `mount-state` is available to subsequent steps that run after failure.
When `mount-state` is `unmounted`, the job can use the requested path for a local cache.
When it is `unknown`, use a separate directory because a mount may still complete at the requested path.
Its job summary shows where writes go, requested and provisioned capacity when known, available space, how many files the disk holds of the number it can (when writes go to the sticky disk), mount mode, generation, fallback reason, previous candidate outcome, and publication state.
When storage cannot take a new version, the job still mounts the cache and the action warns that its changes will not be published, naming the reason.

## Size a disk for each key

Use `size` on `LuxorLabs/stickydisk@v1` or `LuxorLabs/stickydisk/buildkit@v1` to request a writable disk for one mount.
Omit it to use the workspace default. Give a positive whole number followed by `MiB` or `GiB`, such as `512MiB` or `32GiB`.
Invalid inputs fail the step before the mount. Allow room for filesystem metadata and temporary build files.

For a Rust workspace, give compiler output more space than the Cargo registry. Mount both directories after checkout and before running Cargo.

```yaml
- uses: LuxorLabs/stickydisk@v1
  with:
    key: cargo-registry-v1
    path: ~/.cargo/registry
    size: 4GiB

- uses: LuxorLabs/stickydisk@v1
  with:
    key: rust-target-v1
    path: target
    size: 32GiB

- run: cargo build --workspace
```

With Branch Protection enabled, a default-branch push can publish its changes after a successful job.
A pull request reads the selected generation at its existing size and writes to a private overlay on the runner.
If the key has no generation, the pull request uses an empty local directory.
BuildKit and `/nix` use a private writable copy when restoring a generation for a job that cannot publish.
These private writes are discarded when the job ends.

Use a consistent size across workflows sharing a key. When you request more space, the runner tries to grow a copy of the selected generation.
If growth fails safely or you request less space, the runner starts with an empty disk. Omitting `size` can have the same effect if the workspace default is smaller.
The previous generation stays selected until a new generation is successfully published.

Each publisher reserves its full requested size against the workspace's sticky disk and overall storage budgets.
Retained generations and concurrent publishers also use that budget.
When a reservation is refused, a regular mount can still restore a generation through an overlay or use an empty local directory.
BuildKit and `/nix` publishers that requested a size use an empty local directory on refusal. These jobs cannot publish.
Check the summary for the write location and available space. Reduce the request, free space or ask support to raise the workspace limit.

A disk can also run out of files (inodes) while space is still free, which fails writes with the same "no space left on device".
The summary shows the files in use and says so from 90%.
Remove files before the job's work rather than after it, since a failed job's changes are not saved; a larger disk has room for more files.
If the runner cannot fit a writable disk or a private copy exceeds the workspace's sticky disk budget, the action falls back locally or fails with `fail-on-error: true`.

## Keep BuildKit builds from filling the disk

`LuxorLabs/stickydisk/buildkit@v1` prunes the least recently used build cache when a disk is nearly full, before the build and again before a publishing job saves.
It starts above 70% of inodes (the limit on the number of files) or 80% of space, and prunes down to about 50% and 70%.
This can remove cache that `gc-keep-duration` or `gc-keep-bytes` would keep. A failed prune only adds a warning to the job.
If builds still run out of space, request a larger `size`.

## Releases

Use `LuxorLabs/stickydisk@v1` in workflows to follow version 1 releases.
Release tags such as `v1.0.1` are immutable; the `v1` tag advances with each version 1 release.
Pin an immutable release tag or commit SHA when you need a fixed version.

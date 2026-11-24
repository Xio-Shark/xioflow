# Contributing

Thanks for helping make agent process execution less guessy. This repository is deliberately small: one package, no runtime dependencies, and tests that assert real process behaviour.

## Development

```bash
git clone https://github.com/Xio-Shark/xioflow.git
cd xioflow
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm verify:package   # packs, installs into a clean project, runs the embedder checks
```

- Node.js >= 22.13 (the store uses `node:sqlite` without a flag). CI covers Node 22.13 and 24.
- Linux and macOS. Windows is not supported; the driver reports that honestly instead of pretending.
- `pnpm verify:package` is the gate that matters for consumers: it proves the packed tarball works when installed, not just from source.
- `XIOFLOW_SMOKE_DRIVER=reaper pnpm verify:package` runs the same installed-package checks with the native driver. Node-driver OS observation tests require a host that permits `ps`; macOS confinement tests additionally require permission to apply `sandbox-exec` profiles. Report restricted-host failures explicitly rather than counting them as passes.
- `XIOFLOW_SOAK_DRIVER=reaper XIOFLOW_SOAK_SECONDS=30 node scripts/agent-soak.mjs` exercises cancellation, queue limits and journal faults with the native driver. The default driver is Node; delegated Linux hosts can select `cgroup`. Finite runs do not establish indefinite stability.

## What a change has to satisfy

1. **Facts over guesses.** A new state must come from an observable fact (exit status, driver confirmation, store record). Do not add a fallback that turns "unknown" into "fine".
2. **Failures stay visible.** Errors are returned, recorded, or thrown — never swallowed to make a test pass.
3. **Contract coverage.** If you change supervisor or driver behaviour, extend `src/testing/contract-suite.ts` (the suite every embedding runtime runs) and `scripts/pack-smoke/consumer.mjs`.
4. **No new runtime dependencies.** The package intentionally has zero.
5. **Surgical diffs.** Match the surrounding style; skip unrelated reformatting.

## Pull requests

- One behaviour change per PR, with the commands you ran and their real output in the description.
- If the public API changes, update the [English guide](docs/GUIDE.md), [Chinese guide](docs/GUIDE.zh-CN.md), `CHANGELOG.md`, and the [architecture mapping notes](docs/ARCHITECTURE.md).
- Please do not bump the version or push tags in a feature PR.

## Releases

Releases are tag-driven and token-free:

1. Maintainer bumps `version` in `package.json`, moves the changelog entries out of `Unreleased`, and merges to `main`.
2. Push the matching tag: `git tag v0.1.5 && git push origin v0.1.5`.
3. `.github/workflows/release.yml` re-runs typecheck, tests and the pack smoke test, refuses a tag that disagrees with `package.json`, and creates the GitHub Release from the tag.
4. The npm upload runs only when the repository variable `NPM_TRUSTED_PUBLISHING_ENABLED` is `true` — set after the one-time npm Trusted Publisher setup (npmjs.com → package settings → Trusted Publisher → GitHub Actions: `Xio-Shark` / `xioflow` / `release.yml`). Then the job publishes with `--provenance` and verifies the version and its attestation on the registry.

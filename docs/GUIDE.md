# @xioflow/kernel guide

[English](./GUIDE.md) | [简体中文](./GUIDE.zh-CN.md)

[![CI](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@xioflow/kernel.svg)](https://www.npmjs.com/package/@xioflow/kernel)
[![Node](https://img.shields.io/badge/Node.js-22.13%2B-green.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](../LICENSE)
[![Docs (EN)](https://img.shields.io/badge/spec-ARCHITECTURE.en.md-informational.svg)](./ARCHITECTURE.en.md)
[![Docs (ZH)](https://img.shields.io/badge/spec-ARCHITECTURE.md-informational.svg)](./ARCHITECTURE.md)

A supervised execution kernel for AI agent runtimes. Zero runtime dependencies. (See [Architecture & Protocol Specification (EN)](./ARCHITECTURE.en.md) / [中文规范](./ARCHITECTURE.md)).

The kernel provides a common execution foundation for independently built agent products:
domain ownership, operation identity, resource arbitration, process lifecycle,
workspace transactions and recoverable evidence. Models, prompts, application tools
and authorization policy belong to the host. Evaluation focuses on correctness under
failure, isolation between tasks and reproducible recovery.

Agent runtimes usually call `spawn()` (or `exec()`) and hope for the best. When the host crashes mid-tool-call, or a cancel cannot be confirmed, they are left with **orphan processes**, **double-applied side effects**, and **no honest record of what actually happened**. This kernel makes those states first-class instead of silent: an operation whose outcome cannot be determined is `indeterminate` and keeps its leases; a stop the driver cannot confirm is never a fake success.

[xiocode](https://github.com/Xio-Shark/xiocode), the reference distribution, runs its supervised commands on this kernel by default — the conformance suite below is what made that switch safe to make.

Besides one-shot commands, the kernel supervises long-running services (MCP stdio servers, dev servers), makes operations idempotent by `opId` for durable engines (Temporal, LangGraph), and snapshots, rolls back and forks the workspace so an agent's file changes can be undone per step.

You can embed the OS Medium directly (`connectWorkspace`, `KernelMedium`, `@xioflow/kernel/surface`), embed the low-level `ProcessSupervisor`, serve MCP (`xioflow mcp`), or use the CLI gateway (`xio wrap`) to supervise existing coding agents (`claude`, `codex`, `gemini`, `opencode`, `qwen`, `xio`) without modifying their code:

```bash
# Check host readiness (native reaper, confinement drivers, cgroup v2, git)
npx @xioflow/kernel doctor

# Supervise an existing agent's child processes and cache LLM turns locally
npx @xioflow/kernel wrap -- claude -p "Refactor subtotal helpers"

# Run inside an isolated git-shadow worktree and apply only if the test gate passes
npx @xioflow/kernel wrap --shadow --gate "pnpm test" -- codex exec "Fix failing parser test"

# Run multiple agents in parallel worktrees and merge non-conflicting changes
npx @xioflow/kernel race --mode merge --gate "pnpm test" -- "claude -p 'task A'" "codex exec 'task B'"

# Inspect recorded turns, snapshots, and processes, or branch from step N
npx @xioflow/kernel trace <runId>
npx @xioflow/kernel fork <runId> --at-step 4 -- gemini -p "Continue from step 4"

# Clean expired artifacts, unreferenced output blobs, and orphaned forks
npx @xioflow/kernel prune
```

The root package surface exports at most **15 orthogonal runtime symbols** (`connectWorkspace`, `KernelMedium`, `SessionView`, `ExecutionDomain`, `ProcessSupervisor`, `RecoveryEngine`, platform/confinement drivers, and locking errors). Model-facing tool adapters live at `@xioflow/kernel/surface` (`run`, `edit`, `inspect`, `branch`).

## Architecture layers & maturity

| Tier | Modules / entry points | Maturity & boundary |
| --- | --- | --- |
| **Core execution kernel** | `ExecutionDomain`, `ProcessSupervisor`, `RecoveryEngine`, `NodePlatformDriver`, `ReaperPlatformDriver`, `CgroupPlatformDriver`, `GitShadowSnapshotDriver`, confinement drivers | Strongest guarantee tier; covered by the shared contract suite, crash-point matrix (`tests/fault/crash-matrix.test.ts`), and TLA+ model (`spec/tla/`). |
| **OS Medium, Micro-Arbiter & CLI wrap** | `KernelMedium`, `SessionView`, `connectWorkspace` / `WorkspaceArbiterServer`, `@xioflow/kernel/surface`, `@xioflow/kernel/wrap`, `xio wrap` / `race` / `trace` / `fork` / `mcp` | Active pre-1.0 product layer on top of the core kernel. `xio wrap` adapts to external CLI env/config/timeout conventions; see [Current implementation contract](../spec/current-contract.md). |
| **XIO-ISA (preview, frozen scope)** | `@xioflow/kernel/isa`, `xio plan` / `xio execute`, MCP `execute` | Preview only (`workspace.snapshot`, `workspace.rollback`, `control.status`, `control.health`); other opcodes and transactions return `unsupported`. |
| **Research & evaluation prototypes** | `audit/` (fault bench, `audit/writeback/`, `audit/interaction/`, `audit/paper/`), `benchmarks/` | Not shipped in npm and not part of the stable kernel ABI. |

## 5-minute path

The XIO-ISA SDK is available as a **preview** at `@xioflow/kernel/isa`.
`xio plan --input program.json` (or `--input -` for stdin) checks a Program
without acquiring a domain. Without host policy this is structural planning,
not permission to execute. `xio execute` and the MCP `execute` tool return
`unsupported` for side effects without an explicit host binding. The current
durable binding supports `workspace.snapshot`, `workspace.rollback`,
`control.status` and `control.health`;
other opcodes and transaction mode remain unsupported. The CLI and MCP adapters
also expose the existing tools. See the
[preview adapter evidence](../audit/reports/isa-adapter-preview-2026-11-03.md).

The host must bind the domain/supervisor/workspace and supply a persisted
capability. `programId` identifies an existing Run; side effects require it to
be running. The adapters do not sign capabilities, create replacement Runs or
reopen terminal Runs. MCP hosts can use `isaOnly: true` for an execute-only
server that does not acquire a domain at startup. Cancellation prevents pending
or later ISA dispatch; an already dispatched snapshot waits for its actual
result. The standalone CLI has no automatic side-effect binding.

Follow the [installation steps](../README.en.md#1-install-and-check-the-host) for a
release or the build from this checkout.

Then supervise your first command — one call, bounded output, causal tracking:

```js
import { KernelMedium } from '@xioflow/kernel';

const medium = await KernelMedium.open('/path/to/workspace');
const result = await medium.exec({ cmd: 'npm test' });
console.log(result.status, result.exitCode, result.stdout);
await medium.close();
```

For multiple concurrent clients or editors sharing one workspace ledger, use `connectWorkspace('/path/to/workspace')` (auto-connects via the workspace UDS Micro-Arbiter). To inspect host driver and confinement readiness before integrating, run `npx @xioflow/kernel doctor`.

Then pick the integration that matches what you are building:

[`examples/`](../examples/README.md) holds five runnable integrations. Each links the kernel via `file:../../`, so it tests the checked-out source rather than the npm release:

| Example | You are building | Demonstrates |
|---|---|---|
| [`replace-subprocess-wrapper`](../examples/replace-subprocess-wrapper) | A coding agent replacing its `child_process.spawn` wrapper | Why naive `spawn + timeout` leaks orphans and loses output tails — measured against `KernelMedium.exec` |
| [`temporal-activity`](../examples/temporal-activity) | A Temporal worker with OS side-effecting activities | At-most-once activities across worker crash and retry via `opId` |
| [`langgraph-node`](../examples/langgraph-node) | A LangGraph.js graph whose nodes run commands | Checkpoint resume without re-executing a command node |
| [`mcp-stdio-transport`](../examples/mcp-stdio-transport) | An MCP client supervising stdio servers | `startService` with a `Transport` implementation over the kernel |
| [`rail-gated-wrap`](../examples/rail-gated-wrap) | External agents gated by `rail` in a shadow worktree | `runInVirtualWorkspace` + `rail verify` gate and supervised `rail mcp` with 0 orphan leaks |

Prerequisites: Node.js >= 22.13 and a built kernel checkout (`pnpm install && pnpm build` at the repository root). See [examples/README.md](../examples/README.md) for per-example verification dates, contract mappings, and install notes (`npm install` vs `pnpm install --ignore-workspace`).

## Guarantees

| Guarantee | Mechanism |
| --- | --- |
| No fake running | Admission check, then the operation intent is persisted to SQLite, then the process is spawned. A spawn that fails is recorded as `failed` (exit code 127); it never appears as `running`. |
| No blind replay | An operation whose outcome cannot be determined is recorded as `indeterminate`, keeps its exclusive leases, and is never auto-retried on restart. |
| No premature release | Exclusive resource leases are released only after the platform driver confirms the process is gone. An unconfirmed stop keeps the lease and escalates to `indeterminate`. |
| No silent output loss | In-memory output is capped by `maxOutputBytes` (default 10 MiB); each stream is spilled under `<domain>/artifacts/`, `fsync`ed, and hashed. IDs are opaque keys: ordinary IDs keep readable filenames; other IDs are encoded into a safe basename. Truncation is reported per stream with references, byte counts and hashes; a collision or storage failure is reported as `spillError`. |
| No implicit environment | `envWhiteList` is exact: whatever you pass is what the child gets, with no injected `PATH`. Without a whitelist the child inherits `process.env`, unless you pass `inheritEnv: false` to get an empty environment. |
| Honest process-tree settlement | Termination escalates SIGINT to SIGTERM to SIGKILL across the process group, then re-enumerates descendants. Escaped executable survivors produce `cannot_determine` with `residualPids`; missing observation or unknown pipe holders remain `indeterminate`. On Linux, observed zombies are preserved as `unreapedPids`: confirmed stopping does not claim PID disappearance or a successful parent `waitpid`. `treeSettlement: 'empty'` requires driver proof; legacy `reaped` records stop intervention and must be read together with unreaped facts; `unverified` preserves the observation boundary. |
| No blind retry | Resubmitting an `opId` with the same input fingerprint joins the in-flight execution or replays the recorded result (`replayed: true`); an `indeterminate` result is returned as-is and never re-executed. A different fingerprint throws `OperationIdConflictError`. |
| No out-of-scope rollback | A rollback only rewrites and deletes files inside the snapshot's declared roots, never touches ignored files unless they were captured, and is verified by fingerprint. `coverage: 'complete'` is claimed only when every operation since the snapshot ran under a confinement driver and ignored files are accounted for: they were in the snapshot, or a manifest proves they are unchanged. Otherwise the result says `non_ignored` or `declared_roots`, with the reasons in `coverageBasis`. |
| No split brain | A domain has one active owner, held by an exclusive lock file plus a heartbeat lease. Stale owners are fenced by an epoch counter; their writes are rejected. |
| One arbiter per domain | Multiple supervisor entry points share in-flight operations, read tracking, service ownership and the workspace commit queue. Same-ID calls join the original execution, and cancellation uses its original driver. |
| No guessed artifact ownership | Existing files are never overwritten during artifact creation. Immediate cleanup checks the created file's identity; garbage collection requires a journaled ownership record and retains unknown files. |
| No invented process or resource facts | Failed process observation does not become an empty tree or a confirmed stop. Failed metric sampling is reported as `resourceSamplingError`, and unknown peaks are omitted. Soft measured limits fail closed when their observation is lost; observe-only failures remain visible without stopping the command. |

Recovery needs durable launch evidence: a missing process identity proves the
command was not released only when its `intent_registered` record includes
`spawnGated: true`. Non-gated launches and legacy records without that evidence
remain `indeterminate` with leases retained, even if the replacement driver supports
gating. Same-ID submission replays the recorded result; it does not execute again.
See [recovery boundaries and migration](../spec/current-contract.md#crash-recovery-and-launch-evidence).

## Requirements

- Node.js >= 22.13 (`node:sqlite` without a flag). CI covers Node 22.13 and 24 on Ubuntu and macOS. `node:sqlite` is still marked experimental upstream, so Node prints an `ExperimentalWarning`; that is expected.
- Linux and macOS. The default driver enumerates descendants with `ps(1)` and terminates POSIX process groups; the optional native reaper holds the whole tree instead, and on Linux the cgroup v2 driver contains it and enforces hard memory and process limits (see [Holding the process tree](#holding-the-process-tree)).
- Snapshots need `git` on `PATH` and a git working tree. Kernel write confinement uses `sandbox-exec` (macOS) and `landlock`, `bubblewrap`, or `srt` (Linux) when enabled (`exec({ confinement: true })`).
- Windows is not supported. There the driver reports `processGroupKill: false` and `descendantEnumeration: 'none'` rather than pretending it can contain processes.
- Single-writer domain lock + optional shared UDS Micro-Arbiter: `ExecutionDomain.acquire` enforces one owning process per domain (`DomainLockedError` on collision). For multi-client IDE/CLI/sub-agent sharing on one workspace without lock contention, `connectWorkspace()` (`mode: 'auto'`) spawns or attaches to an on-demand `0600` UDS Micro-Arbiter (`WorkspaceArbiterServer` / `WorkspaceArbiterClient`) that coordinates `SessionView` causal reads and auto-exits when idle.
- WSL2: the full contract suite passes on WSL2 Ubuntu (704 passed / 8 cgroup-gated skipped, 2026-10-13, Node 22.23.3). The default `NodePlatformDriver` and the native reaper work there; the cgroup v2 driver requires `/sys/fs/cgroup` delegated to the invoking user (WSL2 does not delegate it by default), and reports `CgroupUnavailableError` instead of degrading — run the host under `systemd-run --user --scope -p Delegate=yes` or in a container with a private cgroup namespace to use it.

## Quickstart

### 1. OS Medium & 4 Golden LLM Primitives (`connectWorkspace` / `@xioflow/kernel/surface`)

Use `KernelMedium.open()` for single-owner embedding or `connectWorkspace()` when multiple clients share a workspace ledger over the local UDS Micro-Arbiter:

```js
import { connectWorkspace } from '@xioflow/kernel';
import { createSurfaceDispatcher, toOpenAiTools } from '@xioflow/kernel/surface';

const medium = await connectWorkspace('/path/to/workspace');
const dispatch = createSurfaceDispatcher(medium);

// 1. Expose the 4 golden primitives (run, edit, inspect, branch) to any LLM provider
const tools = toOpenAiTools();

// 2. Supervise a command with idempotent opId and bounded output spilling
const res = await medium.exec({
  opId: 'workflow-step-42',
  cmd: 'pnpm test',
  confinement: true,
});
if (res.replayed) {
  console.log('Result replayed from journal without re-executing process');
}

// 3. Dispatch LLM tool calls causally with automatic gate rollback
const out = await dispatch('edit', {
  path: 'src/math.ts',
  oldText: 'return a - b;',
  newText: 'return a + b;',
  gateCmd: 'pnpm test',
});

await medium.close();
```

### 2. Full Architecture & Fine-Grained Supervision

When you need granular control over Tasks, Runs, resource locks, streaming output, or multi-phase workflows:

```js
import { ExecutionDomain, NodePlatformDriver, ProcessSupervisor } from '@xioflow/kernel';

// The domain directory will hold domain.db, domain.lock and artifacts/.
const domain = ExecutionDomain.acquire('/path/to/workspace/.xioflow/kernel', 'my-domain');
const supervisor = new ProcessSupervisor(domain, new NodePlatformDriver());

// Every operation belongs to a Run, and every Run to a Task. Register them first:
const store = domain.getStore();
store.saveTask({
  id: 'task-1',
  domainId: domain.domainId,
  name: 'fix failing tests',
  createdAt: new Date().toISOString(),
});
store.saveRun({
  id: 'run-1',
  taskId: 'task-1',
  domainId: domain.domainId,
  owner: 'my-agent-session',
  status: 'running',
  startedAt: new Date().toISOString(),
});

const result = await supervisor.executeProcess({
  runId: 'run-1',
  opId: 'op-1',
  name: 'npm test',
  command: { execPath: 'npm', args: ['test'], cwd: '/path/to/workspace' },
  requiredResources: ['workspace:write:/path/to/workspace'],
  timeoutMs: 120_000,
});

console.log(result.status, result.exitCode, result.isTruncated, result.outputRef);

domain.close(); // releases the owner lease and the domain lock
```

`requiredResources` are arbitrary exclusive lease IDs. Two operations requesting the same ID never run concurrently: the second one waits up to `waitTimeoutMs`, or fails with a `ResourceConflictError` naming the current holder.

`StructuredCommand` fields decide the child's I/O and environment explicitly:

| Field | Behavior |
| --- | --- |
| `args` | argv, never wrapped in a shell |
| `stdin` | `string \| Uint8Array`, written to a one-shot stdin pipe that is closed right after; a child that exits without reading it is an ordinary exit, not a spawn failure |
| `envWhiteList` | exact environment, nothing injected (no implicit `PATH`) |
| `inheritEnv` | only when no whitelist is given; `false` yields an empty environment |

To cancel, call `await supervisor.cancelOperation('op-1', graceMs)`. It returns `{ stopped, scope, residualPids? }`. The pending `executeProcess` promise then resolves with `status: 'cancelled'`, or with `status: 'indeterminate'` when the driver cannot confirm that the process actually stopped, in which case its leases stay locked.

> **Note on In-Flight Join and Cancellation**:
> When an in-flight operation with the same `opId` and fingerprint is joined concurrently, passing an `abortSignal` to the secondary caller only cancels the secondary caller's own wait promise—it never aborts the underlying process or the primary caller's execution. To deliberately terminate the underlying process, explicitly call `supervisor.cancelOperation(opId)`.

## Holding the process tree

`NodePlatformDriver` observes a process tree from the outside, so a descendant that calls `setsid()` and loses its parent can outlive a stop; the kernel then reports `indeterminate` instead of lying. `ReaperPlatformDriver` runs each operation under a small native helper (`xioflow-reaper`, shipped prebuilt in the package) that holds the tree:

```js
import { ExecutionDomain, ProcessSupervisor, ReaperPlatformDriver } from '@xioflow/kernel';

const supervisor = new ProcessSupervisor(domain, new ReaperPlatformDriver());
```

| | Linux | macOS |
| --- | --- | --- |
| How the tree is held | child subreaper: orphans are reparented to the helper | kqueue `NOTE_FORK`, session membership, µs start times |
| Stop signals | `pidfd_send_signal` after re-checking the start time | `kill` after re-checking the start time |
| `confirmed_stopped` means | `waitpid` returned `ECHILD` (`scope: 'subreaper_tree'`) | every tracked process is gone (`scope: 'tracked_tree'`) |
| Supervisor process dies | helper stops the whole tree | helper stops the whole tree |

`ReaperPlatformDriver.isAvailable()` tells whether this platform's helper is present; the constructor throws rather than falling back to another driver. Build one from source with `node scripts/build-native.mjs`, or point `XIOFLOW_REAPER_PATH` at a binary.

On Linux, `CgroupPlatformDriver` puts each operation in its own cgroup v2 while the process is still blocked at the spawn gate, so nothing it forks can leave:

```js
import { CgroupPlatformDriver, ProcessSupervisor } from '@xioflow/kernel';

// run the host under: systemd-run --user --scope -p Delegate=yes node host.js
const supervisor = new ProcessSupervisor(domain, new CgroupPlatformDriver());
await supervisor.executeProcess({ /* ... */, resourceBudget: { enforcement: 'hard', maxMemoryBytes: 512 * 2 ** 20, maxPids: 256 } });
```

- `confirmed_stopped` means `cgroup.events` reports `populated 0` (`scope: 'containment_cgroup'`); stops end with `cgroup.kill`.
- `hard` budgets become `memory.max` (no swap; an OOM kill takes the whole tree and ends as `memory_exceeded`) and `pids.max` (a hit stops the tree with `pids_exceeded`).
- The cgroup path is stored with the process identity before the process runs. After a host crash, recovery reaps whatever is left in it, escapees included, before it releases the leases.
- It needs a cgroup delegated to the host; otherwise the constructor throws `CgroupUnavailableError` with the reason (`CgroupPlatformDriver.unavailableReason()` checks without side effects). It moves the processes of that cgroup into a `xioflow-host` leaf, because cgroup v2 only lets a cgroup without processes hand controllers to its children.

## Wrap existing CLI agents (`xio wrap`)

To supervise an existing coding agent without modifying its source code, `xio wrap` intercepts two boundaries:

1. **LLM HTTP Proxy (`src/gateway/wire-proxy.ts`)**: Rewrites `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `GOOGLE_GEMINI_BASE_URL`, `OPENCODE_CONFIG`, `XIO_CONFIG`, or inline `codex -c` provider flags to route traffic through a local proxy supporting OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini SSE streams.
2. **Subprocess Supervision (`src/gateway/shell-shim.ts`)**: Prepends a `bash`/`sh`/`zsh` shim to `PATH` and routes tool commands through `ProcessSupervisor` (`ReaperPlatformDriver`) plus an out-of-tree watchdog. Escaped `setsid` descendants, background pipe holders, and orphaned stdio MCP servers are terminated when a command finishes or when the agent process is killed with `SIGKILL`.

Built on these two boundaries:

- **Local `304` prefix cache & Early Cutoff**: Records the files read in each turn along with symbol-slice and directory-listing hashes (`computeSymbolSliceCutoffHash`, `computeDiscoverySetCutoff`). When resuming after a crash or after non-semantic file edits (e.g., comments), unchanged prefix turns are served directly from local cache (`X-Xio-Cache: HIT-304`) before forwarding the first invalidated turn upstream. If a previously read file is modified mid-session, the proxy appends a `[xioflow stale-read notice]` to the next tool result.
- **Shadow worktree & test gate (`--shadow --gate "<cmd>"`, `xio race`)**: Materializes an isolated `git-shadow` worktree, runs the gate command (deduplicated across identical trees via `computeTreeCommandFingerprint`), and commits changes back to the real workspace via `commitWorkspaceTransaction` only when both the gate and conflict checks pass.
- **Trace & step fork (`xio trace`, `xio fork --at-step N`)**: Links each turn's LLM request/response, `git-shadow` snapshot (`SnapshotRef.journalSeq`), and supervised `opId`s in SQLite and OTLP spans. `xio fork <runId> --at-step N -- <agent>` restores the workspace tree to step `N` and replays steps `1..N-1` from the local `304` cache.

See [`audit/reports/wrap-before-after.md`](../audit/reports/wrap-before-after.md) for the 11-scenario × 6-harness fault-injection results (`claude`, `codex`, `gemini`, `opencode`, `qwen`, `xio`) and the multi-file refactoring recovery benchmark. Note that `xio wrap` depends on upstream CLI provider/config conventions and tool timeout windows (adjustable via `upstreamTimeoutMarginMs` in `WrapAgentOptions`); upstream CLI releases that change their provider env vars or timeout handling may require adapter updates.

## Use it from any agent: MCP server

The package ships a `xioflow` command that serves the OS Medium over MCP (stdio), so any MCP client shares the same workspace ledger via `connectWorkspace` and the workspace Micro-Arbiter:

```json
{
  "mcpServers": {
    "xioflow": { "command": "npx", "args": ["-y", "@xioflow/kernel", "mcp", "--workspace", "/path/to/repo"] }
  }
}
```

By default (`--surface v2`), the server connects through the workspace UDS Micro-Arbiter and exposes the **4 golden primitives** (consolidating command execution, causal edits, inspection, and speculative branching into 4 tools):

- `run`: foreground/background execution, readiness waits (`port_open`, `http_ready`, `output_match`, `file_change`), deterministic tree stop, and optional kernel write confinement (`sandbox-exec` / `landlock` / `bubblewrap` / `srt`).
- `edit`: atomic single/multi-file writes & patches with causal `SessionView` dirty-read rejection and optional `gateCmd` auto-rollback.
- `inspect`: workspace/git/process state, stale-read notices, 1-based file/blob slicing (with AST-hash symbol scoping), regex search, and structured tree inspection.
- `branch`: isolated `git-shadow` worktree speculative execution (`dry_run` preview or OCC conflict-checked commit).

> **Measured token trade-off**: In the 30-task multi-language eval ([`audit/paper/results/multirepo-30tasks.json`](../audit/paper/results/multirepo-30tasks.json)), `@xioflow/kernel/surface` raised pass rate from `90%` to `100%` (`peerUpdatesLost`: `3 → 0`), while its 8,910 B 4-tool schema and richer structured outputs increased average total tokens from `22,525` to `41,878` (`+86%`) compared to a minimal raw shell/file baseline. A 585 B single-tool safe-writeback alternative is being explored under [`audit/writeback/`](../audit/writeback/REPORT.md).

For hosts expecting the older 0.7 tool set, pass `--surface legacy` (`run_command`, `operation_status`, `cancel_operation`, `snapshot_workspace`, `rollback_workspace`, `begin_transaction`, `commit_transaction`, `abort_transaction`).

Client features map onto kernel semantics:

- A request with a `progressToken` streams progress notifications.
- `notifications/cancelled` aborts/stops in-flight operations cleanly.
- A result that is `indeterminate` is surfaced explicitly so the caller stops and adjudicates rather than blindly retrying.

Adjudication is intentionally omitted from default model-facing schemas. `--driver auto` (the default) uses the native reaper when its helper is present.

## OpenTelemetry

The journal exports as OTLP/HTTP JSON traces, with no dependencies:

- One trace per Run.
- One span per settled operation, with status transitions, replays, capability use and adjudication as span events.
- One span per workspace transaction.
- `indeterminate` and `failed` are `ERROR`.

Ids are derived deterministically, so exporting the same journal twice produces the same spans.

```bash
xioflow mcp --otlp-endpoint http://localhost:4318            # export every 5s while serving
xioflow otel-export --otlp-endpoint http://localhost:4318     # one-shot, read-only, works next to a running server
```

From code: `exportJournalToOtlp(domain, { endpoint, fromSeq })` returns the cursor for the next incremental export; `journalToOtlpTraces(...)` builds the payload without sending it.

## Crash recovery

After a restart, reacquire the domain and run the recovery engine:

```js
import { ExecutionDomain, NodePlatformDriver, RecoveryEngine } from '@xioflow/kernel';

const domain = ExecutionDomain.acquire('/path/to/workspace/.xioflow/kernel', 'my-domain');
const report = await new RecoveryEngine(domain, new NodePlatformDriver()).recover();
```

For every unfinished operation, recovery verifies the recorded process identity against the OS:

| Observed state | Action | Leases |
| --- | --- | --- |
| Intent persisted, never spawned | cleaned up as failed | released |
| Process confirmed dead, exit never observed | `failed` with `terminationReason: 'exit_unobserved'`: the outcome is unknown, so do not retry under a new `opId` | released |
| Process alive and identity confirmed | stopped through the stop pipeline | released |
| Identity cannot be determined | left `indeterminate` | retained, manual decision required |

The kernel records execution facts (state, output evidence, artifact references) and refuses to guess. Whether a failed test that was later fixed counts as business success is the distribution's decision, not the kernel's.

An `indeterminate` operation leaves the kernel only through `domain.adjudicate(opId, verdict, actor, note)`, which re-scans for residual processes, refuses `confirmed_stopped` while any are alive (or while the scan itself fails), and journals the decision before releasing leases.

## Long-running services

MCP stdio servers, dev servers and watchers are supervised as services. Each instance is a kernel operation (`<serviceId>#<n>`), so a host crash leaves a record that recovery can act on:

```js
const service = await supervisor.startService({
  serviceId: 'mcp-fs',
  runId: 'run-1',
  command: { execPath: 'node', args: ['server.mjs'], cwd: '/path/to/workspace' },
  readiness: { stdoutLine: /listening/, timeoutMs: 5000 }, // or 'spawned'
  restart: { policy: 'on-failure', maxRestarts: 3, backoffMs: 500 },
  requiredResources: ['port:3000'],
});
await service.ready;          // rejects if the readiness line never appears; the instance is then stopped
service.stdin.write('...');   // stdin stays open (stdinMode: 'stream'); stdout is passed through
await service.stop(2000);
```

Leases are held by the service across restart backoff. A stop the driver cannot confirm records the instance as `indeterminate`, journals `SERVICE_FAILED { reason: 'stop_unconfirmed' }` and keeps the leases. After a host crash, `recover()` stops surviving instances and never restarts them automatically. See [`examples/mcp-stdio-transport`](../examples/mcp-stdio-transport) for an MCP SDK `Transport` on top of this.

## Snapshots, rollback and forks

The git-shadow driver snapshots declared roots without touching the user's index, HEAD or branch. Ordinary legacy IDs are pinned under `refs/xioflow/snapshots/<id>`; other opaque IDs (including ISA `op:...` IDs) use `refs/xioflow/encoded-snapshots/<hash>`. The public snapshot ID is preserved:

```js
const snap = await supervisor.captureSnapshot({ runId: 'run-1', opId: 'snap-1', roots: ['/path/to/workspace/src'] });

// ... the agent edits files ...

const rb = await supervisor.rollback({ runId: 'run-1', opId: 'rb-1', snapshotId: snap.snapshot.id });
console.log(rb.status, rb.coverage, rb.outOfScopeEffects); // e.g. 'restored', 'declared_roots', 'possible'

// Fork the snapshot into an independent worktree for a parallel candidate:
await supervisor.materialize(snap.snapshot.id, '/tmp/candidate-a');
await supervisor.dematerialize('/tmp/candidate-a');
```

Rollback only rewrites and deletes files inside the snapshot's roots and leaves ignored files alone unless the snapshot used `includeIgnored: true`. It is verified by fingerprint against the snapshot tree. `coverage` says how much the rollback vouches for:

| `coverage` | Meaning |
|---|---|
| `complete` | Every operation since the snapshot ran confined, and ignored files inside the roots were restored (`includeIgnored: true`) or proven unchanged by a manifest. |
| `non_ignored` | Every operation ran confined, so nothing outside the roots changed, but ignored files (`.env`, `node_modules`, build output) were not in the snapshot and nothing proves they are unchanged. |
| `declared_roots` | The roots were restored; an unconfined operation may have written elsewhere (`outOfScopeEffects: 'possible'`), or some paths could not be restored (`status: 'partial'`). |
| `none` | Verification failed (`status: 'failed'`). |

`ignoredFiles` (`restored` / `unchanged_verified` / `not_captured` / `unverified`) states what the rollback knows about ignored files, and `coverageBasis` lists the facts behind the claim, for example `['all_ops_confined', 'ignored_not_captured']`.

A default snapshot can still reach `complete` without copying ignored files: `captureSnapshot({ ..., trackIgnored: 'manifest' })` records size, mtime, ctime and mode of every ignored file (about 0.2 s for 20,000 files and 0.45 s for 100,000 on an M-series Mac). At rollback the manifest is compared again; any added, removed or modified ignored file yields `non_ignored` and is listed in `ignoredChanges`. A file whose ctime alone changed is listed under `metadataOnly` and also prevents `complete`, because the kernel cannot prove its content is the same.

With `includeIgnored: true`, ignored files that appeared after the snapshot are kept and listed in `unrestoredPaths` with `status: 'partial'` (a wholly new directory is one entry). Pass `removeNewIgnored: true` to `rollback` to delete them.

To make `complete` reachable, bind operations to a capability and run them confined:

```js
const cap = domain.issueCapability(
  { write: ['/path/to/workspace/src'], exclusive: ['workspace:write:/path/to/workspace/src'] },
  'my-agent-policy',
  10 * 60_000,
);
await supervisor.executeProcess({
  runId: 'run-1',
  opId: 'op-edit',
  name: 'codegen',
  command: { execPath: 'node', args: ['../codegen.mjs'], cwd: '/path/to/workspace/src' },
  // mutation roots default to cwd; pass mutationRoots to declare others
  capabilityId: cap.id,  // out-of-scope resources or paths are rejected at admission
  confinement: true,     // sandbox-exec / bubblewrap / srt, whichever is available
});
```

A capability can be narrowed with `domain.attenuate`, and revoked with `domain.revokeCapability`. Confinement exists so the rollback coverage claim is true. It is not a security boundary.

## Parallel agents: workspace transactions

Locks make parallel agents wait for each other. Workspace transactions let them work at the same time and check for conflicts when they commit, the way optimistic concurrency control works in a database:

```js
const tx = await supervisor.beginWorkspaceTransaction({
  txId: 'agent-a-1',
  runId: 'run-a',
  root: '/path/to/repo',
  forkPath: '/tmp/forks/agent-a-1',
});
// the agent works in its own fork
await supervisor.executeProcess({ runId: 'run-a', opId: 'a-edit', name: 'edit', command: { execPath: 'node', args: ['edit.mjs'], cwd: tx.forkRoot } });

const res = await supervisor.commitWorkspaceTransaction('agent-a-1');
if (res.status === 'conflict') {
  // e.g. [{ path: 'config.json', kind: 'read_write', otherTxId: 'agent-b-7' }]
  await supervisor.abortWorkspaceTransaction('agent-a-1');
}
```

- **Write set**: the exact per-file diff between the base snapshot and the fork.
- **Read set**: observed without privileges through access times. Each entry in the fork gets an atime before its mtime; reads (file contents or directory listings) are detected when atime reaches or exceeds mtime, including equal timestamps within one Linux clock tick. The reset also supports macOS, where APFS only updates an atime that is older than mtime. A probe compares atime before and after an actual read; on a `noatime` filesystem the result says `readTracking: 'unobserved'` and `readSet: null`.
- **Validation**: a commit fails with `write_write` if a transaction committed since this one began wrote the same file, and with `read_write` if it changed something this one read. A listed directory only conflicts when entries were added to it or removed from it. A write that bypassed transactions and went straight to the workspace fails with `external_write`.
- **Apply**: only a validated transaction is applied to the workspace. `TX_COMMITTING` is journaled first, so a commit interrupted by a crash finishes when it is called again after restart.
- **Evidence**: a committed result says what "no conflict" rests on: `validation: 'files'` (read and write sets), `'write_only'` (reads could not be observed) or `'observations'` (below).
- **Path dependencies**: `pathDependencies` lists symbolic-link paths seen in the fork separately from actual reads. Link changes conservatively conflict even when the target file did not change. A `null` value means this evidence is unavailable, including older transactions; it does not mean no path dependencies existed.

### Fewer false conflicts: validating what the agent saw

"It read this file" is coarser than what an agent relies on: usually a few lines, or the result of a search. When someone else changes another part of the same file, file-level validation still reports `read_write`. A host that logs the agent's steps can hand the log to the commit:

```js
const res = await supervisor.commitWorkspaceTransaction('agent-a-1', {
  observations: {
    // in order: { kind: 'observe', call, resultHash, cutoffHash? } for reads and searches,
    //           { kind: 'mutate', call } for edits
    // (a mutation whose return value also showed the agent other content carries a resultHash too)
    log,
    closedWorld: true, // the log is everything the agent saw of the fork
    // re-run one step in `root` and return its result hash (or { resultHash, cutoffHash });
    // throw if a mutation cannot be applied
    replay: async (entry, root) => myTools.run(entry.call, root),
    // optional Early Cutoff predicate when raw resultHash differs but semantic projection still matches
    canCutoff: (entry, replayed) => Boolean(entry.cutoffHash && entry.cutoffHash === replayed.cutoffHash),
  },
});
// committed: res.validation === 'observations' when the log was what cleared the conflict
// conflict:  res.observation says where the replay first differed, or why it was not tried
```

The kernel uses the log only after file-level validation has reported a conflict. It forks the current workspace, asks the host to replay the steps in order, and commits from that fork when every observation returns the recorded hash (or satisfies Early Cutoff via `cutoffHash` / `canCutoff`, e.g. `computeSymbolSliceCutoffHash` for comment/line-number-insensitive symbol slices or `computeDiscoverySetCutoff` for additive file discovery deltas) and every change still applies. If the workspace was changed again while the replay ran, nothing is applied (`observation.reason: 'workspace_changed'`). It does not try when both sides wrote the same file, and it does not trust `closedWorld` when a process ran inside the fork (`TX_VALIDATION_DOWNGRADED`): a process can read what the log does not show. Whether the log is complete and the hashes are reproducible is the host's responsibility; like file-level validation, this checks that the agent's inputs are unchanged, not that the merged code is correct.

### Deduplicating verification across forks: `executeWorkspaceCommand`

When multiple concurrent agents run the same read-only verification command (`tsc --noEmit`, `pytest`, `eslint`) in separate workspace forks whose relevant file trees are byte-identical, `executeProcess` normally treats them as distinct because `cwd` differs (`fork-a` vs `fork-b`). `executeWorkspaceCommand` anchors `opId` and `inputFingerprint` to the workspace tree hash (`computeTreeCommandFingerprint`) instead of the fork directory path, so concurrent forks join a single in-flight process (`reused: 'joined_in_flight'`) and subsequent forks on the same tree reuse the recorded terminal result (`reused: 'replayed_recorded'`):

```js
const verify = await supervisor.executeWorkspaceCommand({
  runId: 'run-a',
  workspaceRoot: tx.forkRoot,
  name: 'typecheck',
  command: { execPath: 'npx', args: ['tsc', '--noEmit'] },
});
// verify.reused: 'executed' | 'joined_in_flight' | 'replayed_recorded'
```

## Evidence with dependencies: is this test result still true?

"Tests passed" is a statement about the files the test run depended on. A host that reuses an earlier result needs to know whether those files are still the same. `trackReads` records what a command read, and `evidenceStatus` answers later:

```js
const res = await supervisor.executeProcess({
  runId, opId: 'verify-1', name: 'pytest',
  command: { execPath: 'pytest', args: ['-q'], cwd: repo },
  trackReads: { roots: [repo] },
});
// ...the agent keeps working...
supervisor.evidenceStatus('verify-1');
// { status: 'fresh', basis: 'tree_unchanged' }        nothing under the roots changed
// { status: 'stale', changed: ['/repo/fixtures/case3.json'], truncated: false }
// { status: 'unknown', reason: 'changed_outside_read_set', changedOutside: ['/repo/src/util.py'], truncated: false }
```

- **What is recorded**: every file under the roots whose content the command read (content hash) and every directory it listed (hash of its entry names), observed through access times as in workspace transactions, plus size and mtime of every file under the roots when the command finished. It works for any command, in any language, without instrumenting it, and it includes non-source inputs (fixtures, JSON, templates) that import-graph tools do not see.
- **`stale`** lists the read files whose content changed and the listed directories whose entries changed.
- **`fresh`** means one of two things, and says which. `tree_unchanged`: nothing under the roots changed at all. `reads_unchanged`: files changed, but none the command read, and the caller declared `trackReads: { roots, statCaches: 'ruled_out' }`.
- **`unknown`** is the answer when files outside the read set changed and stat-validated caches were not ruled out. This is the default, and it matters: a command that finds a valid cache entry only `stat`s the source and never reads it, so the source is not in the read set. Python's bytecode cache is the common case; with it in place, read-set selection missed almost every source change in our measurements, and caught all of them once the cache was pointed at an empty directory (`PYTHONPYCACHEPREFIX`). Only a caller that knows the command runs without such caches should declare `ruled_out`.
- **Not covered**: dependencies outside the roots, environment variables, files read on the command's behalf by a long-running helper process, and writes by someone else while the command was running. `unobserved` filesystems (`noatime`) and a second tracked command on the same root while one is running have no read set; they can still answer `fresh / tree_unchanged`, and `unknown` otherwise.
- **Cost**: the roots are walked once before the command and once after, and read files are hashed. Pass narrow roots for large trees. Resetting access times changes ctime of files that were read since the previous reset, which an ignored-file manifest (`trackIgnored: 'manifest'`) reports as metadata-only changes.

## Design notes

### Verify your own runtime

The package ships the shared contract suite that the kernel itself is tested against, including artifact ownership and coordination across supervisor entry points, so an embedding runtime can verify these guarantees:

```js
import { defineContractTestSuite } from '@xioflow/kernel/testing';

defineContractTestSuite('My Agent Runtime', async () => ({
  domain,
  driver,
  supervisor,
  tempDir,
  workflowType: 'memory', // or 'headless' | 'three_piece'
  cleanup: async () => domain.close(),
}));
```

The suite is framework-agnostic: under vitest it resolves its API from globals, and third parties can run the same suite with **no test framework at all** through the dependency-free plain-node runner (`@xioflow/kernel/testing/plain`), which prints a machine-readable JSON report. The [conformance entry](../spec/conformance.md) documents both paths and the compliance tiers (`core` / `workspace` / `experimental`).

`pnpm test` runs the Vitest suites under `tests/`. Filters and flags go
directly to Vitest, as in `pnpm test tests/kernel/ --maxWorkers=2`.
`pnpm test:research` runs the seven explicit `audit/interaction/` suites
and `audit/writeback/writeback.test.mjs` using `node:test`. It checks the
interaction test inventory, uses local fixtures, and makes zero paid model
calls. Have `jq` on PATH and run `pnpm build` and `pnpm build:native`
before running the research suites. `pnpm test:all` runs the core suite first
and proceeds to research after it passes. Either failure gives a nonzero exit.

`pnpm conformance:report` records the build, platform and driver and reports
runnable, archived, planned and unsupported cases separately.
[Conformance evidence](../audit/reports/conformance-evidence-2026-11-03.md).

Beyond the contracts, the repository kills its own supervisor at every durable step (before and after each store commit, and while the process runs), recovers in a fresh process and checks the invariants again (`tests/fault/crash-matrix.test.ts`), and model-checks the same invariants for every interleaving of launch, stop, crash and recovery with TLA+ (`spec/tla/`, `pnpm check:tla`).

- Persistence is SQLite with WAL and `synchronous = FULL`, so committed facts survive power loss.
- One execution domain is one workspace-scoped store plus one active owner. Isolation is rebuilt from the store before any new operation is admitted.
- When the root process exits while a descendant still holds its pipes, the supervisor runs the process-group stop pipeline and reports the root's real exit facts with the legacy `residualProcessesReaped` intervention flag. Observed zombies remain in `unreapedPids`; the flag does not promise that their parent collected every PID entry.
- A spawn failure is reported both as `status: 'failed'`/`exitCode: 127` and as `spawnFailure` with the underlying error message, so embedders can tell "the binary could not start" apart from "the child exited 127".
- `onStreamChunk(stream, chunk)` forwards raw stdout/stderr chunks while the process runs, so a caller can render live output. A throwing callback never aborts the drain; the first error is recorded as `streamCallbackError`.
- Hard resource requests (`maxMemoryBytes`, `maxPids`, `maxCpuTimeMs` with `enforcement: 'hard'`) are rejected at admission with `UnsupportedCapabilityError` on platforms that cannot enforce them, instead of degrading silently. The remaining capability flags are reported truthfully for callers to inspect, but are not enforced by admission yet.
- Protocol specification: [`ARCHITECTURE.md`](./ARCHITECTURE.md) (Chinese, authoritative) and [`ARCHITECTURE.en.md`](./ARCHITECTURE.en.md) (English, full mirror). They describe the target design; the phased plan and the spec-vs-implementation gap table live in [`ROADMAP.md`](./ROADMAP.md).

## Go deeper

Reading order after the 5-minute path:

1. [Current implementation contract](../spec/current-contract.md) — what is guaranteed *today*, what is experimental, and the recovery boundaries; start here for integration decisions.
2. [Conformance entry](../spec/conformance.md) — run the contract suite against your own runtime (no vitest needed) and read the compliance tiers.
3. [ARCHITECTURE.md](./ARCHITECTURE.md) / [ARCHITECTURE.en.md](./ARCHITECTURE.en.md) — the full protocol: domain model, run/operation lifecycles, drivers, stop pipeline, transactions, ABI and the 67 numbered contracts.
4. [ROADMAP.md](./ROADMAP.md) — phase plan, decision log, implementation-status table, the abandoned directions (appendix A) and the 1.0 ABI freeze criteria.
5. [`spec/`](../spec/) — current implementation contract, ISA v1 preview schemas, TLA+ model, and archived specs.
6. [`audit/`](../audit/README.md) — the fault-injection bench: how the execution layer is audited ([`harness-execution-audit.md`](../audit/reports/harness-execution-audit.md)), the raw vs `xio wrap` comparison ([`wrap-before-after.md`](../audit/reports/wrap-before-after.md)), and the [recovery comparison report](../audit/reports/recovery-comparison.md) (E4–E10 deterministic results plus the labelled real-model pilot).

## Status

This checkout uses version `0.8.0` and includes the changes listed under
[Unreleased](../CHANGELOG.md#unreleased). The [current contract](../spec/current-contract.md)
describes the implemented APIs and driver guarantees. The [Kernel ABI v1 specification](../spec/kernel-abi-v1.md)
defines the target behavior. The [ABI v1 freeze criteria](./ROADMAP.md#11-abi-v1-冻结判据)
track the work required before 1.0.

## Releasing

Releases are tag-driven. A tag always produces a GitHub Release; the npm upload is switched on separately, so a tag can never ship an artifact that is not traceable to this repository:

1. Bump `version` in `package.json`, commit, and push to `main`.
2. Push the matching tag, e.g. `git tag v0.3.0 && git push origin v0.3.0`.
3. `.github/workflows/release.yml` re-runs typecheck, tests and the pack smoke test, refuses a tag that does not match `package.json`, creates the GitHub Release with the packed tarball, `SHA256SUMS` and a build provenance attestation attached, and — only when the repository variable `NPM_TRUSTED_PUBLISHING_ENABLED` is `true` — publishes with `npm publish --provenance` and verifies the attestation.

One-time setup, in this order: (1) npmjs.com → package settings → Trusted Publisher → GitHub Actions: organization `Xio-Shark`, repository `xioflow`, workflow filename `release.yml`, environment left empty; (2) set the repository variable `NPM_TRUSTED_PUBLISHING_ENABLED=true`. Until both exist the publish job is skipped and the reason is printed in the `verify` job's log. npm's registry index can lag several minutes behind an upload, so the verification step polls and may need a job re-run.

To attach assets to an existing tag without publishing to npm, run the workflow manually: `gh workflow run release.yml -f tag=v0.3.0`. An asset that is already attached is kept if identical and fails the run if it differs; published assets are never overwritten.

### Verifying a release

```bash
gh release download v0.3.0 --repo Xio-Shark/xioflow
shasum -a 256 -c SHA256SUMS
gh attestation verify xioflow-kernel-0.3.0.tgz --repo Xio-Shark/xioflow
npm audit signatures   # inside a project that installed @xioflow/kernel from npm
```

## License

MIT

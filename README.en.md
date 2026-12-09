# @xioflow/kernel

[简体中文](./README.md)

[![CI](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@xioflow/kernel.svg)](https://www.npmjs.com/package/@xioflow/kernel)

xioflow is a local supervised execution kernel for AI agents on Linux and macOS. It embeds in Node.js hosts with zero runtime dependencies.

It owns every OS side effect an agent triggers: running commands, supervising background services, isolating concurrent workspace edits, recording durable recovery logs in SQLite, and cleaning up entire process trees on cancellation or crashes. Your host owns the UI, model, prompts, and authorization policy.

## Core capabilities

| Capability | Behavior |
| --- | --- |
| Intent-first ledger | Persists operation intent and resource leases in SQLite before spawning a process. |
| Idempotent retries | Reuses an in-flight operation or returns the recorded result for the same `opId` and input; rejects mismatched inputs. |
| Confirmed stop | Releases exclusive leases only after the driver confirms the process tree has stopped, reaping background leftovers. |
| Crash recovery | Marks unknown outcomes `indeterminate` and keeps their leases until adjudicated, without silently re-running side effects. |
| CAS writeback | Validates isolated fork changes with 3-way merge, read-set checks, and bounded retesting before publishing to the workspace. |
| Shared arbiter | Lets multiple IDEs, CLIs, or sub-agents share one workspace ledger over an owner-only (`0600`) Unix domain socket. |
| Compaction & memory bounds | Runs crash-consistent SQLite journal compaction, WAL truncation, and configurable `SessionView` memory limits. |

On Linux with delegated cgroup v2, the cgroup driver enforces hard kernel memory and PID ceilings.

## Package layers

| Layer | Entry points | Role |
| --- | --- | --- |
| **Kernel Space** | `KernelMedium`, `SessionView`, `connectWorkspace`, `ExecutionDomain`, `ProcessSupervisor`, `RecoveryEngine`, platform & snapshot drivers | Core execution, crash recovery, CAS writeback, and local arbitration, backed by conformance tests, a crash matrix, and TLA+. |
| **User Space** | `@xioflow/kernel/surface`, `@xioflow/kernel/wrap`, CLI & MCP | Model tool adapters (`run`, `edit`, `inspect`, `branch`) and CLI agent wrapping. |
| **ISA Preview** | `@xioflow/kernel/isa`, `xio plan`, `xio execute` | Structured planning and execution preview supporting snapshots, rollbacks, and status checks. |
| **Audit & Benchmarks** | `audit/`, `benchmarks/` | Fault injection, cross-OS benchmarks, and writeback experiments kept in the repository outside the npm package. |

## 5-minute quickstart

### 1. Install and check the host

Requires Linux or macOS and Node.js **22.13 or newer** (using built-in `node:sqlite`).

```sh
npm install @xioflow/kernel
npx xio doctor --workspace .
```

To test directly from this repository checkout:

```sh
pnpm install --frozen-lockfile && npm pack
npm install /path/to/xioflow-kernel-0.8.0.tgz
npx xio doctor --workspace .
```

`xio doctor` reports native reaper support, write confinement drivers, cgroup v2 readiness, Git availability, and arbiter socket paths.

### 2. Supervise a command with `KernelMedium.open`

Save as `supervise.mjs`:

```js
import { KernelMedium } from '@xioflow/kernel';

const medium = await KernelMedium.open(process.cwd());
try {
  const result = await medium.exec({
    cmd: 'printf "hello from xioflow\\n"',
    timeoutMs: 5_000,
  });
  console.log(result.status, result.exitCode, result.stdout.trim());
} finally {
  await medium.close();
}
```

Run it:

```sh
node supervise.mjs
```

It prints `succeeded 0 hello from xioflow`. `KernelMedium` exposes six primitives: `exec`, `await`, `vfs_tx`, `blob`, `observe`, and `adjudicate`. Call `medium.close()` to stop background processes and release the domain lock.

### 3. Share the workspace with `connectWorkspace`

When multiple CLIs, IDEs, or sub-agents operate on the same repository, use `connectWorkspace`. It attaches to or spawns an on-demand local Micro-Arbiter that exits automatically when idle.

```js
import { connectWorkspace } from '@xioflow/kernel';

const medium = await connectWorkspace(process.cwd());
try {
  const result = await medium.exec({ cmd: 'pwd', timeoutMs: 5_000 });
  console.log(result.status, result.stdout.trim());
} finally {
  await medium.close();
}
```

Close any direct in-process `KernelMedium` on that workspace before switching to the arbiter.

### 4. Wrap an existing CLI agent with `xio wrap`

Run an existing CLI agent such as `codex`, `claude`, or `gemini` under process supervision:

```sh
npx xio wrap -- codex exec "Summarize this repository"
```

In a Git repository, isolate edits in a shadow worktree and publish them only after your verification command passes:

```sh
npx xio wrap --shadow --gate "pnpm test" -- codex exec "Fix the failing parser test"
```

Inspect live state or compact expired artifacts and SQLite journals with the CLI:

```sh
npx xio status --workspace .
npx xio prune --workspace .
```

## Benchmarks and trade-offs

- The four-tool model surface (`run`, `edit`, `inspect`, `branch`) has an 8,910 B schema. In the [30-task multirepo evaluation](./audit/paper/results/multirepo-30tasks.json), passes rose from 27/30 to 30/30, lost concurrent updates dropped from 3 to 0, and mean total tokens increased from 22,525 to 41,878 (+86%).
- The [safe-writeback prototype](./audit/writeback/REPORT.md) uses a single 585 B `attempt` tool and passed 40/40 deterministic concurrency scenarios with zero false acceptances and zero orphan processes.
- Snapshots and shadow worktrees require Git; Windows requires WSL2.

## Examples

All examples run against the local checkout. See [examples/README.md](./examples/README.md) for setup and verification notes.

| Example | Integration |
| --- | --- |
| [replace-subprocess-wrapper](./examples/replace-subprocess-wrapper) | Replace a `spawn` wrapper and compare orphan cleanup and output capture. |
| [temporal-activity](./examples/temporal-activity) | Replay an Activity result by `opId` across worker crashes and retries. |
| [langgraph-node](./examples/langgraph-node) | Resume from a graph checkpoint while reusing recorded command results. |
| [mcp-stdio-transport](./examples/mcp-stdio-transport) | Supervise an MCP stdio server as a managed background service. |
| [rail-gated-wrap](./examples/rail-gated-wrap) | Gate shadow worktree changes with `rail verify` and supervise `rail mcp`. |

## Documentation

| Document | Contents |
| --- | --- |
| [English Guide](./docs/GUIDE.md) · [中文指南](./docs/GUIDE.zh-CN.md) | SDK recipes, CLI & MCP integration, transactions, and recovery. |
| [Kernel ABI v1](./spec/kernel-abi-v1.md) | Six OS primitives, local IPC framing, compaction, and native replacement gates. |
| [Current Implementation Contract](./spec/current-contract.md) | Shipped guarantees and per-driver capability matrix. |
| [Architecture (EN)](./docs/ARCHITECTURE.en.md) · [架构规范](./docs/ARCHITECTURE.md) | Protocol design and numbered contracts. |
| [Roadmap](./docs/ROADMAP.md) | ABI v1 freeze criteria and upcoming work. |
| [Audit & Benchmarks](./audit/README.md) | Fault-injection bench and evaluation suites. |

## Releases

Tagged releases publish to npm. See [Release Process](./docs/GUIDE.md#release-process) and [CHANGELOG.md](./CHANGELOG.md).

# @xioflow/kernel

[简体中文](https://github.com/Xio-Shark/xioflow/blob/main/README.zh-CN.md)

[![CI](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@xioflow/kernel.svg)](https://www.npmjs.com/package/@xioflow/kernel)

xioflow is a POSIX-first, OS-level supervised execution kernel for AI agents.
It runs commands and services, owns their process lifecycles, and records
execution and recovery facts in a workspace ledger.
The TypeScript package embeds in a Node.js host and has zero runtime dependencies.

The host agent owns its interface, model, prompts, and authorization policy.
It uses xioflow to supervise OS effects across cancellation, retries, and crashes.

## Architecture and maturity

Kernel Space and User Space describe package responsibilities. The core runs
inside a Node.js process, either embedded in your host or owned by the local
Micro-Arbiter.

| Layer | Entry points | Maturity |
| --- | --- | --- |
| **Kernel Space** | `ExecutionDomain`, `ProcessSupervisor`, `RecoveryEngine`, platform and snapshot drivers, `KernelMedium`, `SessionView`, `connectWorkspace` | The execution core has conformance, crash-point, and TLA+ coverage. The medium and arbiter interfaces are pre-1.0. |
| **User Space** | `@xioflow/kernel/surface`, `@xioflow/kernel/wrap`, CLI and MCP | Pre-1.0 adapters for model tools and host applications. |
| **Frozen Preview** | `@xioflow/kernel/isa`, `xio plan` and `xio execute`, MCP `execute` | Bound operations are `workspace.snapshot`, `workspace.rollback`, `control.status`, and `control.health`. Other opcodes and transactions return `unsupported`. |
| **Research Prototypes** | `audit/` and `benchmarks/` | Fault audits, evaluations, and writeback experiments live in the repository, outside the npm package. |

## Core guarantees

| Guarantee | Observable behavior |
| --- | --- |
| Durable intent | SQLite records the operation intent before the supervisor spawns a process. |
| Idempotent retries | The same `opId` and input joins a live operation or returns its recorded result. A different input with the same ID is rejected. |
| Confirmed stop | The driver must confirm settlement before the kernel releases exclusive leases. |
| Honest recovery | An unknown outcome stays `indeterminate` and keeps its leases until adjudication. Recovery never automatically repeats the side effect. |
| Single domain owner | A lock and epoch fence concurrent owners. Local clients can share the owner through the Micro-Arbiter. |
| Bounded output | Truncated streams report their byte counts and spill references. Spill failures are visible. |
| Scoped rollback | The snapshot driver restores declared roots and reports which files its coverage includes. |

Process containment, termination evidence, and resource limits depend on the
selected driver. Linux cgroup v2 supports hard memory and process-count limits
with delegation from the host.

## 5-minute quickstart

### 1. Install and check the host

Use Node.js **22.13 or newer** on Linux or macOS. With a release that includes
`KernelMedium` and `xio doctor`, install the package and run the host diagnostics
from your project directory.

```sh
npm install @xioflow/kernel
npx xio doctor --workspace .
```

To use the [unreleased build](https://github.com/Xio-Shark/xioflow/blob/main/CHANGELOG.md#unreleased),
run `pnpm install --frozen-lockfile && npm pack` from the repository root, then
run `npm install /path/to/xioflow-kernel-0.8.0.tgz` and `npx xio doctor --workspace .`
in your project.

`xio doctor` reports the available reaper, confinement drivers, cgroup v2
support, and Git readiness.

### 2. Supervise a command with `KernelMedium.open`

Save this as `supervise.mjs` in the project directory.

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

```sh
node supervise.mjs
```

The command prints `succeeded 0 hello from xioflow` on a ready host.
`KernelMedium.open` acquires the local execution domain for the workspace.
Close the medium when the embedding process finishes with it.

### 3. Share the workspace with `connectWorkspace`

When an IDE, CLI, or sub-agent needs concurrent access, use
`connectWorkspace`. Its default mode attaches to or starts an on-demand
Micro-Arbiter over an owner-only (`0600`) Unix domain socket.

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

Close the direct medium before switching that workspace to the arbiter.
Connected clients share its operation ledger. The arbiter exits when idle.

### 4. Wrap an existing CLI agent with `xio wrap`

With `codex` installed and configured, run it under the gateway.

```sh
npx xio wrap -- codex exec "Summarize this repository"
```

In a Git workspace, use a shadow worktree and a verification command to gate
writeback.

```sh
npx xio wrap --shadow --gate "pnpm test" -- codex exec "Fix the failing parser test"
```

## Requirements and trade-offs

- The kernel requires a POSIX host. Linux and macOS use Node.js `>=22.13`
  with `node:sqlite`. WSL2 follows the Linux driver's reported capabilities.
- Git-backed snapshots and shadow worktrees require Git. `xio wrap` relies on
  the supported agents' CLI, environment, and configuration conventions.
- The four-tool model surface (`run`, `edit`, `inspect`, `branch`) uses an
  8,910 B schema. In the
  [30-task multirepo evaluation](https://github.com/Xio-Shark/xioflow/blob/main/audit/paper/results/multirepo-30tasks.json),
  passes rose from 27/30 to 30/30 and lost peer updates dropped from 3 to 0.
  Average total tokens rose from 22,525 to 41,878 (**+86%**) against the raw shell/file baseline.
  The [safe-writeback prototype](https://github.com/Xio-Shark/xioflow/blob/main/audit/writeback/REPORT.md)
  evaluates a single `attempt` tool with a **585 B schema** in separate deterministic tests.

## Examples

Each example uses a built checkout of the kernel. The
[examples index](https://github.com/Xio-Shark/xioflow/blob/main/examples/README.md) has setup steps and verification evidence.

| Example | Integration |
| --- | --- |
| [replace-subprocess-wrapper](https://github.com/Xio-Shark/xioflow/tree/main/examples/replace-subprocess-wrapper) | Replace a `spawn` wrapper and compare orphan cleanup and output capture. |
| [temporal-activity](https://github.com/Xio-Shark/xioflow/tree/main/examples/temporal-activity) | Use an `opId` to replay an activity result across worker crash and retry. |
| [langgraph-node](https://github.com/Xio-Shark/xioflow/tree/main/examples/langgraph-node) | Resume a checkpointed graph with a recorded command result. |
| [mcp-stdio-transport](https://github.com/Xio-Shark/xioflow/tree/main/examples/mcp-stdio-transport) | Supervise MCP stdio servers as long-running services. |
| [rail-gated-wrap](https://github.com/Xio-Shark/xioflow/tree/main/examples/rail-gated-wrap) | Gate worktree changes with `rail verify` and supervise `rail mcp`. |

## Documentation

| Page | What it covers |
| --- | --- |
| [Guide](https://github.com/Xio-Shark/xioflow/blob/main/docs/GUIDE.md) · [中文指南](https://github.com/Xio-Shark/xioflow/blob/main/docs/GUIDE.zh-CN.md) | SDK examples, CLI and MCP integration, transactions, and recovery. |
| [Current implementation contract](https://github.com/Xio-Shark/xioflow/blob/main/spec/current-contract.md) | Implemented behavior and driver boundaries. |
| [Kernel ABI v1](https://github.com/Xio-Shark/xioflow/blob/main/spec/kernel-abi-v1.md) | Six target OS primitives, local transport, and native replacement criteria. |
| [Architecture (EN)](https://github.com/Xio-Shark/xioflow/blob/main/docs/ARCHITECTURE.en.md) · [架构规范](https://github.com/Xio-Shark/xioflow/blob/main/docs/ARCHITECTURE.md) | Protocol design and numbered contracts. |
| [Roadmap](https://github.com/Xio-Shark/xioflow/blob/main/docs/ROADMAP.md) | Implementation gaps, ABI freeze criteria, and design decisions. |
| [Audit](https://github.com/Xio-Shark/xioflow/blob/main/audit/README.md) | Fault-injection harnesses, benchmarks, and experimental evidence. |

## Releasing

Releases follow version tags. See the [release guide](https://github.com/Xio-Shark/xioflow/blob/main/docs/GUIDE.md#releasing)
for npm publishing and artifact verification and the
[changelog](https://github.com/Xio-Shark/xioflow/blob/main/CHANGELOG.md) for shipped changes.

## License

[MIT](https://github.com/Xio-Shark/xioflow/blob/main/LICENSE)

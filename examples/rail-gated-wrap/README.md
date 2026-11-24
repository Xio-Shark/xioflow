# Example: Supervising `rail` Workflows with `@xioflow/kernel`

This example demonstrates how **L1 (`@xioflow/kernel`)** and **L2 (`rail`)** compose without any coupling or shared database:

- **L1 (`@xioflow/kernel`)** provides isolated shadow worktrees, atomic OCC commits (`@xioflow/kernel/wrap`), and supervised stdio services (`ProcessSupervisor.startService`) with verified process-tree shutdown.
- **L2 (`rail`)** provides pure-text repository governance (`.rail/`), deterministic verification gates (`rail verify`), and a zero-dependency Stdio MCP server (`rail mcp --cwd <repo>`).

Notice: `.rail/` stays under `rail`'s ownership in the shadow worktree, while the kernel domain journals process/snapshot execution under its own `ExecutionDomain`.

## Equivalent CLI Usage

```bash
# Run any external coding CLI inside a shadow worktree gated by `rail verify`
xio wrap --shadow --gate "rail verify" -- claude -p "Fix math.mjs"
```

## What This Demonstrates (Kernel Contracts)

ARCHITECTURE §7.2 contracts **#1** (explicit spawn failure), **#8** (whole process-group termination converges), and **#50–#52** (supervised service startup, ready signaling, and confirmed stop with zero orphan leaks).

## Prerequisites

- Node.js >= 22.13 (`node:sqlite` built-in).
- Built `@xioflow/kernel` checkout (`pnpm install && pnpm build` at repo root).
- `rail` binary installed on `PATH`, at `~/.local/bin/rail`, or passed via `RAIL_BIN`.
- Verified 2026-11-22 on macOS (Apple Silicon), Node v26.12.0, `@xioflow/kernel` 0.8.0, `rail` 0.4.0.

## Running the Example

```bash
cd examples/rail-gated-wrap
npm install
node run-rail-gated-wrap.mjs
```

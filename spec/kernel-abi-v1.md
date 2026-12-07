# Kernel ABI v1

This specification defines the target behavior of a POSIX-first execution
microkernel for non-deterministic, concurrent agents and crash-prone hosts.
TypeScript is the reference implementation. Its shipped interfaces and
capabilities are documented in the [current implementation contract](current-contract.md).

## Kernel Space and User Space

Kernel Space owns local process trees, workspace isolation, capability
admission, leases, and the durable record of what happened. The caller
supplies the authorization and acceptance policy. Kernel results expose
observed OS facts and the scope of the evidence.

User Space owns the UI, LLMs, prompts, model tool schemas, and application
protocols including HTTP and SSE. `xio wrap`, MCP, model tool surfaces, and
language SDKs translate application requests into kernel calls. They also
decide which commands to run and what constitutes task success.

## Six primitives

The names below identify semantic operations. The reference bindings use the
existing [`OsMedium` interface](../src/kernel/syscalls.ts) and
[`ProcessSupervisor`](../src/supervisor/supervisor.ts).

### `exec_tree`

Run a command in a declared scope, or stop a previously launched tree by its
operation ID. Validate the executable or shell request, workspace scope,
environment and capability before admission. Persist the intent and its
exclusive leases before the command can execute. A gated driver holds the
target until the kernel persists its process identity and records it active.
Reject a request requiring gated launch when the driver cannot supply it.

An `opId` identifies a single intent across a domain, including queued
requests and other operation kinds. An identical retry joins the live
operation or returns its recorded result. Different input or operation kind
with the same ID is rejected before effects. Recovery never repeats a command.

Bound inline output and disk spill independently. Return per-stream byte
counts, truncation and spill failures. Identify an available spill through an
opaque reference and report the SHA-256 evidence with its byte scope. A stream
digest can cover bytes beyond the retained artifact, and a failed or capped spill
must remain distinguishable from complete output.

Stop the recorded identity and its held tree using the driver's bounded
stop ladder. Return `confirmed_stopped`, `not_stopped`, or
`cannot_determine` together with the verified stop scope and any residual
evidence. A root exit or a delivered signal alone cannot settle the tree.
Live residuals and unavailable stop evidence produce `indeterminate` and
retain exclusive leases. An observed zombie may remain in `unreapedPids`
after execution stops.

The foreground reference path is `KernelMedium.exec` backed by
`ProcessSupervisor.executeProcess`. Background launch and `stopOpId` through
`KernelMedium.exec` enforce the same canonical `opId` join/replay/conflict
rules, `recoveryEvidence`/`configSnapshot` intent binding, `resourceBudget`
(`observe`/`soft`/`hard`) admission and enforcement, UTF-8-safe Head+Tail
truncation persistence, opaque-ID artifact ownership, activation-failure orphan
prevention, serialized natural-exit tree settlement, and durable `indeterminate`
recording on unconfirmed stops. Custom non-termination POSIX signals on
`stopOpId` (such as `SIGHUP` and `SIGUSR1`) are delivered through
`PlatformDriver.sendSignal` (with verified-identity fallback) rather than
relying on optional raw process handles. Active Run rotation prevents an
isolated `indeterminate` operation from blocking unrelated operations while
retaining the affected leases until adjudication.
The native holder provides a gated startup and `SIGINT` → `SIGTERM` → `SIGKILL`
stop ladder on its own control channel. [Medium exec](../src/kernel/medium-exec.ts),
[background lifecycle](../src/kernel/medium-exec-bg.ts),
[background settlement](../src/kernel/medium-exec-settle.ts),
[stop result](../src/driver/types.ts), [`xio-reaper/1`](../native/xio-reaper/PROTOCOL.md).

### `await_event`

Wait within a deadline for `process_exit`, `port_open` (TCP),
`http_ready`, `output_match`, or `file_change`. Return the
observed fact, such as an exit result, probe match, matching output, or file
revision. Distinguish satisfaction, timeout, and early exit of a bound process.
A readiness result establishes what the probe observed. Establishing that the
intended process produced the response requires additional evidence.

Serialize cancellation and completion so only one terminal wait outcome can
win. On cancellation, release wait resources and leave process termination to
`exec_tree`. The TypeScript `KernelMedium.await` supplies the five
conditions, evaluates `any` and `all` concurrently with pre-captured
`file_change` baselines, and binds cancellation through `AbortSignal` (both
in-process and remotely via Micro-Arbiter `cancel_await`). A native
implementation must supply that behavior and take HTTP readiness facts from a
User Space probe, keeping application wire formats outside the kernel.
[Wait request and result](../src/kernel/syscalls.ts),
[reference evaluator](../src/kernel/medium-await.ts).

### `workspace_fork`

Capture or use a baseline scoped to the declared roots. Materialize an
independent writable view bound to that baseline and return its identity,
root, driver, and coverage. The driver must support capture, materialization,
fingerprinting and restoration against the same scope, and reclamation of
the fork. It must keep fork writes private until publication and report
unsupported guarantees before exposing the fork. Snapshot isolation and process
write confinement require separate evidence.

The reference `GitShadowSnapshotDriver` materializes a detached Git worktree
from a snapshot. A future copy-on-write driver can use macOS APFS `clonefile`
or Linux `overlayfs` / reflink if it meets the same contract. A fast copy
alone gives no evidence of baseline consistency, root confinement, or coverage
of ignored files. [Snapshot driver contract](../src/types.ts),
[Git shadow implementation](../src/snapshot/git-shadow.ts),
[driver design](../docs/ARCHITECTURE.en.md).

The commit evidence reports `readTrackingMode` for the operations being
validated. `vfs` uses observed VFS reads and directory listings. `atime`
requires a successful filesystem probe and a baseline established before
execution. `unobserved` means `readSet` is `null`. Missing traces,
unobserved subprocesses, unreliable access times, and unresolved stat-only
caches prevent a disjointness claim. Use `unobserved` when the evidence
needed for that claim is incomplete. The transaction reference reports
`atime` or `unobserved` in `readTracking`. The prototype also collects `vfs` evidence
and reports `unobserved` when interposition is incomplete.
[Transaction evidence](../src/workspace/transactions.ts),
[command read evidence](../src/supervisor/read-evidence.ts),
[prototype](../audit/writeback/runtime.mjs).

### `workspace_commit_cas`

Publish only a candidate whose acceptance evidence still applies at the
instant of publication. Bind the proposed writes, read and directory
observations, path dependencies, and gate outcome to the fork and its baseline
(`B0`). The acceptance command is supplied by User Space and supervised by
the kernel.

1. Hold the workspace's exclusive commit lock while reading its current
   revision (`B_now`). Check for dirty host changes. Trap staged changes
   and dirty paths that could affect the candidate or its inputs. Treat
   missing observations conservatively. Preserve unrelated host changes.
2. Build the candidate by three-way merge of `B0`, the fork's writes,
   and `B_now`. Stop on an unresolved merge conflict. A clean text merge
   can still have stale cross-file inputs. Retest when changes overlap
   the read set, write set, or path and directory dependencies. When those
   observations are incomplete, a changed base requires a fresh retest or a
   refused writeback.
3. Release the commit lock while retesting the merged candidate in an
   isolated fork of `B_now`. Supervise every attempt and retest, including
   any service the gate uses. Confirm settlement before using any gate
   verdict or starting a retest. A timed-out or failed gate cannot publish.
   An unconfirmed cleanup blocks publication and retains the affected leases
   as `indeterminate`.
4. Reacquire the lock and recheck the target revision and dirty-workspace
   condition. If the revision advanced while the lock was released, keep the
   retest evidence only when the delta is provably disjoint from its
   dependencies and the write set. Otherwise remerge and retest against the
   new revision, or return a conflict. Bound retries. Apply the exact
   revalidated candidate under the same lock and record its outcome durably.

The lock coordinates participating writers. The driver still needs an
authoritative compare-and-swap (CAS) of the publication target, or equivalent
exclusion, to make this guarantee in the presence of external writers.
If a crash interrupts application, retain writer isolation and the protected
redo source until the kernel can prove settlement or obtain adjudication.

`WorkspaceTransactions` provides serialized optimistic concurrency control,
optional observation replay, a revision recheck, and an isolated redo source
recorded by `TX_COMMITTING`. `KernelMedium.vfs_tx({ isolated: true })`
(default `mergeStrategy: 'cas'`) implements the full Kernel Space
`workspace_commit_cas` loop in [`cas-writeback.ts`](../src/workspace/cas-writeback.ts)
(with filesystem safety, 3-way merge, and evidence helpers in
[`cas-fs.ts`](../src/workspace/cas-fs.ts), [`cas-merge.ts`](../src/workspace/cas-merge.ts),
and [`cas-evidence.ts`](../src/workspace/cas-evidence.ts)):
three-way merge of `B0`, fork writes, and `B_now`; staged `DirtyWorkspace`
trapping; dual VFS/`atime` read-set and symlink dependency checks (failing
closed on `unobserved`); symlink-safe mutation application and opaque `txId`
path encoding across both `'cas'` and `'strict'` modes; companion `serviceCmd`
supervision; bounded unlocked retesting; and explicit stop confirmation that
blocks publication and retains the fork and lease as `indeterminate` on any
unconfirmed branch, gate, or service stop. The separate
writeback prototype and report isolate cross-file write skew in S3 and a leaked
daemon producing a false retest pass in S7.
[CAS writeback](../src/workspace/cas-writeback.ts),
[Workspace transactions](../src/workspace/transactions.ts),
[writeback protocol](../audit/writeback/README.md),
[experiment report](../audit/writeback/REPORT.md),
[prototype implementation](../audit/writeback/runtime.mjs).

### `workspace_rollback`

Restore the referenced snapshot only within its declared roots. Recompute the
tree fingerprint with the snapshot's coverage rules and report the outcome,
any unrestored paths, `coverageBasis`, and `outOfScopeEffects`.

| `coverage` | Required evidence |
| --- | --- |
| `complete` | Verified restoration and confinement. Ignored files are restored or proven unchanged. |
| `non_ignored` | Verified restoration of non-ignored files and confinement. Ignored files remain unaccounted for. |
| `declared_roots` | Restoration evidence is limited to the declared roots. Report partial restoration and any unrestored paths separately. |
| `none` | Restoration could not be verified. |

For an ignored-file claim based on a manifest, verify the stored digest and
compare the current ignored paths and their metadata against the manifest for
that snapshot. A missing or invalid artifact, changed entries, or an
inconclusive metadata-only change prevents `unchanged_verified`. Unverified
confinement caps coverage at `declared_roots`.
[Rollback implementation](../src/supervisor/rollback.ts),
[ignored-file manifest](../src/snapshot/ignored-manifest.ts).

### `op_adjudicate`

Recover unfinished operations against their recorded intent, identity and
original driver evidence. A proven unreleased gate can establish that the
command never ran. A missing identity without that proof, or an unverifiable
stop, requires `indeterminate` and retains the leases. When the kernel can
prove the tree is gone but missed the exit, record `exit_unobserved` as the
termination reason and preserve the unknown execution outcome.

Adjudication is the sole audited exit from indeterminate isolation. Require
an authorized actor and durably record the operation ID, verdict, and supplied
evidence before releasing leases. `confirmed_stopped` requires stop
evidence. `abandon_with_residuals` records the explicit acceptance of
residual risk. Preserve the original indeterminate outcome with its
adjudication attached. A verdict grants neither application success nor
permission to replay the side effect.
[Recovery engine](../src/recovery/engine.ts), [domain adjudication](../src/domain.ts).

## Local transport and persistence

Use an owner-only (`0600`) Unix domain socket in a safe, owner-controlled
directory. For native stdio bindings, use private inherited streams and the
same authenticated framing, with diagnostics on stderr. The reference
`LocalIpcServer` uses one UTF-8 JSON object per newline, with request fields
`id`, `method`, optional `params`, and `auth`. Responses echo
`id` with a `result` or `error`. Bound frame buffering and reject
invalid credentials before dispatch. The transport `id` correlates frames.
The durable `opId` identifies an operation across reconnects.

`auth` carries `sessionKey`, `capabilityId`, and `nonce`. The
session key is 32 random bytes encoded as lowercase hex.
`capabilityBoundNonce` is the lowercase hex HMAC-SHA256 over
`xio/local-ipc/v1\0<capabilityId>\0<epoch>`, using the decoded session key
and NUL separators. Resolve the capability and check its current epoch on every
request. Fence stale owners at the durable store even when a transport has
accepted their credentials. The current Micro-Arbiter publishes discovery data in the owner-only
`arbiter.json` manifest (`xio-arbiter/1`). Its dispatch methods follow
`OsMedium`, serialize concurrent `close()` calls, abort in-flight `await` RPCs
on peer UDS socket disconnect, and verify client liveness against OS process
start times (`readStartTime`) to prevent PID-reuse session pinning. The native
reaper's `fd 3` frames are a separate driver protocol.
[Local IPC](../src/ipc/local-socket.ts), [arbiter manifest](../src/arbiter/protocol.ts),
[arbiter dispatch](../src/arbiter/server.ts), [reaper protocol](../native/xio-reaper/PROTOCOL.md).

Use SQLite in WAL mode with `synchronous = FULL`. One epoch-fenced owner
writes a domain ledger. Order durable intent and lease registration before
execution, persist identity before opening the gate, and atomically record the
terminal result with any permitted lease release. On restart, reconstruct
retained leases before admitting mutations. Keep a partially applied commit
and its redo source isolated. Report missing evidence explicitly because
database durability alone cannot establish the outcome of a filesystem or
process effect. Safe journal compaction ([`sqlite-compaction.ts`](../src/store/sqlite-compaction.ts))
evicts settled historical operations and completed transaction groups atomically
inside an epoch-fenced transaction while preserving active operations,
unadjudicated `indeterminate` records/leases/artifacts, unsettled `TX_COMMITTING`
barriers, live snapshots (and post-snapshot confinement evidence), and the
configured `opId` replay retention window, followed by `PRAGMA wal_checkpoint(TRUNCATE)`
and optional `VACUUM`.

[`OperationRecovery.tla`](tla/OperationRecovery.tla) checks the gated process
model under crashes for `GateBeforeEffect`, `AtMostOnce`,
`NoPrematureRelease`, `IndeterminateHoldsLease`, and honest terminal
results. Concrete transport and workspace CAS behavior require their own
tests. [SQLite implementation](../src/store/sqlite.ts),
[real crash matrix](../tests/fault/crash-matrix.test.ts).

## User Space surfaces

| Surface | Schema | Evidence |
| --- | --- | --- |
| `@xioflow/kernel/surface` (`run`, `edit`, `inspect`, `branch`) | 4 tools, 8,910 B | In the 30-task multirepo evaluation, passes rose from 27/30 (90%) to 30/30 (100%) against raw shell/file tools. Mean total tokens rose from 22,525 to 41,878 (+86%, rounded). |
| Safe-writeback `attempt({ script, service?, accept, timeoutMs? })` | 1 tool, 585 B | The `xio-writeback` arm passed 40/40 deterministic episodes with 0 false acceptances and 0 orphan survivors. |

The first experiment measures model usage on repository tasks. The second
uses scripted concurrency fixtures and zero model calls. Schema bytes measure
interface size. Both surfaces can evolve above the same six primitives.
[Multirepo results](../audit/paper/results/multirepo-30tasks.json),
[writeback report](../audit/writeback/REPORT.md),
[deterministic results](../audit/writeback/results/deterministic-comparison.json).

## Native replacement gates

A standalone Rust or C implementation can replace the TypeScript runtime once
all of these checks have evidence for the same build.

| Gate | Required evidence |
| --- | --- |
| Standalone artifact | Run the binary on every claimed POSIX platform with Node.js absent. Link kernel dependencies statically and declare any platform system libraries and driver prerequisites. Exercise both local transports with the same binary. |
| Black-box parity | Run the existing numbered [conformance suite](conformance.md) through an adapter bound to the binary. Pass `core` and `workspace` on the claimed drivers, with hard limits tested where supported. Record the suite version, build, driver and platform. Record unsupported cases separately from passes. |
| Crash and recovery | Pass `pnpm check:tla` for [node](tla/OperationRecovery_node.cfg) and [reaper](tla/OperationRecovery_reaper.cfg) configurations. Run the real crash-point matrix against the binary and verify side-effect counts, settlement, retained leases and adjudication after restarts. Exercise handover of a ledger with unfinished operations and legacy evidence. |
| Transport and workspace | Exercise malformed frames, stale credentials and epochs, same-ID retries, and cancellation races. Test fork isolation and rollback coverage, plus concurrent writeback with dirty files, read-set changes, base movement during retest, and failed tree cleanup. Verify the final files independently. |
| Host compatibility | Run existing SDK and CLI consumers through the adapter, preserving package exports and observable behavior. Pass the [installed-package smoke test](../scripts/verify-package.mjs) and satisfy the [ABI freeze criteria](../docs/ROADMAP.md#11-abi-v1-冻结判据). |

The current suite drives consumer adapters through a TypeScript harness. Native
replacement needs an adapter and runnable evidence on the binary itself.
Implementation scheduling follows [RFC-0001](rfc/README.md).

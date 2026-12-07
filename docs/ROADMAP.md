# xioflow 路线图与优化流程

## 2026-11-24 现状收敛与分层裁决（覆盖早期日期条目）

为消除两个月内多次范式切换带来的规范漂移与心智负担，当前仓库按四层严格划界（实时契约以 [`spec/current-contract.md`](../spec/current-contract.md) 为准）：

1. **稳定底层执行内核（主线资产）**：`ExecutionDomain`、`ProcessSupervisor`、`RecoveryEngine`、`NodePlatformDriver`、`ReaperPlatformDriver`、`CgroupPlatformDriver`、`GitShadowSnapshotDriver` 与写入隔离驱动；由编号契约套件、崩溃点矩阵与 TLA+ 守护。
2. **活跃 OS Medium、本地 UDS Micro-Arbiter 与 CLI 外壳（pre-1.0 演进层）**：2026-11-14（`1bf7081`）移除了实验性 `AgentRuntime`（`src/agents/`、`tests/agents/`）及旧 `scripts/agent-soak.mjs`，实装 `KernelMedium`、`SessionView`、`connectWorkspace` / `WorkspaceArbiterServer`（同机 `0600` 本地 UDS 共享仲裁；原跨语言独立 daemon `xioflowd` 仍保持放弃）、`@xioflow/kernel/surface` 与 `@xioflow/kernel/wrap`（`xio wrap` / `race` / `trace` / `fork`）。
3. **XIO-ISA 预览层（暂缓扩编）**：`@xioflow/kernel/isa` 保持既有 4 个已绑定操作（`workspace.snapshot` / `workspace.rollback` / `control.status` / `control.health`），在获得外部采用信号前不再继续扩编。
4. **研究与评测原型（非稳定内核承诺）**：`audit/` 与 `benchmarks/` 仅用于故障审计、论文级基准与新交互探索（例如 `audit/writeback/` 验证 585 B 单工具 `attempt()` 安全写回以替代实测增耗 +86% Token 的 4 工具 `surface`）。

[Kernel ABI v1](../spec/kernel-abi-v1.md) 定义六个执行原语的目标行为、本地传输与持久化契约，以及替换 TypeScript 参考实现所需的证据。原生实现的排期仍按 [RFC 队列](../spec/rfc/README.md) 决定。

仓库验证使用 `pnpm test` 运行 `tests/` 下的 Vitest 套件，使用 `pnpm test:research` 单独运行本地研究套件。`pnpm test:all` 顺序运行两者。

---

## XIO-ISA v1 当前边界（Gate 0，2026-11-02，历史记录）

本路线图的当前主线是本地、嵌入式的 Node.js/POSIX 执行内核：参考实现
是单个宿主进程内运行的 TypeScript 包，支持 Node.js `>=22.13` 的 Linux
和 macOS；WSL2 只按 Linux driver 实际暴露的能力报告。Windows、远程执行
和同一工作区的跨进程仲裁不属于 v1 关键路径，历史设计只作为复活参考。

Core、stdlib、adapter、research 四层的职责和 issue 路由以
[XIO-ISA v1 scope](../spec/isa-v1/scope.md) 为准；无法归类的需求进入
[RFC 队列](../spec/rfc/README.md)，不能直接扩展稳定内核。

ISA version、schema version、driver capability version 和 package version
各自独立；`xio/1`、`xio/1.0`、`xio/1.1` 与未知 minor 的规则见
[XIO-ISA v1 versioning](../spec/isa-v1/versioning.md)。

> **2026-11-03 已验证的预览增量（未发布）**：SDK `@xioflow/kernel/isa`、CLI `plan`/`execute` 和 MCP `execute` 共用入口适配；plan 不取得域，默认只作结构检查，副作用需宿主显式绑定既有 Run/capability。当前 durable opcode 仅 snapshot/rollback/status/health，其余及 transaction 保持 unsupported。MCP 取消阻止 binding 后及后续派发，不伪造已派发 snapshot 的停止。Linux 结果保留 `unreapedPids`，区分执行停止与 PID 被父进程收集。`pnpm test` 已分开 Vitest 与七个本地 Node 研究套件；conformance 报告分列可运行、目录声明和 unsupported。证据见[adapter 预览](../audit/reports/isa-adapter-preview-2026-11-03.md)、[测试编排](../audit/reports/test-orchestration-2026-11-03.md)与[conformance 报告](../audit/reports/conformance-evidence-2026-11-03.md)。这些增量不等于 I-09、AD 全组、Q-08 或稳定发布门禁完成；24h/7d、平台与采用门仍需独立证据。

> **2026-10-13 方向裁决（晚，优先于当日早间条目）**：①Rust 核心、语言绑定与 daemon/多客户端（原 P2、P4，及 P1 中的 Rust 夹具）**放弃**，归档理由与复活条件见[附录 A](#附录-a已放弃方向2026-10-13)；②P1 拆分：**P1a（协议 JSON Schema、schema v1 迁移、黑盒 conformance、TS stdio 适配器、英文规范补齐）解冻进主线**——契约是语言无关性的期权，砍实现不砍可移植契约；P1b（Rust 版 xf-fixture）删除，夹具沿用现有 TS 实现（`audit/fixture/xf-fixture.mjs`）；③AgentRuntime 以「调度 vs 策略」线为边界（ARCHITECTURE 裁决 6 修订）生长为轻量调度框架：准入/预算/取消/生命周期/checkpoint/证据门控可长，模型协议/提示词/任务分解/验收/业务编排永不进入内核；④仲裁范围如实收窄为单宿主进程（ARCHITECTURE 裁决 3 修订）：跨进程接入同一工作区显式失败（`DomainLockedError`），worktree 分域是参考模式。

> **2026-10-13 主线调整：执行内核作为共同基石。** 用户要求以创新与实用价值为目标，优先建立多个上层产品可以共同依赖的内核。评价依据是契约正确性、隔离、故障恢复、可嵌入性和长期可维护性。下面保留的历史冻结、采用门和实验安排，不覆盖本条方向。

## 当前主线与出口条件

| 阶段 | 要交付的能力 | 出口条件 |
| --- | --- | --- |
| 基础加固 | 不透明操作 ID、产物所有权、异常后的 SQLite 原子性、保守路径依赖、同域统一仲裁 | 缺陷先失败后通过；跨入口不重复执行、不提前释放租约、不覆盖冲突提交；共享契约与打包消费者验证覆盖 |
| 可移植契约 | 执行、停止、恢复、资源、证据的版本化边界；完整结果判别类型与输入校验；平台驱动遵守同一组行为契约 | 黑盒夹具可以检验不同实现，类型完整表达 indeterminate，能力差异可观测，旧库和旧证据迁移有明确结果；冻结只发生在实际验证之后 |
| 资源生命周期 | 有界排队与内存、journal 保留和压缩、产物回收、完整 shutdown | 持续负载和故障下所有工作均有归属；回收不破坏恢复证据；测量宿主响应性和资源增长，保留失败样本 |
| 可验证恢复 | 在变化的工作区中检验依赖、选择有效恢复边界、重建上下文与文件状态 | 正确结果与其他参与者的改动均保留；不完整或非确定性证据不能放行；与完整重跑和普通检查点恢复作正确性对照 |
| 多宿主接入（嵌入式） | 独立宿主以 Node.js 嵌入包消费已验证的契约 | 独立宿主接入无需复制监督、持久化和隔离实现；同进程多入口共享仲裁（契约 #64/#65）；跨进程接入同一工作区显式失败（裁决 3） |

本轮加固复用现有 TypeScript 内核、SQLite journal 和平台驱动。创新集中于可验证的执行与恢复机制；模型协议、提示词、业务工具和界面由上层产品提供。Rust、daemon 和更多绑定已随 2026-10-13 方向裁决放弃（附录 A）；不以新增模块数量作为进展。

> **当前接入入口**：[当前实现契约](../spec/current-contract.md) 区分已实现保证、实验性 AgentRuntime 和已放弃的 Rust/daemon 方向。下面带日期的路线裁决是历史记录，不代表对应功能均已发布。

> **2026-10-05 作用域与资源边界**：`parentId` 定义 fail-fast 任务树，父任务通过 `waiting` 等待子任务；Run 共享 step/agent 预算持久化，命令在分配排队对象前限流。可选 `workspaceVersion` 拦截校验期间变化的依据，不承诺执行期间的文件系统隔离。`scripts/agent-soak.mjs` 提供取消、排队、写盘故障与 SIGKILL 的持续负载，报告内存、journal 和事件循环延迟。全天稳定性、journal 压缩、token/费用核算尚无完成声明。

> **2026-10-05 停机增量**：新增 `AgentRuntime.shutdown()`，先停止接收和派发新工作，再取消活跃 quantum、等待命令与重建收尾，最后交还 runtime 所有权。异常不伪装成功，非协作式 callback 不伪装已经停止。协议见 [shutdown contract](../spec/agent-runtime.md#shutdown-contract)，仍沿用已有 journal 和进程监督器。

> **2026-10-05 生命周期增量**：在现有 agent 内核上补充 `interrupt`，将请求中断、传播取消、等待工具结清和保留 checkpoint 分开处理。协议与边界见 [interruption contract](../spec/agent-runtime.md#interruption-contract)。继续复用现有 runner 和进程驱动；本增量不引入 daemon、模型协议或另一套调度框架，也不宣称已经完成 Linux 同等范围的 AI 内核。

> **2026-10-01 主线明确**：目标是由内核持有 agent 生命周期、任务归属和工具执行权的多 agent 运行方式。创新假设收紧为「工作区变化后的观测有效性驱动调度与局部恢复」，不将通用调度、checkpoint 或 Linux 式命名当作创新。先复用现有事务观测重放做可复现的前缀恢复实验，再接入一个现有 agent runner；不先扩展完整框架。[已有方案、实验与边界](../audit/observation/RECOVERY.md)。此条优先于下面保留的历史方向说明。

> 产品目标与协议以 [`ARCHITECTURE.md`](./ARCHITECTURE.md) 为准（§0.0 产品目标、§0.2 九项架构裁决、§7 契约清单）。本文件是**执行计划与「规范 ↔ 当前实现」差异的唯一来源**。
> 不设日期，按出口条件推进；每个阶段的出口条件满足之前，不启动依赖它的阶段。
>
> **2026-09-30 方向调整**：项目目标从「外部采用」改为「创新优先」，产出单位是可复现的结果（一个数字、一张表、一组复现脚本），不是功能或版本号。当前主线是四件事：对现有 agent harness 的执行层做故障注入审计、工具结果未知时的模型行为实验、观测级校验的工作区事务、观测依赖的证据新鲜度。主线结束或另行决定之前，P1（协议 JSON Schema、schema v1 迁移、conformance 套件迁移、Rust 版 `xf-fixture`）、P2（Rust 核心、Python 绑定、Windows 驱动）与 P4（daemon 与多客户端）冻结，§7 的采用门不再决定先做什么。以下各节保持原样，作为冻结前的计划记录。

---

## 0. 推进原则

1. **协议与契约先行，实现跟随**：任何行为先落到 ARCHITECTURE 与 §7.2 契约编号，再写实现。
2. **先写失败契约再修**：每个缺陷对应一个 §7.2 条目，先让它在当前实现上失败，修复后变绿。
3. **先修“撒谎”的地方**：返回虚假成功、虚报能力、吞掉失败的问题，优先级高于新功能。
4. **采用与技术并行**：从 P1 起同步寻找外部设计伙伴；止损线写死在 §7。
5. **活性检查与一致性重扫**：任务与 Checklist 严禁写快照死事实（如写死未发布的版本号或临时暂停状态），一律采用活性对账表达式（如 `dist-tags.latest == 依赖版本`）；**每阶段出口时强制重扫 open 任务一致性**，消除跨仓与跨阶段事实脱节。

---

## 1. 阶段总览

> **2026-10-13 方向裁决后的状态**：下表为 2026-09-30 冻结前的历史计划记录。P1 拆分为 P1a（解冻进主线，见 §3）与 P1b（删除）；P2/P4 归档（附录 A）；P3 主体已由 TS 实现吸收（0.3.0–0.7.0），剩余出口（覆盖矩阵、契约提升）并入当前主线。现行主线以上方「当前主线与出口条件」表为准。

| 阶段 | 目标 | 关键产出 | 出口条件 | 依赖 |
|---|---|---|---|---|
| **P0 止血** | 修掉 0.1.x 上已被证实的诚实性与挂起缺陷，保护 xiocode 现网用户 | Trusted Publishing 跑通；`0.1.5`；`0.2.0` | §2.4 | — |
| **0.3.0 幂等执行** | opId 域内唯一、幂等重放与审计事件（契约 #45–#49） | `quickRun`、durable 引擎重放套件（Temporal/LangGraph）、设计伙伴切入 | 0.3.0 发布与采用门判定 | P0 出口（0.2.0 发布） |
| **service 监督** | 长驻子进程（如 MCP stdio server）生命周期受管与重启（契约 #50–#52） | `kind: 'service'`、stdio stream 模式、readiness 探测、声明式重启 | 通过契约 #50–#52 | P0 出口（0.2.0 发布） |
| **P1a 协议与契约冻结 v1（解冻）** | 把契约从 TypeScript 代码里剥离成语言无关的规范 | JSON Schema、schema v1 与迁移、黑盒 conformance（TS 夹具）、TS stdio 适配器、英文规范补齐 | §3.3 | 基础加固出口 |
| **P1b Rust 版 xf-fixture** | —— | **已删除（2026-10-13）**，随 P2 归档（附录 A） | — | — |
| **P2 Rust 核心 MVP（嵌入模式）** | —— | **已放弃（2026-10-13）**，见附录 A | — | — |
| **P3 快照回滚与写入限制**（主体已随 0.3.0–0.7.0 在 TS 实现） | 兑现“进程 + 文件系统变更”的管辖范围 | `git-shadow` 快照驱动、materialize 分叉、capability、写入限制驱动 | §5.3 | — |
| **P4 daemon 与多客户端** | —— | **已放弃（2026-10-13）**，见附录 A | — | — |
| **P5 生态与采用** | 让第三方框架真正接入 | 设计伙伴、集成指南、英文规范 | §7 | 从 P0 出口起并行（采用门在 P1 之前判定） |

关键路径与并行（历史记录，2026-09-30）：产品侧关键路径为 **P0 → 观察期（≥5工作日） → 2.0-cut**；内核仓推进 **P0 → 采用门 → P1 → P2 → P3 / P4**。2026-10-13 方向裁决后，P2/P4 出局，现行主线以「当前主线与出口条件」表为准。

---

## 2. P0 — 0.1.x 止血

> **状态（2026-10-13 核对）**：本阶段已完成——0.1.5 之后经 tag 触发的 `release.yml` 连续发布（机制为 Trusted Publishing，见 CHANGELOG 发布说明），npm `dist-tags.latest` 已到 0.7.0（与 xiocode 锁定版本一致）。2026-10-13 复查备注：`npm audit signatures` 显示 0.7.0 带 registry 签名，但本地 truststore 缺对应公钥、无法本地完成验证；provenance 与「要求 2FA、禁止 token 发布」的包设置需在 npmjs 侧确认（见任务清单 P0-4）。以下正文保留为历史记录。

xiocode 默认走内核路径，下列缺陷此刻就在用户机器上发生。P0 只在 TypeScript 实现上修，不引入新架构。

### 2.1 发布对齐（最先做）：一次性配置 npm Trusted Publishing
- `main` 上已有僵尸 leader 恢复修复，但 npm 最新仍是 `0.1.4`，xiocode 锁定 `0.1.4`。
- 2026-09-23 本地核查：`~/.npmrc` 中的旧 token 已失效（`npm whoami` 返回 401）；npm 正在限制可绕过 2FA 的 token 直接发包（0.1.0–0.1.4 正是这样发的）；包所有者为 `xioshark`；`npm publish --dry-run` 打包正常。结论：不再使用本地 token 发包。
- 按 D1，一次性配置 Trusted Publishing（OIDC）。`release.yml` 已实现该路径，只差开关：
  1. 用户在 npmjs.com → `@xioflow/kernel` → Settings → Trusted Publisher → GitHub Actions，填写 organization `Xio-Shark`、repository `xioflow`、workflow `release.yml`，environment 留空；
  2. 设置仓库变量 `NPM_TRUSTED_PUBLISHING_ENABLED=true`；
  3. CHANGELOG 的 `[Unreleased]` 改为 `[0.1.5]`，打 tag `v0.1.5`，由 workflow 发布并校验 provenance；
  4. 确认发布成功后，建议在包设置中开启“要求 2FA 并禁止 token 发布”，彻底关闭 token 路径。
- 之后 xiocode 升级到 `0.1.5` 再发 `1.3.1`。分发渠道总表见 §8.1。

### 2.2 缺陷清单

以下均已通过对 `dist` 的黑盒调用复现；P0 实施时第一步就是把每一行写成失败测试。“契约”列对应 ARCHITECTURE §7.2 编号。

| ID | 缺陷（已实测） | 违反 | 修复方向 | 契约 |
|---|---|---|---|---|
| P0-1 | 跨重启身份核验只看“命令行包含 execPath”，复用同一 PID 的无关 `node` 进程被判为 `is_original_process`，恢复流水线会终止它；`accurateStartTime: true` 为虚报 | §4.1.1 | 读取 OS 进程创建时间（Linux `/proc/<pid>/stat` 第 22 字段 + `boot_id`；macOS 读 `ps -o lstart=`，精度为秒，配合 `commandFingerprint` 做否定）；读不到则 `cannot_determine`；能力字段改为 `startTimeSource` | #23 |
| P0-2 | `timeoutMs=500` 且有 `setsid` 逃逸后代持有管道时，`executeProcess` 要等逃逸进程自行退出才返回（实测 8070ms；常驻进程则永不返回） | §4.2 第 5 条 | 超时分支等待 `onRootExit`，排空走与正常退出相同的有界路径 | #11 |
| P0-3 | 宿主在 spawn 之后、`active` 提交之前崩溃，恢复判为 `cleaned_unspawned` 并释放租约，而子进程仍存活 | §3.1 | 声明 `gatedSpawn: false`；恢复时扫描进程表匹配完整 argv，命中则 `indeterminate` 并保留租约 | #24 |
| P0-4 | 对不存在的操作 `cancelOperation` 返回 `{ stopped: true }`；域已关闭时同样返回 true | §4.2 第 6 条 | 抛 `OperationNotActiveError` | #12 |
| P0-5 | 不申请资源的操作绕过 `maxConcurrentOps`（上限 1 时 3 个操作并发跑完） | §4.4.3 | 活跃操作集合独立于资源表计数 | #13 |
| P0-6 | 恢复后 Run 永久停留在 `running` | §3.2 第 5 步 | 恢复结束时按规则收敛 Run 状态 | #25 |
| P0-7 | `indeterminate` 没有受审计出口，只能调用公开的 `domain.releaseResources` 绕过（无 journal、无 epoch 校验） | §3.6 | 新增 `adjudicate()`；`releaseResources` 移出公开 API | #26 |
| P0-8 | 每个操作每 30ms 同步执行一次 `ps -A`，阻塞宿主事件循环（实测 1 个操作 p50 41ms；4 个并发 p50 167ms / p99 201ms） | §4.4.5 第 4 条 | 全域共享一个异步采样器，每周期只读一次进程表 | 性能基线（见 §2.4） |
| P0-9 | 转储文件打开 / 写入 / 刷盘失败被 `catch {}` 吞掉，结果仍返回 `outputRef` 与按内存流计算的哈希 | §1.1、§4.3 | 记录 `spillError`，失败时不返回引用；哈希改为对落盘内容计算 | #5 |
| P0-10 | 内存只保留 Head，测试失败信息所在的 Tail 丢失；截断可能切断 UTF-8 字符 | §4.3 | Head + Tail 环形保留，按字符边界截断 | #3 |
| P0-11 | 心跳失败路径在生产代码中调用 `unsafeSetCurrentEpochForTesting(-1)`；`ExecutionDomain` 构造失败时泄漏锁 fd 与锁文件；锁文件只凭 PID 存活判断，PID 被复用时会永久挡住 `acquire` | §0.2 裁决 1 | 内部 fence 方法；构造失败回滚锁；锁文件判定结合 owners 表租约过期 | 单测 |
| P0-12 | `inputFingerprint` 默认是可读拼接串，不是哈希 | §2 | 改为 sha256 | 单测 |
| P0-13 | 资源等待靠 50ms 轮询竞争，非 FIFO | §4.4.3 | 等待队列按登记顺序放行 | #7 |
| P0-14 | 僵尸 leader 恢复用例只在仓内测试中，未进共享套件 | §7.2 | 提升进 `@xioflow/kernel/testing` | #22 |

**2026-09-24 / 09-25 新审出（N 系列）**：代码审查发现，未登记在上表。「证据」列标明是黑盒实测还是代码审查；代码审查项在所属批次先写失败测试补齐实测。批次 B1 已完成，B2–B4 为 0.2.0 的后续批次。

| ID | 缺陷 | 证据 | 违反 | 修复方向 | 契约 | 批次 |
|---|---|---|---|---|---|---|
| N1 | 编造执行事实：恢复与停止路径硬写 `exitCode: 137` / `signal: 'SIGKILL'`，journal 同一 op 出现两条结果事件 | 实测 | README Guarantees、§3.4 | 结果只由 `executeProcess` 写一次；未观测字段写 `null` | #41 | B1 ✅ |
| N2 | 按 pgid 清场没有身份证据：宿主重启或 pgid 复用时会误杀无关进程组 | 代码审查 | §4.1.1 | 清场前要求 `bootId` 一致且成员启动时间不早于 op spawn；否则 `indeterminate` | #42 | B2 |
| N3 | 单个 op 失败改写整个 Run；已终结 Run 仍接受新 op | 实测 | §3.3 | Run 状态只由发行版上报、恢复收敛、停止未确认三种来源改变；已终结 Run 拒绝新 op | #43 | B1 ✅ |
| N4 | spawn 后写 `active` 失败时子进程成为孤儿 | 代码审查 | §3.1 | 登记失败先经停止流水线终止子进程，再结清 | — | B2 |
| N5 | 组信号失败（含 ESRCH）退回 `kill(pid)`，该 pid 可能已被复用 | 代码审查 | §4.1.1 | 删除单 PID 退路，失败如实上报 | #42 | B2 |
| N6 | 资源释放不经 epoch 栅栏、不写 journal | 代码审查 | §0.2 裁决 1 | 私有释放 API 走栅栏并写 `RESOURCES_RELEASED` | #26 | B2 |
| N7 | 未截断的转储文件既不引用也不删除，无限累积 | 实测 | §4.3 第 2 条 | 结清时删除；最小 `pruneArtifacts` | #44 | B3 |
| N8 | 在飞 opId 重复提交：原操作的排他租约被释放，第三方随即并发进入同一资源，原操作变得不可取消 | 实测 | README Guarantees、§0.2 裁决 2 | 入口显式拒绝（`DuplicateOperationError`），原操作不受影响；0.3.0 放宽为幂等重放 | #40 | B2 |

非代码漂移（本次文档修订已处理）：CHANGELOG 把共享套件写成 19 项（实际 18 项，僵尸用例在仓内测试）；ARCHITECTURE 旧 §6 标题“十五项”与正文“18 项”矛盾且列出了未实现的 cgroup 条目。
xiocode 侧待办（已关闭，2026-09-29）：`kernel-adapter.ts` 已由 `kernel-session.ts` / `kernel-result.ts` 取代，`onOutput` 经 `onStreamChunk` 转发的描述已随之更正。

### 2.3 版本策略
- `0.1.5`：只包含 `main` 上已有的修复，完成 §2.1 配置后立即经 Trusted Publishing 发布。
- `0.2.0`：P0-1 至 P0-14 与 N1–N8。按 D2 已接受以下行为变更（取消不存在的操作会抛错、`releaseResources` 不再公开、能力字段 `accurateStartTime` → `startTimeSource` / `gatedSpawn`），另含重复 opId 抛 `DuplicateOperationError`、新增 `adjudicate()` 与 `reportRunCancelled()`（D22），在 CHANGELOG 中逐条列出；xiocode 同步适配后再发产品版本。

### 2.4 出口条件
- 每个 P0 项与 N 项都有“修复前失败、修复后通过”的测试；契约 #3、#5、#7、#11–#13、#22–#26、#40–#44 在共享套件中由“计划”变为已实现。
- 性能（D13）：常规 CI 只放确定性代理——执行、取消、恢复热路径上同步子进程调用为 0（静态门禁）；4 个并发操作下宿主事件循环延迟 p99 < 20ms（当前 p99 201ms）放进独立的 perf workflow，只报告、不阻断合并，发版前人工核对。
- `pnpm typecheck`、`pnpm test`、`pnpm verify:package` 全绿；xiocode 在 `0.2.0` 上全量测试通过，并完成一次 `kill -9` 恢复演练。

---

## 3. P1a — 协议与契约冻结 v1（2026-10-13 解冻，脱离 Rust 方向）

> 原第 3 节的「协议 JSON Schema、schema v1 迁移、黑盒 conformance、TS stdio 适配器、英文规范」保留为 P1a 主线；原「Rust 版 xf-fixture」行删除（P1b，附录 A）。

### 3.1 产出
| 产出 | 位置 | 说明 |
|---|---|---|
| 协议 JSON Schema | `spec/protocol/v1/` | §2 / §4 / §5 全部消息形状的机器可读定义；ARCHITECTURE 保持为叙述性规范 |
| 数据库 schema v1 | `spec/schema/` | `domain.db` DDL、`user_version = 1`、从 0.1.x（`user_version = 0`）的迁移；含 `snapshots` 与裁决记录表 |
| 夹具程序 `xf-fixture` | 现有 TS 实现（`audit/fixture/xf-fixture.mjs`）提升为 conformance 夹具 | `spawn-tree`、`escape-setsid`、`flood-output`、`hold-pipe-after-exit`、`ignore-signals`、`write-files`；Rust 版夹具随 P1b 删除 |
| 黑盒 conformance 套件 | `conformance/harness/` | 经 stdio 上的 §5 协议驱动被测实现；迁移现有共享套件条目 + 仓内僵尸用例；能力门控条目报告 `unsupported` |
| TypeScript stdio 适配器 | `adapters/ts-stdio/` | 让 0.x 参考实现以协议形式接受 conformance 测试 |
| 停止结果三态 | TypeScript 实现 | `StopProcessResult.stopped` 从布尔改为三态，与 §4.1 对齐（已在 0.2.0 B4 提前落地收口，包含 `confirmed_stopped` \| `not_stopped` \| `cannot_determine`） |
| 英文规范 | `ARCHITECTURE.en.md`（至少 §0、§3、§5、§7） | 框架作者以英文读者为主 |

### 3.2 规则
- 协议在 P1a 出口时标记为 `protocol v1.0.0-rc`；正式版转正条件以 0.x→1.0 出口判据为准（判据另行成文；原「P2 出口时转正」随 P2 归档作废）。
- 共享套件原编号（S1–S18）在迁移后作废，统一使用 §7.2 编号。

### 3.3 出口条件
- TypeScript 参考实现经适配器通过 L1 + L2 全部条目，H 等级如实报告 `unsupported`。
- 用一个真实的 0.1.x 崩溃现场 `domain.db` 验证 v0 → v1 迁移，并能被恢复流程接管。
- JSON Schema 与 ARCHITECTURE 的类型定义逐字段一致（CI 校验）。

---

## 4. P2 — Rust 核心 MVP（已放弃，见附录 A）

> **2026-10-13 方向裁决归档**：单实现聚焦，TypeScript 嵌入式核心已兑现全部已验证契约，跨语言需求无真实信号；复活条件见[附录 A](#附录-a已放弃方向2026-10-13)。以下保留为历史计划记录。

### 4.1 Crate 划分
| Crate / 包 | 职责 |
|---|---|
| `xioflow-core` | 执行域、所有权（`flock` + owners 表 + epoch）、SQLite 存储（WAL + FULL）、监督器、恢复、裁决、协议类型（serde） |
| `xioflow-driver-unix` | Linux / macOS：`pre_exec` + 门管道实现受控启动；进程组；OS 进程创建时间（`/proc`、`libproc`）；异步共享采样器 |
| `xioflow-driver-windows` | `CREATE_SUSPENDED` + Job Object + `ResumeThread`；`GetProcessTimes`；整组终止 |
| `xioflow-node`（napi-rs） | 作为 `@xioflow/kernel` 1.0 发布到 npm，按平台预编译二进制（§8.1） |
| `xioflow-py`（PyO3 + maturin） | 按平台构建 wheel 发布到 PyPI（§8.1） |
| `xioflow-stdio` | 协议 stdio 适配器，供 conformance 使用 |

### 4.2 迁移与兼容
- Rust 核心打开 0.1.x 的 `domain.db` 时按 §1.2 迁移，并能裁决其中遗留的崩溃现场。
- 内置 supervisor 回退路径与逃生开关计划在 xiocode 2.0.0 删除（0.4.0 接入后的实战观察期通过为前提）；截至 xiocode 1.x 仍保留 `XIOCODE_PROCESS_KERNEL=0`，且其作用范围已收窄为「只切换进程执行器」——内核会话（Run / 快照 / journal）始终开启。P2 专职负责 TS 内核向 Rust 内核绑定的平滑切换，不再承担删 supervisor。
- **engines 策略**：最低 Node 22.13（由内核存储依赖 `node:sqlite` 无 flag 运行要求及工具链 `@rolldown/binding` 原生绑定下限 `>=22.12` 共同决定）；此后 engines 跟随支持期内的 Node LTS（Node 20 于 2026-04 已 EOL），不随实现细节（P2 换 napi-rs）回退。
- `@xioflow/kernel` 1.0 在语义相同处保持 API 形状，不同处在迁移指南中逐条列出。

### 4.3 TypeScript 实现的去留
- P2 出口后，TypeScript 实现冻结为参考实现，只接受安全修复；xiocode 默认使用 Rust 绑定满一个发行周期后弃用。

### 4.4 出口条件
- Linux / macOS / Windows CI 矩阵上通过 L1 + L2；H 等级在 Linux cgroup 可用时通过 #37、#38，其余如实报告 `unsupported`。
- 宿主事件循环不受监督负载影响（采样与转储全部在核心线程上）。
- xiocode 通过全新独立特性开关（如 `XIOCODE_KERNEL_IMPL=rust`，不复用已删除的 `XIOCODE_PROCESS_KERNEL`）切换到 Rust 绑定，全量测试与 `kill -9` 演练通过后改为默认。

---

## 5. P3 — 快照回滚与写入限制

### 5.1 快照驱动
1. **`git-shadow`（首个，规范驱动）**：临时 `GIT_INDEX_FILE` 执行 `add -A` → `write-tree` → `commit-tree`，写入 `refs/xioflow/snapshots/<id>`。恢复时用临时 index 执行 `read-tree` + `checkout-index`，删除快照中不存在的**未被忽略**文件，绝不触碰被忽略文件、用户 index、HEAD 与分支。覆盖声明为 `worktree_non_ignored`。支持 `materialize` 分叉临时工作区（`git worktree add --detach`）与 `dematerialize` 回收，用于并行候选尝试（契约 #53–#54）。
2. **`apfs-clonefile`（macOS）**、**`btrfs`（Linux 子卷）**：覆盖声明为 `full_tree`，在 git-shadow 通过 L3 之后再做。

### 5.2 写入限制与 Capability 驱动
- Linux：bubblewrap；macOS：`sandbox-exec`；可选接入 Anthropic `srt`。Windows 首版不提供，回滚一律声明 `declared_roots`。
- 引入结构化 `Capability`（§0.2 裁决 9），统一受管租约、快照根目录与写入限制范围（契约 #55–#56）。
- 文档与 API 中只能称为“回滚正确性保障”，不得称为安全边界（§8 第 1 条）。

### 5.3 出口条件
- `git-shadow` 在三平台通过 L3（#28–#32、#53–#54）；写入限制与 capability 在 Linux / macOS 可用（#55–#56）。
- 发布“快照驱动 × 写入限制 × 平台”的覆盖矩阵，每一格都有 conformance 结果支撑。
- xiocode 基于该原语提供检查点 / 回退功能（发行版侧交互）。**已接入（2026-09-29，xiocode 未发版）**：direct 模式的会话基线与每轮检查点即内核快照，回滚结果呈现 coverage / outOfScopeEffects。

---

## 6. P4 — daemon 与多客户端（已放弃，见附录 A）

> **2026-10-13 方向裁决归档**：跨进程仲裁以 `DomainLockedError` 显式失败 + worktree 分域模式替代（ARCHITECTURE 裁决 3 修订）；契约 #33–#36 状态改为「已归档」。以下保留为历史计划记录。

### 6.1 产出
- `xioflowd`：Unix domain socket / named pipe、JSON-RPC 2.0、握手协商、对端凭据校验、Observer 只读连接、`client_lost` 处理、启动时自动恢复。service 的 `client_lost` 停止流水线在 daemon 模式补齐。
- 生命周期：由绑定按需拉起（`connectOrSpawn`），空闲退出；daemon 进程身份登记在域锁中。
- 绑定：检测到域由 daemon 持有时自动切换为客户端模式（#34）。

### 6.2 验证
- 契约 #33–#36。
- 多框架共存演示：xiocode（Node）与一个 Python agent 同时操作同一仓库，由 daemon 统一仲裁 git index 等资源。
- 浸泡测试：N 个客户端 × M 个操作，随机 `kill -9` daemon 与客户端，结束时零泄漏进程、零泄漏租约，所有 `indeterminate` 均有事实可查。

### 6.3 出口条件
- 三平台通过 L4；浸泡测试连续 5 轮无泄漏、无挂起。

---

## 7. P5 — 生态与采用（从 P0 出口起并行）

- **设计伙伴**：1–2 个在宿主机直接执行命令的开源 agent 项目（TypeScript 或 Python）。筛选依据：其 issue 中出现过孤儿进程、超时失控、输出撑爆、回滚需求，或 retry / resume 后命令被重复执行。
- **集成材料**：0.3.0 的 `quickRun`、op 幂等执行与 durable 引擎示例（Temporal activity、LangGraph node）；“用 xioflow 替换你的 subprocess 封装”示例；英文规范；conformance 等级徽章。
- **反馈闭环**：设计伙伴报告的每个 bug 先落成 §7.2 契约条目。
- **观测指标**：进行中 / 已合并的外部集成数；通过 conformance 的实现数；来自外部的 issue 数。
- **低成本接入面（2026-09-29 落地）**：`xioflow mcp` 让任何 MCP 客户端零集成代码使用内核（`run_command` / 事务 / 快照等 8 个工具，官方 SDK 互通测试），`xioflow otel-export` 把 journal 接入既有可观测性栈。二者降低的是「试用」门槛，不替代采用门：对方仓库里的分支或 PR 仍是唯一判据。
- **止损线（采用门，D11：前移到 P1 之前）（历史记录）**：观察期结束时判定。至少 1 个外部项目进入实际集成（对方仓库里有分支或 PR）⇒ 放行 P1。否则收缩为“xiocode 专用底座”。（2026-10-13 注：Rust、Python 绑定与 daemon 已放弃（附录 A），止损动作相应简化为「暂停 P1a 与生态投入」。）

---

## 8. 横切事项

### 8.1 分发渠道（D1：registry 只经 Trusted Publishing 发布，不使用任何长期 token）

> 表中「P2 起」的行（Rust 二进制、Python 绑定、Rust crate）已随 2026-10-13 方向裁决放弃（附录 A），保留为历史分发计划。

- **库**走各自语言的 registry，且只允许 CI 通过 OIDC Trusted Publishing 发布，本地不保留发包 token；
- **可执行程序**走 GitHub Release + curl 安装脚本 + Homebrew tap。brew / curl 只适合可执行程序，不能替代库的安装方式；
- 所有产物由 tag 触发的 CI 构建，GitHub Release 同时保存一份附件（tgz / wheel / 二进制 + `SHA256SUMS` + 构建来源证明），作为可追溯的构建来源。

| 产物 | 渠道 | 使用方安装方式 | 可信来源 |
|---|---|---|---|
| 内核库 `@xioflow/kernel`（0.x TypeScript、P2 起的 Node 绑定） | npm（Trusted Publishing）+ Release 附件 | `npm i @xioflow/kernel` | npm provenance；Release 附件的 `gh attestation verify` |
| xiocode CLI | npm（在 xiocode 仓配置同样的 Trusted Publishing）+ `install.sh`（curl）+ Homebrew tap | `npm i -g @xioshark/xiocode`；`curl -fsSL …/install.sh \| bash`；`brew install Xio-Shark/tap/xiocode` | 同上；tap formula 固定 sha256 |
| Rust 二进制（P2 起：`xioflowd`、`xf-fixture`、`xioflow-stdio`） | GitHub Release 按平台附件 + curl 安装脚本 + Homebrew tap | `curl … \| sh`；`brew install Xio-Shark/tap/xioflow` | Release 附件来源证明；优先评估 `cargo-dist` 一次生成 Release、curl 安装脚本与 tap formula |
| Python 绑定（P2 起） | PyPI（Trusted Publishing）+ Release 附件 wheel | `pip install xioflow` | PyPI 来源证明 |
| Rust crate（P2 起，可选） | crates.io（Trusted Publishing） | `cargo add xioflow-core` | crates.io |

### 8.2 其他

- **供应链**：所有 registry 包与 Release 附件都由 CI 构建并附来源证明，本地不保留发包 token；Rust 依赖跑 `cargo-deny` / `cargo-audit`；新依赖优先选择发布超过 7 天的版本。
- **CI 矩阵**：ubuntu / macos / windows；`kill -9` 演练作业；新增用例要求连续 5 轮无偶发失败。`kill -9` 演练已由崩溃点矩阵（ARCHITECTURE §7.3）落地，TLA+ 规格由 CI 的 `tla` 作业检查。
- **已裁决：`marked_dead` 的结论**（2026-09-29，崩溃点矩阵与 TLA+ 同时发现）：结果落盘前崩溃、进程已退出时，恢复曾把操作记为普通 `failed`，而进程可能已成功完成副作用。0.5.0 起记为 `failed` + `terminationReason: 'exit_unobserved'`（不选 `indeterminate`：进程已确认不在，扣留租约只会制造人工工作）；协议含义为「结局未知、不可据此换 opId 重试」，由 TLA+ `NoFalseFailure`、崩溃矩阵 I7 与共享契约共同守护。
- **文档同步**：协议变更与 ARCHITECTURE、JSON Schema、CHANGELOG、§7.2 状态列在同一个 PR 中更新。
- **安全**：daemon 的 socket 权限与对端凭据校验；环境变量白名单从不落盘；转储产物权限与域目录一致。

---

## 9. 需要拍板的决策点

| ID | 决策 | 推荐 | 何时需要 |
|---|---|---|---|
| D1 | 分发渠道 | **已决定**：库经 npm / PyPI Trusted Publishing 发布，不用长期 token；可执行程序走 GitHub Release + curl + Homebrew tap（§8.1） | 已定 |
| D2 | 是否接受 `0.2.0` 的行为变更（取消抛错、`releaseResources` 下线、能力字段改名） | **已接受** | 已定 |
| D3 | conformance 套件的实现语言 | **已定（2026-10-13 修订）**：套件与夹具均用 TypeScript（Rust 夹具随 P1b 删除） | 已定 |
| D4 | 协议编码 | JSON-RPC 2.0（零依赖、各语言易接入） | P1a |
| D5 | 是否先占位 PyPI 包名与 crate 名（npm 已有） | **已放弃（2026-10-13，附录 A）**：绑定随 P2 归档 | 已定 |
| D6 | Windows 是否在 P2 即支持 | **已放弃（2026-10-13，附录 A）**：Job Object 驱动依赖 Rust 核心路线；WSL2 定位待实测（见任务清单 P2-1） | 已定 |
| D7 | TypeScript 实现的生命周期 | **作废（2026-10-13）**：TS 是唯一实现，生命周期问题随 P2 放弃消失 | 已定 |
| D8 | 设计伙伴名单 | 由你决定 | P1 |
| D9 | Trusted Publishing 跑通后，是否在 npm 包设置中开启“要求 2FA 并禁止 token 发布” | 开启；彻底关闭 token 发包路径 | P0（0.1.5 发布成功后） |
| D11 | 采用门的位置 | **已决定**：P1 之前（§7） | 已定 |
| D12 | P0-3 的实现路线 | 先做 `/bin/sh` 门管道受控启动 spike，成立则 `gatedSpawn: true`，否则退回进程表 argv 匹配 | 0.2.0 批次 B4 |
| D13 | 性能门禁策略 | **已决定**：常规 CI 用确定性代理，墙钟指标放独立 perf workflow 只报告（§2.4） | 已定 |
| D15 | P3 / P4 的先后 | 由采用门结论与设计伙伴诉求决定 | 采用门判定后 |
| D16 | 0.2.0 适配后 xiocode 是否先发 1.4.0 | **已决定**：先发 1.4.0（保留逃生开关） | 已定 |
| D17 | opId 幂等的范围 | **已决定**：执行域内跨 Run 生效；Run 仍是单次尝试，崩溃后续跑开新 Run | 已定（规范落地于 ARCHITECTURE 下一次修订） |
| D18 | capability 是否签名 | **已决定**：嵌入模式只做结构校验、不签名；daemon 模式再议 | 已定（同上） |
| D19 | service 重启策略归属 | **已决定**：内核提供最小声明式规格 `never \| on-failure(maxRestarts, backoffMs)` | 已定（同上） |
| D20 | 门控后续任务是否提前建立 | **已决定**：提前建为 `todo`，门控条件随任务记录 | 已定 |
| D21 | 新原语的实现语言 | **已修订（2026-10-13）**：新原语一律先在 TS 落地；原「Rust 由 Windows / Python / 亚秒级身份需求驱动」随 P2 放弃（附录 A） | 已定 |
| D22 | 发行版取消 Run 的公开出口 | **已决定**：0.2.0 新增 `reportRunCancelled(runId, reason)`（§3.3） | 已定 |
| D23 | `indeterminate` 的用户出口形式（xiocode） | **已决定**：CLI 子命令 `xio kernel adjudicate <opId>` | 已定 |

---

## 10. 实现状态对照（ARCHITECTURE → 0.1.x 现状 → 落地阶段）

> **历史对照快照**：「现状」列为 0.1.x 时期的记录，现行状态以 `CHANGELOG.md` 与 ARCHITECTURE §7.2 状态列为准；「落地阶段」列中引用 P2/P4 的条目已随 2026-10-13 方向裁决归档（附录 A）。

| 规范条目 | 0.1.x 现状 | 落地阶段 |
|---|---|---|
| §0.2 裁决 1 所有权锁：OS 排他锁 | `O_EXCL` 建文件 + PID 存活判断 + owners 表租约 | P0（修判定）已完成；`flock` 随 P2 放弃 |
| §0.2 裁决 1 epoch 栅栏 | 已实现：`BEGIN IMMEDIATE` 事务内读后比对 | — |
| §0.2 裁决 1 只读 Observer | 未实现 | 嵌入只读 API：未排期；daemon Observer 连接已放弃 |
| §0.2 裁决 3 部署形态（已修订） | 嵌入式单实现即产品 | —（daemon 已放弃，见附录 A） |
| §0.2 裁决 4 回滚诚实性 | 未实现 | 已由 TS 实现吸收（0.5.x–0.6.x，原 P3） |
| §0.2 裁决 5 ABI（协议 / schema / 契约） | 仅 TypeScript API | P1a |
| §1.2 schema 版本与迁移 | 无 `user_version` | P1a（现状见 §7.2 状态列） |
| §3.1 两段式受控启动 | 已实现（POSIX 门管道跳板 `gatedSpawn: true`） | 0.2.0（B4） |
| §3.2 第 5 步 Run 状态收敛 | 已实现 | 0.2.0（B2） |
| §3.4 后置条件恢复 | 未实现，`inputFingerprint` 未被使用 | 已由 TS 实现吸收（观测重放/读集证据，原 P3） |
| §3.5 快照与回滚 | 未实现 | 已由 TS 实现吸收（0.3.x–0.6.x，原 P3） |
| §0.2 裁决 4 / §3.5 被忽略文件的覆盖声明（`non_ignored`、清单、`coverageBasis`） | 已实现（契约 #56 收紧、#57 新增） | 0.5.x（见 CHANGELOG） |
| §3.6 人工裁决 | 已实现（`adjudicate` 唯一审计出口） | 0.2.0（B2） |
| §4.1 `StopProcessResult` 三态 | 已实现（`confirmed_stopped \| not_stopped \| cannot_determine`） | 0.2.0（B4） |
| §4.1.1 身份核验 | 已实现（OS 启动时间 + bootId） | 0.2.0（B4） |
| §4.2 第 5 条 有界等待 | 已实现（超时等待 `onRootExit` 有界排空） | 0.2.0（B1） |
| §4.2 第 6 条 停止请求必须有对象 | 已实现（抛 `OperationNotActiveError`） | 0.2.0（B1） |
| §4.3 Head + Tail | 已实现（Head 75% + Tail 25% 字符安全截断） | 0.2.0（B3） |
| §4.3 转储失败可见 | 已实现（`spillError` + 失败不返引用） | 0.2.0（B3） |
| §4.3 产物回收 `pruneArtifacts` | 已实现（自动清理未截断转储 + 域级 prune） | 0.2.0（B3） |
| §4.4.3 计数口径 / FIFO / 预算持久化 | 已实现（独立并发计数 + FIFO 严格排队） | 0.2.0（B2） |
| §4.4.3 域级内存 / 输出总额度 | 未实现 | 主线「资源生命周期」（P2 H 等级已放弃） |
| §4.4.4 Linux cgroup v2 | 已实现（TS：`CgroupPlatformDriver`，契约 #37、#38；CPU 硬限未实现） | 0.7.0 |
| §4.4.4 Windows Job Object | 不支持 | 已放弃（附录 A） |
| §4.4.5 第 4 条 不阻塞宿主 | 已实现（全域异步采样器，热路径零同步子进程） | 0.2.0（B4） |
| §5 协议 | 无 | P1a（协议 + stdio 适配器）；daemon 部分已放弃 |
| §7 conformance | 27 项 TypeScript 共享套件（已包含 P0/N 项提升；现行数量见 §7.2） | 0.2.0 / P1a 迁移 |
| §0.2 裁决 6 / §3.7 op 幂等重放 | 0.2.0 显式拒绝（#40） | 0.3.0（TS 实现） |
| §0.2 裁决 7 / §3.8 service 监督 | 已实现（S50–S52） | 0.3.x–0.4.x（TS） |
| §0.2 裁决 8 / §3.5 快照 seq 与分叉 | 主体已实现（TS；契约 #53–#54 提升见 §7.2 状态列） | 0.4.x–0.5.x（TS） |
| §0.2 裁决 9 capability 结构校验 | 主体已实现（TS `src/capability`；契约 #55 提升见 §7.2 状态列） | 0.5.x（TS） |

---

## 11. ABI v1 冻结判据

0.x 是已验证契约的演进期。1.0 冻结 ABI 后，破坏性变更只能进入 v2。判据的状态随发布更新。

| # | 判据 | 当前状态 |
|---|---|---|
| 1 | 连续 ≥3 个 minor 无契约语义变更（允许新增契约；不允许修改或删除既有契约的语义） | 未满足（自 0.3.0 幂等重放起契约持续新增，无既有契约语义变更记录，连续计数从下一个 minor 起算） |
| 2 | ≥2 个独立宿主（xiocode 之外 ≥1）通过 L1+L2 conformance（`core` 级），且其声明在案 | 未满足（xiocode 为唯一在案宿主；plain-node 运行入口已就绪，见 spec/conformance.md） |
| 3 | schema `user_version` 迁移演练过至少 1 次跨版本升级（含崩溃现场接管） | 未满足（契约 #27 状态为「计划」） |
| 4 | 协议消息形状（ARCHITECTURE §2/§4/§5）、`domain.db` schema 和契约清单（§7.2）齐备且同步。中英文规范的标题结构一致。 | 部分满足（契约清单与协议形状已成文，CI 已接入 [`check-doc-sync`](../scripts/check-doc-sync.mjs)，schema v1 属 P1a） |
| 5 | 版本策略成文：minor 新增契约的兼容规则、`experimental` 级（AgentRuntime）可随 minor 变更的边界、弃用法从发布到移除的最短窗口 | 未满足（随本文档首次成文，待评审） |

判据 1–4 全部满足即启动 1.0 发布流程；判据 5 不阻塞发布但阻塞「冻结」宣称。任何一条被破坏性变更清零时，在 CHANGELOG 如实记录并重新起算。

---

## 12. 资源生命周期阶段出口判据（稳定性与 journal）

ROADMAP 2026-10-05 注记自认「全天稳定性、journal 压缩、token/费用核算尚无完成声明」。本节把该阶段收敛为可判定真的出口条件。

| # | 判据 | 度量方式 | 当前状态 |
|---|---|---|---|
| 1 | 24h soak 无残留：RSS 增长、journal 尺寸增长、事件循环延迟 p99 均不超过阈值 | 已新建面向 `KernelMedium` + `WorkspaceArbiterServer` 的可复现 soak/混沌压测脚本 [`scripts/kernel-soak.mjs`](../scripts/kernel-soak.mjs)（`pnpm soak:smoke` 支持短时 CI 回归，`--mode soak` / `24h` 支持长时浸泡，实测输出 RSS、SQLite+WAL 体积、事件循环延迟 p99、残余 PID/租约/fork 及全部 11 条 SQLite 不变量核查）；历史上旧 `AgentRuntime` 阶段 24h 记录见 [`audit/reports/isa-soak-2026-11-02.md`](../audit/reports/isa-soak-2026-11-02.md) | 部分满足：有界内存控制、自动 journal 压缩与短时 smoke 回归已本地验证通过（零残留、11/11 不变量通过）；完整 24h 墙钟长跑仍待独立执行 |
| 2 | journal 压缩落地且压缩后恢复证据可用：恢复能读旧格式与混合 journal，checkpoint 历史逐条比对通过 | 通用崩溃一致压缩已落地于 [`src/store/sqlite-compaction.ts`](../src/store/sqlite-compaction.ts)（`ExecutionDomain.compactJournal()`、`KernelMedium` 自动触发 `KernelCompactionPolicy` 与 `KernelMedium.prune()`），原子清理过期/超额已终结操作及已完成 `TX_*` 组并执行 WAL checkpoint/`VACUUM`，严格守住全部 11 条 `scripts/check-invariants.mjs` 不变量、活跃操作、未裁决 `indeterminate`（及其租约/产物）、未结清 `TX_COMMITTING` 屏障、存活快照（含快照后受限证据）与保留窗口内 `opId` 幂等重放；测试见 [`tests/store/compaction-and-bounds.test.ts`](../tests/store/compaction-and-bounds.test.ts) | 已实现并经单元测试与短时 soak 验证 |
| 3 | 产物回收在故障下不破坏恢复证据：被未终结 / 未裁决 op 引用的产物不得被 prune | 契约 #44（S27）+ `tests/store/compaction-and-bounds.test.ts` + `scripts/kernel-soak.mjs` 故障与压缩联动核查 | 契约与短时 soak 已通过；24h 墙钟时长验证随判据 1 收齐 |
| 4 | token/费用核算**不在内核出口内**：按裁决 6「调度 vs 策略」线，计费属宿主职责；内核只提供 usage 计数事实（`getRunUsage`） | — | 已决（2026-10-13）：从出口条件移除，本文档为记录 |

---

## 附录 A：已放弃方向（2026-10-13）

| 方向 | 原计划 | 放弃理由 | 复活条件 |
|---|---|---|---|
| P2：Rust 核心 + Node/Python 绑定（§4、ARCHITECTURE §5） | 规范实现落地、三平台、`@xioflow/kernel` 1.0 | 单实现聚焦：solo 维护带宽有限；TS 嵌入式核心已兑现全部已验证契约；跨语言需求无真实信号 | 出现 ≥1 个愿意共同投入的跨语言宿主，或契约冻结后第三方实现自发出现 |
| P1b：Rust 版 xf-fixture（原 §3.1 一行） | 提前打通 Rust 工具链 | 随 P2 放弃；TS 夹具已存在（`audit/fixture/xf-fixture.mjs`） | 随 P2 |
| P4：daemon 与多客户端（§6、契约 #33–#36、ARCHITECTURE §5 daemon 语义） | 跨进程兑现「一个工作区一个仲裁者」 | 同 P2；跨进程仲裁以 `DomainLockedError` 显式失败 + worktree 分域模式替代（ARCHITECTURE 裁决 3 修订） | 同 P2，且多框架同工作区并发成为被证实的真实负载 |
| Windows 原生驱动（Job Object，§4.4.4 / D6） | `CREATE_SUSPENDED` + Job Object | 依赖 Rust 核心路线；无 Windows 宿主需求信号 | 出现真实 Windows 原生宿主需求（WSL2 路径待实测，见任务清单 P2-1） |
| PyPI / crates.io 占位（D5） | 提前占位包名 | 绑定随 P2 放弃 | 随 P2 |

**放弃 ≠ 删除设计**：ARCHITECTURE §5（协议消息形状与 daemon 语义）与 §4.4.4 的 Windows 材料保留为历史设计记录；契约 #33–#36 状态改为「已归档」。恢复任何一个方向前，先按 §0.5 重扫 open 任务与跨仓事实，并修订 ARCHITECTURE 对应裁决。

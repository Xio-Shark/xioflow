# @xioflow/kernel

[English](./README.md)

[![CI](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@xioflow/kernel.svg)](https://www.npmjs.com/package/@xioflow/kernel)

xioflow 是面向 AI Agent 的 POSIX-first 操作系统级受监督执行内核。
它运行命令和服务，监督进程生命周期，并把执行与恢复事实记录到工作区账本。
TypeScript 包可嵌入 Node.js 宿主，运行时零依赖。

界面、模型、提示词和授权策略由 Agent 宿主负责。
宿主通过 xioflow 管理取消、重试和崩溃期间的系统副作用。

## 架构与成熟度

Kernel Space 和 User Space 描述包内职责。执行内核在 Node.js 进程中运行，
可以嵌入应用宿主，也可以由本机 Micro-Arbiter 持有。

| 层 | 入口 | 成熟度 |
| --- | --- | --- |
| **Kernel Space（内核层）** | `ExecutionDomain`、`ProcessSupervisor`、`RecoveryEngine`、平台与快照驱动、`KernelMedium`、`SessionView`、`connectWorkspace` | 执行核心有契约测试、崩溃点矩阵和 TLA+ 模型覆盖。Medium 和仲裁接口处于 pre-1.0。 |
| **User Space（接入层）** | `@xioflow/kernel/surface`、`@xioflow/kernel/wrap`、CLI 与 MCP | 面向模型工具和宿主应用的 pre-1.0 适配层。 |
| **Frozen Preview（冻结预览）** | `@xioflow/kernel/isa`、`xio plan` / `xio execute`、MCP `execute` | 已绑定 `workspace.snapshot`、`workspace.rollback`、`control.status`、`control.health`。其余操作码和事务返回 `unsupported`。 |
| **Research Prototypes（研究原型）** | `audit/`、`benchmarks/` | 故障审计、评测与写回实验保存在仓库中，npm 包只发布运行所需文件。 |

## 核心保证

| 保证 | 可观察的行为 |
| --- | --- |
| 意图先持久化 | 监督器创建进程前，先在 SQLite 中记录操作意图。 |
| 幂等重试 | 同一 `opId` 和相同输入会加入进行中的操作或返回已记录结果。相同 ID 携带不同输入会被拒绝。 |
| 确认停止 | 驱动确认进程停止后，内核才释放独占租约。 |
| 如实恢复 | 结果未知时标记为 `indeterminate`，保留租约等待裁决。恢复过程不会自动重做副作用。 |
| 执行域单一所有者 | 锁和 epoch 隔离并发所有者。本地客户端可通过 Micro-Arbiter 共享所有者。 |
| 有界输出 | 截断的输出记录字节数和溢写引用，溢写失败会报告错误。 |
| 限定范围的回滚 | 快照驱动恢复声明的根目录，并报告快照涵盖的文件范围。 |

进程约束、停止证据和资源上限取决于所选驱动。宿主委派 Linux cgroup v2 后，
对应驱动可执行硬内存和进程数限制。

## 5 分钟上手

### 1. 安装并检查宿主

在 Linux 或 macOS 上使用 Node.js **22.13 或更新版本**。
使用已包含 `KernelMedium` 和 `xio doctor` 的发行版时，在项目目录安装依赖并运行宿主诊断。

```sh
npm install @xioflow/kernel
npx xio doctor --workspace .
```

要使用[未发布的源码构建](./CHANGELOG.md#unreleased)，在仓库根目录运行
`pnpm install --frozen-lockfile && npm pack`，然后在项目目录运行
`npm install /path/to/xioflow-kernel-0.8.0.tgz` 和 `npx xio doctor --workspace .`。

`xio doctor` 报告原生 reaper、执行隔离驱动、cgroup v2 和 Git 的可用情况。

### 2. 用 `KernelMedium.open` 监督命令

在项目目录中将下面的代码保存为 `supervise.mjs`。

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

宿主就绪时会输出 `succeeded 0 hello from xioflow`。
`KernelMedium.open` 直接取得工作区的本地执行域，用完后关闭 medium。

### 3. 用 `connectWorkspace` 共享工作区

当 IDE、CLI 或子 Agent 需要并发接入时，使用 `connectWorkspace`。
默认模式会连接或按需启动 Micro-Arbiter，使用仅所有者可访问（`0600`）的 Unix 域套接字。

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

切换到仲裁器前，先关闭直接打开的 medium。连接到同一仲裁器的客户端共享操作账本，
仲裁器空闲时自动退出。

### 4. 用 `xio wrap` 接管现有 CLI Agent

安装并配置 `codex` 后，可以由网关监督其进程。

```sh
npx xio wrap -- codex exec "Summarize this repository"
```

在 Git 工作区，可在影子 worktree 中运行 Agent，验证命令通过后再写回。

```sh
npx xio wrap --shadow --gate "pnpm test" -- codex exec "Fix the failing parser test"
```

## 运行条件与取舍

- 内核要求 POSIX 宿主。Linux 和 macOS 需使用 Node.js `>=22.13` 和 `node:sqlite`。
  WSL2 的能力以 Linux 驱动报告为准。
- Git 快照和影子 worktree 需要 Git。`xio wrap` 依赖已支持的 Agent CLI、
  环境变量和配置约定。
- 模型侧暴露 `run`、`edit`、`inspect`、`branch` 四个工具，Schema 大小为 8,910 B。
  [30 项多仓库评测](./audit/paper/results/multirepo-30tasks.json)中，通过数从 27/30 升至
  30/30，丢失的并发改动从 3 次降为 0 次，平均总 Token 从原生 shell / 文件工具基线
  的 22,525 增至 41,878（**+86%**）。
  [安全写回原型](./audit/writeback/REPORT.md)在独立的确定性实验中验证了单一
  `attempt` 工具，其 Schema 为 **585 B**。

## 示例

每个示例使用已构建的内核源码。[示例索引](./examples/README.md)列出了安装步骤和验证记录。

| 示例 | 接入方式 |
| --- | --- |
| [replace-subprocess-wrapper](./examples/replace-subprocess-wrapper) | 替换 `spawn` 包装器，对比孤儿进程清理和输出保留。 |
| [temporal-activity](./examples/temporal-activity) | 用 `opId` 在 Worker 崩溃和重试后重放 Activity 结果。 |
| [langgraph-node](./examples/langgraph-node) | 从图检查点恢复，复用已记录的命令结果。 |
| [mcp-stdio-transport](./examples/mcp-stdio-transport) | 把 MCP stdio 服务作为长驻进程监督。 |
| [rail-gated-wrap](./examples/rail-gated-wrap) | 用 `rail verify` 校验 worktree 变更，并监督 `rail mcp`。 |

## 文档

| 文档 | 内容 |
| --- | --- |
| [中文指南](./docs/GUIDE.zh-CN.md) · [English guide](./docs/GUIDE.md) | SDK 示例、CLI 和 MCP 接入、事务与恢复。 |
| [当前实现契约](./spec/current-contract.md) | 已实现的行为与各驱动边界。 |
| [Kernel ABI v1](./spec/kernel-abi-v1.md) | 六个 OS 执行原语、本地传输契约和原生实现替换条件。 |
| [架构规范](./docs/ARCHITECTURE.md) · [Architecture (EN)](./docs/ARCHITECTURE.en.md) | 协议设计与编号契约。 |
| [路线图](./docs/ROADMAP.md) | 实现差距、ABI 冻结判据与设计决策。 |
| [审计](./audit/README.md) | 故障注入、基准和实验证据。 |

## 发布

发布由版本标签触发。[发布流程](./docs/GUIDE.zh-CN.md#发布流程)记录 npm 发布和产物校验步骤，
[变更日志](./CHANGELOG.md)记录已发布的变更。

## 许可证

[MIT](./LICENSE)

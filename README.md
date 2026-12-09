# @xioflow/kernel

[English](./README.en.md)

[![CI](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Xio-Shark/xioflow/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@xioflow/kernel.svg)](https://www.npmjs.com/package/@xioflow/kernel)

xioflow 是面向 AI Agent 的本地受监督执行内核，运行在 Linux 和 macOS 上，可零依赖嵌入 Node.js 宿主。

它替 Agent 管住所有会触碰操作系统的动作：跑命令、养后台服务、隔离并发修改、记录崩溃账本，以及在超时或退出时把整棵进程树清理干净。你的 Agent 只需管好界面、模型和权限策略，进程生命周期与文件一致性交给内核。

## 核心能力

| 能力 | 实际表现 |
| --- | --- |
| 意图先落盘 | 启动进程前先写入 SQLite 账本并登记资源租约，宿主崩溃也能还原现场。 |
| 幂等重放 | 相同 `opId` 与相同输入直接复用运行中的操作或返回已记录结果，不同输入直接拒绝。 |
| 确认停止 | 驱动确认整棵进程树已经停下后才释放独占租约，后台逃逸进程会被一并回收。 |
| 崩溃恢复 | 进程状态无法确认时标记为 `indeterminate` 并保留租约，等待人工或上层裁决，不擅自重试。 |
| 并发写回（CAS） | 隔离分叉里的改动通过三方合并、读集校验和有界重测再写回工作区，防止并发丢改动。 |
| 共享仲裁 | 多个 IDE、CLI 或子 Agent 通过本机 `0600` Unix 域套接字（Micro-Arbiter）共享同一工作区账本。 |
| 自动压缩与有界内存 | 内置崩溃一致的 SQLite 日志压缩、WAL 回收与 `SessionView` 内存上限，长会话不膨胀。 |

Linux 宿主开启 cgroup v2 委派后，还能直接施加内核级硬内存上限和进程数限制。

## 模块分层

| 分层 | 入口 | 说明 |
| --- | --- | --- |
| **内核层（Kernel Space）** | `KernelMedium`、`SessionView`、`connectWorkspace`、`ExecutionDomain`、`ProcessSupervisor`、`RecoveryEngine`、平台与快照驱动 | 核心执行、崩溃恢复、CAS 写回与本地仲裁，配套契约测试、崩溃点矩阵和 TLA+ 模型验证。 |
| **接入层（User Space）** | `@xioflow/kernel/surface`、`@xioflow/kernel/wrap`、CLI 与 MCP | 面向模型工具（`run`/`edit`/`inspect`/`branch`）和外部 CLI Agent 的适配入口。 |
| **ISA 预览** | `@xioflow/kernel/isa`、`xio plan` / `xio execute` | 结构化计划与执行预览入口，当前支持快照、回滚与状态查询。 |
| **审计与基准** | `audit/`、`benchmarks/` | 故障注入、跨平台基准与写回对比实验，保存在仓库内，不随 npm 包发布。 |

## 5 分钟上手

### 1. 安装并检查宿主

环境需要 Linux 或 macOS，以及 Node.js **22.13 或更新版本**（使用内置 `node:sqlite`）。

```sh
npm install @xioflow/kernel
npx xio doctor --workspace .
```

如果你直接使用本仓库源码构建，在根目录跑一遍打包再安装：

```sh
pnpm install --frozen-lockfile && npm pack
npm install /path/to/xioflow-kernel-0.8.0.tgz
npx xio doctor --workspace .
```

`xio doctor` 会检查原生 reaper 助手、系统写入隔离驱动、cgroup v2、Git 与本地仲裁套接字路径是否就绪。

### 2. 用 `KernelMedium.open` 监督命令

把下面代码保存为 `supervise.mjs`：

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

运行后输出 `succeeded 0 hello from xioflow`：

```sh
node supervise.mjs
```

`KernelMedium.open` 在当前进程内直接持有工作区执行域，支持 6 个核心原语：`exec`、`await`、`vfs_tx`、`blob`、`observe`、`adjudicate`。用完调用 `medium.close()` 即可清理后台进程并释放锁。

### 3. 用 `connectWorkspace` 跨进程共享工作区

当多个 CLI、IDE 或子 Agent 需要并发操作同一个仓库时，改用 `connectWorkspace`。它会连接或按需拉起本机 Micro-Arbiter，空闲后自动退出。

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

切换到仲裁器前，先关闭同工作区里直接打开的 `KernelMedium`。

### 4. 用 `xio wrap` 接管现有 CLI Agent

可以把 `codex`、`claude`、`gemini` 等现成 CLI Agent 放进监督网关运行：

```sh
npx xio wrap -- codex exec "Summarize this repository"
```

在 Git 仓库里可以开启影子 worktree 和验收门禁，测试通过后才写回主目录：

```sh
npx xio wrap --shadow --gate "pnpm test" -- codex exec "Fix the failing parser test"
```

平时维护工作区状态可以用自带 CLI：

```sh
npx xio status --workspace .
npx xio prune --workspace .
```

## 实测数据与取舍

- 模型工具面（`run`、`edit`、`inspect`、`branch`）总 Schema 为 8,910 B。在 [30 项多仓库评测](./audit/paper/results/multirepo-30tasks.json) 中，任务通过率从 27/30 提升到 30/30，并发丢失改动从 3 次降为 0 次，平均总 Token 消耗从 22,525 增至 41,878（+86%）。
- 独立的[安全写回原型](./audit/writeback/REPORT.md)用单个 `attempt` 工具（Schema 585 B）跑完 40/40 确定性并发场景，0 误接受、0 孤儿进程残留。
- Git 快照和影子 worktree 依赖本机 Git；Windows 需通过 WSL2 运行。

## 示例

所有示例直接链接本仓库源码，安装步骤与验证记录见 [示例索引](./examples/README.md)。

| 示例 | 用途 |
| --- | --- |
| [replace-subprocess-wrapper](./examples/replace-subprocess-wrapper) | 替换普通 `spawn` 包装器，对比孤儿进程清理与输出截断。 |
| [temporal-activity](./examples/temporal-activity) | 用 `opId` 在 Worker 崩溃重启后重放 Activity 结果。 |
| [langgraph-node](./examples/langgraph-node) | 从图检查点恢复，复用已记录的命令执行结果。 |
| [mcp-stdio-transport](./examples/mcp-stdio-transport) | 把 MCP stdio 服务作为受监督常驻进程运行。 |
| [rail-gated-wrap](./examples/rail-gated-wrap) | 用 `rail verify` 校验 worktree 变更并监督 `rail mcp`。 |

## 文档

| 文档 | 内容 |
| --- | --- |
| [中文使用指南](./docs/GUIDE.zh-CN.md) · [English Guide](./docs/GUIDE.md) | SDK 示例、CLI / MCP 接入、事务与崩溃恢复。 |
| [Kernel ABI v1](./spec/kernel-abi-v1.md) | 六个执行原语、本地传输协议、日志压缩与原生替换门槛。 |
| [当前实现契约](./spec/current-contract.md) | 已落地的行为边界与驱动能力矩阵。 |
| [架构规范](./docs/ARCHITECTURE.md) · [Architecture (EN)](./docs/ARCHITECTURE.en.md) | 内部协议设计与编号契约。 |
| [路线图](./docs/ROADMAP.md) | ABI 冻结判据与后续演进。 |
| [审计与基准](./audit/README.md) | 故障注入台、跨平台基准与评测脚本。 |

## 发布

版本发布由 Git 标签触发，发布和打包检查步骤见 [发布流程](./docs/GUIDE.zh-CN.md#发布流程)，版本历史见 [CHANGELOG.md](./CHANGELOG.md)。

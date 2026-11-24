# Safe Writeback Prototype (`audit/writeback`)

面向「并发修改时的安全写回」核心假设的独立原型，使用内核构建产物。仓库的 `pnpm test:research` 会运行本目录的回归测试。

## 设计形态（1 工具 + 3 机制）

对 Agent 仅暴露单一工具原语 `attempt({ script, service?, accept, timeoutMs? })`（OpenAI function schema **585 B**，相比 `@xioflow/kernel/surface` 4 工具 **8,910 B** 缩减 **93.4%**）：

1. **Timeline**：在仓库级排他锁保护下基于主工作区 `B0` 创建隔离 `git worktree`，按 `vfs`（Linux `LD_PRELOAD` `libxioflow-shim.so` `consumeVfsEvents`）优先、`atime`（macOS / 通用回退）保底的双模方式记录实际读集，同时隔离 `NODE_COMPILE_CACHE` / `PYTHONPYCACHEPREFIX` 等 `stat` 校验缓存，并用 `ReaperPlatformDriver` 托管整棵尝试进程树。
2. **Trap**：在同一尝试内依次执行 `script`、可选后台 `service`（日志落盘于临时根目录，不污染工作树写集）与 `accept`；结束或超时时立即清场整棵进程树。若脚本失败、合并文本冲突、主工作区存在涉冲突的未提交脏改动（`DirtyWorkspace`）、或重测失败，才把精简日志/差异交还模型进入下一轮；验收与因果校验证明安全后直接推进写回。
3. **Coherence（锁 + CAS 循环）**：在收集 `ReadSet` 与 `WriteSet` 后，在排他锁临界区内对 `B0 -> B_now` 并发提交执行三路合并与脏工作区校验；需要重测时释放仓库锁运行隔离重测（含重放 `service`），通过后**再次进锁校验 `HEAD === B_now`**（CAS 重试循环上限 `4` 次）：
   - 若重测期间 `HEAD` 前进至 `B2` 且 `PeerDiff(B_now, B2) ∩ (WriteSet ∪ ReadSet) === ∅`，直接免第二次重测原子提交；
   - 若发生写集或读集重叠，则基于 `B2` 重新三路合并与重测，消除异步重测窗口的 TOCTOU 覆盖风险。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| [`runtime.mjs`](./runtime.mjs) | `ATTEMPT_TOOL_SCHEMA`、四对照臂执行器、排他锁与 CAS 重试、脏工作区检查、`service` 包装、`vfs`/`atime` 双模读集追踪与阶段计时 |
| [`scenarios.mjs`](./scenarios.mjs) | 8 个自包含并发场景（`S1`–`S8`）、确定性脚本化步骤、重测期并发钩子与独立终态校验器 |
| [`writeback.test.mjs`](./writeback.test.mjs) | 14 条 `node:test` 不变量与回归单测（含 `S7`/`S8`、TOCTOU、`Promise.all` 双 Agent 竞争、`DirtyWorkspace`、Mock VFS 与预算熔断） |
| [`benchmark.mjs`](./benchmark.mjs) | 本地确定性多轮对照基准（默认 `5 trials × 8 scenarios × 4 arms = 160 episodes`） |
| [`llm-benchmark.mjs`](./llm-benchmark.mjs) | 对称 OpenAI-compatible 工具调用评测器，支持 `--mock` 零网络 DRY 验证、`--max-requests` 硬预算熔断与密钥脱敏 |
| [`REPORT.md`](./REPORT.md) | 实测结果对比、TOCTOU / 孤儿欺骗发现与方向 1 投入判据 |
| [`results/deterministic-comparison.json`](./results/deterministic-comparison.json) | 5 轮 160 次基准原始 JSON 数据 |

## 运行命令

先执行 `pnpm build` 和 `pnpm build:native`。

```bash
# 运行全部 14 条单元测试与回归测试
node --test audit/writeback/writeback.test.mjs

# 运行零网络 Mock LLM 对照自检
node audit/writeback/llm-benchmark.mjs --mock

# 运行 5 轮本地确定性基准对照（默认输出 results/deterministic-comparison.json）
node audit/writeback/benchmark.mjs --trials 5
```

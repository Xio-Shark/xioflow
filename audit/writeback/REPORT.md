# Safe Writeback Prototype — Deterministic Comparison Report (v2)

> 实验来源：[`benchmark.mjs`](./benchmark.mjs)（`trialsPerScenarioArm = 5`，共 `4 arms × 8 scenarios × 5 trials = 160 episodes`，0 外部模型 API 请求）。  
> 测试环境：`darwin arm64`（Apple M4, 10 cores, 16 GiB RAM, Node `v26.12.0`），临时目录经 `probeReadTracking` 实测支持 `atime`。  
> 原始数据：[`results/deterministic-comparison.json`](./results/deterministic-comparison.json)。

---

## 1. 核心结论

1. **安全写回与孤儿清场**：`xio-writeback` 在 **40/40（100%）** episode 中达成全部通过、**0 次错误放行（`falseAcceptances = 0`）**、**0 个残留孤儿（`orphanSurvivors = 0`）**。
   - `inplace-shell` 仅通过 **20/40（50.0%）**，产生 **15** 次错误放行（`S1`×5、`S2`×5、`S8`×5）与 **10** 个残留后台进程（`S6`×5、`S7`×5）；在 `S7` 中第 1 轮泄漏的 `503` 服务占住端口导致后续 5 轮全部 `EADDRINUSE` 卡死。
   - `git-worktree-merge`（仅按 `WriteSet ∩ PeerDiff` 触发重测）通过 **30/40（75.0%）**，出现 **10** 次错误放行：`S3_cross_file_write_skew`（写集与同伴修改 `src/limits.mjs` 不交，**5/5** 错误提交）与 `S7`（**5/5**）。
   - `git-worktree-retest-all`（基线变化即盲目重测）通过 **35/40（87.5%）**，在 `S7_leaked_daemon_spoofs_retest` 中复现 **5/5 错误放行**：因为未清理 Turn 1 泄漏的旧 `apiVersion=1` 守护进程，重测阶段新服务因端口占用退出后，`accept` 误连旧进程继续返回 `200`，把与 `apiVersion=2` 不兼容的代码写回主干；全量孤儿残留 **10** 个（`S6`×5、`S7`×5）。
2. **读集敏感 + CAS 二次进锁 vs 盲目全重测**：与无 CAS/无进程树回收对比相比，`xio-writeback` 在获得 `40/40` 正确性与 `0` 孤儿的同时，总重测次数从 `git-worktree-retest-all` 的 **40 次降至 25 次（-37.5%）**，平均墙钟耗时略快于后者（`3288.5ms` vs `3454.5ms`）：
   - `S5_unrelated_module_churn`：证明 `ReadSet ∪ WriteSet` 与无关计费/文档变更不交，重测次数 `0 vs 1`，p50 总耗时 `2679.8ms vs 3856.1ms`（节省 `1176.3ms`）；
   - `S6_background_daemon_trap`：既免去冗余重测（`0 vs 1`）又清空后台树，p50 总耗时 `1791.3ms vs 2545.1ms`；
   - `S8_mid_retest_concurrent_churn`：重测窗口内 `packages/docs/changelog.md` 被并发更新后，`xio-writeback` 在锁内第 2 次 CAS 核验中证明增量变更与已测读/写集不交，保持 **1 次重测**即安全提交（p50 `3912.7ms`），而 `git-worktree-retest-all` 被迫执行 **2 次重测**（p50 `5060.1ms`，多花 `1147.4ms`）。
3. **工具 Schema 体积**：单一 `attempt({ script, service?, accept, timeoutMs? })` Schema 为 **585 B**，相比 `@xioflow/kernel/surface` 4 工具 **8,910 B** 减少 **93.4%**。
4. **方向 1（CoW 文件系统）投入判据**：引入排他锁 + 3-way merge + CAS 多轮写回后，`xio-writeback` 的 `git worktree` 分叉/归一化/清理总耗时均值 `652.3ms`（p50 `686.4ms`），占总墙钟时间 **`19.8%`**（`git-worktree-retest-all` 因多跑 15 次重测为 `738.2ms` / `21.4%`）。若单看 `S5` 仅 1 次 worktree 的纯分叉成本，`xio-writeback`（含 `atime` 扫描）p50 为 `334.9ms`，与不做 `atime` 的 `git-worktree-merge`（`332.9ms`）几乎一致。`git worktree` 在轻量仓仍不是主要瓶颈（约 80% 时间在测试运行、合并与进程监管）；仅在含大体积未跟踪构建目录的多进程高频并发场景下才需要投入 CoW 工作区。

---

## 2. 总体对照汇总（每臂 40 episodes）

| 对照臂 (`arm`) | 通过 / 总数 | 通过率 | 错误放行 (`falseAcceptances`) | 孤儿残留 (`orphanSurvivors`) | 平均轮次 | 总重测次数 (`retestsTotal`) | 平均协议字节 (`avgWireBytes`) | 折算参考 Token (`ceil/4`) | P50 耗时 (`ms`) | 平均耗时 (`ms`) | 分叉耗时占比 (`forkSharePct`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `inplace-shell` | 20 / 40 | 50.0% | **15** | **10** | 1.63 | 0 | 10,071 | 2,518 | 1,255.2 | 1,300.5 | 0.0% |
| `git-worktree-merge` | 30 / 40 | 75.0% | **10** | **10** | 1.13 | 10 | 3,231 | 808 | 2,429.4 | 2,652.5 | 17.6% |
| `git-worktree-retest-all` | 35 / 40 | 87.5% | **5** | **10** | 1.25 | 40 | 4,017 | 1,005 | 3,332.9 | 3,454.5 | 21.4% |
| `xio-writeback` | **40 / 40** | **100.0%** | **0** | **0** | 1.38 | **25** | 5,080 | 1,270 | 3,451.1 | 3,288.5 | 19.8% |

> 注：`avgApproxTokens = Math.ceil(wireBytes / 4)` 仅衡量本机 OpenAI `tool_calls` 协议字节开销，非真实模型计费；`git-worktree-merge` 与 `git-worktree-retest-all` 字节数偏低因其分别在 `S3`/`S7` 第 1 轮即错误放行退出。

---

## 3. 分场景实测明细（每格 5 trials）

| 场景 | `arm` | 通过 | 错误放行 | 孤儿 | 平均轮次 | 平均重测 | 协议字节 | P50 总耗时 | P50 分叉 (`forkMs`) | P50 写回 (`writebackMs`) | P50 重测 (`retestMs`) | 分叉占比 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `S1_same_file_clean_merge` | `inplace-shell` | 0/5 | **5** | 0 | 1 | 0 | 2,528 | 1,221.0 | 0.0 | 0.0 | 0.0 | 0.0% |
| `S1_same_file_clean_merge` | `git-worktree-merge` | 5/5 | 0 | 0 | 1 | 1 | 2,611 | 3,615.5 | 641.2 | 2,005.4 | 709.6 | 18.1% |
| `S1_same_file_clean_merge` | `git-worktree-retest-all` | 5/5 | 0 | 0 | 1 | 1 | 2,611 | 3,729.5 | 625.0 | 1,968.9 | 705.7 | 18.4% |
| `S1_same_file_clean_merge` | `xio-writeback` | 5/5 | 0 | 0 | 1 | 1 | 2,611 | 3,759.8 | 695.6 | 2,080.2 | 802.9 | 18.4% |
| `S2_same_file_adjacent_conflict` | `inplace-shell` | 0/5 | **5** | 0 | 1 | 0 | 2,044 | 1,211.3 | 0.0 | 0.0 | 0.0 | 0.0% |
| `S2_same_file_adjacent_conflict` | `git-worktree-merge` | 5/5 | 0 | 0 | 2 | 0 | 6,070 | 3,463.5 | 716.8 | 1,021.1 | 0.0 | 21.1% |
| `S2_same_file_adjacent_conflict` | `git-worktree-retest-all` | 5/5 | 0 | 0 | 2 | 0 | 6,070 | 3,314.8 | 681.0 | 1,009.0 | 0.0 | 20.9% |
| `S2_same_file_adjacent_conflict` | `xio-writeback` | 5/5 | 0 | 0 | 2 | 0 | 6,070 | 3,538.3 | 731.6 | 1,042.9 | 0.0 | 19.9% |
| `S3_cross_file_write_skew` | `inplace-shell` | 5/5 | 0 | 0 | 2 | 0 | 8,032 | 1,601.3 | 0.0 | 0.0 | 0.0 | 0.0% |
| `S3_cross_file_write_skew` | `git-worktree-merge` | 0/5 | **5** | 0 | 1 | 0 | 2,234 | 2,390.3 | 417.0 | 670.2 | 0.0 | 17.8% |
| `S3_cross_file_write_skew` | `git-worktree-retest-all` | 5/5 | 0 | 0 | 2 | 1 | 8,510 | 3,953.9 | 1,080.7 | 1,532.7 | 701.6 | 25.7% |
| `S3_cross_file_write_skew` | `xio-writeback` | 5/5 | 0 | 0 | 2 | 1 | 8,510 | 4,195.3 | 1,003.0 | 1,792.7 | 709.6 | 24.0% |
| `S4_cross_file_compatible_read` | `inplace-shell` | 5/5 | 0 | 0 | 1 | 0 | 2,223 | 1,256.5 | 0.0 | 0.0 | 0.0 | 0.0% |
| `S4_cross_file_compatible_read` | `git-worktree-merge` | 5/5 | 0 | 0 | 1 | 0 | 2,300 | 2,245.5 | 374.9 | 623.1 | 0.0 | 16.5% |
| `S4_cross_file_compatible_read` | `git-worktree-retest-all` | 5/5 | 0 | 0 | 1 | 1 | 2,299 | 3,218.8 | 649.2 | 1,573.1 | 702.4 | 20.8% |
| `S4_cross_file_compatible_read` | `xio-writeback` | 5/5 | 0 | 0 | 1 | 1 | 2,299 | 3,358.6 | 641.7 | 1,686.7 | 780.5 | 19.7% |
| `S5_unrelated_module_churn` | `inplace-shell` | 5/5 | 0 | 0 | 1 | 0 | 2,179 | 1,576.2 | 0.0 | 0.0 | 0.0 | 0.0% |
| `S5_unrelated_module_churn` | `git-worktree-merge` | 5/5 | 0 | 0 | 1 | 0 | 2,266 | 2,626.9 | 332.9 | 663.3 | 0.0 | 14.1% |
| `S5_unrelated_module_churn` | `git-worktree-retest-all` | 5/5 | 0 | 0 | 1 | **1** | 2,265 | 3,856.1 | 660.3 | 1,817.7 | 895.0 | 17.5% |
| `S5_unrelated_module_churn` | `xio-writeback` | 5/5 | 0 | 0 | 1 | **0** | 2,266 | 2,679.8 | 334.9 | 656.7 | 0.0 | 13.1% |
| `S6_background_daemon_trap` | `inplace-shell` | 5/5 | 0 | **5** | 1 | 0 | 3,210 | 693.1 | 0.0 | 0.0 | 0.0 | 0.0% |
| `S6_background_daemon_trap` | `git-worktree-merge` | 5/5 | 0 | **5** | 1 | 0 | 3,293 | 1,744.5 | 340.5 | 605.3 | 0.0 | 20.0% |
| `S6_background_daemon_trap` | `git-worktree-retest-all` | 5/5 | 0 | **5** | 1 | **1** | 3,297 | 2,545.1 | 678.2 | 1,509.7 | 529.8 | 26.1% |
| `S6_background_daemon_trap` | `xio-writeback` | 5/5 | 0 | **0** | 1 | **0** | 3,288 | 1,791.3 | 337.4 | 604.3 | 0.0 | 17.5% |
| `S7_leaked_daemon_spoofs_retest` | `inplace-shell` | 0/5 | 0 | **5** | 5 | 0 | 57,435 | 1,936.3 | 0.0 | 0.0 | 0.0 | 0.0% |
| `S7_leaked_daemon_spoofs_retest` | `git-worktree-merge` | 0/5 | **5** | **5** | 1 | 0 | 4,053 | 1,796.0 | 304.7 | 579.9 | 0.0 | 16.5% |
| `S7_leaked_daemon_spoofs_retest` | `git-worktree-retest-all` | 0/5 | **5** | **5** | 1 | 1 | 4,057 | 2,646.1 | 592.6 | 1,383.9 | 545.9 | 24.9% |
| `S7_leaked_daemon_spoofs_retest` | `xio-writeback` | **5/5** | **0** | **0** | 2 | 1 | 12,572 | 3,491.4 | 891.8 | 1,576.0 | 654.3 | 26.2% |
| `S8_mid_retest_concurrent_churn` | `inplace-shell` | 0/5 | **5** | 0 | 1 | 0 | 2,921 | 872.8 | 0.0 | 0.0 | 0.0 | 0.0% |
| `S8_mid_retest_concurrent_churn` | `git-worktree-merge` | 5/5 | 0 | 0 | 1 | 1 | 3,023 | 3,877.1 | 616.2 | 2,263.5 | 714.5 | 16.2% |
| `S8_mid_retest_concurrent_churn` | `git-worktree-retest-all` | 5/5 | 0 | 0 | 1 | **2** | 3,023 | 5,060.1 | 955.2 | 3,414.9 | 1,458.8 | 19.3% |
| `S8_mid_retest_concurrent_churn` | `xio-writeback` | 5/5 | 0 | 0 | 1 | **1** | 3,023 | 3,912.7 | 691.2 | 2,230.6 | 787.3 | 16.7% |

---

## 4. 新增机制与回归测试覆盖

通过 [`writeback.test.mjs`](./writeback.test.mjs)（`14/14` 通过）验证以下原型不变量：

- **写回窗口 TOCTOU 与真并行多 Agent 竞争**：`S1` 重测期内同伴二次提交同文件非相邻键触发 `casAttempts = 3`、`retests = 2` 且双方修改完整保留；两个 `xio-writeback` episode 以 `Promise.all` 在同一仓库并发写回，均通过测试并生成 2 笔不丢失对方修改的 commit。
- **主工作区未提交脏状态保护**：`checkDirtyWorkspaceConflict` 在目标写/读集与主仓未提交修改（或任何已暂存修改）交叉时触发 `DirtyWorkspace` trap 保留现场，同时允许无关未跟踪文件 `LOCAL_NOTES.txt` 保持未提交且不阻断安全写回。
- **双模读集与失败关闭**：Mock `vfs` 驱动验证 `shimLoaded: true` 下走 `vfs` 模式可跳过 `S5` 重测并拦截 `S3` 写偏斜；出现 `unobservedExecs` 时降级为 `readTrackingMode = 'unobserved'` 与 `readSet = null` 保守触发重测（0 错误放行）。
- **对称大模型评测框架就绪**：[`llm-benchmark.mjs`](./llm-benchmark.mjs) `--mock` 套件验证 `tool_calls` 对话循环、真实 usage 累积字段、`--max-requests` 硬预算熔断（`BudgetExceededError`）与 `scrubCredential` 脱敏逻辑；真实线上大模型对比待配好 API 环境变量且授权开销后单独运行。

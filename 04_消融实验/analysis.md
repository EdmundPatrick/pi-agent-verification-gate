# 消融实验记录（`PI_GATE_MODE=contract`）

## 设计

同一份 `verify_gate.ts`，只把 `PI_GATE_MODE` 从 `full` 改为 `contract`：契约注入与 `verify_work` 工具保留，`agent_before_settle` 的终点阻断关闭。用于分离两个组件：

- 组件 A（证据工具）：契约 + 可主动调用的 `verify_work`；
- 组件 B（终止控制）：终点检查失败时回注证据并 `continue`。

覆盖 4 题：`filter-js`（保真机制）、`fix-git`（本应无检查可做的 Git 任务）、`django`（无效题对照）、`flipt`（唯一出现 reward 变化的题）。

## 结果

| Task | Treatment（full） | Ablation（contract） | 成本 full | 成本 contract |
|------|-------------------|----------------------|-----------|----------------|
| `filter-js` | 0 | 0 | $0.0665 | $0.1615 |
| `fix-git` | 1 | 0¹ | $0.0047 | $0.0042 |
| `django-10097` | 0 | 0 | $0.0102 | $0.0102 |
| `flipt` | 1 | **1** | $0.0454 | $0.0327 |

¹ verifier 下载 `uv` 时 GitHub 连接中断（`curl: (18)`），该 cell 无效。

原始记录：`summary.csv`、`../05_运行轨迹/ablation/<task>/`。

## 结论

1. **阻断组件没有带来可观测的 reward 收益**：`flipt` 在无阻断条件下同样通过（1 → 1）。Treatment 中 `flipt` 的提升来自第 31 次工具调用时 `verify_work` 返回的失败证据，而不是终点拦截——该次运行的终点检查本来就是通过（见 `../05_运行轨迹/treatment/flipt-02e2163/verify-gate.jsonl`）。
2. **阻断的成本是真实的**：同样通过 `flipt`，contract 条件 $0.0327，比 full 的 $0.0454 低 28%（full 在终点多执行一次 Go 包测试并消耗上下文）。
3. **`filter-js` 的 contract 成本异常高（$0.1615，2.4× full）**：单次运行方差大，不作为"阻断省钱"的证据；可能原因是 contract 模式缺少"检查已通过"的终止信号，Agent 反复自测。
4. **`fix-git` / `django` 不提供机制信息**：前者是 verifier 网络失败，后者是 oracle=0 的无效题。

因此本次改造的有效成分是"**可执行的验证证据**"，阻断应作为低成本安全网，而不是提升成功率的主要手段。

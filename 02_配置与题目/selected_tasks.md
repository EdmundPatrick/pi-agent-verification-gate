# 对比实验任务集（10 题）

> 任务全部沿用作业一的评测集合与题目 ID，保证「同一 Benchmark、同一题目」可比。
> 抽样原则：4 道作业一失败题（机制验证）+ 6 道作业一成功题（回归/退化监测），覆盖 3 个 Benchmark。

| # | Benchmark | Task ID | 能力维度 | 作业一基线 | 选中理由 |
|---|-----------|---------|----------|-----------|----------|
| 1 | Terminal-Bench 2.0 | `filter-js-from-html` | 文件处理、约束理解、字节保真 | ❌ 0 | 机制 E1（过度工程/保真破坏）的核心案例 |
| 2 | Terminal-Bench 2.0 | `fix-git` | Git 取证、状态恢复 | ✅ 1 | 无编译产物的控制组，检验门控是否误伤 |
| 3 | Terminal-Bench 2.0 | `write-compressor` | 算法实现、二进制产物 | ✅ 1 | 有验收产物的控制组 |
| 4 | SWE-bench Verified | `django__django-10097` | 正则修复、回归测试 | ❌ 0 | 机制 E2（验证范围/过早成功）案例 |
| 5 | SWE-bench Verified | `sympy__sympy-11618` | 数值语义修复 | ✅ 1 | 单文件修复控制组 |
| 6 | SWE-bench Verified | `pallets__flask-5014` | 输入校验、异常语义 | ✅ 1 | 单文件修复控制组 |
| 7 | SWE-bench Pro | `instance_flipt-io__flipt-02e2163...` | Go 跨文件修改、配置结构 | ❌ 0 | 机制 E3（跨文件实现缺陷）案例，门控 `go build` 主战场 |
| 8 | SWE-bench Pro | `instance_nodebb__nodebb-00c70ce7...` | JS 跨模块缓存生命周期 | ❌ 0 | 机制 E3 的 JS 版本案例 |
| 9 | SWE-bench Pro | `instance_qutebrowser__qutebrowser-01d1d1...` | Python 长链路重构 | ✅ 1 | 长轨迹控制组（70 次工具调用） |
| 10 | SWE-bench Pro | `instance_ansible__ansible-0ea40e09...` | Python 类型/映射协议 | ✅ 1 | 控制组 |

## 条件设计

| 条件 | Agent | 说明 |
|------|-------|------|
| Baseline | `pi_baseline:PiBaseline` | 原始 pi-agent 1.6.0 + deepseek-flash，无任何扩展（与作业一完全一致） |
| Treatment | `pi_gated:PiGated`（`PI_GATE_MODE=full`） | 契约注入 + `verify_work` 工具 + 终点门控 |
| Ablation | `pi_gated:PiGated`（`PI_GATE_MODE=contract`） | 仅契约注入 + 工具，**关闭**终点阻断（消融） |
| Oracle（对照） | harbor `oracle` | 仅用于判定「题目/环境是否可解」，不参与效果比较 |

## 固定条件

- 模型：`deepseek/deepseek-flash`（同一 API、同一 key）
- Agent 版本：`@earendil-works/pi-coding-agent@1.6.0`（`--ak version=1.6.0` 固定）
- 工具权限：read / bash / edit / write（三条件一致；Treatment 额外注册 `verify_work`）
- 预算：每题 agent timeout 与作业一一致（由 task.toml 决定，未改动）；`max_turns` 未设置
- 并发：`-n 2`（SWE 任务内存受限时降为 1，报告中说明）
- 评分：各 Benchmark 原生 verifier（TB reward.txt / SWE-bench resolve）
- 运行日期：2026-11-22（基线复用 2026-11-21/22 作业一同配置运行）

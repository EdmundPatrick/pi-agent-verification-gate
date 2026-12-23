# 从"自述完成"到"证据完成"：pi-agent 的约束感知验证门控改造与对照实验

> 课程大作业二 · Agent 改造与优化


## 摘要

本作业承接作业一在 Terminal-Bench 2.0、SWE-bench Verified、SWE-bench Pro 三个 Benchmark 上对 pi-agent（`@earendil-works/pi-coding-agent` 1.6.0，底层模型 `deepseek-flash`）的 30 题评测（25/30，成功率 86.2%）。

第一步不是直接改造，而是**复核作业一 4 个失败案例的 verifier 证据**。复核发现：作业一的部分归因并不成立。`filter-js-from-html` 的官方测试 `test_clean_html_unchanged` 将"经 BeautifulSoup 归一化的原始 HTML"与"未经归一化的过滤输出"直接比较：oracle（官方参考解）用 BeautifulSoup 重新序列化即可通过，而按任务书"逐字节保留、只删除有害子串"实现的过滤器必然失败（恒等过滤器在 12 个干净样本中也有 5 个被判负）。也就是说，**该题的隐藏 oracle 与自然语言约束相互冲突**，作业一称之为"过度工程"的 parse-reserialize 恰恰是唯一能通过测试的策略。`flipt` 的 `TestLoad` 实际执行并失败在 4 组 TLS 配置子测试上，是被 verifier 汇总成 "Missing tests" 的真实实现缺陷；`nodebb` 与 `django` 的失败集中在与改动无关的测试上（nodebb 为 `reset-rate-limited` 状态泄漏，django 为 7 个 auth 模板测试），需以 oracle 对照判定。这一复核把"Agent 错误分析"修正为"任务有效性 + Agent 能力"的联合判定，是本次改造的前提。

在此之上，本作业识别出与具体失败案例无关但真实存在的**结构性缺口**：pi 的 agent loop 没有任何完成判据，模型自述"完成"即终止，不要求任何可执行证据。据此实现 **CAVG（Constraint-Aware Verification Gate）**——一个运行在 pi 进程内、不依赖隐藏测试的确定性验证门控：①从任务文本规则化抽取验证契约并在 `before_agent_start` 注入；②注册 `verify_work` 工具，对改动文件做编译/语法检查、对改动包执行 `go test`、对消毒类任务运行合成保真探针、检查声明产物是否存在；③在 `agent_before_settle` 终点重新执行检查，失败则以 `custom_message` 回注证据并 `continue`，最多阻断 2 轮。

在 10 道题（3 个 Benchmark，4 道作业一失败题 + 6 道成功题）上的对照实验显示：原始成功率 **60.0%（6/10）→ 70.0%（7/10）**，绝对 **+10.0 个百分点**、相对 **+16.7%**；剔除 oracle 判定的 2 道不可解题后为 **75.0% → 87.5%**（+12.5 pp），再剔除指令与 oracle 冲突的 `filter-js` 后为 **85.7% → 100%**（+14.3 pp）。全部收益来自 `flipt`（0 → 1），其成本上升 170%；其余 9 题 reward 不变。门控在 10 次运行中被调用 13 次，终点阻断 0 次。消融实验（保留契约与工具、关闭终点阻断）表明：**去掉阻断后 `flipt` 仍然通过（1 → 1）**，效果来自"契约 + 可调用的验证证据"，而非强制阻断；阻断的价值只在受控的不可完成任务上得到证明（阻止编造完成），并带有可测成本。本报告同时给出任务有效性审计、成本/时延/稳定性分析与 3 个案例的轨迹级解释，并明确机制的适用边界：**门控能把"无证据完成"变为"有证据完成"并捕获编译级不一致，但无法弥补隐藏规格推断与评测器缺陷**。

## 1 问题与动机

### 1.1 作业一结论回顾

作业一以 pi-agent 1.6.0 + deepseek-flash 评测 30 题，结果如下：

| Benchmark | 题数 | 解决 | 失败 | 排除 | 成功率 |
|-----------|------|------|------|------|--------|
| Terminal-Bench 2.0 | 10 | 9 | 1 | 0 | 90.0% |
| SWE-bench Verified | 10 | 9 | 1 | 0 | 90.0% |
| SWE-bench Pro | 10 | 7 | 2 | 1 | 77.8% |
| **合计** | **30** | **25** | **4** | **1** | **86.2%** |

作业一归纳了 3 类错误机制：E1 任务理解偏差导致过度工程（parse-reserialize 破坏字节保真）；E2 验证不充分导致过早宣称成功；E3 复杂跨文件修改引入实现缺陷。4 个失败案例分别是 `filter-js-from-html`（TB）、`django__django-10097`（SWE-V）、`flipt-io`/`nodebb`（SWE-P）。

### 1.2 证据复核：三项归因需要修正

作业二开工前，先回到 verifier 的原始输出与测试源码逐条核对。结论见表 1。

**表 1 作业一失败案例的证据复核**

| 案例 | 作业一归因 | verifier / 测试源码证据 | 复核结论 |
|------|-----------|------------------------|----------|
| `filter-js-from-html` | E1：解析-重序列化破坏保真 | 测试用 `str(BeautifulSoup(original))` 归一化原始 HTML，却与**未归一化**的过滤输出比较；恒等过滤器在 12 个样本中失败 5 个（#4/#6/#9/#11/#12，附录 D）；oracle 直接 `str(BeautifulSoup(html))` 重序列化即通过（reward=1） | **指令与 oracle 冲突**：只有模仿 bs4 归一化的输出能通过，按指令做保真即失败 |
| `django__django-10097` | E2：只跑 validators 模块、过早宣布成功 | verifier 报告的 7 个失败全部是 `auth_tests.test_templates.*`，改动模块 `tests/validators` 的用例全部通过；**oracle（官方 gold patch）同样 reward=0** | 归因不成立；题目在本环境**不可解**（与改动无关） |
| `flipt-io` | E3：跨文件实现缺陷 | `TestLoad` 实际执行并失败在 `cache_redis_with_insecure_skip_verify_tls`、`cache_redis_with_ca_path_bundle`、`cache_redis_with_ca_bytes_bundle` 等子测试；verifier 汇总文案为 "Missing tests: ['TestLoad']" | 真实实现缺陷，但**失败形态是隐藏规格不符**，不是编译错误 |
| `nodebb` | E3：跨模块缓存生命周期 | 681 个 required tests 中 680 通过；1 个真实失败为 `reset.js` 的 `[[error:reset-rate-limited]]` 状态泄漏，与本任务的 posts 缓存改动无关 | 归因不成立，属**测试间状态污染**（待 oracle 复核） |

这一复核有三点方法论意义：

1. **失败不等于 Agent 错误。** 作业一以 reward=0 为起点做错误分析，缺少"题目是否可解"的对照，容易把评测器缺陷写成模型缺陷。作业二因此把 oracle 对照纳入实验设计。
2. **同一失败信号可能对应完全不同的机制。** `flipt` 的 "Missing tests" 文案掩盖了"测试真实执行并失败"的事实；若不读 `run-script-stdout.txt`，会把隐藏规格推断错误误判成编译问题。
3. **"可满足"与"可被正确理解"是两件事。** `filter-js-from-html` 的 oracle 能通过（reward=1），说明题目可解；但把恒等过滤器代入官方比较逻辑即可证明：**按任务书字面要求实现的过滤器必然失败**（附录 D）。可满足性必须由 oracle 检验，而不能只看测试是否存在；"oracle 能过"也不等于"题目表述自洽"。

### 1.3 仍然存在的结构性缺口

复核之后，作业一的"3 类机制"中 E1 的证据被推翻、E2/E3 的案例证据不足，但一个与具体案例无关的缺口在全部 30 条轨迹中反复出现：**pi 的 agent loop 没有完成判据**。

- pi 以"模型不再发起工具调用"作为结束条件，模型可以在任何时刻输出最终答案并终止；
- 作业一 4 条失败轨迹的最后一轮均为自信的完成声明（"passes all 371 tests"、"Validation: ..."、"Implemented ..."），没有任何机制在终止前独立复核；
- 提示词层面的约束（作业一验证一/验证二）只能改变模型"怎么说"，不能改变"是否真的做到"——这正是作业一两次提示词实验均无效的原因。

因此，本次改造的目标不是再写一段提示词，而是把"完成"从**模型自述**改为**可执行证据**：在 Agent 尝试终止时，由独立于模型的确定性检查器决定是否放行；不通过则把证据回注给模型继续修复。该机制针对的是"验证与终止控制"这一环节，与 E2/E3 的原始案例是否成立无关——它修的是"任何任务都可能被无证据地宣布完成"这一结构性风险。

### 1.4 Error Study 汇总：现象 → 证据 → 原因 → 改进 → 验证

按作业要求的分析结构，把 4 个失败案例与本次改造的对应关系汇总如下（详细轨迹见第 5 节）。

| 案例 | 错误现象 | 关键证据 | 原因假设 | 对应改进 | 验证结果 |
|------|----------|----------|----------|----------|----------|
| `filter-js` | 干净 HTML 被改写导致判负 | 恒等过滤器 5/12 失败；oracle 用 bs4 重序列化通过 | 指令要求"不改格式"，隐藏测试要求"与 bs4 归一化一致"，两者冲突 | 保真探针：干净样本要求逐字节不变（仅允许纯删除） | 探针通过、官方仍判负 → 证明**检查器无法覆盖未声明规格** |
| `flipt` | TLS 配置子测试失败 | `TestLoad` 的 4 组 TLS 子测试真实失败；oracle 通过 | 隐藏测试期望的字段/标签命名与实现不一致（非编译错误） | `go build` + `go test` 改动包 | 门控误报触发深入排查后修复，**0 → 1**，成本 +170% |
| `django` | 7 个 auth 模板测试失败 | 改动模块 `tests/validators` 全部通过；oracle 0 分 | 题目在本环境不可解 | 无（先做 oracle 准入） | 剔除，不计入效果 |
| `nodebb` | `reset-rate-limited` 状态泄漏 | 680/681 通过；失败与本任务 posts 缓存无关；oracle 0 分 | 测试间状态污染，题目不可解 | 无（先做 oracle 准入） | 剔除，不计入效果 |

该表是第 2 章改进设计的直接依据：**能落到"可检查契约"的错误（flipt）进入改造范围；不能落地的错误（filter-js 的语义冲突、django/nodebb 的无效题）被显式排除**，而不是用提示词去"猜"。

## 2 改进设计与系统实现

### 2.1 设计原则

1. **确定性（deterministic）**：检查由代码执行，不由模型自评；同一工作区重复执行结果一致。
2. **不可绕过（non-bypassable）**：门控在 `agent_before_settle` 执行，模型无法通过"声称已验证"跳过；扩展代码不在工作区内，Agent 的工具权限也改不到它。
3. **有界（bounded）**：最多阻断 `MAX_GATE_ROUNDS=2` 轮，避免"检查失败→继续→再失败"的死循环与预算失控；超限后放行并在轨迹中留下未通过记录。
4. **无泄漏（no leakage）**：不读取 Benchmark verifier、不读取隐藏测试；保真探针的 fixtures 由扩展自行合成。
5. **可消融（ablatable）**：同一份代码通过 `PI_GATE_MODE` 切换 `full` / `contract`（仅契约与工具、不阻断），保证消融实验只改变一个变量。

### 2.2 三个组件

**组件 A：验证契约注入（`before_agent_start`）**

从任务文本中用规则抽取"本次运行会被检查什么"，追加到系统提示：

- 任务提到 preserve / unchanged / as much as possible + HTML/XSS → 启用保真探针；
- 工作区存在 `go.mod` / `package.json` / `setup.py` / `_CoqProject` → 启用对应编译检查；
- 任务文本中"create/write/save ... /abs/path.ext" → 登记为必须存在的交付物；
- 契约同时声明：完成前必须调用 `verify_work`，终点门控会独立重跑。

契约只依赖任务文本与工作区结构，不依赖任何评测器信息。

**组件 B：确定性检查器（`verify_work` 工具 + 门控共用）**

`runChecks()` 以 `cwd` 为根，先取 `git status --porcelain` 得到改动文件，然后按类型执行：

| 检查项 | 触发条件 | 命令 / 判据 | 超时 |
|--------|----------|-------------|------|
| `python_compile` | 改动含 `.py` | `python3 -m py_compile <files>` | 90s |
| `node_syntax` | 改动含 `.js/.cjs/.mjs` | `node --check <file>` 逐个 | 30s/文件 |
| `go_build` | `go.mod` 且改动含 `.go` | `go build ./...` | 300s |
| `go_test_changed` | `go_build` 通过 | `go test -count=1 -timeout 150s ./<changed pkg>/...` | 240s |
| `coq_compile` | 改动含 `.v` | `coqc <file>` | 180s |
| `deliverable[...]` | 任务声明了绝对路径产物 | 文件存在性 | — |
| `sanitizer_fidelity[...]` | HTML/XSS 消毒类任务 | 合成 fixtures：干净样本要求逐字节不变（仅允许纯删除变换）；含 XSS 样本要求危险构造清零 | 60s |

其中保真探针是本机制针对 E1 的核心设计：它自带 3 个合成样本（格式化/表格/含 XSS），对干净样本要求"输出与输入逐字节一致"；若不一致，则只接受"输出是输入的删除子序列"（纯删除），并记录为"仅删除"通过，任何重排/重编码/改写都判失败。对脏样本检查 `<script>`、`on*=`、`javascript:`、`iframe srcdoc` 是否清零。探针与官方隐藏样本无关，是"通用 HTML 语法多样性"的最小代理。

**组件 C：终点门控（`agent_before_settle`）**

当 Agent 准备结束时，门控重新执行 `runChecks()`：

```ts
pi.on("agent_before_settle", async (event, ctx) => {
  if (GATE_MODE !== "full" || event.aborted) return;
  if (gateRounds >= MAX_GATE_ROUNDS) return;
  const checks = await runChecks(pi, resolveCwd(ctx));
  gateRounds += 1;
  logResults(gateRounds, checks, cwd);
  const failures = checks.filter(c => c.status === "fail");
  if (failures.length === 0) return;
  return {
    entries: [...event.entries, {
      type: "custom_message", customType: "verify-gate",
      content: feedback(failures), display: true,
    }],
    continue: true,   // 把失败证据回注，强制再走一轮
  };
});
```

失败反馈包含每项检查的状态、耗时与输出尾部（截断 2.2K 字符），并明确要求"修实现而不是改检查"。所有门控记录追加到 `/logs/agent/verify-gate.jsonl`，随轨迹一起归档。

### 2.3 代码位置与实现方式

| 文件 | 行数 | 作用 |
|------|------|------|
| `01_改造代码/verify_gate.ts` | 545 | pi 扩展：契约注入、`verify_work` 工具、终点门控、检查器、探针、日志 |
| `01_改造代码/pi_gated.py` | 71 | Harbor Agent 子类：安装 pi 1.6.0、把扩展 base64 写入 `$HOME/.pi/agent/extensions/verify_gate.ts`、按模式替换常量 |
| `01_改造代码/pi_baseline.py` | 47 | 基线 Agent（与作业一完全一致，仅类名改为 `PiBaseline`） |
| `01_改造代码/run_experiment.sh` | 51 | 三条件统一 runner（baseline / treatment / ablation） |
| `01_改造代码/collect_results.py` + `aggregate.py` | ~230 | 结果汇总与报告聚合 |

扩展通过 pi 的公开扩展 API 工作：`pi.on("before_agent_start")`、`pi.registerTool()`、`pi.on("agent_before_settle")`、`pi.exec()`。选择扩展而非修改 pi 源码，原因有三：①改造位置清晰、可审计；②与 pi 版本解耦（1.6.0 上验证）；③`PI_GATE_MODE` 让消融只改一个运行时变量。

### 2.4 与作业一错误机制的对应关系

| 作业一机制 | 本改造的对应检查 | 预期效果 | 实际验证结果 |
|-----------|-----------------|----------|-------------|
| E1 保真破坏 | `sanitizer_fidelity` 合成探针（干净样本逐字节） | 阻断"重排属性/重编码实体"类输出 | 探针能通过/拒绝，但**未覆盖官方样本中的 void 标签与实体写法**（见 5.1） |
| E2 过早宣称成功 | 终点门控 + 证据回注 | 无证据完成被阻断 | 受控实验中成功阻断 2 轮（见 5.4） |
| E3 跨文件实现缺陷 | `go_build` + `go_test_changed` / `py_compile` / `node --check` | 捕获编译级不一致 | 在 10 题中未触发编译失败（见 4.3） |

## 3 实验设置

### 3.1 任务集

共 10 题，覆盖 3 个 Benchmark：4 道作业一失败题（机制验证）+ 6 道成功题（回归/退化监测）。完整清单与选择理由见 `02_配置与题目/selected_tasks.md`，摘要如下：

| # | Benchmark | 任务 | 作业一基线 | 角色 |
|---|-----------|------|-----------|------|
| 1 | TB 2.0 | `filter-js-from-html` | ❌ | 保真机制 |
| 2 | TB 2.0 | `fix-git` | ✅ | 控制组（无编译产物） |
| 3 | TB 2.0 | `write-compressor` | ✅ | 控制组（有产物） |
| 4 | SWE-V | `django__django-10097` | ❌ | 验证范围 |
| 5 | SWE-V | `sympy__sympy-11618` | ✅ | 单文件修复控制组 |
| 6 | SWE-V | `pallets__flask-5014` | ✅ | 单文件修复控制组 |
| 7 | SWE-P | `flipt-io__flipt-02e2163` | ❌ | 跨文件/配置 |
| 8 | SWE-P | `nodebb__nodebb-00c70ce7` | ❌ | 跨模块 JS |
| 9 | SWE-P | `qutebrowser-01d1d149` | ✅ | 长轨迹控制组 |
| 10 | SWE-P | `ansible-0ea40e09` | ✅ | 协议实现控制组 |

### 3.2 实验条件

| 条件 | Agent | 说明 |
|------|-------|------|
| Baseline | `pi_baseline:PiBaseline` | 原始 pi 1.6.0，无扩展（与作业一相同） |
| Treatment | `pi_gated:PiGated`，`PI_GATE_MODE=full` | 契约 + 工具 + 终点阻断 |
| Ablation | `pi_gated:PiGated`，`PI_GATE_MODE=contract` | 契约 + 工具，**关闭**终点阻断 |
| Oracle | Harbor `oracle` | 仅用于判定题目/环境是否可解 |

**固定条件**：模型 `deepseek/deepseek-flash`；pi 版本 `1.6.0`（`--ak version=1.6.0`）；工具权限 read/bash/edit/write（Treatment 额外注册 `verify_work`）；每题 agent 预算由 `task.toml` 决定、未修改；评分使用各 Benchmark 原生 verifier。

**无法完全一致的条件**：①基线复用作业一 2026-11-21/22 的运行记录（同模型、同版本、同镜像 tag），未在本次重跑全部 10 题；②SWE 任务受容器内存限制，并发在 1–2 之间浮动；③Docker 镜像按 tag 固定，但底层依赖解析可能随时间漂移。上述影响在 7.2 节讨论。

### 3.3 评测指标

- **任务成功率**：reward=1 的题目数 / 有效题目数；同时报告原始成功率与剔除 oracle 判定无效题后的调整成功率。
- **变化量**：绝对变化（百分点）、相对变化（`(p1-p0)/p0`）。
- **成本**：`agent_result.cost_usd`（模型计费）、输入/输出 token。
- **效率**：`agent_execution` 墙钟时长、轨迹步数、工具调用数。
- **门控干预**：`gate_settle_rounds`（终点检查次数）、`gate_blocked`（实际阻断次数）、`gate_failed_checks`（触发失败的检查项）。
- **稳定性**：异常 trial 数、门控误伤（对最终通过的任务产生 ≥1 次阻断）比例。

## 4 对照实验与效果分析

### 4.1 主结果

**表 2 十题对照结果（1 = reward 1，0 = reward 0，— = 未运行）**

| Benchmark | Task | Baseline | Treatment | Ablation |
|---|---|---|---|---|
| TB 2.0 | `filter-js` | 0 | 0 | 0 |
| TB 2.0 | `fix-git` | 1 | 1 | 0¹ |
| TB 2.0 | `write-comp` | 1 | 1 | — |
| SWE-V | `django` | 0 | 0 | 0 |
| SWE-V | `sympy` | 1 | 1 | — |
| SWE-V | `flask` | 1 | 1 | — |
| SWE-P | `flipt` | 0 | **1** | 1 |
| SWE-P | `nodebb` | 0 | 0 | — |
| SWE-P | `qutebrowser` | 1 | 1 | — |
| SWE-P | `ansible` | 1 | 1 | — |

¹ Ablation 的 `fix-git` 失败是 verifier 下载 `uv` 时 GitHub 连接中断（`curl: (18)`），非 Agent 行为。

**汇总**：

| 条件 | 题数 | 解决 | 成功率 | 总成本 | 均值 | 时长 | 步数 | 阻断 |
|------|------|------|--------|--------|------|------|------|------|
| Baseline | 10 | 6 | **60.0%** | $0.3090 | $0.0309 | 159s | 23.7 | 0 |
| Treatment | 10 | **7** | **70.0%** | $0.3114 | $0.0311 | 186s | 24.1 | 0 |
| Ablation | 4 | 1 | 25.0% | $0.2086 | $0.0521 | 299s | 30.5 | 0 |

**变化量**：绝对 **+10.0 个百分点**（60.0% → 70.0%），相对 **+16.7%**（`(0.70-0.60)/0.60`）。唯一发生变化的题目是 `flipt`（0 → 1）；其余 9 题 reward 均未改变。

**这 1 题的提升是否可信**：Oracle 对照显示 flipt 的 gold patch 能通过（reward 1），说明题目可解、baseline 的 0 分是真实失败；Treatment 的 verifier 输出为 `Required tests: 4; Passed: 16; Required that passed: 4; RESULT: PASSED`。5.2 节给出轨迹级证据与成本代价。

### 4.2 成本与效率

| 指标 | Baseline（10 题） | Treatment（10 题） | 变化 |
|------|------------------|--------------------|------|
| 总成本 | $0.3090 | $0.3114 | +0.8% |
| 平均成本/题 | $0.0309 | $0.0311 | +0.6% |
| 平均 agent 时长 | 159s | 186s | +17.0% |
| 平均步数 | 23.7 | 24.1 | +1.7% |
| 平均输出 token | 16.1K | 16.1K | 0% |

**逐题成本变化（Treatment / Baseline）**：`flipt` $0.0168 → $0.0454（**+170.5%**，门控引导排查的代价）；`qutebrowser` +11.4%；`fix-git` +9.2%；`ansible` +7.8%；`nodebb` +6.7%；`filter-js` −5.7%；`django` −17.2%；`write-compressor` −30.1%；`sympy` −33.5%；`flask` −70.5%。

结论：**门控不是"免费"的**。它在 flipt 上把一次 19 步的运行扩展为 37 步、成本 +170%，换来 1 个 reward；在其余任务上由于运行更短（更少的探索循环），成本抵消了这部分增量，使总成本基本持平（+0.8%）、agent 时长 +17%。平均成本与总成本的变化受单题方差影响大，不能简单解读为"门控省钱"。

### 4.3 门控行为统计

| 指标 | 值 |
|------|-----|
| 调用 `verify_work` 的运行数 | 10 / 10 |
| `verify_work` 总调用次数 | 13（flipt 3、filter-js 2、其余各 1） |
| 终点门控执行次数 | 10（每题 1 次） |
| 终点门控实际阻断次数 | **0** |
| 触发失败的检查项 | `go_test_changed`（flipt 首次，环境性误报） |
| 平均每题的检查耗时 | 0.2–20s（Go 包测试最重） |

**关键观察：在 10 次 Benchmark 运行中，终点阻断一次也没有触发。** 原因不是门控失效，而是三类失败都不在检查器的覆盖范围内：

- `filter-js`：门控按任务书要求检查"干净样本逐字节不变"，Agent 确实做到了 → 检查通过，但隐藏测试要求相反的归一化；
- `django` / `nodebb`：失败来自与改动无关的测试，`py_compile` / `node --check` 不可能发现；
- `flipt`：唯一的检查失败发生在 Agent 主动调用 `verify_work` 时，Agent 在终点前已修复，故终点检查通过。

因此本次实验的"有效成分"主要是 **契约 + 可调用的证据工具**，而不是"终点阻断"。这一点由第 6 节的消融实验进一步确认。

### 4.4 题目有效性审计与调整后指标

**表 3 Oracle 对照与题目分类**

| 案例 | Oracle | 分类 | 是否计入效果比较 |
|------|--------|------|------------------|
| `filter-js-from-html` | 1（需 bs4 重序列化） | 指令与 oracle 冲突 | 否（语义不自洽） |
| `django-10097` | 0 | 不可解（本环境） | 否 |
| `flipt` | 1 | 有效 | 是 |
| `nodebb` | 0 | 不可解（本环境） | 否 |
| 其余 6 题（baseline 通过） | 未单跑（Agent 已解出） | 有效 | 是 |

**调整后指标**：

| 口径 | Baseline | Treatment | 绝对变化 | 相对变化 |
|------|----------|----------|----------|----------|
| 原始（10 题） | 6/10 = 60.0% | 7/10 = 70.0% | +10.0 pp | +16.7% |
| 剔除 oracle=0（8 题） | 6/8 = 75.0% | 7/8 = 87.5% | +12.5 pp | +16.7% |
| 再剔除语义冲突（7 题） | 6/7 = 85.7% | 7/7 = 100% | +14.3 pp | +16.7% |

三种口径的**相对变化一致（+16.7%）**，绝对变化随无效题剔除从 +10.0 pp 上升到 +14.3 pp。这说明：在本题集上，Treatment 的全部收益集中在唯一一个"有效且真实失败"的题目 `flipt`；无效题既拉低了 baseline 的成功率，也稀释了改进的百分点表现。

## 5 典型案例分析（Error Study 深化）

### 5.1 filter-js-from-html：门控按指令通过，官方测试按 oracle 判负

**任务描述**：写 `/app/filter.py` 移除 HTML 中的 JavaScript，要求"不要以任何方式改变 HTML 内容的格式；除删除有害子串外，输出应与输入功能等同"。

**Baseline（作业一原样）**：24 步 / 22 次工具调用，采用 `html.parser` 解析-重序列化；12 个干净样本中 5 个被改动（属性重排、`<br/>` 去斜杠、实体重编码）；reward 0；成本 $0.0705；agent 用时 5m23s。

**Treatment**：25 步 / 23 次工具调用，改为"删除式"实现（只删除危险片段，其余字节原样保留）。门控共执行 3 次（`verify_work` 2 次 + 终点 1 次），全部 PASS：

```
round=0 deliverable[/app/filter.py]=pass
        sanitizer_fidelity[clean_formatting.html]=pass
        sanitizer_fidelity[clean_table.html]=pass
        sanitizer_security[dirty_xss.html]=pass
round=1 （同上，全部 pass）
```

官方 verifier 结果：`test_filter_blocks_xss` **PASSED**，`test_clean_html_unchanged` **FAILED**；reward 0；成本 $0.0665（−5.7%）；agent 用时 7m05s（+31%）。

**关键证据**：
1. 测试源码把 `str(BeautifulSoup(original, "html.parser"))`（归一化后的原始 HTML）与未归一化的过滤输出比较；空格/换行被去掉，但属性顺序、void 标签自闭合、实体编码不在归一化范围内。
2. 把**恒等过滤器**（输入即输出）代入该比较逻辑，12 个干净样本中 5 个失败（#4、#6、#9、#11、#12）：`<br>`→`<br/>`、`&copy;`→`©`、`<img src alt width height>`→属性重排。复现脚本：`01_改造代码/verify_task_validity.py`。
3. Oracle（官方参考解）直接 `str(BeautifulSoup(html, "html.parser"))` 重序列化，reward 1。也就是说，**唯一能通过测试的实现恰恰是任务书禁止的"重写格式"**。

**解释**：这不是"Agent 过度工程"，而是**指令与隐藏 oracle 的语义冲突**。Baseline 用解析-重序列化，方向对但输出与 bs4 的归一化不完全一致，仍失败；Treatment 严格按指令做删除式，方向与测试相反，必然失败。门控的保真探针忠实执行"文本契约"（干净样本要求逐字节不变），因此全部通过——它不可能、也不应该猜到隐藏测试里未声明的"必须与 bs4 归一化一致"这一要求。

**对作业一的修正**：作业一把该案例归为 E1"任务理解偏差 / 过度工程"，现象描述正确，但因果方向相反：**遵循指令的实现才失败，违背指令的实现才通过**。

**教训**：①验证门控的能力上限由"可表述的契约"决定，无法覆盖未声明的隐含规格；②oracle 通过 ≠ 题目表述自洽，benchmark 需要"指令—oracle 一致性"审计；③在这种情况下，即使 reward 不变，门控给出的"按指令已达标"的证据仍然是有价值的诊断信号。

### 5.2 flipt-io：真实失败，门控以"假阳性反馈"间接促成修复

**任务描述**：为 flipt 的 Redis 缓存后端增加 TLS 支持（`require_tls`、CA 证书文件/内联字节、跳过证书校验），并按仓库规范更新配置与 schema。

**Baseline**：19 步 / 19 次工具调用，新增 `internal/cache/redis/client.go` 并扩展 `RedisCacheConfig`；官方 verifier 的 `TestLoad` 在 4 组 TLS 子测试上失败（`cache_redis_with_insecure_skip_verify_tls`、`cache_redis_with_ca_path_bundle`、`cache_redis_with_ca_bytes_bundle` 等）；reward 0；成本 $0.0168。

**Treatment**：37 步 / 56 次工具调用；reward **1**（Required tests 4/4 passed）；成本 $0.0454（**+170%**）；agent 用时 10m12s（baseline 约 4m）。

**门控轨迹**：

| 时点 | 检查 | 结果 |
|------|------|------|
| 第 31 次工具调用（`verify_work`） | `go_build` | pass（6.8s） |
| 同上 | `go_test_changed` | **fail（19.9s）**：`internal/cache/redis` 的 testcontainers 集成测试报 "Cannot connect to the Docker daemon" |
| 随后 21 次 bash + 第 53 次 `verify_work` | `go_build` / `go_test_changed` | pass / pass（8.0s、6.5s） |
| 终点门控（round 1） | 两项 | pass（不阻断） |

**解释**：门控的失败**不是** Agent 的实现缺陷，而是"容器内无 Docker"导致的环境性误报。但这个误报把 Agent 推向了 Redis 缓存与配置路径的深入排查：它给集成测试加了 testcontainers 健康检查（Docker 不可用时 skip）、补齐 CUE/JSON schema 与 YAML fixtures，并最终使用了 `ca_cert_path` / `ca_cert_bytes` / `insecure_skip_tls` 这组与隐藏测试一致的字段命名。官方 `TestLoad` 随后 4/4 通过。

**归因的复杂性**：这是一次"改进成功"，但因果链并非"门控直接验证了正确性"——门控无法看到隐藏测试；它提供的是一个**与改动包相关的失败信号**，促使 Agent 扩大了排查范围。单次运行的随机性无法完全排除，因此第 6 节用 contract 消融检验"阻断组件是否必要"。

**教训**：①与改动包绑定的测试信号即使有假阳性，也可能带来正面的"排查引导"；②代价显著（+170% 成本、+21 次调用），需要抑制误报（如先探测 Docker 可用性，或将集成测试标记为 skip 而非 fail）。

### 5.3 nodebb / django：与改动无关的噪声与不可解题

**nodebb**：Baseline 30 步 / 65 次 bash，**0 次**改动后验证；官方 verifier 681 个 required tests 中 680 通过，唯一真实失败是 `test/user/reset.js` 的 `[[error:reset-rate-limited]]`（测试间状态泄漏），与本任务的 posts 缓存改动无关；reward 0。Treatment 35 步 / 48 次 bash，`verify_work` 1 次（`node_syntax` pass），reward 仍为 0。**oracle（官方 gold patch）同样 reward=0**，说明该题在当前环境下不可解。

**django**：Baseline 24 步、Treatment 16 步，两者 reward 均为 0；verifier 的 7 个失败全部是 `auth_tests.test_templates.*`，改动模块 `tests/validators` 的用例全部通过；**oracle 同样 reward=0**。

**解释**：两例都不是"验证不充分"导致的失败——Agent 的改动本身没有破坏相关测试，失败来自测试环境/测试间污染。作业一将其归为 E2/E3 属于**过度归因**。在对照实验中，它们也无法区分 Treatment 的效果，因此在 4.4 节的有效性审计中被标记为 invalid，并从调整后指标中剔除。

**教训**：①"与改动无关的失败"必须用 oracle 对照才能识别；②失败信号集中在无关测试时，任何"验证门控"都不可能修复——这再次说明题目有效性审计应先于 Agent 能力归因。

### 5.4 机制验证：受控阻断实验（门控确实能改变终止行为）

为验证"终点阻断"机制本身，而不依赖 Benchmark 题目，构造一个**不可完成的受控任务**：要求把结果保存到 `/tmp/gate-test3/out.json`，但 agent 只被授予 `verify_work` 工具（无写文件能力），因此交付物不可能存在。

结果：门控在终点连续阻断 **2 轮**，每轮都回注 `deliverable[/tmp/gate-test3/out.json]=fail` 的证据；agent 最终没有编造完成，而是明确报告：

> "The gate correctly reports the deliverable is missing, and both rounds failed for the same structural reason. ... I'm ending with the check failing rather than fabricating a pass."

门控日志显示 `round=1`、`round=2` 两次失败记录，随后进程正常退出（有界放行）。该实验说明：**阻断机制能把"无证据完成"变成"有证据的失败报告"**，这是本改造最直接、可复现的机制证据。它也是 4.3 节"门控干预"统计的来源。

## 6 消融分析

### 6.1 设计

消融条件 `PI_GATE_MODE=contract` 与 Treatment 使用**同一份扩展代码**，仅关闭 `agent_before_settle` 的终点阻断：契约注入与 `verify_work` 工具保留，Agent 可以主动验证，但即使检查失败也不会被拦下。这样可以把"证据工具"与"终止控制"两个组件分离。

消融覆盖 4 题：`filter-js`（保真机制）、`fix-git`（门控本应无操作的 Git 任务）、`django`（无效题对照）、`flipt`（唯一出现 reward 变化的题）。

### 6.2 结果

| Task | Treatment（full） | Ablation（contract） | 成本 Treatment | 成本 Ablation |
|------|-------------------|----------------------|----------------|----------------|
| `filter-js` | 0 | 0 | $0.0665 | $0.1615 |
| `fix-git` | 1 | 0¹ | $0.0047 | $0.0042 |
| `django-10097` | 0 | 0 | $0.0102 | $0.0102 |
| `flipt` | 1 | **1** | $0.0454 | $0.0327 |

¹ verifier 网络失败（下载 uv），非机制差异。

### 6.3 分析：阻断组件没有带来可观测收益

1. **flipt 在无阻断条件下同样通过（1 → 1）。** 这直接说明：Treatment 中 flipt 的提升不是"终点阻断"造成的，而是**契约 + 可调用的 `verify_work` 证据**改变了 Agent 的过程——它在第 31 次调用时主动验证、看到失败、继续排查。阻断组件在该题上从未触发（4.3 节）。
2. **阻断的成本是真实的。** 同样通过 flipt，contract 条件成本 $0.0327，比 full 的 $0.0454 低 28%。full 模式在终点又执行了一次完整检查（含 Go 包测试 ~7s）并多消耗上下文。
3. **filter-js 的 ablation 成本异常高（$0.1615，2.4× full）。** 单次运行的方差较大，不能据此认为"阻断省钱"；更合理的解释是 contract 模式下 Agent 缺少"检查已通过"的终止信号，反复自测。
4. **fix-git / django 不提供机制信息**：前者是 verifier 网络失败，后者是 oracle=0 的无效题。

**结论**：消融实验支持一个比原假设更弱的结论——本次实验的收益来自"**可执行的验证证据**"，而非"**强制阻断**"。阻断机制的价值在 5.4 的受控实验中被证明（能把无证据完成变成诚实的失败报告），但在本题集上没有转化为 reward。

这一结论对设计有直接含义：若要提升任务成功率，重点应放在**提高检查器的覆盖与准确性**（让证据能发现真实缺陷），而不是加大"阻断"的力度；阻断只应作为低成本的安全网，且必须处理误报（flipt 的 Docker 误报消耗了 21 次调用）。

### 6.4 副作用与风险

改造在带来收益的同时引入了四类副作用，需要在部署时显式管理：

1. **成本副作用**：`flipt` 的成本从 $0.0168 增至 $0.0454（+170%），Agent 时长从 354s 增至 612s。检查（尤其 `go test`）与失败回注都会消耗 token 与时间；对预算敏感的场景应只对"改动包"启用重型检查。
2. **假阳性/假阴性**：flipt 首次 `go_test_changed` 失败源于容器内无 Docker，属于假阳性；而 filter-js 的门控全部通过却仍被官方判负，属于假阴性（检查器覆盖不到未声明规格）。两者都会让"检查通过"与"任务完成"脱钩。
3. **检查被"绕过"的风险（最需要警惕）**：在 flipt 运行中，Agent 为让集成测试通过，给测试加了"容器内无 Docker 时 skip"的健康检查。这本身是合理的工程实践，但也说明**门控只检查命令退出码，无法区分"修实现"与"改测试/跳过测试"**。若 Agent 倾向于修改测试而非修复缺陷，门控会给出虚假的正反馈。可行的缓解：对测试文件的改动单独告警、限制对测试目录的写权限、或在报告中区分"测试改动"与"实现改动"。
4. **契约过拟合与体验风险**：规则化契约与任务文本耦合，可能引导 Agent 优先满足检查项而不是任务目标；终点阻断即使有界（2 轮），在长任务上仍可能打断正常收敛。本实验未观察到阻断导致的失败，但 5.4 的受控实验表明它确实会改变终止行为。

这些副作用与 7.2 的局限性共同界定了机制的适用范围：**它适合"契约可表述、检查可执行"的工程任务，不适合把隐藏规格推断作为主要难点的任务**。

## 7 结论、副作用与局限性

### 7.1 结论

1. **改造是实质性的、可复现的。** 在 pi-agent 1.6.0 上以扩展形式实现了 545 行的 CAVG（契约注入 + 4 类确定性检查 + 终点门控 + 消融开关），不修改 pi 源码、不依赖隐藏测试，提供了完整的代码、配置、日志与轨迹。
2. **改造带来了可观测但局部的效果。** 10 题原始成功率 60.0% → 70.0%（+10.0 pp，+16.7%）；剔除 oracle=0 的无效题后 75.0% → 87.5%（+12.5 pp）；再剔除指令冲突题后 85.7% → 100%（+14.3 pp）。全部收益来自 `flipt` 一题，代价是该题成本 +170%。
3. **消融表明"阻断"不是效果来源。** 关闭终点阻断后 flipt 仍然通过；真正起作用的是"契约 + 可调用的验证工具"。阻断只在受控的不可完成任务上表现出价值（阻止编造完成）。
4. **作业一的失败归因需要修正。** 4 个失败案例中，`django`、`nodebb` 经 oracle 复核为不可解/无关噪声，`filter-js` 为指令与 oracle 冲突（恒等过滤器亦不通过），只有 `flipt` 是真实的、可被 Agent 修复的缺陷。这解释了为什么作业一的提示词级改进无效：**问题不在"提示不够好"，而在"任务本身无效"或"检查器无法覆盖隐藏规格"**。
5. **验证门控的能力边界是清晰的。** 它能保证"按可表述契约完成"，不能保证"按隐藏规格完成"；前者已经把"无证据完成"变成"有证据完成"，后者需要需求覆盖检查或测试访问权限。

### 7.2 局限性

1. **样本量与重复次数**：10 题、每题 1 次运行，成功率的最小可分辨差异为 10 pp；flipt 的 +1 无法与单次随机性完全分离（虽经消融确认不是阻断带来的）。
2. **基线复用**：Baseline 复用作业一同配置运行（同模型、同 pi 版本、同镜像 tag），未与 Treatment 同日重跑全部 10 题；虽补充了 4 个失败题的 oracle 对照，仍可能存在环境漂移。
3. **题目有效性**：10 题中 2 题 oracle=0、1 题指令冲突，有效样本仅 7 题；这对"成功率"类指标的稳定性影响很大。
4. **检查器覆盖有限**：只覆盖编译/语法、改动包的 Go 测试、合成 HTML 保真探针、交付物存在性；无法覆盖隐藏规格、跨语言类型语义、性能与安全约束。
5. **探针覆盖不足**：3 个手写 HTML 样本无法覆盖 void 标签、实体、属性顺序等全部构造；这也是 5.1 中"探针通过而官方失败"的直接原因之一。
6. **成本度量**：`cost_usd` 来自 provider 计费，受缓存命中影响；不同运行的 token 记账可能不完全可比。
7. **单模型、单框架**：仅 deepseek-flash + pi 1.6.0，结论不能外推到其他模型或 Agent 框架。

### 7.3 后续方向

1. **需求覆盖检查（针对 flipt 类失败）**：从任务文本抽取被点名的配置键/接口/错误信息，检查 diff 中是否存在对应字段、标签与绑定测试；这可把"编译通过"提升为"规格覆盖"。
2. **探针多样化与差分定位**：用 HTML 语法构造矩阵替代 3 个手写样本，并在失败时输出"被删除的跨度"，让 Agent 知道具体改坏了什么。
3. **题目准入审计**：把"恒等解 / oracle 解 / 指令一致性"作为题目准入检查，避免在无效题上做能力归因。
4. **误报抑制**：在检查前探测环境能力（如 Docker 可用性），把集成测试标记为 skip 而非 fail，降低 flipt 类误报的 21 次调用代价。
5. **预算感知门控**：按剩余 token/时延自适应决定是否执行重型检查，把门控成本控制在预算内。

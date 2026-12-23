# CAVG · Coding Agent 约束感知验证门控

为 pi-agent 编写 TypeScript 扩展，让 Agent 在声明任务完成前，按任务约束执行编译、测试或内容保真检查。Python 适配器将扩展注入 Harbor 的评测容器。

[核心扩展](01_改造代码/verify_gate.ts) · [实验报告](REPORT.md) · [逐题对照](03_对比实验结果/summary.csv) · [消融分析](04_消融实验/analysis.md)

## 实验结果

从[前期评测](https://github.com/EdmundPatrick/pi-agent-benchmark)选择 4 道失败题和 6 道通过题，复用原始基线。改造后通过数从 **6/10 增至 7/10**，原先通过的 6 题均保持通过。

唯一新增通过的任务是 flipt。该题运行步数从 19 增至 37，费用约为基线的 2.7 倍。关闭强制阻断后它仍然通过。完整门控在这 10 题中没有触发阻断，因此无法将提升归因于强制阻断，也无法据此推断整体基准的提升幅度。

[任务选择依据](02_配置与题目/selected_tasks.md) · [四题消融数据](04_消融实验/summary.csv)

## 在同一任务上比较三种模式

使用 Linux 或 WSL、Python 3.12、Harbor CLI（需包含 Pi 适配器）及 Docker。设置环境变量 DEEPSEEK_API_KEY，调用模型会产生费用。

~~~bash
for mode in baseline treatment ablation; do
  bash 01_改造代码/run_experiment.sh "$mode" "demo-$mode" terminal-bench@2.0 fix-git
done
~~~

baseline 使用原始 Agent，treatment 启用完整门控，ablation 保留任务契约与验证工具并关闭阻断。结果写入 jobs/。公开版保留课程实验的报告正文与数据表，省略原始轨迹及本机代理配置。

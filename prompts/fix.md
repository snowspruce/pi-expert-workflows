---
description: 固定 bug 修复 workflow（诊断 → 修复 → 验证 → 审查，失败回退重做；默认 fast path 省成本）
argument-hint: "<缺陷描述>"
---
用固定的 `fixFlow` workflow 修这个 bug。不要在主线自己改代码，也不要临时派 ad-hoc subagent。

启动前检查（必须）：
- 路由自检：如果任务需要改测试文件/构建或门禁配置（除非项目已显式配置 `gateProfile:"balanced"`）、需要 MCP/浏览器/特定 skill、属于探索性/只读调研、无法写出定向 `verifyCommand`、或包含 >3 个独立子目标 → **不要用 fixFlow**，改走 `/workflow` 动态脚本或主线直接做。
- 任务拆分：如果缺陷包含多个独立子目标/多文件批量改动/需要全量渲染或多种全量验收 → 先拆成多个 workflow run，每个只给一个最小可验证子目标与定向 `verifyCommand`；不要把巨型任务塞进一次 run。
- 不要为了绕过超时把 `timeoutMs` 调到 1h（默认 300000，上限 1800000=30min；>300000 写 warn）；节点超时说明任务太大，应拆分或缩小命令。
- `mode:"fast"` 仅适合小任务；`maxRounds` 默认 2，不要用 1 一把梭。
- 会话若加载的是旧 extension（看 result.implementation），先 `/reload` 或开新会话。

用 `workflow` 工具启动：
- name: `fix`
- script: `return await fixFlow(args)`
- args: `{ "task": "<缺陷描述>", "maxRounds": 2, "verifyCommand": "<能覆盖本次改动的最小验证命令；不传则用仓库 .pi/expert-workflows.json 的默认值>", "mode": "auto" }`
- budget: `{ "tokens": { "soft": 250000, "hard": 500000 }, "agentLaunches": { "soft": 6, "hard": 12 }, "durationMs": { "soft": 1800000, "hard": 3600000 } }`
- 除非我要求等待，否则放后台跑

mode 说明：`auto`（默认）有 verifyCommand 时先走 fast path（实现 + 确定性门禁 + revert-red + 审查，约 1/4 成本），失败自动升级诊断 + qa 全流程；没有 verifyCommand 时直接走全流程。只有明确要求全流程才传 `"full"`。

结束后汇报：ok / 失败、mode 与轮数、根因、改动摘要、验证与门禁（含 revert-red / 审查路径核对）、遗留 findings、`needsHuman`。

缺陷描述：

$@

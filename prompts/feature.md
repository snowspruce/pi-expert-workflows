---
description: 固定新功能 workflow（调研 → 实现 → 验证 → 审查 → 可选 UI，失败回退重做）
argument-hint: "<需求描述>"
---
用固定的 `featureFlow` workflow 做这个需求。不要在主线自己改代码，也不要临时派 ad-hoc subagent。

启动前检查（必须）：
- 路由自检：如果任务只是调 tool/skill/MCP 的轻任务、纯只读调研/审计、强依赖特定 skill/浏览器 MCP、或没有确定性验收方式 → 改走主线 / `subagent` / `/workflow` 动态脚本，不要硬套 featureFlow。
- 任务拆分：需求包含 >3 个独立子目标、多页/批量资产、或多种全量验收（全量渲染/audit/盲评包等）→ 先拆成多个 workflow run，每次一个可验证子目标；实现阶段只跑最小定向检查，全量验收交给宿主/单独收尾 run。
- 不要为了绕过超时把 `timeoutMs` 调到 1h（默认 300000，上限 1800000=30min；>300000 写 warn）；节点超时说明任务太大，应拆分。
- `mode:"fast"` 仅适合小任务（跳过调研）；大任务用 `auto`/`full`，`maxRounds` 保持 2。
- 会话若加载的是旧 extension（看 result.implementation），先 `/reload` 或开新会话。

用 `workflow` 工具启动：
- name: `feature`
- script: `return await featureFlow(args)`
- args: `{ "task": "<需求描述>", "maxRounds": 2, "verifyCommand": "<能覆盖本次改动的最小验证命令；不传则用仓库 .pi/expert-workflows.json 的默认值>", "ui": false, "mode": "auto" }`
- budget: `{ "tokens": { "soft": 250000, "hard": 500000 }, "agentLaunches": { "soft": 6, "hard": 12 }, "durationMs": { "soft": 1800000, "hard": 3600000 } }`
- 纯前端/界面需求把 `ui` 设为 true
- 除非我要求等待，否则放后台跑

mode 说明：`auto`（默认）走全流程（含调研）；`fast` 跳过调研节点省成本（仅小任务）。

结束后汇报：ok / 失败、mode 与轮数、调研结论、改动摘要、验证与门禁（含 revert-red / 审查路径核对）、遗留 findings、`needsHuman`。

需求描述：

$@

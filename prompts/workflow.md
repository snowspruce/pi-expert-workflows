---
description: 动态 workflow（非固定 fix/feature/native 任务的多 agent 编排脚本）
argument-hint: "<任务描述>"
---
处理下面任务前，先按 `workflow-authoring` skill 的决策树判断：
- 只是调 tool / skill / MCP，或改 ≤3 文件且无跨模块契约 → 直接主线做，不要用 workflow；
- 单次独立委派 → 用 `subagent` / `subagents_run`；
- bug 修复 → `/fix`（fixFlow）；新功能 → `/feature`（featureFlow）；pi-eink 原生任务 → `nativePipelineFlow`；
- 其余需要多 agent 编排/隔离/确定性循环/成本可控的任务 → 写动态 workflow 脚本。

动态 workflow 要求：
- 先读 `workflow-authoring` skill；可查看 `workflows/` 下已保存示例（fanout-audit / batch-migrate / research-synthesize / fix-until-green），能复用就直接用 `scriptPath`，否则写 inline `script` 或保存到 `<repo>/.pi/workflows/`。
- 先明确可用 bot（`~/.pi/agent/agents/` 与项目 `.pi/agents/`）和预算；调用 `workflow` 时显式传 `budget`（tokens/agentLaunches soft/hard），否则可能无界消耗。
- 每个 `agent()` 都带 `timeoutMs`；共享上下文用 `agent.create()`；fan-out 用 `parallel()` / `pipeline()`，不要用 `Promise.all(map)`。
- 脚本内无 import/fs/网络/Date/Math.random/process；文件/命令交给 agent 或确定性 `shell()`。
- 不要在脚本里等人；需要人工确认但不阻塞的写进返回对象 `needsHuman`；真正严重阻塞才返回 `{ ok:false, blocked:[...] }`。
- 跑完汇报：run 状态/是否 ok、执行模式（inline 或 scriptPath）、预算用量、关键发现/改动、`needsHuman`/未验证项。

任务描述：

$@

---
name: workflow-authoring
description: 为不在 fixFlow / featureFlow / nativePipelineFlow 固定模板里的任务编写并执行动态 Pi workflow（fan-out 审计/迁移/并行调研/修复循环/保存复用 scriptPath）。Use when a task needs multi-agent orchestration outside the 3 fixed workflows, or the user asks to author/save a workflow script.
---

# 动态 workflow 编写与保存

## 先选对工具（不要默认用 workflow）

1. **简单任务**：只是调用 tool / skill / MCP，或改 ≤3 个文件且无跨模块契约变更 → 主对话直接做，**不要**用 workflow。
2. **单次独立委派**：需要隔离上下文的调研 / 审查 / 验证 → `pi-subagents`（`subagent` / `subagents_run`）。
3. **固定流程**：bug 修复 → `/fix` / `fixFlow`；新功能 → `/feature` / `featureFlow`；pi-eink 原生任务 → `nativePipelineFlow`。这些自带机器门禁、revert-red、worktree 隔离与 eval 基线。
4. **其他需要多 agent 编排的任务**：写动态 workflow 脚本（inline `script`，或保存成文件用 `scriptPath`），例如大范围 fan-out 审计、批量迁移、多视角并行调研、确定性修复循环。

## 写脚本前先查

- `workflow_catalog({})` 看已注册函数与模型别名；需要某个函数细节时 `workflow_catalog({ name })`。
- 可用 bot：主会话查看 `~/.pi/agent/agents/`（及已信任项目的 `.pi/agents/`）的 `.md` 文件；frontmatter 的 `description` / `tools` 决定能力。脚本里用 `agentBot: "<name>"` 绑定；不传 `agentBot` 则用引擎默认临时子 agent。未知 bot 会报错并列出可用名单。
- 常用 canonical bots：
- 全局 `~/.pi/agent/agents/`（通用 6 个）：`troubleshooter`（诊断）、`fullstack-engineer`（实现）、`qa`（验证）、`code-reviewer`（审查）、`researcher`（调研）、`ui-operator`（UI）
- 项目级（仅已信任项目）：pi-eink `.pi/agents/native-*`（原生客户端 5 个）；suhehui `.pi/agents/schema-guardian`（PostgreSQL/DDL 审查）
- 其他项目/CI 不要引用项目专用 bots；需要时 `ls <repo>/.pi/agents` 确认。
- 明确 **args** 与 **budget**：动态 workflow 不会自动注入默认预算（只有固定三条会），调用 `workflow` 时显式传 `budget`（`tokens/costUsd/durationMs/agentLaunches` 的 `soft/hard`）。

## 能力协商（避免环境差异导致任务被削弱）

- 动态脚本里 `agent()` **不传 `agentBot`** 时继承父会话的完整工具/skills（不受固定 bot 白名单裁剪），需要 skill/MCP/浏览器能力时优先用这种模式，并在 `options` 里显式传 `skills`/`tools` 选择器。
- 传 `agentBot` 时：bot frontmatter `tools:` 是白名单，但当前会话缺少的工具会被自动剔除并在 systemPromptAppend 写明“缺少工具/skill”，不会整条失败；核心工具全缺才报错。
- bot frontmatter 可用 `skills: a, b` 声明需要的 skill，或 `skills: inherit` 继承父会话 skills（默认仍 `["!*"]` 省 token）。
- 启动前自检：任务若只是 tool/skill/MCP 调用、探索性调研、需要改测试/门禁配置且项目未配置 `gateProfile:"balanced"`、或 >3 个独立子目标 → 不要硬套 fixFlow/featureFlow，改走主线、`subagent` 或动态 workflow。

## 运行时约束（引擎沙箱）

- 脚本是 async 函数体：支持顶层 `await` 和 `return`；**不支持 `import`/`export`**（不要写 `export const meta`）。
- 无 fs / 网络 / 子进程 / timers / `Date` / `Math.random` / `process`；时间戳或种子放 `args` 传入。文件读写、搜索、执行命令交给 agent；确定性校验可用宿主 `shell(command, { timeoutMs })`（返回 `{ exitCode, stdout, stderr }`，非零退出是结果，启动失败/超时抛 `SHELL_FAILED`）。
- 可用全局：`agent(prompt, options)`、`agent.create({ name })`、`parallel(opName, tasksRecord)`、`pipeline(opName, itemsRecord, stagesRecord)`、`prompt("...{value}", { value })`、`withWorktree(name, cb)`、`shell`、`checkpoint`、`phase(name)`、`log(msg)`、`args`、注册函数。
- `parallel` / `pipeline` 的 key 决定重放身份，必须是稳定字符串；不要用 `Promise.all(items.map(...))` 直接 fan-out（引擎会因无法证明稳定 call-site 身份拒绝）。静态校验要求 items/tasks/stages 实参是对象字面量：动态构造的 record 要写成 `{ ...itemsRecord }`（SpreadElement 会跳过静态检查、运行时仍按 record 校验）。
  - 示例：
    ```js
    const itemsRecord = Object.fromEntries(items.map((item, i) => [`item${i + 1}`, item]));
    const audit = await pipeline(
      "audit",
      { ...itemsRecord },
      { audit: (item) => agent(`审查：${item}`, { label: "Audit", timeoutMs: 300000 }) },
    );
    ```
- `agent()` 选项：`label`、`agentBot`（任意已定义 bot 或省略）、`model`、`tools` / `excludeTools`（选择器如 `["!*", "read", "grep"]`，不能突破父会话上限）、`skills`（默认未裁剪；需要省 prompt 时传 `["!*"]`）、`outputSchema`（需要代码比对/聚合的结构化结果时用）、`timeoutMs`（**每个 agent 都要带**）、`retries`（只对幂等只读节点）。
- `agent.create()` 用于跨轮保持上下文的实现节点；同一 handle 的 `send` 不能并发。
- 每个 agent 必须通过 `workflow_result` 提交一次最终结果（引擎自动处理；`outputSchema` 时返回 schema 合法对象）。
- 不要中途等人：需要人工确认但不阻塞的写进返回对象的 `needsHuman`；真正阻塞才返回 `{ ok:false, blocked:[...] }`；破坏性/不可逆操作才停。
- 恢复：改脚本后不要 `workflow_resume/retry` 旧 run（journal 按路径回放）；固定流程 args 带 `__implementation` 戳会被拒绝，动态脚本靠稳定 key 重放，重开新 run 最安全。

## 保存与复用

- 可复用的脚本放 `<repo>/.pi/workflows/*.js`（项目共享）或 `~/.pi/agent/workflows/*.js`（个人），调用：

```json
{
  "name": "fanout-audit",
  "scriptPath": ".pi/workflows/fanout-audit.js",
  "args": { "items": ["src/routes/a.ts", "src/routes/b.ts"], "question": "检查缺失鉴权" },
  "budget": { "tokens": { "soft": 300000, "hard": 600000 }, "agentLaunches": { "soft": 6, "hard": 12 } },
  "foreground": true
}
```

- `scriptPath` 相对会话 cwd 解析，也可用绝对路径；脚本在 launch 时读一次并内联持久化到 run 快照。
- 仓库自带 4 个参数化示例（可直接复制为项目脚本）：
  - `workflows/fanout-audit.js`：逐项只读审计 + 汇总
  - `workflows/batch-migrate.js`：逐项迁移 + 可选 verifyCommand 总门禁
  - `workflows/research-synthesize.js`：多视角并行调研 + 综合
  - `workflows/fix-until-green.js`：实现 → 确定性门禁循环（最多 N 轮）

## 质量与早停（避免无审查/死循环）

- **会改代码的动态脚本必须带确定性验证**：传入 `verifyCommand`（`batch-migrate.js`/`fix-until-green.js` 会自动跑 `shell()` 门禁），不要在无门禁情况下批量改代码。
- **高风险/对外交付加独立审查**：`batch-migrate.js` 与 `fix-until-green.js` 支持 `args.review: true` 或 `args.reviewBot: "code-reviewer"` 追加独立审查阶段（默认关闭，避免无谓成本）；审查结论必须由主会话复核。
- **无进展早停**：`fix-until-green.js` 在门禁输出连续两次完全一致时返回 `stopped:"no-progress"`；固定 fix/feature 流程也会在相邻两轮失败反馈与改动文件完全一致时提前停止，不空转。
- 路由自检：改测试/门禁配置、需要 MCP/skill/浏览器、只读调研或 >3 独立子目标的任务不要硬套固定流程，改用动态脚本或主线。

## 成本与安全

- 先小范围试跑（1 个 item/1 个小目录）再放大；fan-out 只用于互不依赖的对象；单 run 控制 agent 数量（建议 ≤ 12，默认 concurrency 不超 4）。
- 会改代码的动态 workflow 优先在 `withWorktree` 里跑（或项目脚本自行加门禁/verifyCommand），并遵守固定流程的验证原则：不要改测试/门禁让失败变绿。
- 不要在脚本 prompt 里写 persona 长文；任务写清楚输入、输出格式、证据要求即可；需要角色/工具限制用 `agentBot`。

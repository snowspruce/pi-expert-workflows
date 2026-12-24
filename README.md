# pi-expert-workflows

「修复 / 新功能」两类高频任务的固定 workflow，跑在 [pi-extensible-workflows](https://github.com/vekexasia/pi-extensible-workflows) 上，节点绑定 `~/.pi/agent/agents/*.md` 的 agent bot。

## 装了什么

| 落点 | 内容 |
| --- | --- |
| `~/.pi/agent/extensions/expert-workflows` → 本仓库 `extensions/expert-workflows` | Pi 扩展：注册 `fixFlow` / `featureFlow` 两个 workflow 函数 + `agentBot` 准备钩子 |
| `~/.pi/agent/prompts/fix.md`、`feature.md` | `/fix <缺陷描述>`、`/feature <需求描述>` 两个斜杠命令 |
| `~/.pi/agent/AGENTS.md`「固定 workflow（修复 / 新功能）」 | 触发规则：这两类任务走固定 workflow，不即兴编排 |

## 固定 workflow

```
fixFlow:
  troubleshooter ──> fullstack-engineer ──> qa ──> [verifyCommand 门禁] ──> code-reviewer
                          ^                                                       │ blocker
                          └───────────────────────────────────────────────────────┘
  qa 未通过 / 门禁非零 / 审查 blocker → 回退 engineer 重做，最多 maxRounds（默认 2）轮

featureFlow:
  researcher ──> fullstack-engineer ──> qa ──> [verifyCommand 门禁] ──> code-reviewer ──> ui-operator (ui:true)
                          ^                                                                    │ 不通过
                          └────────────────────────────────────────────────────────────────────┘
```

调用：

```js
// workflow 工具
{ name: "fix", script: "return await fixFlow(args)",
  args: { task: "…", verifyCommand: "npm test", maxRounds: 2 } }

{ name: "feature", script: "return await featureFlow(args)",
  args: { task: "…", verifyCommand: "npm test", maxRounds: 2, ui: false } }
```

输入见 `workflow_catalog({ name: "fixFlow" })`；输出固定为 `{ ok, rounds, implementation, history, … }`，
`ok:false` 表示轮次耗尽仍有失败，需把 `history` 的失败原因报出来。
`implementation` 是 `版本+源码哈希12位`（如 `0.2.0+ab12cd34ef56`），每条 run 的 `result.json` 都带，
事后能把结果对上当时跑的代码版本；改流程逻辑、提示词或门禁口径时同步递增 `WORKFLOW_VERSION`。

## 项目级默认值

仓库里放 `<repo>/.pi/expert-workflows.json`，省掉每次手传 `verifyCommand`：

```json
{ "verifyCommand": "npm test", "maxRounds": 2, "ui": false }
```

优先级：workflow 入参 > 项目默认值 > 内置默认（maxRounds=2、ui=false、无门禁）。JSON 非法直接报错。

**安全限制**：项目级文件只对 `~/.pi/agent/trust.json` 里登记为信任的路径生效（未信任仓库不读 `.pi/expert-workflows.json`，也不允许 `.pi/agents/*.md` 覆盖全局 bot）。原因：`verifyCommand` 会在宿主上执行 shell，bot markdown 会进子 agent 的 system prompt。

## agent bot 绑定

`agentBot: "<name>"` 选项由 `agentBot` 准备钩子处理（`extensions/expert-workflows/index.js`）：

- 查找顺序：`<project>/.pi/agents/<name>.md`（仅已信任项目）→ `~/.pi/agent/agents/<name>.md`
- 正文追加进子 agent 的 `systemPromptAppend`（角色与工作方法）
- frontmatter `tools:` 作为工具白名单（调用方未显式传 `tools` / `excludeTools` 时才生效）
- 找不到 bot 文件直接报错，不静默降级

## 已知边界

- 子 agent 的工具上限继承父会话：父会话用 `--tools` 收窄过工具时，workflow 子 agent 也只剩 `workflow_result`，整条链路会失败。
- 各节点靠 `outputSchema` 门禁（qa 的 `passed`/`failures`、审查的 `pass`/`blockers`）判定；`verifyCommand` 才是不依赖模型判断的确定性门禁。
- 阶段之间不共享对话：engineer 用 handle 保持跨轮上下文，qa / reviewer 每轮全新，只看实际 diff 与上一轮反馈。
- **改流程后不要对旧的 failed / stopped run 做 retry / resume**：journal 按路径回放（`function/fixFlow/1`、`agent/callsite…occurrence:1`），不校验函数源码，旧节点结果会被复用。直接重开新 run。
- run 留存：`pi-extensible-workflows` 默认不清理；本机已配 `~/.pi/agent/pi-extensible-workflows/settings.json` 的 `retention = { maxTerminalRuns: 200, olderThanDays: 30 }`（只清终态 run，作用于本机所有 workflow）。新机器要复现需手写这个文件。

## 测试

```sh
npm test
```

16 条用例：bot markdown 解析、准备钩子的注入与权限限制、注册表可见性、两条 workflow 的门禁与回退循环（假 agent / 假 shell 驱动）、implementation 版本记录、项目默认值读取与覆盖。

## 金标评估（回归门禁）

```sh
npm run eval                          # 跑全部 10 条 case，写 evals/runs/<时间戳>.json，与 baseline 比对
node scripts/eval.mjs --only=fix-cache-number-key
node scripts/eval.mjs --update-baseline   # 跑完更新 evals/baseline.json
```

- `evals/fixtures/<id>/`：最小夹具仓库（`node --test` 可跑），git 初始化后作为改动基线
- `evals/cases/cases.json`：case 定义（`workflow`、`task`、`expectOk`、`maxRounds`）
- 执行方式：临时目录复制夹具 → `pi -p --no-session` 启动 workflow（`foreground: true`）→ 从 `~/.pi/workflows` 读该 run 的 `result.json` / `summary.json` / `state.json`
- 记录字段：`ok/rounds/tokens/costUsd/durationMs/agentLaunches/gateExitCode/implementation/roleCost/history`
- 门禁：任一 case 的 `ok` 与 `expectOk` 不符、或通过率低于基线、平均轮数比基线高 0.5 以上、平均成本超基线 35% → 退出码 1
- 夹具 case 一览：`fix-*` 5 条 + `fix-negative-gate`（必须失败，验证门禁）+ `feature-*` 4 条

## 回顾报告（历史 run 汇总）

```sh
npm run report                 # Markdown 表格
node scripts/report.mjs --json --limit=100
node scripts/report.mjs --exclude=eval-     # 排除金标 eval run（默认名 eval-<caseId>）
```

直接扫 `~/.pi/workflows/projects/*/sessions/*/runs/*/`：
按 workflow 汇总 run 数 / ok 率 / 平均轮数 / 平均 tokens / 成本 / 耗时 / 节点数；
按节点（bot）汇总调用次数 / tokens / 成本 / 平均耗时 / 失败次数；失败原因分布；最近 run 列表（含 `implementation` 版本）。

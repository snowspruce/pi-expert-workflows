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

输入见 `workflow_catalog({ name: "fixFlow" })`；输出固定为 `{ ok, rounds, history, … }`，
`ok:false` 表示轮次耗尽仍有失败，需把 `history` 的失败原因报出来。

## agent bot 绑定

`agentBot: "<name>"` 选项由 `agentBot` 准备钩子处理（`extensions/expert-workflows/index.js`）：

- 查找顺序：`<project>/.pi/agents/<name>.md` → `~/.pi/agent/agents/<name>.md`
- 正文追加进子 agent 的 `systemPromptAppend`（角色与工作方法）
- frontmatter `tools:` 作为工具白名单（调用方未显式传 `tools` / `excludeTools` 时才生效）
- 找不到 bot 文件直接报错，不静默降级

## 已知边界

- 子 agent 的工具上限继承父会话：父会话用 `--tools` 收窄过工具时，workflow 子 agent 也只剩 `workflow_result`，整条链路会失败。
- 各节点靠 `outputSchema` 门禁（qa 的 `passed`/`failures`、审查的 `pass`/`blockers`）判定；`verifyCommand` 才是不依赖模型判断的确定性门禁。
- 阶段之间不共享对话：engineer 用 handle 保持跨轮上下文，qa / reviewer 每轮全新，只看实际 diff 与上一轮反馈。

## 测试

```sh
npm test
```

12 条用例：bot markdown 解析、准备钩子的注入与权限限制、注册表可见性、两条 workflow 的门禁与回退循环（用假 agent / 假 shell 驱动）。

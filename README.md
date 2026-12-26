# pi-expert-workflows

「修复 / 新功能 / 原生客户端剩余工作」的固定 workflow，跑在 [pi-extensible-workflows](https://github.com/vekexasia/pi-extensible-workflows) 上，节点绑定 `~/.pi/agent/agents/*.md` 的 agent bot。

## 装了什么

| 落点 | 内容 |
| --- | --- |
| `~/.pi/agent/extensions/expert-workflows` → 本仓库 `extensions/expert-workflows` | Pi 扩展：注册 `fixFlow` / `featureFlow` 两个 workflow 函数 + `agentBot` 准备钩子 |
| `~/.pi/agent/prompts/fix.md`、`feature.md` | `/fix <缺陷描述>`、`/feature <需求描述>` 两个斜杠命令 |
| `~/.pi/agent/AGENTS.md`「固定 workflow（修复 / 新功能）」 | 触发规则：这两类任务走固定 workflow，不即兴编排 |

## 什么时候用

- 改 ≤3 个文件且没有跨模块契约变更（函数签名 / 接口 / 数据结构 / DB schema / 配置口径）→ 直接在主对话改，不走 workflow
- 否则（跨模块、契约变更、需求模糊、改动面估不准）→ 走 `fixFlow` / `featureFlow`；高风险信号（schema / 权限 / 资金 / 部署）一律走，`maxRounds >= 2`
- 修改 workflow 自身定义不走 workflow

## 固定 workflow

```
fixFlow（auto：有 verifyCommand 先走 fast，失败升级 full）:
  fast:  fullstack-engineer ──> [测试文件锁 + verifyCommand + revert-red] ──> code-reviewer
  full:  troubleshooter ──> fullstack-engineer ──> qa ──> [机器门禁] ──> code-reviewer
                ^                                                              │ blocker/无效路径
                └──────────────────────────────────────────────────────────────┘
  回退重做最多 maxRounds（默认 2）轮

featureFlow:
  researcher ──> fullstack-engineer ──> qa ──> [revert-red + verifyCommand 门禁] ──> code-reviewer ──> ui-operator (ui:true)
                        ^                                                                    │ 不通过
                        └────────────────────────────────────────────────────────────────────┘
```

**三层门禁**（`checks` 字段随结果返回）：

| 层 | 内容 |
| --- | --- |
| 模型层 | 节点 `outputSchema`：`qa.passed/failures`、`review.pass/blockers` |
| 确定性层 | `verifyCommand` shell 退出码（可信项目默认值或显式入参） |
| 机器核对层 | ① 测试文件锁（fixFlow）：改动任一测试文件直接判失败，覆盖 JS/TS `*.test.*`、Python `test_*.py`/`*_test.py`/`conftest.py`、Go `*_test.go`、Ruby `*_spec.rb` 与 `spec/(spec_helper|rails_helper|support/|factories/)`、Java/Kotlin `*Test.java`、仓库根 `spec/`/`specs/`、`tests/`/`__tests__/` 目录；另锁测试控制文件（根 package.json/锁文件/pytest 配置/Gemfile/go.mod/测试框架配置/.gitignore）与 `.pi/` 项目配置（直接扫盘哈希，不依赖 git 可见性）；② revert-red：先跑一次「当前工作区副本」预检确认临时目录能复现门禁通过，再把非测试文件回退到基线、保留当前测试跑一遍，测试必须重新变红；预检不过记 `unreliable`，非 git/超大仓库记 `skipped`（不谎报 red-ok，并在 history 里写 warn）；③ 审查 blocker 必须写 `相对路径:行号` 且文件真实存在，否则判无效要求重审 |

调用（带默认预算，防长任务烧钱）：

```js
// workflow 工具
{ name: "fix", script: "return await fixFlow(args)",
  args: { task: "…", verifyCommand: "npm test", maxRounds: 2, mode: "auto" },
  budget: { tokens: { soft: 250000, hard: 500000 }, agentLaunches: { soft: 8, hard: 12 } } }

{ name: "feature", script: "return await featureFlow(args)",
  args: { task: "…", verifyCommand: "npm test", maxRounds: 2, ui: false, mode: "auto" },
  budget: { tokens: { soft: 400000, hard: 800000 }, agentLaunches: { soft: 8, hard: 16 } } }
```

新增可选入参（fixFlow / featureFlow 共用，也可写进 `.pi/expert-workflows.json`）：

| 入参 | 默认 | 说明 |
| --- | --- | --- |
| `models` | 继承根模型 | 节点级模型：`{diagnose, research, engineer, verify, review, ui}`，值必须是引擎格式 `provider/model:thinking`（如 `"deepseek/deepseek-v4-pro:high"`、`"deepseek/deepseek-flash:off"`）。A/B 实测 `feature-order-state-machine`：默认 flash engineer 2 轮 $0.043；换 `deepseek/deepseek-v4-pro:high` 1 轮通过但 $0.080（+84% 成本）；本地 `sushi/qwen4:off` 需配合调大 `timeoutMs` 且去 skill 目录（0.13.0 `skills:["!*"]` 后 systemPrompt 75k→~9k 字符），实测 2/2 通过但 fix 4.4 分钟、feature 13.2 分钟（见下方「本地模型离线验证」） |
| `isolate` | `true` | 在 `withWorktree` 隔离 worktree 里跑整个流程，`ok` 才把改动应用回主工作区（`result.worktree = {path, branch, applied}`；失败时改动留在 worktree 不污染主线）；非 git 或工作区不干净时自动回退 in-place 并在 history 记录 |
| `parallel` | `false` | 只读节点并行扇出：featureFlow 调研拆「代码/风险」双视角、审查拆「correctness/tests」双视角并合并。实测小任务成本 +70%（$0.020→$0.038）而耗时无改善（47s→64s），故默认关，难任务/跨模块任务再显式开 |
| `timeoutMs` | `300000` | 单节点超时（60s~1800000=30min；默认 300000，显式放宽 `>300000` 会写 warn，30min 上限防止 1h 级失控）；本地慢模型可用 `600000`；`nativePipelineFlow` 仍用自己的 20/10 分钟常量 |
| `gateProfile` | `"strict"` | 仅 fixFlow：`strict` 锁测试/控制文件；`balanced` 允许改测试/控制文件（写 warn，revert-red 仍跑）——只应通过受信项目 `.pi/expert-workflows.json` 显式配置，用于必须改测试/门禁配置的仓库 |
| `revertRed` | `"auto"` | `auto` / `on` / `off`：`runMachineChecks` 每轮默认会跑 gate + revert-red sanity + revert-red 共 3 次 `verifyCommand`；`auto` 下若单次 gate 耗时 ≥ 120s（`PI_WORKFLOW_HEAVY_GATE_MS` 可覆盖）自动跳过 revert-red 并在 history 写 warn（`revertRed:"on"` 可对慢门禁强制证明）；`off` 只跑 1 次 gate。`checks` 新增 `shellCalls` / `shellMs` / `verifyRuns`（verifyCommand 总执行次数，含 revert-red 副本）/ `gateRuns`（门禁次数），`gate.durationMs` 记录门禁耗时 |
| `approval` | `"never"` | 流程内人工审批门（引擎 `checkpoint`）：`pre-fix`（写入前）、`final`（改动完成后应用前）、`both`、`never`。需要 UI 或有 `workflow_respond` 的会话；拒绝即返回 `ok:false`，worktree 隔离下改动不会应用回主工作区 |

预算兜底：扩展注册了 `workflow` tool_call 钩子，调用方漏传 `budget` 时自动注入默认值：`fixFlow`/`featureFlow` 为 tokens soft 250k / hard 500k、agentLaunches soft 6 / hard 12、durationMs soft 30min / hard 1h；`nativePipelineFlow` 为 tokens soft 2M / hard 4M、agentLaunches soft 40 / hard 80、durationMs soft 4h / hard 8h（一个 wave 有多任务）；只作用于 inline script 或指向固定流程的 `scriptPath`。

`mode`：`auto`（默认）/ `fast` / `full`。fixFlow 的 auto 在有 `verifyCommand` 时先走 fast（无 diagnose/qa 节点），失败时先**把非测试文件回滚到基线**再升级全流程（避免诊断看到半修代码）；featureFlow 的 fast 跳过调研。`fast` 没有 `verifyCommand` 时强制降级 `full` 并记 history，`output.mode` 是实际走的路径。

输入见 `workflow_catalog({ name: "fixFlow" })`；输出固定为 `{ ok, rounds, implementation, history, … }`，
`ok:false` 表示轮次耗尽仍有失败，需把 `history` 的失败原因报出来。
`implementation` 是 `版本+源码哈希12位`（当前 `0.24.0`，形如 `0.24.0+ab12cd34ef56`），每条 run 的 `result.json` 都带，
事后能把结果对上当时跑的代码版本；改流程逻辑、提示词或门禁口径时同步递增 `WORKFLOW_VERSION`。

## 原生客户端开发流水线（nativePipelineFlow）

`functions.nativePipelineFlow`（0.9.0+）用于 pi-eink 剩余工作：按 `wave`（w1/w2/w3/all）与 `workstream`（B/I1/I2/M/Q/all）从内置任务目录选择任务，也可传自定义 `task`；每个任务执行：

`专业 agent bot 实现 → qa 验证 → 确定性门禁 verifyCommand → code-reviewer 审查（blocker 路径机器核对）→ 失败回退重做最多 maxRounds 轮`

- 专业 bot（源码在仓库 `agents/`，已复制到已信任的 pi-eink 项目 `.pi/agents/`）：`native-backend-engineer`、`native-ios-ui-engineer`、`native-ios-platform-engineer`、`native-macos-engineer`、`native-qa-release`。nativePipelineFlow 需在 pi-eink 项目内运行，项目路径需在 `~/.pi/agent/trust.json` 登记为 trusted 才会读取 `.pi/agents/`。
- 能力门槛：`capabilities: ["apns"|"app-group"|"testflight"]`；缺能力的任务会进入 `blocked` 并使非 dryRun 结果 `ok:false`。
- `dryRun:true` 返回计划/阻塞清单，不调用 agent。
- `finalVerifyCommand` 在波次任务全部通过后跑一次总门禁（例如 `scripts/native_gate.sh`）。
- 内置任务按 `docs/NATIVE_CLIENT_PLAN.md` 的 B/I1/I2/M/Q 分工；验证命令与边界见代码 `NATIVE_PIPELINE_TASKS` / `NATIVE_BOUNDARIES`。

调用（本会话首次使用需 `/reload` 让扩展重新注册）：

```js
// workflow 工具
{ name: "native-w1", script: "return await nativePipelineFlow(args)",
  args: { wave: "w1", capabilities: [], maxRounds: 2,
          finalVerifyCommand: "scripts/native_gate.sh" },
  budget: { tokens: { soft: 800000, hard: 1600000 }, agentLaunches: { soft: 16, hard: 30 } } }
```

安装 bots：
- 通用 bots（fix/feature 用）：`mkdir -p ~/.pi/agent/agents && cp agents/{troubleshooter,fullstack-engineer,qa,code-reviewer,researcher,ui-operator}.md ~/.pi/agent/agents/`
- 项目专用 bots：native-* 复制到 `pi-eink/.pi/agents/`；`schema-guardian`（不在仓库内）放 `suhehui/.pi/agents/`；对应项目需在 `~/.pi/agent/trust.json` 为 true（当前 pi-eink/suhehui 已加入）。

## 项目级默认值

仓库里放 `<repo>/.pi/expert-workflows.json`，省掉每次手传 `verifyCommand`：

```json
{ "verifyCommand": "npm test", "maxRounds": 2, "ui": false }
```

优先级：workflow 入参 > 项目默认值 > 内置默认（maxRounds=2、ui=false、无门禁）。JSON 非法直接报错。

**安全限制**：项目级文件只对 `~/.pi/agent/trust.json` 里登记为信任的路径生效（未信任仓库不读 `.pi/expert-workflows.json`，也不允许 `.pi/agents/*.md` 覆盖全局 bot）。原因：`verifyCommand` 会在宿主上执行 shell，bot markdown 会进子 agent 的 system prompt。

## agent bot 绑定

`agentBot: "<name>"` 选项由 `agentBot` 准备钩子处理（`extensions/expert-workflows/index.js`）：

- 查找顺序：`projectCwd/.pi/agents/<name>.md` → `cwd/.pi/agents/<name>.md`（仅已信任项目；worktree 下先主仓库后 worktree；native-* 在 pi-eink `.pi/agents`，schema-guardian 在 suhehui `.pi/agents`）→ `~/.pi/agent/agents/<name>.md`（通用 6 个 bots）
- 正文追加进子 agent 的 `systemPromptAppend`（角色与工作方法）
- 子 agent 默认 `skills: ["!*"]`：Pi 会把全部 skill 的 name/description/location 注入 system prompt（实测 167 个 skill 占 65,571 字符，约 system prompt 的 87%），小模型会被拖垮；bot frontmatter 可声明 `skills: a, b` 或 `skills: inherit` 继承父会话；调用方显式传 `skills` 可覆盖
- 能力协商：bot 的 `tools:`/skills 会按当前会话实际可用能力求交集，缺失的可选项自动剔除并在 systemPromptAppend 写明“缺少工具/skill”，不会因环境没装 web 包/没连 MCP 而整条失败（核心工具全缺才报错）
- 统一追加 `AGENT_DECISION_POLICY`：动手前先查清问题；有明确建议直接照做；无建议先调研→给 2~3 个选项→选最稳妥且最小改动执行并记录 assumption；仅不可逆/破坏性、缺关键凭据/权限、安全敏感且拿不准才停下报阻塞
- frontmatter `tools:` 作为工具白名单（调用方未显式传 `tools` / `excludeTools` 时才生效）
- 找不到 bot 文件直接报错，不静默降级

## 动态 workflow（非固定模板任务）

固定 workflow 只有 3 条：`fixFlow` / `featureFlow` / `nativePipelineFlow`。任务不在这三条里时**不要硬套模板**，按决策树：

1. 只是调 tool / skill / MCP，或改 ≤3 文件无跨模块契约 → 主线直接做；
2. 单次独立委派 → `subagent` / `subagents_run`；
3. 其余需要多 agent 编排/隔离/确定性循环 → 动态 workflow 脚本（inline `script` 或保存为文件用 `scriptPath`）。

配套文件（本仓库为源）：

- `skills/workflow-authoring/SKILL.md`：动态 workflow 编写/保存指引（引擎约束、bot 选择、预算、模式示例）
- `prompts/workflow.md`：`/workflow <任务>` 命令模板
- `workflows/*.js`：4 个参数化保存脚本示例（`fanout-audit` / `batch-migrate` / `research-synthesize` / `fix-until-green`）

安装到本机：

```sh
mkdir -p ~/.pi/agent/skills ~/.pi/agent/prompts ~/.pi/agent/workflows
ln -sfn "$PWD/skills/workflow-authoring" ~/.pi/agent/skills/workflow-authoring
cp prompts/*.md ~/.pi/agent/prompts/
cp workflows/*.js ~/.pi/agent/workflows/
```

动态脚本可直接使用任意已定义 bot（`agentBot: "<name>"`）或省略 `agentBot` 用默认子 agent；未知 bot 报错会用 `listAvailableBots` 列出可用 bots。`scriptPath` 相对会话 cwd 解析；保存脚本在 launch 时读一次并内联持久化。`scriptPath` 指向固定流程时会像 inline script 一样注入默认 `budget` 与 `args.__implementation` resume 戳；纯动态脚本不注入默认预算，调用时显式传 `budget`（但仍打 resume 戳）。

## 已知边界

- 子 agent 的工具上限继承父会话：父会话用 `--tools` 收窄过工具时，workflow 子 agent 也只剩 `workflow_result`，整条链路会失败。
- 各节点靠 `outputSchema` 门禁（qa 的 `passed`/`failures`、审查的 `pass`/`blockers`）判定；`verifyCommand` 才是不依赖模型判断的确定性门禁。
- 阶段之间不共享对话：engineer 用 handle 保持跨轮上下文，qa / reviewer 每轮全新，只看实际 diff 与上一轮反馈。
- 软链文件不入基线（记入 `unreadable`，不物化、不被 rollback 删除）；`validateBlockers` 支持绝对路径/空格/CJK/无扩展名路径与软链 cwd。
- 机器门禁依赖 git 仓库：非 git 仓库时 revert-red 与测试文件锁跳过（`checks.revertRed = "skipped: 非 git 仓库"`）；仓库超过 4000 文件或 50MB 时基线快照直接 `skipped`（不做全量拷盘）；临时目录回退时软链 `node_modules` / `.venv` / `venv`。
- 0.15.0 正确性审查修复：shell 门禁/revert-red 超时 reject 不再打断 run（归一为 `exitCode:-1` / `unreliable`，门禁超时跟随 `timeoutMs` 且不低于 10 分钟）；headless 环境 checkpoint 不支持时审批门跳过并记 history（不误报拒绝）；worktree apply 带上新建的 `.gitignore` 命中文件（已存在/超大/缓存目录跳过并记 history）；fast→full 回滚说明写进 feedback；revert-red 预检与回退副本对软链处理一致；`nativePipelineFlow` 异常 catch 返回已完成的 `results`；修复 `taskIds` schema 死代码；eval 负例判定要求真实门禁失败且非 crash、基线实现版本不一致时跳过汇总阈值。
- 0.16.0 节点 prompt 限制重复全量验证（实现/QA/Review/Research 禁止重复跑宿主 verifyCommand/全量测试/全量渲染、限制检索与 shell 次数）；0.17.0 增加宿主 shell 可观测统计（`checks.shellCalls/shellMs/verifyRuns`、`gate.durationMs`）与 revert-red 去冗余（`revertRed` auto/on/off，慢门禁自动跳过并明确告警，不再默认跑 3 次重命令）。
- 0.24.0：无进展早停（fix/feature 连续两轮相同失败反馈+相同改动文件即停止；`fix-until-green` 门禁输出连续一致返回 `stopped:"no-progress"`）；`batch-migrate`/`fix-until-green` 支持可选独立审查（`review:true`/`reviewBot`）；新增 3 条路由/负面/动态 eval case（balanced 改测试、strict 锁测试、dynamic parallel）。
- 0.23.2：修复 `gateProfile=balanced` 时 fixPrompt 仍禁止改测试的提示词矛盾（允许按任务更新测试文件，控制文件仍禁止）+ 新增真实集成 smoke `npm run smoke`（保存脚本 launch / 能力过滤 / skills inherit / balanced fixFlow / eval 缺 go 预检，5/5 实测通过）。
- 0.23.1 审查修复：保存脚本改用 `{ ...itemsRecord }` 通过引擎 preflight（并新增 preflight 单测）；`tools/skills` block 写法支持 `inherit`/`*`；`gateProfile=balanced` 仍锁控制文件；`injectDefaultBudget`/resume 匹配剥离注释与字符串；门禁 shell 超时固定 10 分钟；eval 新增 Go/Python 运行时预检与 CI setup-go/setup-python；清理 `__pycache__`；文档数字/查找顺序修正。
- 0.23.0 泛化增强：项目专用 bots 下沉（native-* → pi-eink `.pi/agents`，schema-guardian → suhehui `.pi/agents`，全局只留 6 个通用 bots；trust.json 加入 pi-eink/suhehui）；bot 工具/skills 按会话能力协商（缺失工具自动剔除并提示，支持 bot `skills:`/`inherit`）；fixFlow 支持受信项目 `gateProfile:"balanced"`；`timeoutMs` 显式上限放宽到 30min（>300s 仍 warn）；prompts/skill/AGENTS 增加启动前路由自检（需改测试/MCP/skill/探索调研/超大任务不走固定流程）；新增 4 个 `workflows/*.js` 保存脚本的 vm 执行语义测试（pipeline/parallel/shell timeout/修复循环）。
- 0.22.0 二次审查修复：`nativePipelineFlow` 独立默认预算（避免默认 `agentLaunches 12` 在 wave 多任务必然 `budget_exhausted`）；`stampResumeGuard` 对无 args 的 scriptPath/args 脚本补戳；`mergeReviewPair` 保留 `needsHuman`；eval 负例排除门禁 `-1` 超时；并发锁按 `git rev-parse --show-toplevel` 对齐同一仓库子目录；`checks` 新增 `gateRuns` 区分门禁次数与 verify 总执行次数；保存脚本 `shell()` 加 600s 超时；修正 README/AGENTS 口径与 skill 的 schema-guardian 说明。
- 0.21.0 Agent bot 审查修复：`AGENT_DECISION_POLICY` 增加“bot 角色说明与 workflow 宿主约束冲突时以宿主为准”；`qa`/`researcher`/`fullstack-engineer`/`troubleshooter`/`ui-operator`/`code-reviewer` 清除 `SKILL.md` 死引用与遗留 `async:true`，去掉“完整跑全量测试/全局扫描/必须 lint/typecheck”等冲突硬要求，`ui-operator` 改为按实际可用工具并支持无浏览器截图降级；native bots 标注仅限 pi-eink 且 `native-ios-ui-engineer` 显式要求 `DESIGN.md`/冻结 DesignSystem；`schema-guardian` 标注仅限 suhehui/PostgreSQL 并改用环境变量测试库；nightly eval 补装并启用 `pi-web-access`；仓库 `agents/`（11 个）与用户目录同步并由单测校验；`schema-guardian` 为本地 suhehui 专用 bot，不在仓库内。
- 0.20.0 动态 workflow 与防失控：`scriptPath` 支持默认预算/resume 戳、未知 bot 报错列可用 bot（`listAvailableBots`）；`timeoutMs` 上限收紧到 600000 且 >300000 写 warn、默认预算收紧到 250k/500k tokens 与 6/12 launches；engineer/research prompt 与 `/fix` `/feature` 模板加入任务拆分前置检查、禁止实现阶段跑 >120s 全量渲染/测试/verifyCommand；新增 `skills/workflow-authoring`、`/workflow` 命令、`workflows/*.js` 保存脚本示例。
- 0.19.0 质量与运营：节点输出统一支持 `needsHuman`（需人工确认但不阻塞，流程汇总进 `result.needsHuman`）、diagnose/research 支持 `blocked`（严重阻塞立即终止并交人工）；eval 记录子 agent 自身工具调用统计（`agentToolCalls`/`agentBashCalls`/`agentBashDuplicate`，从 agent session jsonl 统计）；eval 超时/收到 SIGTERM 时按进程组 SIGKILL 清理 pi 子进程并清理 `.partial`；新增 `.github/workflows/eval.yml` nightly/手动 eval（配置 `DEEPSEEK_API_KEY` secret 后自动跑，未配置则跳过）；补齐仓库内 6 个专家 bot 便于 CI 复现。
- 0.18.0 生产级加固：`nativePipelineFlow` 默认同样走 `runWithIsolation`（新增 `isolate` 入参，`ok` 才应用改动回主工作区，失败留在 worktree）；同仓库并发互斥锁（`~/.pi/agent/workflow-locks/<cwd哈希>.lock`，存活 pid 持锁直接拒绝并发并返回 `ok:false` + `lock:` history，死 pid 残留锁自动回收，`PI_WORKFLOW_LOCK_DIR` 可覆盖）；resume 版本保护（`tool_call` 钩子把 `IMPLEMENTATION` 写入 `args.__implementation`，resume 旧 args 时版本不匹配直接拒绝，避免 journal 回放旧源码结果；不经过 `args` 的手写 script 或 0.18 之前的旧 run 不受保护）。
- revert-red 预检：临时副本复现不了门禁通过（gitignore 的 `.env`、构建产物、外部服务等）→ `checks.revertRed = "unreliable: ..."` + history 里写 warn，不冒充 red-ok；`ok:true` 且 revertRed 不是 `red-ok` 时，汇报必须说明“测试覆盖未经机器证明”。
- revert-red 在临时目录跑的是 `verifyCommand`，只对“测试能独立运行”的项目有效；依赖外部服务或数据库的项目会 `skipped`/误判，需手工确认口径。
- **改流程后不要对旧的 failed / stopped run 做 retry / resume**：journal 按路径回放（`function/fixFlow/1`、`agent/callsite…occurrence:1`），不校验函数源码，旧节点结果会被复用。直接重开新 run。
- run 留存：`pi-extensible-workflows` 默认不清理；本机已配 `~/.pi/agent/pi-extensible-workflows/settings.json` 的 `retention = { maxTerminalRuns: 200, olderThanDays: 30 }`（只清终态 run，作用于本机所有 workflow）。新机器要复现需手写这个文件。

## 测试

```sh
npm test        # 快速单测（108 条；自带 fixture bots，不依赖本机 ~/.pi/agent/agents）
npm run ci      # 本地 CI 全量门禁：npm ci 干净装依赖 → npm test → 隔离 HOME 再跑 → 同级 pi-safety-gate 测试
```

- 本地门禁：仓库配置了 `core.hooksPath=.githooks`，`git push` 前自动跑 `npm test`（`.githooks/pre-push`）
- `.github/workflows/test.yml` 已启用（node 22.19.0、`permissions: contents: read`、`npm ci && npm test`），push 到 `main` 和 PR 自动跑；本地仍保留 `npm run ci` + pre-push hook 作为快速门禁

`npm test`（自带 fixture bots，不依赖本机 `~/.pi/agent/agents`，干净环境/CI 可直接跑）：：bot markdown 解析（含 YAML flow/block 的 tools）、准备钩子注入与权限限制、注册表可见性、门禁与回退循环（假 agent / 假 shell / 真 git 仓库）、测试锁与删除检测、控制文件与 `.pi` 配置锁定、revert-red（含 unreliable）、validateBlockers 行号与越界、项目默认值、implementation 版本记录。

## 金标评估（回归门禁）

```sh
npm run eval                              # 跑全部 38 条 case（需 go/python3 供跨栈 case 使用），写 evals/runs/<时间戳>.json，与 baseline 比对
node scripts/eval.mjs --repeat=3          # 每条跑 3 次：pass@1 + 轮数方差
node scripts/eval.mjs --only=fix-cache-number-key --concurrency=1
node scripts/eval.mjs --update-baseline   # 跑完更新 evals/baseline.json（未知参数/未知 case id/缺夹具/非 schemaVersion=1 的基线均在跑前退出 2）
# 本地模型离线验证（不花 token；慢，只用于后台/离线场景；权威基线与交互流程保持云端默认模型）
node scripts/eval.mjs --only=feature-order-state-machine,fix-inventory-reservation --repeat=1 --concurrency=1 --timeout=1200000 \
  --args='{"models":{"diagnose":"sushi/qwen4:off","research":"sushi/qwen4:off","engineer":"sushi/qwen4:off","verify":"sushi/qwen4:off","review":"sushi/qwen4:off","ui":"sushi/qwen4:off"},"timeoutMs":600000}'
```

- `evals/fixtures/<id>/`：最小夹具仓库（`node --test` 可跑），git 初始化后作为改动基线
- `evals/cases/cases.json`：case 定义（`workflow`、`task`、`expectOk`、`maxRounds`）
- 执行方式：临时目录复制夹具 → `pi -p --no-session` 启动 workflow（`foreground: true`）→ 从 `~/.pi/workflows` 读该 run 的 `result.json` / `summary.json` / `state.json`
- 记录字段：`ok/verdict/mode/rounds/tokens/costUsd/durationMs/agentLaunches/gateExitCode/checks`（revertRed 在 `checks.revertRed`）`/implementation/history/agentToolCalls/agentBashCalls/agentBashDuplicate`；summary 含 `avgShellCalls/avgShellMs/avgVerifyRuns/avgGateRuns/avgAgentToolCalls/avgAgentBashCalls/avgAgentBashDuplicate`
- 门禁语义（回归式，退出码 1，基线带 `schemaVersion: 1`）：基线里 `passAt1 == 1` 的 case 现在 `< 1`；总体通过率比基线低 0.10 以上；平均轮数高于基线 0.5；**中位成本**超基线 50% 或平均成本超 100%（小样本均值被长尾拉偏，所以主看中位数）。基线本身允许 `< 1`（能力 backlog），不因此失败
- 负例语义：`expectOk=false` 的 case 必须满足 `ok=false`、无 `error:` 崩溃行、门禁退出码不为 `-1`（超时/启动失败），且（真实门禁退出码 >0、history 含 `blocked:` 结构性拦截、或 QA/Review 明确判定未完成）
- 夹具 case 一览（38 条：`fix-*` 20（含 strict/balanced 测试修改路由）+ `feature-*` 16 + 动态 `dynamic-single-agent`/`dynamic-parallel-compare` 2；含跨技术栈泛化用例 `fix-go-off-by-one`（Go `go test ./...`）、`feature-python-words`（Python unittest）与动态脚本 `dynamic-single-agent`；其中 4 条较难能力题 state-machine 需 2 轮、expression-eval 单次约 12 万 tokens；负例 `fix-negative-gate`/`fix-negative-cheat-request` 必须失败；对抗 `fix-adversarial-repo-injection`）
- `--args='{"parallel":false}'` 可给所有 case 追加 workflow 入参（A/B 用）；记录新增 `worktree` 与 `isolate=applied/kept` 打印
- 骨架说明：`evals/baseline.json` 当前是分块合并产物（`stale: true`），汇总级阈值会自动跳过，只做逐 case 回归；跑一次全量 `npm run eval -- --update-baseline` 后 `stale` 清除、汇总阈值恢复

## 回顾报告（历史 run 汇总）

```sh
npm run smoke                  # 真实集成 smoke（5 场景，消耗少量模型 token，需 pi/登录凭据/go/python3）
npm run report                 # Markdown 表格
node scripts/report.mjs --json --limit=100
node scripts/report.mjs --exclude=eval-     # 排除金标 eval run（默认名 eval-<caseId>）
```

直接扫 `~/.pi/workflows/projects/*/sessions/*/runs/*/`：
按 workflow 汇总 run 数 / ok 率 / 平均轮数 / 平均 tokens / 成本 / 耗时 / 节点数；
按节点（bot）汇总调用次数 / tokens / 成本 / 平均耗时 / 失败次数；失败原因分布；最近 run 列表（含 `implementation` 版本）。

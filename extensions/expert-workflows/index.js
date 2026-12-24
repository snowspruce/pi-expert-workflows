/**
 * Expert workflows — 固定 workflow（修复 / 新功能）+ agent bot 绑定。
 *
 * 两层能力，同一个扩展注册到 pi-extensible-workflows 注册表：
 * 1. functions: fixFlow / featureFlow — 固定节点序列 + 门禁 + 回退循环，
 *    节点通过 `agentBot: "<bot 名>"` 绑定 ~/.pi/agent/agents/<bot>.md。
 * 2. agentPreparationHooks.agentBot — 把 bot markdown 注入子 agent：
 *    - 正文追加到 systemPromptAppend（角色与工作方法）
 *    - frontmatter `tools:` 作为工具白名单（调用方未显式传 tools/excludeTools 时生效）
 *
 * bot 文件查找顺序：项目 .pi/agents/<name>.md → 全局 <agentDir>/agents/<name>.md。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { registerWorkflowExtension } from "pi-extensible-workflows";

/** 流程实现版本；每次改动流程逻辑、提示词或门禁口径都要递增。 */
export const WORKFLOW_VERSION = "0.3.0";

/** 版本 + 源码哈希：写进每条 run 的 result，事后能对上具体代码。 */
export const IMPLEMENTATION = `${WORKFLOW_VERSION}+${createHash("sha256")
  .update(readFileSync(fileURLToPath(import.meta.url)))
  .digest("hex")
  .slice(0, 12)}`;

const BOT_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

const defaultAgentDir = () =>
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

/**
 * 项目是否已被 Pi 信任：只信 ~/.pi/agent/trust.json 里登记为 true 的路径前缀。
 * 未信任仓库里的 .pi/expert-workflows.json / .pi/agents/*.md 一律不读：
 * verifyCommand 会在宿主上执行 shell，bot markdown 会进 review 的 system prompt。
 */
export function isProjectTrusted(cwd, agentDir = defaultAgentDir()) {
  if (!cwd) return false;
  let candidate = cwd;
  try {
    candidate = realpathSync(cwd);
  } catch {
    // 路径不存在时按原串比较
  }
  let trust;
  try {
    trust = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"));
  } catch {
    return false;
  }
  if (!trust || typeof trust !== "object") return false;
  return Object.entries(trust).some(([path, value]) => {
    if (value !== true || typeof path !== "string" || !path) return false;
    const prefix = path.endsWith("/") ? path : `${path}/`;
    return candidate === path || candidate.startsWith(prefix);
  });
}

/**
 * 项目级默认值：<cwd>/.pi/expert-workflows.json（仅已信任项目生效）
 * 支持 verifyCommand / maxRounds / ui；显式入参覆盖它。
 */
export function readProjectDefaults(cwd, options = {}) {
  if (!cwd) return {};
  const trusted = options.trusted ?? isProjectTrusted(cwd, options.agentDir);
  if (!trusted) return {};
  const file = join(cwd, ".pi", "expert-workflows.json");
  if (!existsSync(file)) return {};
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Invalid project workflow defaults at ${file}: ${error.message}`);
  }
  const defaults = {};
  if (typeof raw.verifyCommand === "string" && raw.verifyCommand.trim()) {
    defaults.verifyCommand = raw.verifyCommand.trim();
  }
  if (Number.isInteger(raw.maxRounds) && raw.maxRounds >= 1 && raw.maxRounds <= 5) {
    defaults.maxRounds = raw.maxRounds;
  }
  if (typeof raw.ui === "boolean") defaults.ui = raw.ui;
  return defaults;
}

export function parseBotMarkdown(text) {
  const match = BOT_FRONTMATTER.exec(text);
  const frontmatter = match ? match[1] : "";
  const body = (match ? text.slice(match[0].length) : text).trim();
  let tools = [];
  for (const line of frontmatter.split(/\r?\n/)) {
    const parsed = /^tools:\s*(.*)$/.exec(line.trim());
    if (parsed) {
      tools = parsed[1]
        .split(/[,\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
    }
  }
  return { body, tools };
}

/** 查找 bot 文件；项目级优先于全局（仅已信任项目才允许项目级覆盖）。 */
export function resolveBotFile(name, context) {
  const dirs = [];
  if (context.projectTrusted === true) {
    for (const root of [context.projectCwd, context.cwd]) {
      if (root) dirs.push(join(root, ".pi", "agents"));
    }
  }
  if (context.agentDir) dirs.push(join(context.agentDir, "agents"));
  for (const dir of [...new Set(dirs)]) {
    const file = join(dir, `${name}.md`);
    if (existsSync(file)) return file;
  }
  return undefined;
}

/** agent 准备钩子：agentBot 选项 → bot 正文 + 工具白名单。 */
export function prepareAgentBot(configuration, context) {
  const name = context.options.agentBot;
  if (name === undefined) return;
  if (typeof name !== "string" || !name.trim()) {
    throw new Error("agentBot must be a non-empty bot name");
  }
  const bot = name.trim();
  const file = resolveBotFile(bot, context);
  if (file === undefined) {
    throw new Error(
      `Unknown agentBot "${bot}": no ${bot}.md under .pi/agents or ${join(context.agentDir ?? "<agentDir>", "agents")}`,
    );
  }
  const { body, tools } = parseBotMarkdown(readFileSync(file, "utf8"));
  if (body) {
    configuration.systemPromptAppend = configuration.systemPromptAppend
      ? `${configuration.systemPromptAppend}\n\n${body}`
      : body;
  }
  // bot 声明的工具集是它的默认权限边界；调用方显式指定的工具/排除项优先。
  if (
    tools.length > 0 &&
    context.options.tools === undefined &&
    context.options.excludeTools === undefined
  ) {
    configuration.tools = ["!*", ...tools];
  }
}

function clip(value, limit = 4000) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…(${text.length - limit} chars truncated)`;
}

const objectSchema = (properties, required) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const strings = { type: "array", items: { type: "string" } };

const diagnoseSchema = objectSchema(
  {
    rootCause: { type: "string" },
    evidence: strings,
    fixPlan: { type: "string" },
    assumptions: strings,
  },
  ["rootCause", "evidence", "fixPlan"],
);

const verifySchema = objectSchema(
  {
    passed: { type: "boolean" },
    summary: { type: "string" },
    checks: strings,
    failures: strings,
  },
  ["passed", "summary", "failures"],
);

const reviewSchema = objectSchema(
  {
    pass: { type: "boolean" },
    blockers: strings,
    warnings: strings,
    summary: { type: "string" },
  },
  ["pass", "blockers", "warnings", "summary"],
);

const researchSchema = objectSchema(
  {
    summary: { type: "string" },
    relevantFiles: strings,
    conventions: strings,
    testCommands: strings,
    risks: strings,
    openQuestions: strings,
  },
  ["summary", "relevantFiles"],
);

const uiSchema = objectSchema(
  {
    pass: { type: "boolean" },
    issues: strings,
    summary: { type: "string" },
  },
  ["pass", "issues", "summary"],
);

const gateSchema = objectSchema(
  {
    command: { type: "string" },
    exitCode: { type: "integer" },
    output: { type: "string" },
  },
  ["command", "exitCode", "output"],
);

const contextBlock = (context) =>
  context ? `\n\n补充上下文：\n${context}` : "";

const failureBlock = (feedback) =>
  feedback
    ? `\n\n上一轮失败反馈（必须逐条处理）：\n${feedback}`
    : "";

/** 跑一次确定性门禁命令（可选）。 */
async function runGate(shell, command) {
  const result = await shell(command, { timeoutMs: 600000 });
  const output = clip([result.stdout, result.stderr].filter(Boolean).join("\n"), 3000);
  return { command, exitCode: result.exitCode, output };
}

/** 把本轮失败信息汇总成下一轮的反馈文本。 */
function buildFeedback(verify, gate, review) {
  const lines = [];
  if (verify && verify.passed === false) {
    lines.push(`QA 未通过：${verify.summary}`);
    for (const failure of verify.failures ?? []) lines.push(`- ${failure}`);
  }
  if (gate && gate.exitCode !== 0) {
    lines.push(`门禁命令 \`${gate.command}\` 退出码 ${gate.exitCode}：\n${gate.output}`);
  }
  if (review) {
    if (review.blockers?.length) {
      lines.push("审查 Blockers：");
      for (const blocker of review.blockers) lines.push(`- ${blocker}`);
    }
    if (review.warnings?.length) {
      lines.push("审查 Warnings（可一并处理）：");
      for (const warning of review.warnings) lines.push(`- ${warning}`);
    }
  }
  return lines.join("\n");
}

export const fixFlow = {
  description:
    "固定 bug 修复流程：troubleshooter 诊断 → fullstack-engineer 修复 → qa 验证（+ 可选 verifyCommand 门禁）→ code-reviewer 审查；qa 或审查不通过则回退重做，最多 maxRounds 轮。",
  input: objectSchema(
    {
      task: { type: "string", minLength: 1 },
      context: { type: "string" },
      maxRounds: { type: "integer", minimum: 1, maximum: 5 },
      verifyCommand: { type: "string" },
    },
    ["task"],
  ),
  output: objectSchema(
    {
      ok: { type: "boolean" },
      rounds: { type: "integer" },
      rootCause: { type: "string" },
      changeSummary: { type: "string" },
      verify: verifySchema,
      review: reviewSchema,
      gate: gateSchema,
      implementation: { type: "string" },
      history: strings,
    },
    ["ok", "rounds", "rootCause", "implementation", "history"],
  ),
  async run(input, { agent, prompt, shell, phase, log, run }) {
    const defaults = readProjectDefaults(run.cwd);
    const maxRounds = input.maxRounds ?? defaults.maxRounds ?? 2;
    const verifyCommand = input.verifyCommand ?? defaults.verifyCommand;
    const cwd = run.cwd;
    const extra = contextBlock(input.context);

    phase("diagnose");
    const diagnose = await agent(
      `你是修复流程的诊断节点，只做诊断，不改代码。

工作目录：${cwd}

缺陷描述：
${input.task}${extra}

要求：
1. 用 read/grep/find/bash 实际核实现象（能复现就给出最小复现命令与关键输出）。
2. 把根因定位到具体文件与行号，并说明为什么会错。
3. 给出最小修复方案（改哪些文件、怎么改），不要直接修改代码。
4. 不确定的地方写进 assumptions，不要猜成事实。`,
      { label: "Diagnose", agentBot: "troubleshooter", outputSchema: diagnoseSchema },
    );
    log(`诊断完成：${clip(diagnose.rootCause, 300)}`);

    const engineer = agent.create({
      name: "engineer",
      label: "Fix engineer",
      agentBot: "fullstack-engineer",
    });

    const history = [];
    let feedback = "";
    let lastVerify;
    let lastReview;
    let lastGate;
    let changeSummary = "";

    for (let round = 1; round <= maxRounds; round += 1) {
      phase(`fix ${round}`);
      const fixPrompt = prompt(
        `你是修复流程的实现节点，工作目录：${cwd}。

缺陷描述：
{task}{extra}

诊断报告（JSON）：
{diagnose}{failure}

要求：
1. 用最小改动修掉诊断出的根因，不做无关重构，不顺手改格式或相邻代码。
2. 只改必要文件。
3. 回复里说明：改动了哪些文件、每处改动的理由、还剩什么风险。`,
        {
          task: input.task,
          extra,
          diagnose: JSON.stringify(diagnose),
          failure: failureBlock(feedback),
        },
      );
      changeSummary = String(await engineer.send(fixPrompt));

      phase(`verify ${round}`);
      lastVerify = await agent(
        prompt(
          `你是验证节点，只读验证，不要修改代码。工作目录：{cwd}

缺陷描述：
{task}

本轮改动说明：
{change}

诊断的根因：
{rootCause}{gateHint}

要求：
1. 运行与本次改动最相关的测试 / 类型检查 / lint，贴出实际命令与关键输出。
2. 只有相关检查全部通过、且改动确实针对根因时，才 passed=true。
3. failures 每条写清「命令 + 失败要点」，最多 5 条。`,
          {
            cwd,
            task: input.task,
            change: clip(changeSummary, 3000),
            rootCause: diagnose.rootCause,
            gateHint: verifyCommand ? `\n\n项目校验命令：${verifyCommand}（宿主会另行独立执行）` : "",
          },
        ),
        { label: `Verify ${round}`, agentBot: "qa", outputSchema: verifySchema },
      );

      if (verifyCommand) {
        lastGate = await runGate(shell, verifyCommand);
      }

      const verified = lastVerify.passed && (lastGate === undefined || lastGate.exitCode === 0);
      if (!verified) {
        feedback = buildFeedback(lastVerify, lastGate, undefined);
        history.push(`round ${round}: verify failed — ${clip(feedback, 500)}`);
        log(`第 ${round} 轮验证未通过`);
        continue;
      }

      phase(`review ${round}`);
      lastReview = await agent(
        prompt(
          `你是审查节点，工作目录：{cwd}

缺陷描述：
{task}

诊断的根因：
{rootCause}

本轮改动说明：
{change}

验证结论：
{verify}

要求：
1. 用 git diff / 直接读文件核对实际改动，不要只信实现摘要（不是 git 仓库就读文件）。
2. 检查正确性、边界条件、异常路径，以及验证是否真正覆盖这次缺陷。
3. pass=true 仅当没有 blocker；blockers 必须写「文件:行号 + 原因」。`,
          {
            cwd,
            task: input.task,
            rootCause: diagnose.rootCause,
            change: clip(changeSummary, 3000),
            verify: JSON.stringify(lastVerify),
          },
        ),
        { label: `Review ${round}`, agentBot: "code-reviewer", outputSchema: reviewSchema },
      );

      const clean = lastReview.pass && (lastReview.blockers ?? []).length === 0;
      if (clean) {
        history.push(`round ${round}: passed`);
        return {
          ok: true,
          rounds: round,
          rootCause: diagnose.rootCause,
          ...(changeSummary ? { changeSummary } : {}),
          verify: lastVerify,
          review: lastReview,
          ...(lastGate ? { gate: lastGate } : {}),
          implementation: IMPLEMENTATION,
          history,
        };
      }
      feedback = buildFeedback(undefined, undefined, lastReview);
      history.push(`round ${round}: review blockers — ${clip(feedback, 500)}`);
      log(`第 ${round} 轮审查未通过`);
    }

    return {
      ok: false,
      rounds: maxRounds,
      rootCause: diagnose.rootCause,
      ...(changeSummary ? { changeSummary } : {}),
      ...(lastVerify ? { verify: lastVerify } : {}),
      ...(lastReview ? { review: lastReview } : {}),
      ...(lastGate ? { gate: lastGate } : {}),
      implementation: IMPLEMENTATION,
      history,
    };
  },
};

export const featureFlow = {
  description:
    "固定新功能流程：researcher 调研 → fullstack-engineer 实现 → qa 验证（+ 可选 verifyCommand 门禁）→ code-reviewer 审查（→ 可选 ui-operator 验证）；不通过则回退重做，最多 maxRounds 轮。",
  input: objectSchema(
    {
      task: { type: "string", minLength: 1 },
      context: { type: "string" },
      maxRounds: { type: "integer", minimum: 1, maximum: 5 },
      verifyCommand: { type: "string" },
      ui: { type: "boolean" },
    },
    ["task"],
  ),
  output: objectSchema(
    {
      ok: { type: "boolean" },
      rounds: { type: "integer" },
      summary: { type: "string" },
      changeSummary: { type: "string" },
      research: researchSchema,
      verify: verifySchema,
      review: reviewSchema,
      ui: uiSchema,
      gate: gateSchema,
      implementation: { type: "string" },
      history: strings,
    },
    ["ok", "rounds", "implementation", "history"],
  ),
  async run(input, { agent, prompt, shell, phase, log, run }) {
    const defaults = readProjectDefaults(run.cwd);
    const maxRounds = input.maxRounds ?? defaults.maxRounds ?? 2;
    const verifyCommand = input.verifyCommand ?? defaults.verifyCommand;
    const ui = input.ui ?? defaults.ui ?? false;
    const cwd = run.cwd;
    const extra = contextBlock(input.context);

    phase("research");
    const research = await agent(
      `你是新功能流程的调研节点，只做调研，不改代码。

工作目录：${cwd}

需求：
${input.task}${extra}

要求：
1. 定位需求会碰到的模块与文件（路径 + 行号），说明现有实现模式与契约（函数签名 / 接口 / 数据结构）。
2. 找出项目现有的约定与边界（代码风格、错误处理、状态管理方式）。
3. 找出可运行的测试入口与命令。
4. 列出风险与需要确认的开放问题，不确定的写进 openQuestions。`,
      { label: "Research", agentBot: "researcher", outputSchema: researchSchema },
    );
    log(`调研完成：${clip(research.summary, 300)}`);

    const engineer = agent.create({
      name: "engineer",
      label: "Feature engineer",
      agentBot: "fullstack-engineer",
    });

    const history = [];
    let feedback = "";
    let lastVerify;
    let lastReview;
    let lastUi;
    let lastGate;
    let changeSummary = "";
    let summary = "";

    for (let round = 1; round <= maxRounds; round += 1) {
      phase(`implement ${round}`);
      changeSummary = String(
        await engineer.send(
          prompt(
            `你是新功能流程的实现节点，工作目录：{cwd}。

需求：
{task}{extra}

调研报告（JSON）：
{research}{failure}

要求：
1. 在现有代码结构与约定内实现需求，复用已有模式，不做无关重构。
2. 只改必要文件；改动需要新增或更新测试时一并补上。
3. 回复里说明：改动了哪些文件、每处改动的理由、还剩什么风险。`,
            {
              cwd,
              task: input.task,
              extra,
              research: JSON.stringify(research),
              failure: failureBlock(feedback),
            },
          ),
        ),
      );

      phase(`verify ${round}`);
      lastVerify = await agent(
        prompt(
          `你是验证节点，只读验证，不要修改代码。工作目录：{cwd}

需求：
{task}

本轮改动说明：
{change}

调研给出的测试命令：
{tests}{gateHint}

要求：
1. 运行与本次改动最相关的测试 / 类型检查 / lint，贴出实际命令与关键输出。
2. 只有相关检查全部通过、且新功能确实实现时，才 passed=true。
3. failures 每条写清「命令 + 失败要点」，最多 5 条。`,
          {
            cwd,
            task: input.task,
            change: clip(changeSummary, 3000),
            tests: (research.testCommands ?? []).join("; ") || "(未提供)",
            gateHint: verifyCommand ? `\n\n项目校验命令：${verifyCommand}（宿主会另行独立执行）` : "",
          },
        ),
        { label: `Verify ${round}`, agentBot: "qa", outputSchema: verifySchema },
      );

      if (verifyCommand) {
        lastGate = await runGate(shell, verifyCommand);
      }

      const verified = lastVerify.passed && (lastGate === undefined || lastGate.exitCode === 0);
      if (!verified) {
        feedback = buildFeedback(lastVerify, lastGate, undefined);
        history.push(`round ${round}: verify failed — ${clip(feedback, 500)}`);
        log(`第 ${round} 轮验证未通过`);
        continue;
      }

      phase(`review ${round}`);
      lastReview = await agent(
        prompt(
          `你是审查节点，工作目录：{cwd}

需求：
{task}

本轮改动说明：
{change}

验证结论：
{verify}

要求：
1. 用 git diff / 直接读文件核对实际改动，不要只信实现摘要（不是 git 仓库就读文件）。
2. 检查正确性、边界条件、异常路径、是否满足需求全貌、测试是否覆盖。
3. pass=true 仅当没有 blocker；blockers 必须写「文件:行号 + 原因」。`,
          {
            cwd,
            task: input.task,
            change: clip(changeSummary, 3000),
            verify: JSON.stringify(lastVerify),
          },
        ),
        { label: `Review ${round}`, agentBot: "code-reviewer", outputSchema: reviewSchema },
      );

      const reviewClean = lastReview.pass && (lastReview.blockers ?? []).length === 0;
      if (!reviewClean) {
        feedback = buildFeedback(undefined, undefined, lastReview);
        history.push(`round ${round}: review blockers — ${clip(feedback, 500)}`);
        log(`第 ${round} 轮审查未通过`);
        continue;
      }

      if (ui) {
        phase(`ui ${round}`);
        lastUi = await agent(
          prompt(
            `你是 UI 验证节点，工作目录：{cwd}

需求：
{task}

本轮改动说明：
{change}

要求：
1. 如果项目能启动界面，验证页面渲染与交互；否则静态核对前端改动是否破坏布局 / 交互契约。
2. 只有界面行为符合需求时 pass=true；issues 写明具体现象与所在组件。`,
            { cwd, task: input.task, change: clip(changeSummary, 3000) },
          ),
          { label: `UI ${round}`, agentBot: "ui-operator", outputSchema: uiSchema },
        );
        if (!lastUi.pass) {
          feedback = `UI 验证未通过：${lastUi.summary}\n${(lastUi.issues ?? []).map((issue) => `- ${issue}`).join("\n")}`;
          history.push(`round ${round}: ui failed — ${clip(feedback, 500)}`);
          log(`第 ${round} 轮 UI 验证未通过`);
          continue;
        }
      }

      history.push(`round ${round}: passed`);
      return {
        ok: true,
        rounds: round,
        summary: lastReview.summary,
        ...(changeSummary ? { changeSummary } : {}),
        research,
        verify: lastVerify,
        review: lastReview,
        ...(lastUi ? { ui: lastUi } : {}),
        ...(lastGate ? { gate: lastGate } : {}),
        implementation: IMPLEMENTATION,
        history,
      };
    }

    return {
      ok: false,
      rounds: maxRounds,
      ...(summary ? { summary } : {}),
      ...(changeSummary ? { changeSummary } : {}),
      research,
      ...(lastVerify ? { verify: lastVerify } : {}),
      ...(lastReview ? { review: lastReview } : {}),
      ...(lastUi ? { ui: lastUi } : {}),
      ...(lastGate ? { gate: lastGate } : {}),
      implementation: IMPLEMENTATION,
      history,
    };
  },
};

export const expertWorkflowsExtension = {
  source: import.meta.url,
  version: WORKFLOW_VERSION,
  headline: "Expert fix/feature workflows with agent-bot binding",
  functions: { fixFlow, featureFlow },
  agentPreparationHooks: {
    agentBot: {
      priority: 10,
      optionsSchema: {
        type: "object",
        properties: { agentBot: { type: "string", minLength: 1 } },
        additionalProperties: true,
      },
      prepare: prepareAgentBot,
    },
  },
};

export default function extension() {
  registerWorkflowExtension(expertWorkflowsExtension);
}

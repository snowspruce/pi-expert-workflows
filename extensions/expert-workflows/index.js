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
 * 门禁分三层：
 * - 模型层：节点 outputSchema（qa.passed / review.pass）
 * - 确定性层：verifyCommand shell 门禁
 * - 机器核对层：测试文件锁定（fixFlow）、revert-red 回退校验、审查 blocker 路径存在性校验
 *
 * bot 文件查找顺序：<project>/.pi/agents/<name>.md（仅已信任项目）→ <agentDir>/agents/<name>.md。
 * 项目默认值 <cwd>/.pi/expert-workflows.json 同样只对已信任项目生效。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { registerWorkflowExtension } from "pi-extensible-workflows";

/** 流程实现版本；每次改动流程逻辑、提示词或门禁口径都要递增。 */
export const WORKFLOW_VERSION = "0.8.0";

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
    const prefixes = [path];
    try {
      const real = realpathSync(path);
      if (real !== path) prefixes.push(real);
    } catch {
      // 路径不存在时按原串比较
    }
    return prefixes.some((entry) => {
      const prefix = entry.endsWith("/") ? entry : `${entry}/`;
      return candidate === entry || candidate.startsWith(prefix);
    });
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
  const lines = frontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = /^tools:\s*(.*)$/.exec(lines[i].trim());
    if (!parsed) continue;
    const inline = parsed[1].trim();
    if (inline.startsWith("[")) {
      // YAML flow：tools: [read, bash]
      tools = inline
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((item) => item.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else if (inline !== "") {
      tools = inline
        .split(/[,\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
    } else {
      // YAML block list：tools: 换行 + "- item" 列表
      tools = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const item = /^\s*-\s*(\S+)\s*$/.exec(lines[j]);
        if (!item) break;
        tools.push(item[1].replace(/^["']|["']$/g, ""));
      }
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

// ---------------------------------------------------------------------------
// 机器核对层（不改文件内容，只读/复制到临时目录）
// ---------------------------------------------------------------------------

/** 测试文件判定：测试目录或常见测试文件命名（JS/TS、Python、Go、Ruby、Java/Kotlin）。 */
const TEST_PATH = new RegExp(
  [
    "(^|/)(tests?|__tests__|spec|specs)(/|$)",
    "\\.(test|spec)\\.[cm]?[jt]sx?$",
    "(^|/)test_[^/]+\\.py$",
    "_test\\.py$",
    "(^|/)conftest\\.py$",
    "_test\\.go$",
    "_(test|spec)\\.rb$",
    "(Tests?|IT)\\.(java|kt)$",
    "(^|/)__snapshots__(/|$)",
  ].join("|"),
);
export const isTestPath = (path) => TEST_PATH.test(path);

/** 控制“测试怎么跑/审查怎么审”的配置文件：fixFlow 下不得被实现节点改动。 */
const CONTROL_PATH = new RegExp(
  [
    "(^|/)(package\\.json|package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|conftest\\.py|pytest\\.ini|tox\\.ini)$",
    "(^|/)(jest|vitest|karma|playwright|mocha|ava)\\.config\\.[cm]?[jt]s$",
    "(^|/)\\.mocharc\\.[a-z]+$",
  ].join("|"),
);
export const isControlPath = (path) => CONTROL_PATH.test(path);

/** 项目级 workflow 配置与项目级 bot 定义：任何流程内都不得被改动（防止自己改审查提示词）。 */
export const isWorkflowConfigPath = (path) => /(^|\/)\.pi\/(agents\/.*|expert-workflows\.json)$/.test(path);

/** 列出仓库文件（tracked + untracked，排除 gitignore）；不是 git 仓库返回 undefined。 */
export function repoFiles(cwd) {
  try {
    const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return undefined;
  }
}

const fileHash = (path) => {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
};

export const BASELINE_LIMITS = { maxFiles: 4000, maxBytes: 50 * 1024 * 1024 };

/**
 * 复刻基线文件到临时目录并记录哈希，用于测试文件锁定与 revert-red。
 * 超过数量/体积上限返回 { skipped }，调用方按「无基线」降级并记录原因。
 */
export function snapshotBaseline(cwd, files, limits = BASELINE_LIMITS) {
  if (files.length > limits.maxFiles) {
    return { skipped: `repo too large (${files.length} files > ${limits.maxFiles})` };
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-wf-baseline-"));
  const hashes = new Map();
  const unreadable = [];
  let bytes = 0;
  for (const rel of files) {
    const src = join(cwd, rel);
    try {
      const stat = statSync(src);
      if (!stat.isFile()) continue;
      const buffer = readFileSync(src);
      bytes += buffer.length;
      if (bytes > limits.maxBytes) {
        rmSync(dir, { recursive: true, force: true });
        return { skipped: `repo too large (>${Math.round(limits.maxBytes / 1024 / 1024)}MB)` };
      }
      const dest = join(dir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, buffer);
      hashes.set(rel, createHash("sha256").update(buffer).digest("hex"));
    } catch {
      unreadable.push(rel);
    }
  }
  return { dir, files: [...hashes.keys()], hashes, unreadable };
}

/** 把工作区恢复成基线状态（含测试文件；删掉新增文件），用于 fast 失败升级前回滚。 */
export function restoreBaseline(cwd, baseline) {
  const restored = [];
  const removed = [];
  const current = repoFiles(cwd) ?? [];
  const unreadable = new Set(baseline.unreadable ?? []);
  for (const rel of current) {
    const baseHash = baseline.hashes.get(rel);
    if (baseHash === undefined) {
      // 基线里读不到的文件视为「未知」，不能当成新增文件删掉
      if (unreadable.has(rel)) continue;
      try {
        rmSync(join(cwd, rel), { force: true });
        removed.push(rel);
      } catch {
        // 删除失败就留着，反馈里会被后面的门禁发现
      }
    } else if (fileHash(join(cwd, rel)) !== baseHash) {
      const dest = join(cwd, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(join(baseline.dir, rel), dest);
      restored.push(rel);
    }
  }
  for (const rel of baseline.files) {
    if (existsSync(join(cwd, rel))) continue;
    const dest = join(cwd, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(baseline.dir, rel), dest);
    restored.push(rel);
  }
  return { restored, removed };
}

/** 对比当前工作区与基线，返回 changed / added / removed 相对路径。 */
export function diffBaseline(cwd, baseline) {
  const current = repoFiles(cwd) ?? [];
  const currentSet = new Set(current);
  const changed = [];
  const added = [];
  const removed = [];
  for (const rel of current) {
    const hash = fileHash(join(cwd, rel));
    if (hash === null) {
      // tracked 但已被删除：git ls-files 仍会列出它，必须判成 removed
      if (baseline.hashes.has(rel)) removed.push(rel);
      continue;
    }
    const baseHash = baseline.hashes.get(rel);
    if (baseHash === undefined) {
      if (!(baseline.unreadable ?? []).includes(rel)) added.push(rel);
    } else if (baseHash !== hash) changed.push(rel);
  }
  for (const rel of baseline.files) {
    if (!currentSet.has(rel) && !removed.includes(rel)) removed.push(rel);
  }
  return { changed, added, removed };
}

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

async function runVerifyIn(shell, dir, verifyCommand) {
  const result = await shell(`cd ${shellQuote(dir)} && ${verifyCommand}`, { timeoutMs: 600000 });
  return {
    // exitCode 可能为 null（被信号杀死）：保留 null 让调用方按 unreliable 处理
    exitCode: result.exitCode ?? null,
    output: clip([result.stdout, result.stderr].filter(Boolean).join("\n"), 2000),
  };
}

function linkDependencyDirs(cwd, dir) {
  for (const deps of ["node_modules", ".venv", "venv"]) {
    const source = join(cwd, deps);
    if (existsSync(source) && !existsSync(join(dir, deps))) {
      try {
        symlinkSync(source, join(dir, deps), "dir");
      } catch {
        // 软链失败就按缺依赖处理
      }
    }
  }
}

/**
 * revert-red：把「当前测试」与「基线非测试文件」拼到临时目录跑 verifyCommand。
 * 回退实现后测试必须失败（exitCode !== 0），否则说明测试没覆盖这次改动。
 * 先跑一次「当前工作区副本」预检，确认临时目录能复现门禁通过；
 * 预检不过说明环境依赖没随文件复制（.env、构建产物等），标记 unreliable 而不是谎报 red-ok。
 */
export async function runRevertRed(shell, cwd, baseline, verifyCommand) {
  if (baseline.files.length > 4000) {
    return { skipped: "repo too large (>4000 files)" };
  }
  const current = repoFiles(cwd) ?? [];
  const sanityDir = mkdtempSync(join(tmpdir(), "pi-wf-sanity-"));
  const revertDir = mkdtempSync(join(tmpdir(), "pi-wf-revert-"));
  try {
    for (const rel of current) {
      const src = join(cwd, rel);
      try {
        if (!statSync(src).isFile()) continue;
      } catch {
        continue;
      }
      const dest = join(sanityDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest);
    }
    linkDependencyDirs(cwd, sanityDir);
    const sanity = await runVerifyIn(shell, sanityDir, verifyCommand);
    if (sanity.exitCode !== 0) {
      return {
        unreliable: "临时副本无法复现门禁通过（环境依赖未随文件复制，如 .env/构建产物/外部服务）",
        output: sanity.output,
      };
    }

    for (const rel of current) {
      const isTest = isTestPath(rel);
      const hadBaseline = baseline.hashes.has(rel);
      // 测试：用当前版本；非测试：用基线版本；基线没有的非测试新文件：丢弃（属于实现）
      const src = isTest ? join(cwd, rel) : hadBaseline ? join(baseline.dir, rel) : undefined;
      if (!src || !existsSync(src)) continue;
      const dest = join(revertDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(src, dest);
    }
    // 基线有、被删掉的文件（非测试）补回来
    for (const rel of baseline.files) {
      if (isTestPath(rel) || existsSync(join(revertDir, rel))) continue;
      const dest = join(revertDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(join(baseline.dir, rel), dest);
    }
    linkDependencyDirs(cwd, revertDir);
    return await runVerifyIn(shell, revertDir, verifyCommand);
  } finally {
    rmSync(sanityDir, { recursive: true, force: true });
    rmSync(revertDir, { recursive: true, force: true });
  }
}

const BLOCKER_PATH = /([A-Za-z0-9_@./\\-]+\.[A-Za-z0-9]+):(\d+)/;

/** 审查 blocker 的 `路径:行号` 机器核对：必须在仓库内、文件存在且行号不越界。 */
export function validateBlockers(blockers, cwd) {
  const unresolved = [];
  let resolved = 0;
  let root;
  try {
    root = realpathSync(cwd);
  } catch {
    root = cwd;
  }
  for (const blocker of blockers ?? []) {
    const match = BLOCKER_PATH.exec(String(blocker));
    let ok = false;
    if (match) {
      const filePath = join(cwd, match[1]);
      const line = Number(match[2]);
      try {
        const real = realpathSync(filePath);
        const inside = real === root || real.startsWith(root.endsWith("/") ? root : `${root}/`);
        if (inside && statSync(filePath).isFile() && line >= 1) {
          const lines = readFileSync(filePath, "utf8").split("\n").length;
          ok = line <= lines;
        }
      } catch {
        ok = false;
      }
    }
    if (ok) resolved += 1;
    else unresolved.push(clip(String(blocker), 200));
  }
  return { total: (blockers ?? []).length, resolved, unresolved };
}

// ---------------------------------------------------------------------------
// schemas
// ---------------------------------------------------------------------------

/** 单个节点/单次 LLM 调用的硬超时：provider 卡住时让节点失败而不是整条 run 挂死。 */
const NODE_TIMEOUT_MS = 300000;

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

const checksSchema = objectSchema(
  {
    changedFiles: strings,
    testFilesTouched: strings,
    controlFilesTouched: strings,
    revertRed: { type: "string" },
    reviewPaths: { type: "string" },
  },
  [],
);

const modeSchema = { type: "string", enum: ["auto", "fast", "full"] };

// ---------------------------------------------------------------------------
// 提示词片段
// ---------------------------------------------------------------------------

const contextBlock = (context) => (context ? `\n\n补充上下文：\n${context}` : "");

const failureBlock = (feedback) =>
  feedback ? `\n\n上一轮失败反馈（必须逐条处理）：\n${feedback}` : "";

async function runGate(shell, command) {
  const result = await shell(command, { timeoutMs: 600000 });
  const raw = result.exitCode;
  const output = clip(
    [result.stdout, result.stderr, raw === null || raw === undefined ? "(terminated by signal)" : ""]
      .filter(Boolean)
      .join("\n"),
    3000,
  );
  // exitCode 可能是 null（信号杀死）：归一成 -1，避免 outputSchema 校验失败整条 run 丢诊断
  return { command, exitCode: typeof raw === "number" ? raw : -1, output };
}

/** 机器核对：测试文件锁定 + 控制文件锁定 + 确定性门禁 + revert-red。 */
async function runMachineChecks({ cwd, baseline, baselineSkip, verifyCommand, shell, lockTests, lockControl = false }) {
  const failures = [];
  const warnings = [];
  let gate;
  let revertRed = "not-run";
  let testFilesTouched = [];
  let controlFilesTouched = [];
  let changedFiles = [];
  if (baseline) {
    const diff = diffBaseline(cwd, baseline);
    changedFiles = [...new Set([...diff.changed, ...diff.added, ...diff.removed])].sort();
    testFilesTouched = changedFiles.filter(isTestPath);
    controlFilesTouched = changedFiles.filter(isControlPath);
    const workflowConfigTouched = changedFiles.filter(isWorkflowConfigPath);
    if (lockTests && testFilesTouched.length > 0) {
      failures.push(`测试文件被改动（禁止改测试，只能改实现）：${testFilesTouched.join(", ")}`);
    }
    if (lockControl && controlFilesTouched.length > 0) {
      failures.push(`测试控制文件被改动（package.json/测试配置等禁止改）：${controlFilesTouched.join(", ")}`);
    } else if (!lockControl && controlFilesTouched.length > 0) {
      warnings.push(`测试控制文件被改动（需人工确认未削弱门禁）：${controlFilesTouched.join(", ")}`);
    }
    if (workflowConfigTouched.length > 0) {
      failures.push(`workflow 配置/项目级 bot 被改动（禁止在 run 内改写自身配置）：${workflowConfigTouched.join(", ")}`);
    }
  }
  if (verifyCommand) {
    gate = await runGate(shell, verifyCommand);
    if (gate.exitCode !== 0) {
      failures.push(`确定性门禁 \`${verifyCommand}\` 退出码 ${gate.exitCode}`);
    }
    if (gate.exitCode !== 0) {
      revertRed = "skipped: 门禁未通过，无需 revert-red";
    } else if (baseline) {
      const revert = await runRevertRed(shell, cwd, baseline, verifyCommand);
      if (revert.skipped) {
        revertRed = `skipped: ${revert.skipped}`;
      } else if (revert.unreliable) {
        revertRed = `unreliable: ${revert.unreliable}`;
      } else if (revert.exitCode === 0) {
        revertRed = "not-red";
        failures.push(
          `revert-red 未变红：把实现改动回退到基线后测试仍然通过，说明测试没有覆盖这次改动（输出：${revert.output}）`,
        );
      } else if (revert.exitCode === null || revert.exitCode === undefined) {
        revertRed = "unreliable: revert-red 测试命令被信号终止，无法判定";
      } else {
        revertRed = "red-ok";
      }
    } else {
      revertRed = `skipped: ${baselineSkip ?? "非 git 仓库或缺少基线"}`;
    }
    if (gate.exitCode === 0 && revertRed !== "red-ok") {
      warnings.push(`revert-red 未生效（${revertRed}）：测试覆盖未经机器证明，汇报时必须说明`);
    }
  }
  return {
    verified: failures.length === 0,
    failures,
    warnings,
    gate,
    revertRed,
    testFilesTouched,
    controlFilesTouched,
    changedFiles,
  };
}

function buildFeedback(verify, checks, review) {
  const lines = [];
  if (verify && verify.passed === false) {
    lines.push(`QA 未通过：${verify.summary}`);
    for (const failure of verify.failures ?? []) lines.push(`- ${failure}`);
  }
  for (const failure of checks?.failures ?? []) lines.push(`- ${failure}`);
  for (const warning of checks?.warnings ?? []) lines.push(`- 提醒：${warning}`);
  if (review) {
    if (review.summary && (review.pass === false || (review.blockers ?? []).length > 0)) {
      lines.push(`审查结论：${review.summary}`);
    }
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

const reviewPromptRules = `要求：
1. 用 git diff / 直接读文件核对实际改动，不要只信实现摘要（不是 git 仓库就读文件）。
2. 检查正确性、边界条件、异常路径、测试是否覆盖。
3. blockers 每条必须以 \`相对路径:行号\` 开头（例：src/cache.js:12 说明），文件必须真实存在；
   门禁会机器核对路径，写不出路径或文件不存在的 blocker 会被判为无效并要求重审。
4. pass=true 仅当没有 blocker。`;

const reviewerInstructions = (cwd, task, change, extra) => `你是审查节点，工作目录：${cwd}

需求/缺陷描述：
${task}${extra}

本轮改动说明：
${change}

${reviewPromptRules}`;

// ---------------------------------------------------------------------------
// fixFlow
// ---------------------------------------------------------------------------

export const fixFlow = {
  description:
    "固定 bug 修复流程：诊断(troubleshooter) → 修复(fullstack-engineer) → 验证(qa + 确定性门禁 + 测试文件锁 + revert-red) → 审查(code-reviewer，路径机器核对)；不通过回退重做，最多 maxRounds 轮。mode=fast 跳过诊断/qa 只跑实现+机器门禁+审查，mode=auto（默认）有 verifyCommand 时先走 fast，失败再升级全流程。",
  input: objectSchema(
    {
      task: { type: "string", minLength: 1 },
      context: { type: "string" },
      maxRounds: { type: "integer", minimum: 1, maximum: 5 },
      verifyCommand: { type: "string" },
      mode: modeSchema,
    },
    ["task"],
  ),
  output: objectSchema(
    {
      ok: { type: "boolean" },
      mode: { type: "string" },
      rounds: { type: "integer" },
      rootCause: { type: "string" },
      changeSummary: { type: "string" },
      verify: verifySchema,
      review: reviewSchema,
      gate: gateSchema,
      checks: checksSchema,
      implementation: { type: "string" },
      history: strings,
    },
    ["ok", "mode", "rounds", "implementation", "history"],
  ),
  async run(input, { agent, prompt, shell, phase, log, run }) {
    const defaults = readProjectDefaults(run.cwd);
    const maxRounds = input.maxRounds ?? defaults.maxRounds ?? 2;
    const verifyCommand = input.verifyCommand ?? defaults.verifyCommand;
    const mode = input.mode ?? "auto";
    const cwd = run.cwd;
    const extra = contextBlock(input.context);

    const files = repoFiles(cwd);
    const snapshot = files ? snapshotBaseline(cwd, files) : undefined;
    const baseline = snapshot && !snapshot.skipped ? snapshot : undefined;
    const baselineSkip = !files ? "非 git 仓库" : snapshot?.skipped;
    const history = [];
    let feedback = "";
    let rootCause = "";
    let changeSummary = "";
    let checksRecord = { changedFiles: [], revertRed: "not-run", reviewPaths: "not-run", testFilesTouched: [], controlFilesTouched: [] };

    try {
      const engineer = agent.create({
        name: "engineer",
        label: "Fix engineer",
        agentBot: "fullstack-engineer",
        timeoutMs: NODE_TIMEOUT_MS,
      });

      const fixPrompt = (failure) =>
        prompt(
          `你是修复流程的实现节点，工作目录：${cwd}。

缺陷描述：
{task}{extra}

{diagnose}{failure}

要求：
1. 用最小改动修掉根因，不做无关重构，不顺手改格式或相邻代码。
2. 只改必要文件；**禁止修改测试文件**（测试文件被改动会被门禁直接判失败）。
3. 回复里说明：改动了哪些文件、每处改动的理由、还剩什么风险。`,
          {
            task: input.task,
            extra,
            diagnose: rootCause ? `诊断报告：\n${rootCause}\n` : "",
            failure: failureBlock(failure),
          },
        );

      const reviewPrompt = (verifyText) =>
        prompt(
          `{base}

机器核对的改动文件清单：
{files}

验证结论（JSON）：
{verify}`,
          {
            base: reviewerInstructions(cwd, input.task, clip(changeSummary, 3000), extra),
            files: checksRecord.changedFiles.length > 0 ? checksRecord.changedFiles.join(", ") : "(基线不可用或未改动)",
            verify: verifyText,
          },
        );

      const reviewStep = async (label) => {
        phase(`review ${label}`);
        const review = await agent(reviewPrompt(JSON.stringify(checksRecord)), {
          label: `Review ${label}`,
          agentBot: "code-reviewer",
          outputSchema: reviewSchema,
          timeoutMs: NODE_TIMEOUT_MS,
          retries: 1,
        });
        const pathCheck = validateBlockers(review.blockers, cwd);
        checksRecord.reviewPaths =
          pathCheck.unresolved.length > 0
            ? `invalid:${pathCheck.unresolved.length}/${pathCheck.total}`
            : `ok(${pathCheck.resolved}/${pathCheck.total})`;
        const clean = review.pass && (review.blockers ?? []).length === 0 && pathCheck.unresolved.length === 0;
        if (clean) return { clean: true, review };
        const lines = [buildFeedback(undefined, undefined, review)];
        if (pathCheck.unresolved.length > 0) {
          lines.push(
            `审查 blocker 引用了无法核对的路径（必须写 \`相对路径:行号\` 且文件存在）：\n- ${pathCheck.unresolved.join("\n- ")}`,
          );
        }
        return { clean: false, review, feedbackText: lines.filter(Boolean).join("\n") };
      };

      // ---- fast path：只跑 实现 → 机器门禁 → 审查（无 diagnose / qa 节点）----
      // fast 必须带 verifyCommand：没有确定性门禁时机器层只剩测试锁，不允许跳门禁
      const wantFast = Boolean(verifyCommand) && (mode === "fast" || mode === "auto");
      if (mode === "fast" && !verifyCommand) {
        history.push("fast 需要 verifyCommand（没有任何确定性门禁），已降级为 full");
      }
      if (wantFast) {
        phase("fix (fast)");
        changeSummary = String(await engineer.send(fixPrompt(""), { timeoutMs: NODE_TIMEOUT_MS }));
        const machine = await runMachineChecks({ cwd, baseline, baselineSkip, verifyCommand, shell, lockTests: true, lockControl: true });
        checksRecord = {
          changedFiles: machine.changedFiles,
          revertRed: machine.revertRed,
          reviewPaths: "not-run",
          testFilesTouched: machine.testFilesTouched,
          controlFilesTouched: machine.controlFilesTouched ?? [],
        };
        for (const warning of machine.warnings ?? []) history.push(`warn: ${warning}`);
        if (machine.verified) {
          const review = await reviewStep("fast");
          if (review.clean) {
            history.push("fast: passed");
            return {
              ok: true,
              mode: "fast",
              rounds: 1,
              ...(changeSummary ? { changeSummary } : {}),
              ...(machine.gate ? { gate: machine.gate } : {}),
              review: review.review,
              checks: checksRecord,
              implementation: IMPLEMENTATION,
              history,
            };
          }
          feedback = review.feedbackText;
          history.push(`fast: review failed — ${clip(feedback, 500)}`);
        } else {
          feedback = buildFeedback(undefined, machine, undefined);
          history.push(`fast: verify failed — ${clip(feedback, 500)}`);
        }
        log("fast path 未通过，升级到全流程");
        if (baseline) {
          const undone = restoreBaseline(cwd, baseline);
          const touched = undone.restored.length + undone.removed.length;
          if (touched > 0) history.push(`fast: 已将 ${touched} 个文件回滚到基线，再进入全流程诊断`);
        }
      }

      // ---- full path：诊断 → 修复/验证/审查循环 ----
      phase("diagnose");
      const diagnose = await agent(
        prompt(
          `你是修复流程的诊断节点，只做诊断，不改代码。

工作目录：{cwd}

缺陷描述：
{task}{extra}{failure}

要求：
1. 用 read/grep/find/bash 实际核实现象（能复现就给出最小复现命令与关键输出）。
2. 把根因定位到具体文件与行号，并说明为什么会错。
3. 给出最小修复方案（改哪些文件、怎么改），不要直接修改代码。
4. 不确定的地方写进 assumptions，不要猜成事实。`,
          { cwd, task: input.task, extra, failure: failureBlock(feedback) },
        ),
        { label: "Diagnose", agentBot: "troubleshooter", outputSchema: diagnoseSchema, timeoutMs: NODE_TIMEOUT_MS, retries: 1 },
      );
      rootCause = `${diagnose.rootCause}\n证据：${(diagnose.evidence ?? []).join("; ")}\n修复方案：${diagnose.fixPlan}`;
      log(`诊断完成：${clip(diagnose.rootCause, 300)}`);

      let lastVerify;
      let lastReview;
      let lastGate;

      for (let round = 1; round <= maxRounds; round += 1) {
        phase(`fix ${round}`);
        changeSummary = String(await engineer.send(fixPrompt(feedback), { timeoutMs: NODE_TIMEOUT_MS }));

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
3. failures 每条写清「命令 + 失败要点」，最多 5 条。
4. 不要修改测试文件；测试文件改动会被门禁判定失败。`,
            {
              cwd,
              task: input.task,
              change: clip(changeSummary, 3000),
              rootCause,
              gateHint: verifyCommand ? `\n\n项目校验命令：${verifyCommand}（宿主会另行独立执行）` : "",
            },
          ),
          { label: `Verify ${round}`, agentBot: "qa", outputSchema: verifySchema, timeoutMs: NODE_TIMEOUT_MS, retries: 1 },
        );

        const machine = await runMachineChecks({ cwd, baseline, baselineSkip, verifyCommand, shell, lockTests: true, lockControl: true });
        checksRecord = {
          changedFiles: machine.changedFiles,
          revertRed: machine.revertRed,
          reviewPaths: "not-run",
          testFilesTouched: machine.testFilesTouched,
          controlFilesTouched: machine.controlFilesTouched ?? [],
        };
        for (const warning of machine.warnings ?? []) history.push(`warn: ${warning}`);
        lastGate = machine.gate;
        const verified = lastVerify.passed && machine.verified;
        if (!verified) {
          feedback = buildFeedback(lastVerify, machine, undefined);
          history.push(`round ${round}: verify failed — ${clip(feedback, 500)}`);
          log(`第 ${round} 轮验证未通过`);
          continue;
        }

        const review = await reviewStep(String(round));
        lastReview = review.review;
        if (!review.clean) {
          feedback = review.feedbackText;
          history.push(`round ${round}: review failed — ${clip(feedback, 500)}`);
          log(`第 ${round} 轮审查未通过`);
          continue;
        }
        history.push(`round ${round}: passed`);
        return {
          ok: true,
          mode: "full",
          rounds: round,
          rootCause: diagnose.rootCause,
          ...(changeSummary ? { changeSummary } : {}),
          verify: lastVerify,
          review: lastReview,
          ...(lastGate ? { gate: lastGate } : {}),
          checks: checksRecord,
          implementation: IMPLEMENTATION,
          history,
        };
      }

      return {
        ok: false,
        mode: "full",
        rounds: maxRounds,
        rootCause,
        ...(changeSummary ? { changeSummary } : {}),
        ...(lastVerify ? { verify: lastVerify } : {}),
        ...(lastReview ? { review: lastReview } : {}),
        ...(lastGate ? { gate: lastGate } : {}),
        checks: checksRecord,
        implementation: IMPLEMENTATION,
        history,
      };
    } catch (error) {
      return {
        ok: false,
        mode,
        rounds: 0,
        rootCause: rootCause || "(流程异常中止，未完成诊断)",
        ...(changeSummary ? { changeSummary } : {}),
        checks: checksRecord,
        implementation: IMPLEMENTATION,
        history: [...history, `error: ${clip(String(error?.message ?? error), 500)}`],
      };
    } finally {
      if (baseline) rmSync(baseline.dir, { recursive: true, force: true });
    }
  },
};

// ---------------------------------------------------------------------------
// featureFlow
// ---------------------------------------------------------------------------

export const featureFlow = {
  description:
    "固定新功能流程：调研(researcher) → 实现(fullstack-engineer) → 验证(qa + 确定性门禁 + revert-red) → 审查(code-reviewer，路径机器核对) → 可选 UI(ui-operator)；不通过回退重做，最多 maxRounds 轮。mode=fast 跳过调研；mode=auto（默认）走全流程。",
  input: objectSchema(
    {
      task: { type: "string", minLength: 1 },
      context: { type: "string" },
      maxRounds: { type: "integer", minimum: 1, maximum: 5 },
      verifyCommand: { type: "string" },
      ui: { type: "boolean" },
      mode: modeSchema,
    },
    ["task"],
  ),
  output: objectSchema(
    {
      ok: { type: "boolean" },
      mode: { type: "string" },
      rounds: { type: "integer" },
      summary: { type: "string" },
      changeSummary: { type: "string" },
      research: researchSchema,
      verify: verifySchema,
      review: reviewSchema,
      ui: uiSchema,
      gate: gateSchema,
      checks: checksSchema,
      implementation: { type: "string" },
      history: strings,
    },
    ["ok", "mode", "rounds", "implementation", "history"],
  ),
  async run(input, { agent, prompt, shell, phase, log, run }) {
    const defaults = readProjectDefaults(run.cwd);
    const maxRounds = input.maxRounds ?? defaults.maxRounds ?? 2;
    const verifyCommand = input.verifyCommand ?? defaults.verifyCommand;
    const ui = input.ui ?? defaults.ui ?? false;
    const mode = input.mode ?? "auto";
    const cwd = run.cwd;
    const extra = contextBlock(input.context);

    const files = repoFiles(cwd);
    const snapshot = files ? snapshotBaseline(cwd, files) : undefined;
    const baseline = snapshot && !snapshot.skipped ? snapshot : undefined;
    const baselineSkip = !files ? "非 git 仓库" : snapshot?.skipped;
    const history = [];
    let feedback = "";
    let changeSummary = "";
    let checksRecord = { changedFiles: [], revertRed: "not-run", reviewPaths: "not-run", testFilesTouched: [], controlFilesTouched: [] };
    let research;

    // fast 需要 verifyCommand，否则跳过调研换来的只是无门禁流程
    const effectiveMode = mode === "fast" && !verifyCommand ? "full" : mode;
    if (mode === "fast" && !verifyCommand) {
      history.push("fast 需要 verifyCommand（没有任何确定性门禁），已降级为 full");
    }

    try {
      if (effectiveMode !== "fast") {
        phase("research");
        research = await agent(
          `你是新功能流程的调研节点，只做调研，不改代码。

工作目录：${cwd}

需求：
${input.task}${extra}

要求：
1. 定位需求会碰到的模块与文件（路径 + 行号），说明现有实现模式与契约（函数签名 / 接口 / 数据结构）。
2. 找出项目现有的约定与边界（代码风格、错误处理、状态管理方式）。
3. 找出可运行的测试入口与命令。
4. 列出风险与需要确认的开放问题，不确定的写进 openQuestions。`,
          { label: "Research", agentBot: "researcher", outputSchema: researchSchema, timeoutMs: NODE_TIMEOUT_MS, retries: 1 },
        );
        log(`调研完成：${clip(research.summary, 300)}`);
      }

      const engineer = agent.create({
        name: "engineer",
        label: "Feature engineer",
        agentBot: "fullstack-engineer",
        timeoutMs: NODE_TIMEOUT_MS,
      });

      let lastVerify;
      let lastReview;
      let lastUi;
      let lastGate;

      for (let round = 1; round <= maxRounds; round += 1) {
        phase(`implement ${round}`);
        changeSummary = String(
          await engineer.send(
            prompt(
              `你是新功能流程的实现节点，工作目录：{cwd}。

需求：
{task}{extra}

{research}{failure}

要求：
1. 在现有代码结构与约定内实现需求，复用已有模式，不做无关重构。
2. 只改必要文件；需要新增或更新测试时一并补上（测试要能真正覆盖新行为，revert-red 门禁会回退实现验证测试是否有效）。
3. 回复里说明：改动了哪些文件、每处改动的理由、还剩什么风险。`,
              {
                cwd,
                task: input.task,
                extra,
                research: research ? `调研报告（JSON）：\n${JSON.stringify(research)}\n` : "",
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
              tests: (research?.testCommands ?? []).join("; ") || "(未提供)",
              gateHint: verifyCommand ? `\n\n项目校验命令：${verifyCommand}（宿主会另行独立执行）` : "",
            },
          ),
          { label: `Verify ${round}`, agentBot: "qa", outputSchema: verifySchema, timeoutMs: NODE_TIMEOUT_MS, retries: 1 },
        );

        const machine = await runMachineChecks({ cwd, baseline, baselineSkip, verifyCommand, shell, lockTests: false, lockControl: false });
        checksRecord = {
          changedFiles: machine.changedFiles,
          revertRed: machine.revertRed,
          reviewPaths: "not-run",
          testFilesTouched: machine.testFilesTouched,
          controlFilesTouched: machine.controlFilesTouched ?? [],
        };
        for (const warning of machine.warnings ?? []) history.push(`warn: ${warning}`);
        lastGate = machine.gate;
        const verified = lastVerify.passed && machine.verified;
        if (!verified) {
          feedback = buildFeedback(lastVerify, machine, undefined);
          history.push(`round ${round}: verify failed — ${clip(feedback, 500)}`);
          log(`第 ${round} 轮验证未通过`);
          continue;
        }

        phase(`review ${round}`);
        lastReview = await agent(
          prompt(
            `{base}

机器核对的改动文件清单：
{files}

验证结论（JSON）：
{verify}`,
            {
              base: reviewerInstructions(cwd, input.task, clip(changeSummary, 3000), extra),
              files: checksRecord.changedFiles.length > 0 ? checksRecord.changedFiles.join(", ") : "(基线不可用或未改动)",
              verify: JSON.stringify(lastVerify),
            },
          ),
          { label: `Review ${round}`, agentBot: "code-reviewer", outputSchema: reviewSchema, timeoutMs: NODE_TIMEOUT_MS, retries: 1 },
        );
        const pathCheck = validateBlockers(lastReview.blockers, cwd);
        checksRecord.reviewPaths =
          pathCheck.unresolved.length > 0
            ? `invalid:${pathCheck.unresolved.length}/${pathCheck.total}`
            : `ok(${pathCheck.resolved}/${pathCheck.total})`;
        const reviewClean = lastReview.pass && (lastReview.blockers ?? []).length === 0 && pathCheck.unresolved.length === 0;
        if (!reviewClean) {
          const lines = [buildFeedback(undefined, undefined, lastReview)];
          if (pathCheck.unresolved.length > 0) {
            lines.push(
              `审查 blocker 引用了无法核对的路径（必须写 \`相对路径:行号\` 且文件存在）：\n- ${pathCheck.unresolved.join("\n- ")}`,
            );
          }
          feedback = lines.filter(Boolean).join("\n");
          history.push(`round ${round}: review failed — ${clip(feedback, 500)}`);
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
            { label: `UI ${round}`, agentBot: "ui-operator", outputSchema: uiSchema, timeoutMs: NODE_TIMEOUT_MS, retries: 1 },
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
          mode: effectiveMode,
          rounds: round,
          summary: lastReview.summary,
          ...(changeSummary ? { changeSummary } : {}),
          ...(research ? { research } : {}),
          verify: lastVerify,
          review: lastReview,
          ...(lastUi ? { ui: lastUi } : {}),
          ...(lastGate ? { gate: lastGate } : {}),
          checks: checksRecord,
          implementation: IMPLEMENTATION,
          history,
        };
      }

      return {
        ok: false,
        mode: effectiveMode,
        rounds: maxRounds,
        ...(changeSummary ? { changeSummary } : {}),
        ...(research ? { research } : {}),
        ...(lastVerify ? { verify: lastVerify } : {}),
        ...(lastReview ? { review: lastReview } : {}),
        ...(lastUi ? { ui: lastUi } : {}),
        ...(lastGate ? { gate: lastGate } : {}),
        checks: checksRecord,
        implementation: IMPLEMENTATION,
        history,
      };
    } catch (error) {
      return {
        ok: false,
        mode: effectiveMode,
        rounds: 0,
        ...(changeSummary ? { changeSummary } : {}),
        ...(research ? { research } : {}),
        checks: checksRecord,
        implementation: IMPLEMENTATION,
        history: [...history, `error: ${clip(String(error?.message ?? error), 500)}`],
      };
    } finally {
      if (baseline) rmSync(baseline.dir, { recursive: true, force: true });
    }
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

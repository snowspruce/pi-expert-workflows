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
  readdirSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { registerWorkflowExtension } from "pi-extensible-workflows";

/** 流程实现版本；每次改动流程逻辑、提示词或门禁口径都要递增。 */
export const WORKFLOW_VERSION = "0.24.0";

/** 版本 + 源码哈希：写进每条 run 的 result，事后能对上具体代码。 */
export const IMPLEMENTATION = `${WORKFLOW_VERSION}+${createHash("sha256")
  .update(readFileSync(fileURLToPath(import.meta.url)))
  .digest("hex")
  .slice(0, 12)}`;

const BOT_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** 所有 workflow 子 agent 共用的问题处理准则：尽量不中断，先查清楚再动手，只有严重情况才停。 */
export const AGENT_DECISION_POLICY = `## 不确定与阻塞的处理（尽量不中断流程）
- 开始动手前先把问题弄清楚：读代码/契约/测试/文档核实；有歧义时先列出关键问题、候选选项与推荐方案，按推荐方案继续，并写进回复或 assumptions，不要停在中间等人。
- 已有明确建议（用户说明、上一轮反馈、审查意见、诊断/调研结论）→ 直接按建议执行。
- 没有建议 → 先自行调研，再给出 2~3 个选项与取舍，选最稳妥且改动最小的一个执行，把选项和理由写清楚。
- 只有不可逆/破坏性操作（删数据、force push、生产变更）、缺失且无法替代的凭据/权限、或安全敏感且拿不准的决策才停止，并明确写出阻塞原因与需要人工确认的问题。
- 不要静默失败、不要编造结果或验证通过、不要修改测试/门禁让失败变绿灯。
- 与 bot 角色说明冲突时，以当前 workflow 节点 prompt 与宿主约束为准：实现/QA/审查/调研阶段只跑最小定向检查，不重复或全量运行测试/渲染/宿主 verifyCommand；预计超过 120s 的 shell 命令不执行，交宿主/后续任务；任务过大时只完成当前最小可验证闭环并列出剩余拆分。`;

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
  if (typeof raw.parallel === "boolean") defaults.parallel = raw.parallel;
  if (typeof raw.isolate === "boolean") defaults.isolate = raw.isolate;
  if (["never", "pre-fix", "final", "both"].includes(raw.approval)) defaults.approval = raw.approval;
  if (Number.isInteger(raw.timeoutMs) && raw.timeoutMs >= 60000 && raw.timeoutMs <= 1800000) defaults.timeoutMs = raw.timeoutMs;
  if (["auto", "on", "off"].includes(raw.revertRed)) defaults.revertRed = raw.revertRed;
  if (["strict", "balanced"].includes(raw.gateProfile)) defaults.gateProfile = raw.gateProfile;
  if (raw.models && typeof raw.models === "object" && !Array.isArray(raw.models)) {
    const models = {};
    for (const key of ["diagnose", "research", "engineer", "verify", "review", "ui"]) {
      const value = raw.models[key];
      if (typeof value === "string" && value.trim()) models[key] = value.trim();
    }
    if (Object.keys(models).length > 0) defaults.models = models;
  }
  return defaults;
}

export function parseBotMarkdown(text) {
  const match = BOT_FRONTMATTER.exec(text);
  const frontmatter = match ? match[1] : "";
  const body = (match ? text.slice(match[0].length) : text).trim();
  const parsedList = (key, lines, startIndex, inline) => {
    const clean = inline.replace(/#.*$/, "").trim();
    if (clean.toLowerCase() === "inherit" || clean === "*") return { items: [], inherit: true };
    let items = [];
    if (clean.startsWith("[")) {
      items = clean
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((item) => item.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else if (clean !== "") {
      items = clean
        .split(/[,\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
    } else {
      for (let j = startIndex + 1; j < lines.length; j += 1) {
        const rawLine = lines[j];
        if (rawLine.trim() === "" || rawLine.trim().startsWith("#")) continue;
        const item = /^\s*-\s*(\S+)\s*(?:#.*)?$/.exec(rawLine);
        if (!item) break;
        items.push(item[1].replace(/^["']|["']$/g, ""));
      }
    }
    if (items.length === 1 && (items[0].toLowerCase() === "inherit" || items[0] === "*")) {
      return { items: [], inherit: true };
    }
    return { items, inherit: false };
  };
  let tools = [];
  let hasTools = false;
  let toolsInherit = false;
  let skills = [];
  let hasSkills = false;
  let skillsInherit = false;
  const lines = frontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const toolsMatch = /^(?:tools):\s*(.*)$/.exec(line);
    const skillsMatch = /^(?:skills):\s*(.*)$/.exec(line);
    if (toolsMatch) {
      hasTools = true;
      const parsedTools = parsedList("tools", lines, i, toolsMatch[1]);
      tools = parsedTools.items;
      toolsInherit = parsedTools.inherit;
    } else if (skillsMatch) {
      hasSkills = true;
      const parsedSkills = parsedList("skills", lines, i, skillsMatch[1]);
      skills = parsedSkills.items;
      skillsInherit = parsedSkills.inherit;
    }
  }
  return { body, tools, hasTools, toolsInherit, skills, hasSkills, skillsInherit };
}

function botSearchDirs(context = {}) {
  const dirs = [];
  if (context.projectTrusted === true) {
    for (const root of [context.projectCwd, context.cwd]) {
      if (root) dirs.push(join(root, ".pi", "agents"));
    }
  }
  if (context.agentDir) dirs.push(join(context.agentDir, "agents"));
  return [...new Set(dirs)];
}

/** 列出当前上下文可用的 agent bot 名（项目级 + 全局，去重排序）。 */
export function listAvailableBots(context = {}) {
  const names = new Set();
  for (const dir of botSearchDirs(context)) {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (typeof entry === "string" && entry.endsWith(".md")) names.add(entry.slice(0, -3));
    }
  }
  return [...names].sort();
}

/** 查找 bot 文件；项目级优先于全局（仅已信任项目才允许项目级覆盖）。 */
export function resolveBotFile(name, context) {
  for (const dir of botSearchDirs(context)) {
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
    const available = listAvailableBots(context);
    throw new Error(
      `Unknown agentBot "${bot}": no ${bot}.md under .pi/agents or ${join(context.agentDir ?? "<agentDir>", "agents")}; ` +
        (available.length > 0 ? `available: ${available.join(", ")}` : "available: (none)"),
    );
  }
  const { body, tools, hasTools, toolsInherit, skills, hasSkills, skillsInherit } = parseBotMarkdown(readFileSync(file, "utf8"));
  const notes = [];
  const capabilities = context.capabilities;
  // bot 声明的工具集是它的默认权限边界；调用方显式指定的工具/排除项优先。
  // 声明了 tools: 但解析为空 → fail-closed（不给工具），不能静默变成「全部工具」。
  if (context.options.tools === undefined && context.options.excludeTools === undefined && !toolsInherit) {
    if (tools.length > 0) {
      let selected = tools;
      if (Array.isArray(capabilities?.tools)) {
        const available = new Set(capabilities.tools);
        const missing = tools.filter((tool) => !available.has(tool));
        selected = tools.filter((tool) => available.has(tool));
        if (missing.length > 0) {
          notes.push(`当前会话缺少 bot 声明工具：${missing.join(", ")}（已从本节点工具集移除；请使用替代方案，不要调用不存在的工具）`);
        }
        if (selected.length === 0) {
          throw new Error(`No declared tools available for agentBot "${bot}": ${tools.join(", ")}`);
        }
      }
      configuration.tools = ["!*", ...selected];
    } else if (hasTools) {
      configuration.tools = ["!*"];
    }
  }
  // 子 agent 默认不加载全局 skills 目录（Pi 会把每个 skill 的 name/description/location 全量注入
  // system prompt，实测 167 个 skill = 65,571 字符 / 约 87% 的 system prompt）；bot 本身已有角色说明。
  // bot frontmatter 可声明 skills: a, b 或 skills: inherit（继承父会话）；调用方显式 skills 优先。
  if (context.options.skills === undefined) {
    if (skillsInherit) {
      // 保留父会话继承的 skills 选择（不写 ["!*"]）
    } else if (hasSkills && skills.length > 0) {
      let selected = skills;
      if (Array.isArray(capabilities?.skills)) {
        const available = new Set(capabilities.skills);
        const missing = skills.filter((skill) => !available.has(skill));
        selected = skills.filter((skill) => available.has(skill));
        if (missing.length > 0) {
          notes.push(`当前会话缺少 bot 声明 skill：${missing.join(", ")}（已移除）`);
        }
      }
      configuration.skills = selected.length > 0 ? ["!*", ...selected] : ["!*"];
    } else {
      configuration.skills = ["!*"];
    }
  }
  const append = [body, AGENT_DECISION_POLICY, ...notes].filter(Boolean).join("\n\n");
  if (append) {
    configuration.systemPromptAppend = configuration.systemPromptAppend
      ? `${configuration.systemPromptAppend}\n\n${append}`
      : append;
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
    "(^|/)(tests?|__tests__)(/|$)",
    "^specs?/",
    "(^|/)spec/(spec_helper|rails_helper|support/|factories/)",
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
    // 根级包/锁文件（子包 package.json 在 monorepo 里很常见，不一律当控制文件）
    "^(package\\.json|package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|bun\\.lockb|Gemfile|Gemfile\\.lock|go\\.mod|go\\.sum)$",
    "(^|/)(conftest\\.py|pytest\\.ini|tox\\.ini|pyproject\\.toml|setup\\.cfg)$",
    "(^|/)(jest|vitest|karma|playwright|mocha|ava)\\.config\\.[cm]?[jt]s$",
    "(^|/)\\.mocharc\\.[a-z]+$",
    "(^|/)\\.gitignore$",
  ].join("|"),
);
export const isControlPath = (path) => CONTROL_PATH.test(path);

/** 项目级 workflow 配置与项目级 bot 定义：任何流程内都不得被改动（防止自己改审查提示词）。 */
export const isWorkflowConfigPath = (path) => /(^|\/)\.pi\/(agents\/.*|expert-workflows\.json)$/.test(path);

/** 直接扫盘（不经过 git）算 `.pi` workflow 配置哈希：gitignore 忽略 .pi/ 也绕不过锁定。 */
export function hashWorkflowConfigs(cwd) {
  const out = new Map();
  const add = (rel) => {
    try {
      out.set(rel, createHash("sha256").update(readFileSync(join(cwd, rel))).digest("hex"));
    } catch {
      // 不存在/不可读：不记
    }
  };
  add(".pi/expert-workflows.json");
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile()) add(`.pi/agents/${rel}`);
    }
  };
  walk(join(cwd, ".pi", "agents"), "");
  return out;
}

/** 对比前后两份 workflow 配置哈希，返回被改动/新增/删除的相对路径。 */
export function diffWorkflowConfigs(before, after) {
  const touched = [];
  for (const [rel, hash] of after) if (before.get(rel) !== hash) touched.push(rel);
  for (const rel of before.keys()) if (!after.has(rel) && !touched.includes(rel)) touched.push(rel);
  return touched;
}

/** 列出仓库文件（tracked + untracked，排除 gitignore）；不是 git 仓库返回 undefined。 */
export function repoFiles(cwd) {
  try {
    // -z：非 ASCII / 带空格路径不会被 git 的 core.quotePath 转义
    const out = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\0").filter(Boolean);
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
      const stat = lstatSync(src);
      // 软链按「未知」记入 unreadable：不物化成普通文件、回滚也不会删它
      if (stat.isSymbolicLink()) {
        unreadable.push(rel);
        continue;
      }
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
      // 基线里读不到的文件视为「未知」，不能当成新增文件删掉；
      // `.pi/` 下可能是宿主运行期文件（tasks 等），不在这里删（其改动由 workflow 配置锁判定）
      if (unreadable.has(rel) || rel === ".pi" || rel.startsWith(".pi/")) continue;
      try {
        rmSync(join(cwd, rel), { force: true });
        removed.push(rel);
      } catch {
        // 删除失败就留着，反馈里会被后面的门禁发现
      }
    } else if (fileHash(join(cwd, rel)) !== baseHash) {
      try {
        const dest = join(cwd, rel);
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(join(baseline.dir, rel), dest);
        restored.push(rel);
      } catch {
        // 单个文件恢复失败不中断整条 run
      }
    }
  }
  for (const rel of baseline.files) {
    if (existsSync(join(cwd, rel))) continue;
    try {
      const dest = join(cwd, rel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(join(baseline.dir, rel), dest);
      restored.push(rel);
    } catch {
      // ignore
    }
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
  const unreadableSet = new Set(baseline.unreadable ?? []);
  const removedSet = new Set(removed);
  for (const rel of current) {
    const hash = fileHash(join(cwd, rel));
    if (hash === null) {
      // tracked 但已被删除：git ls-files 仍会列出它，必须判成 removed
      if (baseline.hashes.has(rel)) {
        removed.push(rel);
        removedSet.add(rel);
      }
      continue;
    }
    const baseHash = baseline.hashes.get(rel);
    if (baseHash === undefined) {
      if (!unreadableSet.has(rel)) added.push(rel);
    } else if (baseHash !== hash) changed.push(rel);
  }
  for (const rel of baseline.files) {
    if (!currentSet.has(rel) && !removedSet.has(rel)) removed.push(rel);
  }
  return { changed, added, removed };
}

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
/** 记录宿主 shell 调用次数与耗时（verifyCommand / revert-red 的冗余观测）。 */
function createShellTracker(rawShell) {
  const stats = { calls: 0, ms: 0, gateRuns: 0 };
  const shell = async (command, options) => {
    const started = Date.now();
    stats.calls += 1;
    try {
      return await rawShell(command, options);
    } finally {
      stats.ms += Math.max(0, Date.now() - started);
    }
  };
  return { shell, stats };
}

/** auto 模式下 verifyCommand 单次超过该耗时（默认 120s，可用 PI_WORKFLOW_HEAVY_GATE_MS 覆盖）就跳过 revert-red。 */
const heavyGateMs = () => {
  const raw = Number(process.env.PI_WORKFLOW_HEAVY_GATE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 120000;
};


async function runVerifyIn(shell, dir, verifyCommand, timeoutMs = 600000) {
  let result;
  try {
    result = await shell(`cd ${shellQuote(dir)} && ${verifyCommand}`, { timeoutMs });
  } catch (error) {
    // shell 桥超时/失败会 reject（SHELL_FAILED），不能让它打断整条 run：
    // exitCode=null 让调用方按 unreliable / 门禁失败处理。
    return {
      exitCode: null,
      output: clip(`shell 执行失败或超时：${String(error?.message ?? error)}`, 2000),
    };
  }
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
export async function runRevertRed(shell, cwd, baseline, verifyCommand, timeoutMs = 600000) {
  if (baseline.files.length > 4000) {
    return { skipped: "repo too large (>4000 files)" };
  }
  const current = repoFiles(cwd) ?? [];
  const unreadableBase = new Set(baseline.unreadable ?? []);
  const sanityDir = mkdtempSync(join(tmpdir(), "pi-wf-sanity-"));
  const revertDir = mkdtempSync(join(tmpdir(), "pi-wf-revert-"));
  try {
    for (const rel of current) {
      if (unreadableBase.has(rel)) continue; // 与 revertDir 保持一致：软链/不可读文件两个副本都跳过
      const src = join(cwd, rel);
      try {
        if (!lstatSync(src).isFile()) continue;
        const dest = join(sanityDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(src, dest);
      } catch {
        continue;
      }
    }
    linkDependencyDirs(cwd, sanityDir);
    const sanity = await runVerifyIn(shell, sanityDir, verifyCommand, timeoutMs);
    if (sanity.exitCode !== 0) {
      return {
        unreliable: "临时副本无法复现门禁通过（环境依赖未随文件复制，如 .env/构建产物/外部服务）",
        output: sanity.output,
      };
    }

    let copyError;
    for (const rel of current) {
      if (unreadableBase.has(rel)) continue; // 基线读不到的文件视为未知，不参与 revert 对比
      const isTest = isTestPath(rel);
      const hadBaseline = baseline.hashes.has(rel);
      // 测试：用当前版本；非测试：用基线版本；基线没有的非测试新文件：丢弃（属于实现）
      const src = isTest ? join(cwd, rel) : hadBaseline ? join(baseline.dir, rel) : undefined;
      if (!src || !existsSync(src)) continue;
      try {
        if (lstatSync(src).isSymbolicLink()) continue;
        const dest = join(revertDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(src, dest);
      } catch (error) {
        copyError = error;
      }
    }
    // 基线有、被删掉的文件（非测试）补回来
    for (const rel of baseline.files) {
      if (isTestPath(rel) || existsSync(join(revertDir, rel))) continue;
      try {
        const dest = join(revertDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(join(baseline.dir, rel), dest);
      } catch (error) {
        copyError = error;
      }
    }
    if (copyError !== undefined) {
      return { unreliable: `revert-red 临时副本复制失败：${String(copyError?.message ?? copyError).slice(0, 200)}` };
    }
    linkDependencyDirs(cwd, revertDir);
    return await runVerifyIn(shell, revertDir, verifyCommand, timeoutMs);
  } finally {
    rmSync(sanityDir, { recursive: true, force: true });
    rmSync(revertDir, { recursive: true, force: true });
  }
}

// 从行里取最后一个 `:行号` 前的部分作为路径（支持空格/CJK/无扩展名），并去掉前导列表符号
const BLOCKER_PATH = /^(.*\.[^:]*|.*?):(\d+)(?=\s|$)/;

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
    const text = String(blocker).trim().replace(/^[-*+]\s+/, "");
    const match = BLOCKER_PATH.exec(text);
    let ok = false;
    if (match) {
      const rawPath = match[1].trim();
      const filePath = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
      const line = Number(match[2]);
      try {
        const real = realpathSync(filePath);
        const inside = real === root || real.startsWith(root.endsWith("/") ? root : `${root}/`);
        if (inside && statSync(filePath).isFile() && line >= 1) {
          const content = readFileSync(filePath, "utf8");
          const lines = content.endsWith("\n") ? content.split("\n").length - 1 : content.split("\n").length;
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
    blocked: strings,
    needsHuman: strings,
  },
  ["rootCause", "evidence", "fixPlan"],
);

const verifySchema = objectSchema(
  {
    passed: { type: "boolean" },
    summary: { type: "string" },
    checks: strings,
    failures: strings,
    needsHuman: strings,
  },
  ["passed", "summary", "failures"],
);

const reviewSchema = objectSchema(
  {
    pass: { type: "boolean" },
    blockers: strings,
    warnings: strings,
    summary: { type: "string" },
    needsHuman: strings,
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
    blocked: strings,
    needsHuman: strings,
  },
  ["summary", "relevantFiles"],
);

const uiSchema = objectSchema(
  {
    pass: { type: "boolean" },
    issues: strings,
    summary: { type: "string" },
    needsHuman: strings,
  },
  ["pass", "issues", "summary"],
);

const gateSchema = objectSchema(
  {
    command: { type: "string" },
    exitCode: { type: "integer" },
    output: { type: "string" },
    durationMs: { type: "integer" },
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
    shellCalls: { type: "integer" },
    shellMs: { type: "integer" },
    verifyRuns: { type: "integer" },
    gateRuns: { type: "integer" },
  },
  [],
);

const modeSchema = { type: "string", enum: ["auto", "fast", "full"] };

const modelsSchema = {
  type: "object",
  properties: {
    diagnose: { type: "string" },
    research: { type: "string" },
    engineer: { type: "string" },
    verify: { type: "string" },
    review: { type: "string" },
    ui: { type: "string" },
  },
  additionalProperties: false,
};

const worktreeSchema = objectSchema(
  {
    path: { type: "string" },
    branch: { type: "string" },
    applied: { type: "boolean" },
  },
  ["path", "branch", "applied"],
);

// ---------------------------------------------------------------------------
// 提示词片段
// ---------------------------------------------------------------------------

const contextBlock = (context) => (context ? `\n\n补充上下文：\n${context}` : "");

const failureBlock = (feedback) =>
  feedback ? `\n\n上一轮失败反馈（必须逐条处理）：\n${feedback}` : "";

async function runGate(shell, command, timeoutMs = 600000) {
  const startedAt = Date.now();
  let result;
  try {
    result = await shell(command, { timeoutMs });
  } catch (error) {
    // shell 桥超时/失败会 reject（SHELL_FAILED）：归一成 exitCode -1 的失败结果，交给重试循环处理
    return {
      command,
      exitCode: -1,
      output: clip(`shell 执行失败或超时：${String(error?.message ?? error)}`, 3000),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
  const raw = result.exitCode;
  const output = clip(
    [result.stdout, result.stderr, raw === null || raw === undefined ? "(terminated by signal)" : ""]
      .filter(Boolean)
      .join("\n"),
    3000,
  );
  // exitCode 可能是 null（信号杀死）：归一成 -1，避免 outputSchema 校验失败整条 run 丢诊断
  return { command, exitCode: typeof raw === "number" ? raw : -1, output, durationMs: Math.max(0, Date.now() - startedAt) };
}

/** 机器核对：测试文件锁定 + 控制文件锁定 + 确定性门禁 + revert-red。 */
async function runMachineChecks({ cwd, baseline, baselineSkip, verifyCommand, shell, lockTests, lockControl = false, configBaseline, gateTimeoutMs = 600000, revertRedMode = "auto", gateStats }) {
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
    const configTouchedFromGit = changedFiles.filter(isWorkflowConfigPath);
    const configTouchedFromHash = configBaseline ? diffWorkflowConfigs(configBaseline, hashWorkflowConfigs(cwd)) : [];
    const workflowConfigTouched = [...new Set([...configTouchedFromGit, ...configTouchedFromHash])];
    for (const rel of configTouchedFromHash) {
      if (!changedFiles.includes(rel)) changedFiles.push(rel);
    }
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
    if (gateStats) gateStats.gateRuns += 1;
    gate = await runGate(shell, verifyCommand, gateTimeoutMs);
    if (gate.exitCode !== 0) {
      failures.push(`确定性门禁 \`${verifyCommand}\` 退出码 ${gate.exitCode}`);
      revertRed = "skipped: 门禁未通过，无需 revert-red";
    } else if (revertRedMode === "off") {
      revertRed = "skipped: revertRed=off（配置关闭）";
    } else if (revertRedMode === "auto" && (gate.durationMs ?? 0) >= heavyGateMs()) {
      revertRed = `skipped: verifyCommand 耗时 ${((gate.durationMs ?? 0) / 1000).toFixed(1)}s ≥ ${(heavyGateMs() / 1000).toFixed(0)}s，自动跳过 revert-red（设 revertRed:"on" 可强制）`;
    } else if (baseline) {
      const revert = await runRevertRed(shell, cwd, baseline, verifyCommand, gateTimeoutMs);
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
4. pass=true 仅当没有 blocker。
5. 只审查本次 diff 和验证证据；禁止重复运行宿主 verifyCommand、全量测试或全量渲染。
   需要复现时只跑最小定向命令，总 bash 调用尽量 ≤8 条。
6. 需要人工确认但不阻塞的写进 needsHuman（流程会汇总到结果，但仍按当前结论继续）。`;

const reviewerInstructions = (cwd, task, change, extra) => `你是审查节点，工作目录：${cwd}

需求/缺陷描述：
${task}${extra}

本轮改动说明：
${change}

${reviewPromptRules}`;

// ---------------------------------------------------------------------------
// 默认预算注入（P0：prompt 模板漏传 budget 时的兜底，由 Pi tool_call 钩子调用）
// ---------------------------------------------------------------------------

export const DEFAULT_WORKFLOW_BUDGET = {
  tokens: { soft: 250000, hard: 500000 },
  agentLaunches: { soft: 6, hard: 12 },
  durationMs: { soft: 1800000, hard: 3600000 },
};

/** nativePipelineFlow 一个 wave 有多个任务（每任务至少 3 次 launch），默认预算必须更大；可用显式 budget 覆盖。 */
export const DEFAULT_NATIVE_BUDGET = {
  tokens: { soft: 2000000, hard: 4000000 },
  agentLaunches: { soft: 40, hard: 80 },
  durationMs: { soft: 14400000, hard: 28800000 },
};

/** 只对 fixFlow/featureFlow/nativePipelineFlow 的调用注入默认预算；调用方已传 budget 或非这三条流程→不动。 */
/** 去掉 JS 注释与字符串/模板内容，避免源码文本里提到 fixFlow( 造成预算/resume 误判。 */
function stripJsCommentsAndStrings(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (source[i] === "\\") { i += 2; continue; }
        if (source[i] === quote) { i += 1; break; }
        i += 1;
      }
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 读取 workflow 的真实脚本源码（inline script 或 scriptPath 相对 cwd 读文件）。 */
function workflowSource(input, cwd = process.cwd()) {
  if (!input || typeof input !== "object") return "";
  if (typeof input.script === "string" && input.script) return input.script;
  const rawPath = typeof input.scriptPath === "string" ? input.scriptPath.trim() : "";
  if (!rawPath) return "";
  try {
    const file = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export function injectDefaultBudget(input, cwd) {
  if (!input || typeof input !== "object" || input.budget !== undefined) return undefined;
  const script = stripJsCommentsAndStrings(workflowSource(input, cwd));
  if (/\bnativePipelineFlow\s*\(/.test(script)) {
    input.budget = structuredClone(DEFAULT_NATIVE_BUDGET);
    return input.budget;
  }
  if (!/\b(fixFlow|featureFlow)\s*\(/.test(script)) return undefined;
  input.budget = structuredClone(DEFAULT_WORKFLOW_BUDGET);
  return input.budget;
}

// ---------------------------------------------------------------------------
// 模型分层 / 并行扇出 / worktree 隔离 / 审批门（P0/P1 优化）
// ---------------------------------------------------------------------------

/** 审批门：checkpoint 桥返回 true 才继续；无引擎（单测）时跳过并记录。 */
async function approvalGate({ checkpoint, name, promptText, context, history }) {
  if (typeof checkpoint !== "function") {
    history.push(`approval: ${name} 跳过（当前环境无 checkpoint 桥）`);
    return true;
  }
  const safeContext = {};
  for (const [key, value] of Object.entries(context ?? {})) {
    if (typeof value === "string") safeContext[key] = clip(value, 400);
    else if (Array.isArray(value)) safeContext[key] = value.slice(0, 8).map((item) => (typeof item === "string" ? clip(item, 120) : item));
    else safeContext[key] = value;
  }
  try {
    const approved = await checkpoint({ name, prompt: clip(promptText, 900), context: safeContext });
    if (approved === true) {
      history.push(`approval: ${name} 已批准`);
      return true;
    }
    history.push(`approval: ${name} 被拒绝`);
    return false;
  } catch (error) {
    const message = String(error?.message ?? error);
    // 引擎在 headless CLI / 无 UI 环境不支持 checkpoint（RESUME_INCOMPATIBLE）：按无桥跳过，不当作拒绝
    if (/Headless CLI checkpoints are unsupported|checkpoints are unsupported/i.test(message)) {
      history.push(`approval: ${name} 跳过（headless 环境不支持 checkpoint）`);
      return true;
    }
    history.push(`approval: ${name} 失败（${clip(message, 200)}）`);
    return false;
  }
}


const safeProjectDefaults = (cwd) => {
  try {
    return readProjectDefaults(cwd);
  } catch {
    return {};
  }
};

const modelFor = (models, key) => {
  const value = models && typeof models === "object" ? models[key] : undefined;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

const REVIEW_FOCUS = {
  correctness: "审查重点：正确性、边界条件、异常路径、与需求/根因的一致性。",
  tests: "审查重点：测试充分性（是否覆盖缺陷/新行为与回归）、测试是否容易被绕过、遗漏的边界用例；只读审查，不要修改文件。",
};

function mergeReviewPair(a, b) {
  return {
    pass: Boolean(a?.pass) && Boolean(b?.pass),
    blockers: [...(a?.blockers ?? []), ...(b?.blockers ?? [])],
    warnings: [...(a?.warnings ?? []), ...(b?.warnings ?? [])],
    needsHuman: [...new Set([...(a?.needsHuman ?? []), ...(b?.needsHuman ?? [])])],
    summary: `[correctness] ${a?.summary ?? ""} | [tests] ${b?.summary ?? ""}`.slice(0, 1200),
  };
}

/** 双视角并行审查（有引擎 parallel 且未禁用时）；否则单次完整审查。 */
async function runReviewFanout({ agent, parallel, enabled, label, buildPrompt, model, retries = 1, timeoutMs = NODE_TIMEOUT_MS }) {
  const options = {
    label: `Review ${label}`,
    agentBot: "code-reviewer",
    outputSchema: reviewSchema,
    timeoutMs,
    retries,
    ...(model ? { model } : {}),
  };
  if (!enabled || typeof parallel !== "function") {
    return await agent(buildPrompt(""), options);
  }
  const pair = await parallel(`review-${label}`, {
    correctness: () => agent(buildPrompt(REVIEW_FOCUS.correctness), options),
    tests: () => agent(buildPrompt(REVIEW_FOCUS.tests), options),
  });
  return mergeReviewPair(pair.correctness, pair.tests);
}

function mergeResearchPair(code, risks) {
  const uniq = (a = [], b = []) => [...new Set([...(a ?? []), ...(b ?? [])])];
  return {
    summary: `${code?.summary ?? ""}\n风险视角：${risks?.summary ?? ""}`.slice(0, 1500),
    relevantFiles: uniq(code?.relevantFiles, risks?.relevantFiles),
    conventions: uniq(code?.conventions, risks?.conventions),
    testCommands: uniq(code?.testCommands, risks?.testCommands),
    risks: uniq(code?.risks, risks?.risks),
    openQuestions: uniq(code?.openQuestions, risks?.openQuestions),
    blocked: uniq(code?.blocked, risks?.blocked),
    needsHuman: uniq(code?.needsHuman, risks?.needsHuman),
  };
}

function gitOut(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function isCleanGitRepo(cwd) {
  try {
    if (gitOut(cwd, ["rev-parse", "--is-inside-work-tree"]).trim() !== "true") return false;
    return gitOut(cwd, ["status", "--porcelain"]).trim() === "";
  } catch {
    return false;
  }
}

const WORKTREE_IGNORED_SKIP = /(^|\/)(node_modules|\.venv|venv|\.git|coverage|\.pytest_cache|__pycache__|\.cache|dist|build)(\/|$)/;

const workflowLockDir = () => process.env.PI_WORKFLOW_LOCK_DIR || join(defaultAgentDir(), "workflow-locks");

function workflowLockFile(cwd) {
  let keyPath = cwd;
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (top) keyPath = top;
  } catch {
    // 非 git 仓库或 git 不可用：退回 cwd
  }
  let real = keyPath;
  try {
    real = realpathSync(keyPath);
  } catch {
    // 路径不存在时按原串
  }
  return join(workflowLockDir(), `${createHash("sha256").update(real).digest("hex").slice(0, 16)}.lock`);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** 同一仓库并发互斥锁：~/.pi/agent/workflow-locks/<cwd哈希>.lock；存活进程持锁则拒绝并发，死 pid 残留锁自动回收。 */
export function acquireRepoLock(cwd, meta = {}) {
  const dir = workflowLockDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { ok: false, reason: `无法创建锁目录 ${dir}：${String(error?.message ?? error).slice(0, 120)}` };
  }
  const file = workflowLockFile(cwd);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const payload = { pid: process.pid, token, flow: meta.flow ?? "", runId: meta.runId ?? "", cwd, startedAt: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(file, JSON.stringify(payload), { flag: "wx" });
      return {
        ok: true,
        file,
        release() {
          try {
            const cur = JSON.parse(readFileSync(file, "utf8"));
            if (cur.token === token) rmSync(file, { force: true });
          } catch {
            // 锁已被清理或损坏：无需处理
          }
        },
      };
    } catch (error) {
      if (error?.code !== "EEXIST") {
        return { ok: false, reason: `无法创建并发锁 ${file}：${String(error?.message ?? error).slice(0, 120)}` };
      }
      let existing;
      try {
        existing = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        existing = undefined;
      }
      if (existing === undefined) {
        let age = Infinity;
        try {
          age = Date.now() - statSync(file).mtimeMs;
        } catch {
          // 文件刚被并发清理
        }
        if (age < 5000) return { ok: false, reason: `并发锁文件暂不可读（可能正在初始化）：${file}` };
      } else if (pidAlive(existing.pid)) {
        return {
          ok: false,
          reason: `同一仓库已有 workflow 正在运行（flow=${existing.flow || "?"}, pid=${existing.pid}, runId=${existing.runId || "?"}）；并发锁：${file}`,
        };
      }
      try {
        rmSync(file, { force: true });
      } catch {
        // 忽略清理失败，下一轮 wx 判定
      }
    }
  }
  return { ok: false, reason: `并发锁竞争失败：${file}` };
}

function guardedFlowResult(flowName, input, line) {
  const history = [line];
  if (flowName === "native") {
    return {
      ok: false,
      wave: input.wave ?? "w1",
      workstream: input.workstream ?? "all",
      ...(input.dryRun ? { dryRun: true } : {}),
      plan: [],
      results: [],
      implementation: IMPLEMENTATION,
      history,
    };
  }
  return {
    ok: false,
    mode: "full",
    rounds: 0,
    checks: {
      changedFiles: [],
      testFilesTouched: [],
      controlFilesTouched: [],
      revertRed: "not-run",
      reviewPaths: "not-run",
      shellCalls: 0,
      shellMs: 0,
      verifyRuns: 0,
    },
    implementation: IMPLEMENTATION,
    history,
  };
}

/** 恢复保护：tool_call 钩子把当前 IMPLEMENTATION 写进 args.__implementation；resume 回放旧 args 时源码版本变了直接拒绝。 */
export function stampResumeGuard(input, cwd) {
  if (!input || typeof input !== "object") return;
  const source = stripJsCommentsAndStrings(workflowSource(input, cwd));
  const hasScriptPath = typeof input.scriptPath === "string" && input.scriptPath.trim() !== "";
  const touchesFixedFlow = /\b(fixFlow|featureFlow|nativePipelineFlow)\s*\(/.test(source);
  if (!touchesFixedFlow && !hasScriptPath) return;
  const args = input.args;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    input.args = { ...args, __implementation: IMPLEMENTATION };
  } else if (args === undefined && (hasScriptPath || touchesFixedFlow)) {
    // 无 args 的 scriptPath/args 转发脚本也要打戳，否则 resume 保护会被绕过
    input.args = { __implementation: IMPLEMENTATION };
  }
}

function resumeGuard(input) {
  const expected = input?.__implementation;
  if (typeof expected === "string" && expected !== IMPLEMENTATION) {
    return `resume: 源码版本不匹配（该 run 创建于 ${expected}，当前 ${IMPLEMENTATION}）；journal 不校验源码，禁止 resume/retry 旧 run，请重开新 run`;
  }
  return undefined;
}

/** 把隔离 worktree 的改动（未提交 + 已提交 + 未跟踪 + 新建的 ignored 文件）应用回主工作区。 */
function applyWorktreeChanges(mainCwd, worktreePath, baseCommit) {
  const raw = gitOut(worktreePath, ["diff", "--name-status", "-z", baseCommit]);
  const tokens = raw.split("\0");
  const changes = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i];
    if (!status) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = tokens[i + 1];
      const to = tokens[i + 2];
      if (from) changes.push({ status: "D", path: from });
      if (to) changes.push({ status: "M", path: to });
      i += 3;
    } else {
      const rel = tokens[i + 1];
      if (rel) changes.push({ status, path: rel });
      i += 2;
    }
  }
  const untrackedNormal = gitOut(worktreePath, ["ls-files", "-o", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  for (const rel of untrackedNormal) {
    changes.push({ status: "M", path: rel });
  }
  const normalSet = new Set(untrackedNormal);
  const ignoredApplied = [];
  const ignoredSkipped = [];
  for (const rel of gitOut(worktreePath, ["ls-files", "-o", "-z"]).split("\0").filter(Boolean)) {
    if (normalSet.has(rel) || rel === ".pi" || rel.startsWith(".pi/") || WORKTREE_IGNORED_SKIP.test(rel)) continue;
    const src = join(worktreePath, rel);
    let size = 0;
    try {
      const st = lstatSync(src);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    const dest = join(mainCwd, rel);
    if (size > 5 * 1024 * 1024 || existsSync(dest)) {
      ignoredSkipped.push(rel);
      continue;
    }
    changes.push({ status: "M", path: rel });
    ignoredApplied.push(rel);
  }
  let applied = 0;
  for (const { status, path: rel } of changes) {
    if (rel === ".pi" || rel.startsWith(".pi/")) continue; // 配置改动由 workflow 锁判定，不应用
    const dest = join(mainCwd, rel);
    if (status === "D") {
      rmSync(dest, { force: true });
      applied += 1;
      continue;
    }
    const src = join(worktreePath, rel);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest);
    applied += 1;
  }
  return { applied, ignoredApplied, ignoredSkipped };
}

/** 默认在隔离 worktree 里跑整个流程，ok 后才把改动应用回主工作区。 */
async function runWithIsolation({ flowName, input, ctx, defaults, body }) {
  const mainCwd = ctx.run.cwd;
  const requested = input.isolate ?? defaults.isolate ?? true;
  if (!requested) {
    const res = await body(mainCwd, mainCwd);
    res.history = [...(res.history ?? []), "isolate: 已禁用（isolate=false），在主线工作区直接执行"];
    return res;
  }
  if (!isCleanGitRepo(mainCwd)) {
    const res = await body(mainCwd, mainCwd);
    res.history = [...(res.history ?? []), "isolate: 非 git 仓库或工作区不干净，回退 in-place"];
    return res;
  }
  const base = gitOut(mainCwd, ["rev-parse", "HEAD"]).trim();
  const name = `${flowName}-${String(ctx.run.runId ?? "run").slice(0, 8)}`;
  let outcome;
  try {
    outcome = await ctx.withWorktree(name, async (ref) => {
      linkDependencyDirs(mainCwd, ref.path);
      const res = await body(ref.path, mainCwd);
      return { res, ref };
    });
  } catch (error) {
    const res = await body(mainCwd, mainCwd);
    res.history = [...(res.history ?? []), `isolate: worktree 创建失败（${String(error?.message ?? error).slice(0, 120)}），回退 in-place`];
    return res;
  }
  const { res, ref } = outcome;
  let applied = false;
  if (res.ok) {
    try {
      const { applied: count, ignoredApplied, ignoredSkipped } = applyWorktreeChanges(mainCwd, ref.path, base);
      applied = true;
      res.history = [...(res.history ?? []), `isolate: worktree 完成并应用 ${count} 个文件改动到主工作区（branch ${ref.branch}）`];
      if (ignoredApplied.length > 0) {
        res.history = [...res.history, `isolate: 同时应用了 .gitignore 命中的新文件：${ignoredApplied.slice(0, 10).join(", ")}`];
      }
      if (ignoredSkipped.length > 0) {
        res.history = [...res.history, `isolate: .gitignore 命中的文件已存在于主工作区或过大，未覆盖：${ignoredSkipped.slice(0, 10).join(", ")}`];
      }
    } catch (error) {
      res.ok = false;
      res.history = [...(res.history ?? []), `isolate: 应用 worktree 改动失败（${String(error?.message ?? error).slice(0, 200)}）`];
    }
  } else {
    res.history = [...(res.history ?? []), `isolate: 流程未通过，改动保留在 worktree（${ref.branch}）未应用回主工作区`];
  }
  res.worktree = { path: ref.path, branch: ref.branch, applied };
  return res;
}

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
      models: modelsSchema,
      parallel: { type: "boolean" },
      isolate: { type: "boolean" },
      approval: { type: "string", enum: ["never", "pre-fix", "final", "both"] },
      timeoutMs: { type: "integer", minimum: 60000, maximum: 1800000 },
      revertRed: { type: "string", enum: ["auto", "on", "off"] },
      gateProfile: { type: "string", enum: ["strict", "balanced"] },
      __implementation: { type: "string" },
    },
    ["task"],
  ),
  output: objectSchema(
    {
      ok: { type: "boolean" },
      mode: { type: "string" },
      rounds: { type: "integer" },
      worktree: worktreeSchema,
      rootCause: { type: "string" },
      changeSummary: { type: "string" },
      verify: verifySchema,
      review: reviewSchema,
      gate: gateSchema,
      checks: checksSchema,
      needsHuman: strings,
      implementation: { type: "string" },
      history: strings,
    },
    ["ok", "mode", "rounds", "implementation", "history"],
  ),
  async run(input, ctx) {
    const { run, withWorktree } = ctx;
    if (input.__lockHeld !== true) {
      const guard = resumeGuard(input);
      if (guard) return guardedFlowResult("fix", input, guard);
      const lock = acquireRepoLock(run.cwd, { runId: run.runId, flow: "fix" });
      if (!lock.ok) return guardedFlowResult("fix", input, `lock: ${lock.reason}`);
      try {
        return await fixFlow.run({ ...input, __lockHeld: true }, ctx);
      } finally {
        lock.release();
      }
    }
    if (input.__workCwd === undefined && typeof withWorktree === "function") {
      const isolate = input.isolate ?? safeProjectDefaults(run.cwd).isolate ?? true;
      if (isolate) {
        return await runWithIsolation({
          flowName: "fix",
          input,
          ctx,
          defaults: safeProjectDefaults(run.cwd),
          body: (workCwd, mainCwd) =>
            fixFlow.run({ ...input, __workCwd: workCwd, __mainCwd: mainCwd, isolate: false }, ctx),
        });
      }
    }
    const { agent, prompt, shell: rawShell, phase, log, parallel, checkpoint } = ctx;
    const { shell, stats: shellStats } = createShellTracker(rawShell);
    const cwd = input.__workCwd ?? run.cwd;
    const mainCwd = input.__mainCwd ?? run.cwd;
    const extra = contextBlock(input.context);
    const history = [];
    let needsHuman = [];
    let feedback = "";
    let rootCause = "";
    let changeSummary = "";
    let checksRecord = { changedFiles: [], revertRed: "not-run", reviewPaths: "not-run", testFilesTouched: [], controlFilesTouched: [] };
    const checksOut = () => ({
      ...checksRecord,
      shellCalls: shellStats.calls,
      shellMs: shellStats.ms,
      verifyRuns: shellStats.calls,
      gateRuns: shellStats.gateRuns,
    });
    const collectNeedsHuman = (items, label) => {
      for (const item of items ?? []) {
        const text = String(item ?? "").trim();
        if (!text) continue;
        const line = label ? `${label}: ${clip(text, 300)}` : clip(text, 300);
        if (!needsHuman.includes(line)) needsHuman.push(line);
      }
    };
    let baseline;
    let baselineSkip;
    let configBaseline;
    let maxRounds = 2;
    let actualMode = "full";
    let lastVerify;
    let lastReview;
    let lastGate;

    try {
      const defaults = readProjectDefaults(mainCwd);
      maxRounds = input.maxRounds ?? defaults.maxRounds ?? 2;
      const verifyCommand = input.verifyCommand ?? defaults.verifyCommand;
      const mode = input.mode ?? "auto";
      if (mode === "fast" && String(input.task ?? "").length > 600) {
        history.push("warn: fast 模式跳过调研，任务描述较长（>600 字）可能过大；建议 mode:auto/full 并拆分任务");
      }
      const models = input.models ?? defaults.models ?? {};
      const fanoutEnabled = input.parallel ?? defaults.parallel ?? false;
      const nodeTimeoutMs = input.timeoutMs ?? defaults.timeoutMs ?? NODE_TIMEOUT_MS;
      if (nodeTimeoutMs > NODE_TIMEOUT_MS) {
        history.push(`warn: timeoutMs=${nodeTimeoutMs} > 300000：单节点长跑易失控，优先拆分任务而不是调大超时`);
      }
      const approvalMode = input.approval ?? defaults.approval ?? "never";
      const revertRedMode = input.revertRed ?? defaults.revertRed ?? "auto";
      const gateProfile = input.gateProfile ?? defaults.gateProfile ?? "strict";
      if (gateProfile === "balanced") {
        history.push("warn: gateProfile=balanced（fixFlow 允许改测试文件，仍锁定控制文件；仅限受信项目显式配置；revert-red 仍运行）");
      }
      const needPreApproval = approvalMode === "pre-fix" || approvalMode === "both";
      const needFinalApproval = approvalMode === "final" || approvalMode === "both";
      let preApprovalDone = false;
      const files = repoFiles(cwd);
      const snapshot = files ? snapshotBaseline(cwd, files) : undefined;
      baseline = snapshot && !snapshot.skipped ? snapshot : undefined;
      baselineSkip = !files ? "非 git 仓库" : snapshot?.skipped;
      configBaseline = hashWorkflowConfigs(cwd);

      const engineerModel = modelFor(models, "engineer");
      const engineer = agent.create({
        name: "engineer",
        label: "Fix engineer",
        agentBot: "fullstack-engineer",
        timeoutMs: nodeTimeoutMs,
        ...(engineerModel ? { model: engineerModel } : {}),
      });

      const fixPrompt = (failure) =>
        prompt(
          `你是修复流程的实现节点，工作目录：${cwd}。

缺陷描述：
{task}{extra}

{diagnose}{failure}

要求：
1. 用最小改动修掉根因，不做无关重构，不顺手改格式或相邻代码。
2. 只改必要文件；${gateProfile === "balanced" ? "本项目 gateProfile=balanced：允许按任务需要更新测试文件，但仍**禁止修改测试控制文件（package.json 等）与 .pi/ 配置**（被改动会被门禁直接判失败）。" : "**禁止修改测试文件、测试控制文件（package.json 等）与 .pi/ 配置**（被改动会被门禁直接判失败）。"}
3. 开工前先判断范围：如果包含多个独立子目标/多文件批量改动/需要全量测试或全量渲染，不要一口气全做；只完成当前最小可验证闭环，并在回复中列出剩余拆分。
4. 实现阶段只跑最小定向测试/构建；单条 shell 命令预计超过 120 秒或需要全量渲染/全量验收时不要执行，直接交给宿主/后续任务。
5. 回复里说明：改动了哪些文件、每处改动的理由、还剩什么风险。`,
          {
            task: input.task,
            extra,
            diagnose: rootCause ? `诊断报告：\n${rootCause}\n` : "",
            failure: failureBlock(failure),
          },
        );

      const reviewPrompt = (verify, focus = "") =>
        prompt(
          `{base}{focus}

机器核对的改动文件清单：
{files}

验证结论与机器核对（JSON）：
{verify}`,
          {
            base: reviewerInstructions(cwd, input.task, clip(changeSummary, 3000), extra),
            focus: focus ? `\n\n本次审查视角：${focus}` : "",
            files: checksRecord.changedFiles.length > 0 ? checksRecord.changedFiles.join(", ") : "(基线不可用或未改动)",
            verify: JSON.stringify({ verify: verify ?? null, checks: checksOut() }),
          },
        );

      const reviewStep = async (label, verify) => {
        phase(`review ${label}`);
        const review = await runReviewFanout({
          agent,
          parallel,
          enabled: fanoutEnabled,
          label,
          buildPrompt: (focus) => reviewPrompt(verify, focus),
          model: modelFor(models, "review"),
          retries: 1,
          timeoutMs: nodeTimeoutMs,
        });
        const pathCheck = validateBlockers(review.blockers, cwd);
        checksRecord.reviewPaths =
          pathCheck.unresolved.length > 0
            ? `invalid:${pathCheck.unresolved.length}/${pathCheck.total}`
            : `ok(${pathCheck.resolved}/${pathCheck.total})`;
        collectNeedsHuman(review.needsHuman, "review");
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
        actualMode = "fast";
        if (needPreApproval && !preApprovalDone) {
          preApprovalDone = true;
          const okPre = await approvalGate({
            checkpoint,
            name: "approve-before-write",
            promptText: "是否允许按当前方案修改代码？",
            context: { task: input.task, model: "fast", plan: "fast path 直接修复" },
            history,
          });
          if (!okPre) {
            return {
              ok: false,
              mode: "fast",
              rounds: 0,
              rootCause: "(写入前审批未通过，详见 history)",
              checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
              implementation: IMPLEMENTATION,
              history,
            };
          }
        }
        phase("fix (fast)");
        changeSummary = String(await engineer.send(fixPrompt(""), { timeoutMs: nodeTimeoutMs }));
        const machine = await runMachineChecks({ cwd, baseline, baselineSkip, verifyCommand, shell, lockTests: gateProfile !== "balanced", lockControl: true, configBaseline, gateTimeoutMs: 600000, revertRedMode, gateStats: shellStats });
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
            if (needFinalApproval) {
              const okFinal = await approvalGate({
                checkpoint,
                name: "approve-final",
                promptText: "是否接受本次改动？",
                context: {
                  task: input.task,
                  changedFiles: checksRecord.changedFiles,
                  gateExitCode: machine.gate?.exitCode ?? null,
                  review: review.review?.summary ?? "",
                },
                history,
              });
              if (!okFinal) {
                return {
                  ok: false,
                  mode: "fast",
                  rounds: 1,
                  rootCause: "(最终审批被拒绝)",
                  ...(changeSummary ? { changeSummary } : {}),
                  ...(machine.gate ? { gate: machine.gate } : {}),
                  review: review.review,
                  checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
                  implementation: IMPLEMENTATION,
                  history,
                };
              }
            }
            history.push("fast: passed");
            return {
              ok: true,
              mode: "fast",
              rounds: 1,
              ...(changeSummary ? { changeSummary } : {}),
              ...(machine.gate ? { gate: machine.gate } : {}),
              review: review.review,
              checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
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
        actualMode = "full";
        log("fast path 未通过，升级到全流程");
        if (baseline) {
          const undone = restoreBaseline(cwd, baseline);
          const touched = undone.restored.length + undone.removed.length;
          if (touched > 0) {
            history.push(`fast: 已将 ${touched} 个文件回滚到基线，再进入全流程诊断`);
            feedback = [feedback, `注意：升级全流程前已把 ${touched} 个文件回滚到基线，当前磁盘是基线状态；忽略 fast 轮的旧改动，重新诊断与修复。`]
              .filter(Boolean)
              .join("\n");
          }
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
4. 不确定的地方写进 assumptions，不要猜成事实。
5. 只有阻塞且无法自行解决时才写 blocked（会立即终止流程交人工）；需要人工确认但不阻塞的写 needsHuman（流程会带入结果但继续按推荐执行）。`,
          { cwd, task: input.task, extra, failure: failureBlock(feedback) },
        ),
        {
          label: "Diagnose",
          agentBot: "troubleshooter",
          outputSchema: diagnoseSchema,
          timeoutMs: nodeTimeoutMs,
          retries: 1,
          ...(modelFor(models, "diagnose") ? { model: modelFor(models, "diagnose") } : {}),
        },
      );
      rootCause = `${diagnose.rootCause}\n证据：${(diagnose.evidence ?? []).join("; ")}\n修复方案：${diagnose.fixPlan}`;
      collectNeedsHuman(diagnose.needsHuman, "diagnose");
      if ((diagnose.blocked ?? []).length > 0) {
        collectNeedsHuman(diagnose.blocked, "diagnose.blocked");
        history.push(`blocked: diagnose — ${clip((diagnose.blocked ?? []).join("; "), 500)}`);
        return {
          ok: false,
          mode: actualMode,
          rounds: 0,
          rootCause,
          ...(lastGate ? { gate: lastGate } : {}),
          checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
          implementation: IMPLEMENTATION,
          history,
        };
      }
      log(`诊断完成：${clip(diagnose.rootCause, 300)}`);

      let roundsDone = 0;
      let lastFailureSig = "";
      const repeatedFailure = (round, feedbackText) => {
        const sig = `${feedbackText}\n#${[...(checksRecord.changedFiles ?? [])].sort().join(",")}`;
        if (sig === lastFailureSig) {
          history.push(`round ${round}: no-progress（连续两轮失败反馈与改动文件一致，提前停止）`);
          log(`第 ${round} 轮重复失败且无改动，提前停止`);
          return true;
        }
        lastFailureSig = sig;
        return false;
      };

      for (let round = 1; round <= maxRounds; round += 1) {
        roundsDone = round;
        if (round === 1 && needPreApproval && !preApprovalDone) {
          preApprovalDone = true;
          const okPre = await approvalGate({
            checkpoint,
            name: "approve-before-write",
            promptText: "是否允许按诊断方案修改代码？",
            context: { task: input.task, plan: rootCause },
            history,
          });
          if (!okPre) {
            return {
              ok: false,
              mode: "full",
              rounds: 0,
              rootCause,
              checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
              implementation: IMPLEMENTATION,
              history,
            };
          }
        }
        phase(`fix ${round}`);
        changeSummary = String(await engineer.send(fixPrompt(feedback), { timeoutMs: nodeTimeoutMs }));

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
4. 不要修改测试文件；测试文件改动会被门禁判定失败。
5. 需要人工确认但不阻塞的写进 needsHuman（流程会汇总，但仍按你的 passed 结论继续）。`,
            {
              cwd,
              task: input.task,
              change: clip(changeSummary, 3000),
              rootCause,
              gateHint: verifyCommand ? `\n\n项目校验命令：${verifyCommand}（宿主会另行独立执行）` : "",
            },
          ),
          {
            label: `Verify ${round}`,
            agentBot: "qa",
            outputSchema: verifySchema,
            timeoutMs: nodeTimeoutMs,
            retries: 1,
            ...(modelFor(models, "verify") ? { model: modelFor(models, "verify") } : {}),
          },
        );

        collectNeedsHuman(lastVerify?.needsHuman, "verify");
        const machine = await runMachineChecks({ cwd, baseline, baselineSkip, verifyCommand, shell, lockTests: gateProfile !== "balanced", lockControl: true, configBaseline, gateTimeoutMs: 600000, revertRedMode, gateStats: shellStats });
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
          if (repeatedFailure(round, feedback)) break;
          continue;
        }

        const review = await reviewStep(String(round), lastVerify);
        lastReview = review.review;
        if (!review.clean) {
          feedback = review.feedbackText;
          history.push(`round ${round}: review failed — ${clip(feedback, 500)}`);
          log(`第 ${round} 轮审查未通过`);
          if (repeatedFailure(round, feedback)) break;
          continue;
        }
        if (needFinalApproval) {
          const okFinal = await approvalGate({
            checkpoint,
            name: "approve-final",
            promptText: "是否接受本次修改？",
            context: {
              task: input.task,
              changedFiles: checksRecord.changedFiles,
              gateExitCode: lastGate?.exitCode ?? null,
              review: review.review?.summary ?? "",
              needsHuman: needsHuman.slice(0, 5),
            },
            history,
          });
          if (!okFinal) {
            return {
              ok: false,
              mode: "full",
              rounds: round,
              rootCause: diagnose.rootCause,
              ...(changeSummary ? { changeSummary } : {}),
              verify: lastVerify,
              review: review.review,
              ...(lastGate ? { gate: lastGate } : {}),
              checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
              implementation: IMPLEMENTATION,
              history,
            };
          }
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
          checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
          implementation: IMPLEMENTATION,
          history,
        };
      }

      return {
        ok: false,
        mode: "full",
        rounds: roundsDone,
        rootCause,
        ...(changeSummary ? { changeSummary } : {}),
        ...(lastVerify ? { verify: lastVerify } : {}),
        ...(lastReview ? { review: lastReview } : {}),
        ...(lastGate ? { gate: lastGate } : {}),
        checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
        implementation: IMPLEMENTATION,
        history,
      };
    } catch (error) {
      return {
        ok: false,
        mode: actualMode,
        rounds: 0,
        rootCause: rootCause || "(流程异常中止，未完成诊断)",
        ...(changeSummary ? { changeSummary } : {}),
        ...(lastVerify ? { verify: lastVerify } : {}),
        ...(lastReview ? { review: lastReview } : {}),
        ...(lastGate ? { gate: lastGate } : {}),
        checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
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
      models: modelsSchema,
      parallel: { type: "boolean" },
      isolate: { type: "boolean" },
      approval: { type: "string", enum: ["never", "pre-fix", "final", "both"] },
      timeoutMs: { type: "integer", minimum: 60000, maximum: 1800000 },
      revertRed: { type: "string", enum: ["auto", "on", "off"] },
      __implementation: { type: "string" },
    },
    ["task"],
  ),
  output: objectSchema(
    {
      ok: { type: "boolean" },
      mode: { type: "string" },
      rounds: { type: "integer" },
      worktree: worktreeSchema,
      summary: { type: "string" },
      changeSummary: { type: "string" },
      research: researchSchema,
      verify: verifySchema,
      review: reviewSchema,
      ui: uiSchema,
      gate: gateSchema,
      checks: checksSchema,
      needsHuman: strings,
      implementation: { type: "string" },
      history: strings,
    },
    ["ok", "mode", "rounds", "implementation", "history"],
  ),
  async run(input, ctx) {
    const { run, withWorktree } = ctx;
    if (input.__lockHeld !== true) {
      const guard = resumeGuard(input);
      if (guard) return guardedFlowResult("feature", input, guard);
      const lock = acquireRepoLock(run.cwd, { runId: run.runId, flow: "feature" });
      if (!lock.ok) return guardedFlowResult("feature", input, `lock: ${lock.reason}`);
      try {
        return await featureFlow.run({ ...input, __lockHeld: true }, ctx);
      } finally {
        lock.release();
      }
    }
    if (input.__workCwd === undefined && typeof withWorktree === "function") {
      const isolate = input.isolate ?? safeProjectDefaults(run.cwd).isolate ?? true;
      if (isolate) {
        return await runWithIsolation({
          flowName: "feature",
          input,
          ctx,
          defaults: safeProjectDefaults(run.cwd),
          body: (workCwd, mainCwd) =>
            featureFlow.run({ ...input, __workCwd: workCwd, __mainCwd: mainCwd, isolate: false }, ctx),
        });
      }
    }
    const { agent, prompt, shell: rawShell, phase, log, parallel, checkpoint } = ctx;
    const { shell, stats: shellStats } = createShellTracker(rawShell);
    const cwd = input.__workCwd ?? run.cwd;
    const mainCwd = input.__mainCwd ?? run.cwd;
    const extra = contextBlock(input.context);
    const history = [];
    let needsHuman = [];
    let feedback = "";
    let changeSummary = "";
    let checksRecord = { changedFiles: [], revertRed: "not-run", reviewPaths: "not-run", testFilesTouched: [], controlFilesTouched: [] };
    const checksOut = () => ({
      ...checksRecord,
      shellCalls: shellStats.calls,
      shellMs: shellStats.ms,
      verifyRuns: shellStats.calls,
      gateRuns: shellStats.gateRuns,
    });
    const collectNeedsHuman = (items, label) => {
      for (const item of items ?? []) {
        const text = String(item ?? "").trim();
        if (!text) continue;
        const line = label ? `${label}: ${clip(text, 300)}` : clip(text, 300);
        if (!needsHuman.includes(line)) needsHuman.push(line);
      }
    };
    let research;
    let baseline;
    let baselineSkip;
    let configBaseline;
    let maxRounds = 2;
    let reportedMode = "full";
    let lastVerify;
    let lastReview;
    let lastUi;
    let lastGate;

    try {
      const defaults = readProjectDefaults(mainCwd);
      maxRounds = input.maxRounds ?? defaults.maxRounds ?? 2;
      const verifyCommand = input.verifyCommand ?? defaults.verifyCommand;
      const ui = input.ui ?? defaults.ui ?? false;
      const mode = input.mode ?? "auto";
      if (mode === "fast" && String(input.task ?? "").length > 600) {
        history.push("warn: fast 模式跳过调研，任务描述较长（>600 字）可能过大；建议 mode:auto/full 并拆分任务");
      }
      const models = input.models ?? defaults.models ?? {};
      const fanoutEnabled = input.parallel ?? defaults.parallel ?? false;
      const nodeTimeoutMs = input.timeoutMs ?? defaults.timeoutMs ?? NODE_TIMEOUT_MS;
      if (nodeTimeoutMs > NODE_TIMEOUT_MS) {
        history.push(`warn: timeoutMs=${nodeTimeoutMs} > 300000：单节点长跑易失控，优先拆分任务而不是调大超时`);
      }
      const approvalMode = input.approval ?? defaults.approval ?? "never";
      const revertRedMode = input.revertRed ?? defaults.revertRed ?? "auto";
      const needPreApproval = approvalMode === "pre-fix" || approvalMode === "both";
      const needFinalApproval = approvalMode === "final" || approvalMode === "both";
      let preApprovalDone = false;
      const files = repoFiles(cwd);
      const snapshot = files ? snapshotBaseline(cwd, files) : undefined;
      baseline = snapshot && !snapshot.skipped ? snapshot : undefined;
      baselineSkip = !files ? "非 git 仓库" : snapshot?.skipped;
      configBaseline = hashWorkflowConfigs(cwd);

      // fast 需要 verifyCommand，否则跳过调研换来的只是无门禁流程
      const effectiveMode = mode === "fast" && !verifyCommand ? "full" : mode;
      reportedMode = effectiveMode === "fast" ? "fast" : "full";
      if (mode === "fast" && !verifyCommand) {
        history.push("fast 需要 verifyCommand（没有任何确定性门禁），已降级为 full");
      }

      if (effectiveMode !== "fast") {
        phase("research");
        const researchPrompt = (focus) =>
          `你是新功能流程的调研节点，只做调研，不改代码。

工作目录：${cwd}

需求：
${input.task}${extra}${focus ? `\n\n本次视角：${focus}` : ""}

要求：
1. 定位需求会碰到的模块与文件（路径 + 行号），说明现有实现模式与契约（函数签名 / 接口 / 数据结构）。
2. 找出项目现有的约定与边界（代码风格、错误处理、状态管理方式）。
3. 找出可运行的测试入口与命令，区分最小定向命令与宿主全量验收命令。
4. 列出风险与需要确认的开放问题，不确定的写进 openQuestions。
5. 检索范围限定在相关模块/文件；禁止全仓逐文件扫描或重复 grep，先读已有决策/计划/差异文件。
6. 只有阻塞且无法自行解决（缺关键权限/凭据/环境）才写 blocked（会立即终止流程）；需要人工确认但不阻塞的写 needsHuman。
7. 如果需求明显超出单节点（多个独立子系统/批量多页资产/需要全量渲染或全量验收），在 openQuestions 中给出拆分建议与推荐执行顺序。`;
        const researchOptions = {
          label: "Research",
          agentBot: "researcher",
          outputSchema: researchSchema,
          timeoutMs: nodeTimeoutMs,
          retries: 1,
          ...(modelFor(models, "research") ? { model: modelFor(models, "research") } : {}),
        };
        if (fanoutEnabled && typeof parallel === "function") {
          const pair = await parallel("research", {
            code: () =>
              agent(
                researchPrompt("代码定位：相关模块/文件、现有契约与约定、测试入口与命令"),
                researchOptions,
              ),
            risks: () =>
              agent(
                researchPrompt("风险视角：改动影响面、边界与回归风险、现有测试盲区、开放问题"),
                researchOptions,
              ),
          });
          research = mergeResearchPair(pair.code, pair.risks);
        } else {
          research = await agent(researchPrompt(""), researchOptions);
        }
        log(`调研完成：${clip(research.summary, 300)}`);
        collectNeedsHuman(research.openQuestions, "research.openQuestions");
        collectNeedsHuman(research.needsHuman, "research");
        if ((research.blocked ?? []).length > 0) {
          collectNeedsHuman(research.blocked, "research.blocked");
          history.push(`blocked: research — ${clip((research.blocked ?? []).join("; "), 500)}`);
          return {
            ok: false,
            mode: reportedMode,
            rounds: 0,
            research,
            ...(lastGate ? { gate: lastGate } : {}),
            checks: checksOut(),
            ...(needsHuman.length ? { needsHuman } : {}),
            implementation: IMPLEMENTATION,
            history,
          };
        }
      }

      const engineerModel = modelFor(models, "engineer");
      const engineer = agent.create({
        name: "engineer",
        label: "Feature engineer",
        agentBot: "fullstack-engineer",
        timeoutMs: nodeTimeoutMs,
        ...(engineerModel ? { model: engineerModel } : {}),
      });

      let roundsDone = 0;
      let lastFailureSig = "";
      const repeatedFailure = (round, feedbackText) => {
        const sig = `${feedbackText}\n#${[...(checksRecord.changedFiles ?? [])].sort().join(",")}`;
        if (sig === lastFailureSig) {
          history.push(`round ${round}: no-progress（连续两轮失败反馈与改动文件一致，提前停止）`);
          log(`第 ${round} 轮重复失败且无改动，提前停止`);
          return true;
        }
        lastFailureSig = sig;
        return false;
      };

      for (let round = 1; round <= maxRounds; round += 1) {
        roundsDone = round;
        if (round === 1 && needPreApproval && !preApprovalDone) {
          preApprovalDone = true;
          const okPre = await approvalGate({
            checkpoint,
            name: "approve-before-write",
            promptText: "是否允许按调研方案开始实现？",
            context: { task: input.task, plan: research?.summary ?? "" },
            history,
          });
          if (!okPre) {
            return {
              ok: false,
              mode: reportedMode,
              rounds: 0,
              ...(research ? { research } : {}),
              checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
              implementation: IMPLEMENTATION,
              history,
            };
          }
        }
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
3. 迭代阶段只跑最小定向测试/构建；禁止在实现阶段反复运行全量测试、全量渲染（如全页 gate/xcodebuild/check.sh --full）或宿主 verifyCommand（全量验收由宿主/QA 统一执行一次）。
4. 单条 shell 命令预计超过 120 秒或需要全量渲染/全量验收时不要自己执行，直接说明交给宿主/后续任务；遇到缺盘/缺素材等环境限制立即记录风险并走最简可验证路径，不要长时间硬扛 workaround。
5. 任务过大（>3 个独立子目标、多页批量资产、多种全量验收）时不要硬扛：只完成当前最小可验证子任务，在回复中写清剩余拆分与下一步。
6. 回复里说明：改动了哪些文件、每处改动的理由、还剩什么风险。`,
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
1. 宿主会在你之后独立执行 verifyCommand；不要重复运行 verifyCommand、全量测试或全量渲染。只运行与改动最相关的定向测试 / 类型检查 / lint 或最小复现，贴出实际命令与关键输出；同一命令不要重复跑。
2. 只有相关检查全部通过、且新功能确实实现时，才 passed=true。
3. failures 每条写清「命令 + 失败要点」，最多 5 条。
4. 总 shell 调用尽量 ≤8 条；若已有宿主/上轮验证证据可直接引用，不要重复造证据。
5. 需要人工确认但不阻塞的写进 needsHuman（流程会汇总，但仍按你的 passed 结论继续）。`,
            {
              cwd,
              task: input.task,
              change: clip(changeSummary, 3000),
              tests: (research?.testCommands ?? []).join("; ") || "(未提供)",
              gateHint: verifyCommand ? `\n\n项目校验命令：${verifyCommand}（宿主会另行独立执行）` : "",
            },
          ),
          {
            label: `Verify ${round}`,
            agentBot: "qa",
            outputSchema: verifySchema,
            timeoutMs: nodeTimeoutMs,
            retries: 1,
            ...(modelFor(models, "verify") ? { model: modelFor(models, "verify") } : {}),
          },
        );

        collectNeedsHuman(lastVerify?.needsHuman, "verify");
        const machine = await runMachineChecks({ cwd, baseline, baselineSkip, verifyCommand, shell, lockTests: false, lockControl: false, configBaseline, gateTimeoutMs: 600000, revertRedMode, gateStats: shellStats });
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
          if (repeatedFailure(round, feedback)) break;
          continue;
        }

        phase(`review ${round}`);
        const featureReviewPrompt = (focus) =>
          prompt(
            `{base}{focus}

机器核对的改动文件清单：
{files}

验证结论与机器核对（JSON）：
{verify}`,
            {
              base: reviewerInstructions(cwd, input.task, clip(changeSummary, 3000), extra),
              focus: focus ? `\n\n本次审查视角：${focus}` : "",
              files: checksRecord.changedFiles.length > 0 ? checksRecord.changedFiles.join(", ") : "(基线不可用或未改动)",
              verify: JSON.stringify({ verify: lastVerify ?? null, checks: checksOut() }),
            },
          );
        lastReview = await runReviewFanout({
          agent,
          parallel,
          enabled: fanoutEnabled,
          label: String(round),
          buildPrompt: (focus) => featureReviewPrompt(focus),
          model: modelFor(models, "review"),
          retries: 1,
          timeoutMs: nodeTimeoutMs,
        });
        collectNeedsHuman(lastReview.needsHuman, "review");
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
          if (repeatedFailure(round, feedback)) break;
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
2. 只有界面行为符合需求时 pass=true；issues 写明具体现象与所在组件。
3. 需要人工确认但不阻塞的写进 needsHuman。`,
              { cwd, task: input.task, change: clip(changeSummary, 3000) },
            ),
            {
              label: `UI ${round}`,
              agentBot: "ui-operator",
              outputSchema: uiSchema,
              timeoutMs: nodeTimeoutMs,
              retries: 1,
              ...(modelFor(models, "ui") ? { model: modelFor(models, "ui") } : {}),
            },
          );
          collectNeedsHuman(lastUi.needsHuman, "ui");
          if (!lastUi.pass) {
            feedback = `UI 验证未通过：${lastUi.summary}\n${(lastUi.issues ?? []).map((issue) => `- ${issue}`).join("\n")}`;
            history.push(`round ${round}: ui failed — ${clip(feedback, 500)}`);
            log(`第 ${round} 轮 UI 验证未通过`);
            if (repeatedFailure(round, feedback)) break;
            continue;
          }
        }

        if (needFinalApproval) {
          const okFinal = await approvalGate({
            checkpoint,
            name: "approve-final",
            promptText: "是否接受本次新功能改动？",
            context: {
              task: input.task,
              changedFiles: checksRecord.changedFiles,
              gateExitCode: lastGate?.exitCode ?? null,
              review: lastReview.summary ?? "",
              needsHuman: needsHuman.slice(0, 5),
            },
            history,
          });
          if (!okFinal) {
            return {
              ok: false,
              mode: reportedMode,
              rounds: round,
              ...(changeSummary ? { changeSummary } : {}),
              ...(research ? { research } : {}),
              verify: lastVerify,
              review: lastReview,
              ...(lastUi ? { ui: lastUi } : {}),
              ...(lastGate ? { gate: lastGate } : {}),
              checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
              implementation: IMPLEMENTATION,
              history,
            };
          }
        }
        history.push(`round ${round}: passed`);
        return {
          ok: true,
          mode: reportedMode,
          rounds: round,
          summary: lastReview.summary,
          ...(changeSummary ? { changeSummary } : {}),
          ...(research ? { research } : {}),
          verify: lastVerify,
          review: lastReview,
          ...(lastUi ? { ui: lastUi } : {}),
          ...(lastGate ? { gate: lastGate } : {}),
          checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
          implementation: IMPLEMENTATION,
          history,
        };
      }

      return {
        ok: false,
        mode: reportedMode,
        rounds: roundsDone,
        ...(changeSummary ? { changeSummary } : {}),
        ...(research ? { research } : {}),
        ...(lastVerify ? { verify: lastVerify } : {}),
        ...(lastReview ? { review: lastReview } : {}),
        ...(lastUi ? { ui: lastUi } : {}),
        ...(lastGate ? { gate: lastGate } : {}),
        checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
        implementation: IMPLEMENTATION,
        history,
      };
    } catch (error) {
      return {
        ok: false,
        mode: reportedMode,
        rounds: 0,
        ...(changeSummary ? { changeSummary } : {}),
        ...(research ? { research } : {}),
        ...(lastVerify ? { verify: lastVerify } : {}),
        ...(lastReview ? { review: lastReview } : {}),
        ...(lastUi ? { ui: lastUi } : {}),
        ...(lastGate ? { gate: lastGate } : {}),
        checks: checksOut(),
          ...(needsHuman.length ? { needsHuman } : {}),
        implementation: IMPLEMENTATION,
        history: [...history, `error: ${clip(String(error?.message ?? error), 500)}`],
      };
    } finally {
      if (baseline) rmSync(baseline.dir, { recursive: true, force: true });
    }
  },
};


// ---------------------------------------------------------------------------
// nativePipelineFlow — pi-eink native client 剩余工作流水线
// ---------------------------------------------------------------------------

const NATIVE_TASK_TIMEOUT_MS = 1200000;
const NATIVE_VERIFY_TIMEOUT_MS = 600000;

const NATIVE_BOTS = {
  B: "native-backend-engineer",
  I1: "native-ios-ui-engineer",
  I2: "native-ios-platform-engineer",
  M: "native-macos-engineer",
  Q: "native-qa-release",
};

const NATIVE_BOUNDARIES = {
  B: "只改 viewer/**、extensions/eink-bridge.ts、docs/NATIVE_API_V1.md、viewer/test_*.py、scripts/gates/g1_api_e2e.py、g6_real_bridge.py、相关 CI；不改 client/**、不改现有 Web/e-ink 行为。",
  I1: "只改 client/Apps/Shared 的 UI/卡片/Composer/Session/Settings/Localization/相关 UITests；不要改 project.yml、Info.plist、PiApp.xcodeproj、PiKit 公开接口（需要时在交付说明标记由 I2 接线）。",
  I2: "只改 client/Apps/Shared 的平台集成文件/AppModel/PiApp/AppBackground、client/project.yml、Info.plist、nuevas扩展 target 与 xcodegen 产物；project.yml/Info.plist 由你单写者修改。",
  M: "只改 client/Apps/Shared/MacShell.swift、PiApp.swift/HomeView 的 #if os(macOS) 部分、macOS 专属新文件与 docs/NATIVE_CLIENT_PLAN 对应状态；不得破坏 iOS build。",
  Q: "只改 scripts/gates/**、scripts/native_gate.sh、scripts/native_device_gate.sh、client/Apps/UITests/**、docs/NATIVE_GATES.md、CHANGELOG.md 等 QA/发布资产；不修改生产业务逻辑（发现缺陷回报，由对应工作流修）。",
};

/** 内置任务清单：按 docs/NATIVE_CLIENT_PLAN.md §剩余工作分工与最优开发计划。 */
export const NATIVE_PIPELINE_TASKS = [
  {
    id: "B-OPENAPI-CI", wave: "w1", workstream: "B",
    title: "OpenAPI/JSON Schema 与原生 CI 门禁",
    task: "为 /api/v1 补齐独立 OpenAPI/JSON Schema 契约文件与 fixture 校验测试（覆盖 devices/projects/sessions/snapshot/actions/SSE 关键字段），并添加 .github/workflows/native.yml 运行 viewer tests、ruff、PiKit swift test、iOS/macOS build；不改变现有 API 行为，保留现有 417 viewer tests 全绿。",
    verifyCommand: "cd viewer && python3 -m unittest test_api && ruff check viewer/",
  },
  {
    id: "I1-WORKFLOW-CARD", wave: "w1", workstream: "I1",
    title: "Workflow 富卡（phase 树/点阵动画/5s/折叠）",
    task: "将 client/Apps/Shared/CardsView.swift 的 WorkflowsCardView 对齐 Web 移动端：完整 phase 树/每条 agent 详情、3×3 点阵运行指示（原生动画，Reduce Motion 静态）、运行中时长 5s 桶、折叠与更多计数；补充/更新 XCUITest 或单元断言并在 docs/NATIVE_CLIENT_PLAN 标记状态。",
    verifyCommand: "cd client && xcodegen generate && xcodebuild -project PiApp.xcodeproj -scheme PiApp-iOS -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.5' -derivedDataPath /tmp/pi-pipeline-ios CODE_SIGNING_ALLOWED=NO build",
  },
  {
    id: "I1-PARITY-UI", wave: "w1", workstream: "I1",
    title: "subagent/bg/通知卡 parity + 语法高亮 + 外部链接/相机/Files/拖放",
    task: "逐项核对并补齐与 Web 移动端的差异：subagent/bg/background-task-notification 卡片全字段与折叠、代码块语法高亮、外部链接用系统浏览器打开、相机拍摄与 Files/拖放导入（PhotosPicker 已有）；更新对应本地化与 UITests/文档状态。",
    verifyCommand: "cd client && xcodegen generate && xcodebuild -project PiApp.xcodeproj -scheme PiApp-iOS -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.5' -derivedDataPath /tmp/pi-pipeline-ios CODE_SIGNING_ALLOWED=NO build",
  },
  {
    id: "I1-ADAPTIVE-A11Y", wave: "w1", workstream: "I1",
    title: "iPad/小屏/横屏自适应 + 无障碍与视觉打磨",
    task: "精修 iPad/小屏/横屏/分栏布局与键盘避让；补齐 VoiceOver 标签/动作、Dynamic Type 边界、对比度、Reduce Motion、触觉反馈与空态/错误态/加载细节；更新无障碍/布局 UITests 与文档状态。",
    verifyCommand: "cd client && xcodegen generate && xcodebuild -project PiApp.xcodeproj -scheme PiApp-iOS -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.5' -derivedDataPath /tmp/pi-pipeline-ios CODE_SIGNING_ALLOWED=NO build",
  },
  {
    id: "M-DESKTOP", wave: "w1", workstream: "M",
    title: "macOS 侧栏/多窗口/窗口恢复/完整菜单快捷键/拖放",
    task: "在 MacShell/PiApp/HomeView(Session) 的 macOS 分支实现 NavigationSplitView 侧栏/主从布局、多窗口与窗口恢复、工具栏、完整菜单/快捷键、焦点/硬件键盘、拖放/剪贴板；保持 iOS build 通过；不能实现的部分明确记录并更新文档状态。",
    verifyCommand: "cd client && xcodegen generate && xcodebuild -project PiApp.xcodeproj -scheme PiApp-macOS -destination 'platform=macOS' -derivedDataPath /tmp/pi-pipeline-mac CODE_SIGNING_ALLOWED=NO build",
  },
  {
    id: "B-APNS-PUSH", wave: "w2", workstream: "B", requires: ["apns"],
    title: "APNs 服务端设备注册/发送/去重/静默推送",
    task: "实现 /api/v1/devices/push 注册/注销、APNs HTTP/2 发送（读取 ~/.pi/eink/apns 配置或环境变量，不硬编码密钥）、审批/ask/后台任务完成事件去重触发、静默推送唤醒；增加 G1/单测与 docs/NATIVE_API_V1 契约；不能提供凭据时实现代码与 mock 单测并明确真机未验证。",
    verifyCommand: "cd viewer && python3 -m unittest test_api && ruff check viewer/",
  },
  {
    id: "I2-APNS-NOTIFY", wave: "w2", workstream: "I2", requires: ["apns"],
    title: "APNs 客户端注册/权限/通知分类/静默唤醒/通知动作",
    task: "实现 iOS UNUserNotificationCenter 权限引导、APNs 设备 token 注册到 /devices/push、通知分类与 approve/deny/stop 动作、静默推送唤醒同步、点击通知深链进会话；保证 iOS/macOS 构建并补 XCUITest/单测/文档。",
    verifyCommand: "cd client && xcodegen generate && xcodebuild -project PiApp.xcodeproj -scheme PiApp-iOS -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.5' -derivedDataPath /tmp/pi-pipeline-ios CODE_SIGNING_ALLOWED=NO build",
  },
  {
    id: "I2-SHARE-EXT-WIDGETS", wave: "w2", workstream: "I2", requires: ["app-group"],
    title: "Share Extension + App Intents/主屏快捷 + Live Activities/Widgets",
    task: "增加 Share Extension（文本/URL/图片分享进 pi 会话，App Group 共享与 piapp://compose 深链）、App Intents/主屏快捷操作、Live Activities/灵动岛与 WidgetKit（运行中状态/最近会话/快捷新建）；配置 App Group 与 xcodegen target，保证 iOS/macOS 构建并更新文档/测试。",
    verifyCommand: "cd client && xcodegen generate && xcodebuild -project PiApp.xcodeproj -scheme PiApp-iOS -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.5' -derivedDataPath /tmp/pi-pipeline-ios CODE_SIGNING_ALLOWED=NO build",
  },
  {
    id: "M-SPARKLE", wave: "w2", workstream: "M",
    title: "Sparkle 2 自动更新 + 公证 DMG + 首启",
    task: "集成 Sparkle 2（SPM 或 vendor）、EdDSA appcast 生成/校验脚本与首启引导、Developer ID 公证 DMG 构建脚本与文档；保证 macOS/iOS 构建通过，更新 docs/NATIVE_CLIENT_PLAN 状态。",
    verifyCommand: "cd client && xcodegen generate && xcodebuild -project PiApp.xcodeproj -scheme PiApp-macOS -destination 'platform=macOS' -derivedDataPath /tmp/pi-pipeline-mac CODE_SIGNING_ALLOWED=NO build",
  },
  {
    id: "Q-DEVICE-MATRIX", wave: "w2", workstream: "Q",
    title: "真机矩阵/弱网/长会话压测 + 无障碍全审 + 安全审查/隐私清单",
    task: "补充真机/G5 检查清单与自动化覆盖（中文 IME 组合输入、键盘避让、HEIC 相册选图、弱网/蜂窝切换、长会话压测、iPad/小屏、触觉），完成 VoiceOver/Dynamic Type/对比度/Reduce Motion 全审、安全审查（日志脱敏/ATS）、Privacy Manifest 与商店素材清单；更新 docs/NATIVE_GATES 未验证/已验证状态。",
  },
  {
    id: "Q-TESTFLIGHT-APPSTORE", wave: "w3", workstream: "Q", requires: ["testflight"],
    title: "TestFlight 两轮内测 + App Store 提交",
    task: "生成 Archive/app-store-connect IPA，使用 App Store Connect API Key 上传 TestFlight，组织两轮内测修复与 App Store 元数据/隐私政策/截图提交；更新 docs/NATIVE_GATES 记录日志与版本。",
  },
];

const nativeTaskResultSchema = objectSchema(
  {
    id: { type: "string" },
    workstream: { type: "string" },
    ok: { type: "boolean" },
    rounds: { type: "integer" },
    summary: { type: "string" },
    verifySummary: { type: "string" },
    reviewSummary: { type: "string" },
    gateExitCode: { type: "integer" },
    gateMs: { type: "integer" },
    needsHuman: strings,
    history: strings,
  },
  ["id", "workstream", "ok", "rounds", "history"],
);

const nativePipelineInput = objectSchema(
  {
    wave: { type: "string", enum: ["w1", "w2", "w3", "all"] },
    workstream: { type: "string", enum: ["B", "I1", "I2", "M", "Q", "all"] },
    task: { type: "string", minLength: 1 },
    verifyCommand: { type: "string" },
    finalVerifyCommand: { type: "string" },
    maxRounds: { type: "integer", minimum: 1, maximum: 5 },
    capabilities: { type: "array", items: { type: "string" } },
    stopOnFailure: { type: "boolean" },
    dryRun: { type: "boolean" },
    taskIds: strings,
    isolate: { type: "boolean" },
    __implementation: { type: "string" },
  },
  [],
);

const nativePipelineOutput = objectSchema(
  {
    ok: { type: "boolean" },
    wave: { type: "string" },
    workstream: { type: "string" },
    dryRun: { type: "boolean" },
    plan: strings,
    blocked: strings,
    results: { type: "array", items: nativeTaskResultSchema },
    shellCalls: { type: "integer" },
    shellMs: { type: "integer" },
    verifyRuns: { type: "integer" },
    gateRuns: { type: "integer" },
    worktree: worktreeSchema,
    implementation: { type: "string" },
    history: strings,
  },
  ["ok", "wave", "workstream", "results", "implementation", "history"],
);

export const nativePipelineFlow = {
  description:
    "pi-eink 原生客户端剩余开发流水线：按 wave/workstream 从内置任务目录选择任务（或自定义 task），每个任务由对应专业 agent bot 实现 → qa 验证 → 确定性门禁 → code-reviewer 审查（路径机器核对），失败回退重做最多 maxRounds 轮；支持 capabilities 门槛（apns/app-group/testflight）、dryRun 计划与 finalVerifyCommand 波次总门禁。",
  input: nativePipelineInput,
  output: nativePipelineOutput,
  async run(input, ctx) {
    const { run, withWorktree } = ctx;
    if (input.__lockHeld !== true) {
      const guard = resumeGuard(input);
      if (guard) return guardedFlowResult("native", input, guard);
      if (input.dryRun === true) return await nativePipelineFlow.run({ ...input, __lockHeld: true }, ctx);
      const lock = acquireRepoLock(run.cwd, { runId: run.runId, flow: "native" });
      if (!lock.ok) return guardedFlowResult("native", input, `lock: ${lock.reason}`);
      try {
        return await nativePipelineFlow.run({ ...input, __lockHeld: true }, ctx);
      } finally {
        lock.release();
      }
    }
    if (input.__workCwd === undefined && typeof withWorktree === "function" && input.dryRun !== true) {
      const isolate = input.isolate ?? safeProjectDefaults(run.cwd).isolate ?? true;
      if (isolate) {
        return await runWithIsolation({
          flowName: "native",
          input,
          ctx,
          defaults: safeProjectDefaults(run.cwd),
          body: (workCwd, mainCwd) =>
            nativePipelineFlow.run({ ...input, __workCwd: workCwd, __mainCwd: mainCwd, isolate: false }, ctx),
        });
      }
    }
    const { agent, prompt, shell: rawShell, phase, log } = ctx;
    const { shell, stats: shellStats } = createShellTracker(rawShell);
    const cwd = input.__workCwd ?? run.cwd;
    const mainCwd = input.__mainCwd ?? run.cwd;
    const defaults = safeProjectDefaults(mainCwd);
    const wave = input.wave ?? "w1";
    const workstream = input.workstream ?? "all";
    const maxRounds = input.maxRounds ?? defaults.maxRounds ?? 2;
    const capabilities = new Set((input.capabilities ?? []).map(String));
    const history = [];
    const blocked = [];

    const botFor = (ws) => NATIVE_BOTS[ws] ?? "native-ios-ui-engineer";
    let tasks;
    if (input.task) {
      const ws = workstream === "all" ? "I1" : workstream;
      tasks = [{ id: "CUSTOM", wave: "custom", workstream: ws, title: "custom task", task: input.task }];
    } else {
      tasks = NATIVE_PIPELINE_TASKS.filter(
        (t) => (wave === "all" || t.wave === wave) && (workstream === "all" || t.workstream === workstream),
      );
      if (Array.isArray(input.taskIds) && input.taskIds.length > 0) {
        const wanted = new Set(input.taskIds.map(String));
        tasks = tasks.filter((t) => wanted.has(t.id));
      }
    }
    if (tasks.length === 0) {
      history.push("no tasks matched wave/workstream");
      return { ok: true, wave, workstream, plan: [], blocked, results: [], implementation: IMPLEMENTATION, history };
    }
    const runnable = [];
    for (const task of tasks) {
      const missing = (task.requires ?? []).filter((need) => !capabilities.has(need));
      if (missing.length > 0) {
        blocked.push(`${task.id}: missing capability ${missing.join(",")}`);
        continue;
      }
      runnable.push(task);
    }
    const plan = runnable.map((t) => `${t.wave}/${t.workstream}/${t.id}: ${t.title}`);
    if (input.dryRun) {
      return {
        ok: true, wave, workstream, dryRun: true, plan, blocked, results: [],
        implementation: IMPLEMENTATION, history: blocked.length ? [`blocked: ${blocked.join("; ")}`] : [],
      };
    }
    if (runnable.length === 0) {
      return {
        ok: blocked.length === 0, wave, workstream, plan, blocked, results: [],
        implementation: IMPLEMENTATION, history: [`blocked: ${blocked.join("; ")}`],
      };
    }

    const results = [];
    let allOk = blocked.length === 0;
    let gateRuns = 0;
    const nativeGateTimeout = Math.max(600000, NATIVE_TASK_TIMEOUT_MS);

    try {
    for (const task of runnable) {
      const ws = task.workstream;
      const bot = task.bot ?? botFor(ws);
      const boundaries = NATIVE_BOUNDARIES[ws] ?? "";
      const taskVerify = input.verifyCommand ?? task.verifyCommand;
      const engineer = agent.create({
        name: `engineer-${task.id}`,
        label: `${ws} engineer ${task.id}`,
        agentBot: bot,
        timeoutMs: NATIVE_TASK_TIMEOUT_MS,
      });
      let taskOk = false;
      let rounds = 1;
      let feedback = "";
      let changeSummary = "";
      let lastVerify;
      let lastReview;
      let lastGate;
      const taskHistory = [];
      const taskNeedsHuman = [];
      const collectTaskNeeds = (items, label) => {
        for (const item of items ?? []) {
          const text = String(item ?? "").trim();
          if (!text) continue;
          const line = `${label}: ${clip(text, 300)}`;
          if (!taskNeedsHuman.includes(line)) taskNeedsHuman.push(line);
        }
      };

      for (let round = 1; round <= maxRounds; round += 1) {
        rounds = round;
        phase(`${task.id} implement ${round}`);
        changeSummary = String(
          await engineer.send(
            prompt(
              `你是 pi-eink 原生客户端开发流水线的实现节点，工作目录：{cwd}。

工作流：{ws}；任务：{title}（{id}）
任务说明：
{task}

文件/职责边界：
{boundaries}
{failure}
要求：
1. 先读 docs/NATIVE_CLIENT_PLAN.md §剩余工作分工与最优开发计划 与相关代码；改动必须遵守上述边界，不顺手改无关文件。
2. 先补/更新能覆盖本次行为的测试或门禁断言（红→绿；禁止削弱既有测试/门禁），再实现功能；完成后运行你负责的验证命令，确保总门禁不被破坏。
3. 不执行 git commit/push；不要把测试/文档写成未验证的结论；如遇缺少凭据/能力（.p8、App Group、TestFlight 等）实现可用代码与 mock 测试，并在交付说明写清“真机未验证”的具体项。
4. 回复：改动文件清单、测试/门禁结果、未完成/未验证项、风险。`,
              {
                cwd,
                ws,
                title: task.title,
                id: task.id,
                task: task.task,
                boundaries,
                failure: failureBlock(feedback),
              },
            ),
            { timeoutMs: NATIVE_TASK_TIMEOUT_MS },
          ),
        );

        phase(`${task.id} verify ${round}`);
        lastVerify = await agent(
          prompt(
            `你是验证节点，只读验证，不要修改代码。工作目录：{cwd}

任务：{title}（{id}）
改动说明：
{change}

要求：
1. 运行与该改动相关的测试/构建/lint（至少覆盖新增/修改行为）；贴实际命令与关键输出。
2. 只有真实运行且全部通过才 passed=true；不要臆测。
3. failures 写清命令+失败要点（最多 5 条）。
4. 补充/确认测试文件是否覆盖新行为，以及是否有未验证项。`,
            { cwd, title: task.title, id: task.id, change: clip(changeSummary, 3000) },
          ),
          { label: `QA ${task.id}`, agentBot: "qa", outputSchema: verifySchema, timeoutMs: NATIVE_VERIFY_TIMEOUT_MS, retries: 1 },
        );

        collectTaskNeeds(lastVerify?.needsHuman, "verify");
        let gateOk = true;
        lastGate = undefined;
        if (taskVerify) {
          gateRuns += 1;
          lastGate = await runGate(shell, taskVerify, nativeGateTimeout);
          gateOk = lastGate.exitCode === 0;
        }

        phase(`${task.id} review ${round}`);
        lastReview = await agent(
          prompt(
            `你是代码审查员，审查本次改动（可运行 git diff/读文件/跑轻量命令，不要修改文件）。工作目录：{cwd}

任务：{title}（{id}）
实现节点摘要：
{change}

QA 结果：
{qa}

门禁命令：{gateCommand}
门禁结果：{gateResult}

要求：检查正确性/安全性/契约/边界/测试覆盖与文档真实性；给出 pass、blockers（必须 相对路径:行号 且文件存在）、warnings、summary。`,
            {
              cwd,
              title: task.title,
              id: task.id,
              change: clip(changeSummary, 2500),
              qa: JSON.stringify(lastVerify),
              gateCommand: taskVerify ?? "(none)",
              gateResult: lastGate ? JSON.stringify({ exitCode: lastGate.exitCode, output: clip(lastGate.output, 1200) }) : "(none)",
            },
          ),
          { label: `Review ${task.id}`, agentBot: "code-reviewer", outputSchema: reviewSchema, timeoutMs: NATIVE_VERIFY_TIMEOUT_MS, retries: 1 },
        );
        collectTaskNeeds(lastReview?.needsHuman, "review");
        const pathCheck = validateBlockers(lastReview.blockers, cwd);
        const reviewClean = lastReview.pass && (lastReview.blockers ?? []).length === 0 && pathCheck.unresolved.length === 0;
        if (lastVerify.passed && gateOk && reviewClean) {
          taskOk = true;
          taskHistory.push(`round ${round}: passed`);
          break;
        }
        const lines = [buildFeedback(lastVerify, lastGate && !gateOk ? { failures: [`确定性门禁 ${taskVerify} 退出码 ${lastGate.exitCode}`] } : undefined, lastReview)];
        if (pathCheck.unresolved.length > 0) {
          lines.push(`审查 blocker 引用了无法核对的路径（必须写 相对路径:行号 且文件存在）：\n- ${pathCheck.unresolved.join("\n- ")}`);
        }
        feedback = lines.filter(Boolean).join("\n");
        taskHistory.push(`round ${round}: failed — ${clip(feedback, 500)}`);
        history.push(`${task.id} round ${round}: failed — ${clip(feedback, 300)}`);
      }

      const summary = taskOk ? clip(changeSummary, 1500) : `failed after ${rounds} round(s)`;
      const result = {
        id: task.id,
        workstream: ws,
        ok: taskOk,
        rounds,
        summary,
        ...(lastVerify?.summary ? { verifySummary: String(lastVerify.summary) } : {}),
        ...(lastReview?.summary ? { reviewSummary: String(lastReview.summary) } : {}),
        ...(lastGate ? { gateExitCode: lastGate.exitCode, gateMs: lastGate.durationMs } : {}),
        ...(taskNeedsHuman.length ? { needsHuman: taskNeedsHuman } : {}),
        history: taskHistory,
      };
      results.push(result);
      if (!taskOk) {
        allOk = false;
        history.push(`${task.id}: failed`);
        if (input.stopOnFailure ?? true) break;
      } else {
        log(`${task.id} passed`);
      }
    }

    if (allOk && input.finalVerifyCommand) {
      phase("final verify");
      gateRuns += 1;
      const finalGate = await runGate(shell, input.finalVerifyCommand, nativeGateTimeout);
      if (finalGate.exitCode !== 0) {
        allOk = false;
        history.push(`final verify failed (${input.finalVerifyCommand}): ${clip(finalGate.output, 1500)}`);
      } else {
        history.push(`final verify passed (${input.finalVerifyCommand})`);
      }
    }
    if (blocked.length > 0 && !input.dryRun) allOk = false;
    } catch (error) {
      allOk = false;
      history.push(`error: ${clip(String(error?.message ?? error), 500)}`);
    }
    return {
      ok: allOk,
      wave,
      workstream,
      ...(input.dryRun ? { dryRun: true } : {}),
      plan,
      ...(blocked.length ? { blocked } : {}),
      results,
      shellCalls: shellStats.calls,
      shellMs: shellStats.ms,
      verifyRuns: shellStats.calls,
      gateRuns,
      implementation: IMPLEMENTATION,
      history,
    };
  },
};

export const expertWorkflowsExtension = {
  source: import.meta.url,
  version: WORKFLOW_VERSION,
  headline: "Expert fix/feature workflows with agent-bot binding",
  functions: { fixFlow, featureFlow, nativePipelineFlow },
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

/** 预算兜底：调用方漏传 budget 时给三条固定流程注入默认预算（P0）。 */
export function registerBudgetHook(pi) {
  if (!pi || typeof pi.on !== "function") return;
  pi.on("tool_call", async (event, ctx) => {
    if (event?.toolName !== "workflow") return undefined;
    injectDefaultBudget(event.input, ctx?.cwd);
    stampResumeGuard(event.input, ctx?.cwd);
    return undefined;
  });
}

export default function extension(pi) {
  registerWorkflowExtension(expertWorkflowsExtension);
  registerBudgetHook(pi);
}

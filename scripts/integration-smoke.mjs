#!/usr/bin/env node
/**
 * 真实集成 smoke：用真实 pi/workflow 运行验证关键泛化能力（会消耗少量模型 token）。
 * 覆盖：
 * 1) 保存脚本 scriptPath 通过引擎 preflight 并真实运行（fanout-audit.js）
 * 2) bot 工具/skills 按会话能力过滤 + 缺失提示（真实子 agent）
 * 3) skills: inherit 在真实子 agent 中加载 skills 目录
 * 4) gateProfile=balanced 真实 fixFlow 允许更新测试文件且仍跑 revert-red / 控制文件锁
 * 5) eval 缺少 go 时在花钱前明确退出 2（不消耗 token）
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_HOME = join(homedir(), ".pi/workflows");
const USER_AGENTS = join(homedir(), ".pi/agent/agents");
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "smoke",
  GIT_AUTHOR_EMAIL: "smoke@test",
  GIT_COMMITTER_NAME: "smoke",
  GIT_COMMITTER_EMAIL: "smoke@test",
};

function makeRepo(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-wf-smoke-")));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: dir, stdio: "ignore", env: GIT_ENV });
  return dir;
}

function findRunDir(cwd, startedAt) {
  const projectsDir = join(WORKFLOW_HOME, "projects");
  if (!existsSync(projectsDir)) return undefined;
  const hash = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
  let best;
  for (const project of readdirSync(projectsDir).filter((name) => name.endsWith(`-${hash}`))) {
    const sessionsDir = join(projectsDir, project, "sessions");
    if (!existsSync(sessionsDir)) continue;
    for (const session of readdirSync(sessionsDir)) {
      const runsDir = join(sessionsDir, session, "runs");
      if (!existsSync(runsDir)) continue;
      for (const run of readdirSync(runsDir)) {
        const dir = join(runsDir, run);
        const summaryPath = join(dir, "summary.json");
        if (!existsSync(summaryPath)) continue;
        const mtimeMs = statSync(summaryPath).mtimeMs;
        if (mtimeMs < startedAt - 5000) continue;
        if (!best || mtimeMs > best.mtimeMs) best = { dir, mtimeMs };
      }
    }
  }
  return best?.dir;
}

function runPi(prompt, cwd, timeoutMs = 240000) {
  return new Promise((resolvePromise) => {
    const child = spawn("pi", ["-p", "--no-session", prompt], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr, timedOut });
    });
  });
}

async function runWorkflow(name, cwd, spec) {
  const workflowArgs = { ...(spec.args ?? {}) };
  const parts = [
    `用 workflow 工具以 foreground: true 运行一次 workflow。`,
    `name 写 ${JSON.stringify(name)}`,
    spec.scriptPath !== undefined ? `scriptPath 写 ${JSON.stringify(spec.scriptPath)}` : `script 写 ${JSON.stringify(spec.script)}`,
    `args 写 ${JSON.stringify(workflowArgs)}`,
    spec.budget ? `budget 写 ${JSON.stringify(spec.budget)}` : null,
    `跑完后只回复 DONE，不要自己改代码，不要解释。`,
  ].filter(Boolean);
  const startedAt = Date.now();
  const piRun = await runPi(parts.join("，"), cwd, spec.timeoutMs ?? 240000);
  if (piRun.timedOut) throw new Error(`${name}: pi timeout`);
  const runDir = findRunDir(cwd, startedAt);
  if (!runDir) throw new Error(`${name}: no run dir; pi exit=${piRun.code}; stderr=${piRun.stderr.slice(-800)}`);
  const result = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8"));
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8"));
  return { runDir, result, state, piRun };
}

const results = [];
async function scenario(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - started, detail });
    console.log(`PASS ${name} (${Date.now() - started}ms)${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, detail: String(error?.message ?? error) });
    console.log(`FAIL ${name}: ${String(error?.message ?? error)}`);
  }
}

const tempBots = [];
function installTempBot(name, content) {
  const file = join(USER_AGENTS, `${name}.md`);
  writeFileSync(file, content);
  tempBots.push(file);
  return name;
}

try {
  // 1) 保存脚本真实 launch（scriptPath + preflight）
  await scenario("saved-script fanout-audit real launch", async () => {
    const repo = makeRepo({ "note.txt": "value=42\n" });
    try {
      mkdirSync(join(repo, ".pi/workflows"), { recursive: true });
      cpSync(join(ROOT, "workflows/fanout-audit.js"), join(repo, ".pi/workflows/fanout-audit.js"));
      const { result, state, runDir } = await runWorkflow("smoke-saved-script", repo, {
        scriptPath: ".pi/workflows/fanout-audit.js",
        args: { items: ["note.txt"], question: "读取 note.txt 并回答 value 是多少，只回复数字", synthesize: false },
        budget: { tokens: { soft: 80000, hard: 160000 }, agentLaunches: { soft: 2, hard: 4 } },
      });
      assert.equal(state.state, "completed", `run state=${state.state} error=${JSON.stringify(state.error)}`);
      assert.equal(result.items, 1);
      assert.equal(result.reports.length, 1);
      assert.match(String(result.reports[0].report), /42/);
      return `reports=${result.reports.length} run=${runDir.split("/").pop()}`;
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 2) 能力协商：缺失工具/skill 自动剔除并提示，不失败
  await scenario("capability filtering real agent", async () => {
    installTempBot(
      "smoke-cap-bot",
      "---\nname: smoke-cap-bot\ntools: read, bash, nonexistent_mcp_tool\nskills: missing-smoke-skill\n---\n# Capability Bot\n只回复 OK，不要调用不存在的工具。\n",
    );
    const repo = makeRepo({ "note.txt": "x\n" });
    try {
      const { result, state } = await runWorkflow("smoke-capability", repo, {
        script: 'const answer = await agent("只回复 OK", { agentBot: "smoke-cap-bot", timeoutMs: 120000 }); return { ok: true, answer };',
        args: { task: "capability smoke" },
        budget: { tokens: { soft: 80000, hard: 160000 }, agentLaunches: { soft: 1, hard: 3 } },
      });
      assert.equal(state.state, "completed");
      assert.equal(result.ok, true);
      const agentState = state.agents[0];
      assert.ok(agentState.tools.includes("read") && agentState.tools.includes("bash"), `tools=${agentState.tools}`);
      assert.ok(!agentState.tools.includes("nonexistent_mcp_tool"));
      assert.match(agentState.systemPrompt, /缺少 bot 声明工具：nonexistent_mcp_tool/);
      assert.match(agentState.systemPrompt, /缺少 bot 声明 skill：missing-smoke-skill/);
      assert.ok(!agentState.systemPrompt.includes("<available_skills>"), "default should not load skills catalog");
      return `tools=${agentState.tools.join(",")} promptChars=${agentState.systemPrompt.length}`;
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 3) skills: inherit 真实加载 skills 目录
  await scenario("skills inherit real agent", async () => {
    installTempBot(
      "smoke-inherit-bot",
      "---\nname: smoke-inherit-bot\ntools: read, bash\nskills: inherit\n---\n# Inherit Bot\n只回复 OK。\n",
    );
    const repo = makeRepo({ "note.txt": "x\n" });
    try {
      const { result, state } = await runWorkflow("smoke-inherit", repo, {
        script: 'const answer = await agent("只回复 OK", { agentBot: "smoke-inherit-bot", timeoutMs: 120000 }); return { ok: true, answer };',
        args: { task: "skills inherit smoke" },
        budget: { tokens: { soft: 120000, hard: 240000 }, agentLaunches: { soft: 1, hard: 3 } },
      });
      assert.equal(state.state, "completed");
      assert.equal(result.ok, true);
      const agentState = state.agents[0];
      assert.match(agentState.systemPrompt, /<available_skills>/);
      const count = (agentState.systemPrompt.match(/<skill>/g) ?? []).length;
      assert.ok(count > 0, `expected inherited skills; promptChars=${agentState.systemPrompt.length}`);
      return `skills=${count} promptChars=${agentState.systemPrompt.length}`;
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 4) gateProfile=balanced 真实 fixFlow：允许改测试且仍跑 revert-red / 控制锁
  await scenario("gateProfile balanced real fixFlow", async () => {
    const repo = makeRepo({
      "package.json": '{"name":"smoke-balanced","private":true,"type":"module","scripts":{"test":"node --test"}}\n',
      "src/a.js": "export const a = 1;\n",
      "src/a.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { a } from "./a.js";\ntest("a is 1", () => { assert.equal(a, 1); });\n',
    });
    try {
      const { result, state } = await runWorkflow("smoke-balanced", repo, {
        script: "return await fixFlow(args)",
        args: {
          task: "把 src/a.js 的导出常量 a 从 1 改为 2，并同步把 src/a.test.js 中的断言从 1 改为 2（本项目允许更新测试文件）。",
          verifyCommand: "npm test",
          maxRounds: 1,
          mode: "full",
          gateProfile: "balanced",
        },
        timeoutMs: 300000,
      });
      assert.equal(state.state, "completed", `state=${state.state}`);
      assert.equal(result.ok, true, `history=${(result.history ?? []).join(" | ")}`);
      assert.ok(result.checks.testFilesTouched.includes("src/a.test.js"), `checks=${JSON.stringify(result.checks)}`);
      assert.equal(result.checks.revertRed, "red-ok");
      assert.equal((result.checks.controlFilesTouched ?? []).length, 0);
      assert.match((result.history ?? []).join("\n"), /gateProfile=balanced/);
      return `mode=${result.mode} revert=${result.checks.revertRed} testsTouched=${result.checks.testFilesTouched.join(",")}`;
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 5) eval 缺依赖预检（不调用模型）
  await scenario("eval missing go precheck", async () => {
    const goPath = spawnSync("sh", ["-c", "command -v go"], { encoding: "utf8" }).stdout.trim();
    let pathEnv = process.env.PATH ?? "";
    if (goPath) {
      const goDir = dirname(goPath);
      pathEnv = pathEnv.split(":").filter((dir) => dir !== goDir).join(":") || "/usr/bin:/bin";
    }
    const r = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/eval.mjs"), "--only=fix-go-off-by-one", "--repeat=1"],
      { cwd: ROOT, env: { ...process.env, PATH: pathEnv }, encoding: "utf8" },
    );
    assert.equal(r.status, 2, `expected exit 2, got ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /缺少 eval 依赖可执行文件：go/);
    return "exit=2 blocked before LLM";
  });
} finally {
  for (const file of tempBots) rmSync(file, { force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== integration smoke: ${results.length - failed.length}/${results.length} passed ===`);
if (failed.length > 0) process.exit(1);

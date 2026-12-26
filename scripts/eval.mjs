#!/usr/bin/env node
/**
 * evals 执行器：金标夹具 → 真跑 workflow → 记录 ok/rounds/tokens/cost/机器门禁结论 → 与基线比对。
 *
 * 用法：
 *   node scripts/eval.mjs                       # 跑全部 case（每条 1 次），与 baseline.json 比对回归
 *   node scripts/eval.mjs --repeat=3            # 每条跑 3 次，算 pass@1 与成本/轮数均值
 *   node scripts/eval.mjs --only=fix-cache-number-key,feature-chunk
 *   node scripts/eval.mjs --args='{"parallel":false}'   # 给所有 case 追加 workflow 入参（A/B 用）
 *   node scripts/eval.mjs --concurrency=3       # 并行 case 数（默认 1，并发会触发 provider 节流）
 *   node scripts/eval.mjs --update-baseline     # 跑完把本次结果写成 evals/baseline.json
 *   node scripts/eval.mjs --keep                # 保留临时工作目录
 *
 * 每条 case 用 `pi -p --no-session` 在夹具临时目录里启动 workflow（foreground: true），
 * 然后从 ~/.pi/workflows 读取该 run 的 result.json / summary.json / state.json。
 *
 * 门禁语义（回归式）：
 * - 基线里已经稳定通过（passAt1 == 1）的 case，现在 < 1 → 回归
 * - 总体 passRate 比基线下降超过 0.10 → 回归
 * - 中位成本超基线 50% / 平均成本超 100% / 平均轮数比基线高 0.5 → 回归（仅全量且基线非 stale 时比较）
 * 基线本身 passRate 可以 < 1（能力 backlog），不因此判失败。
 */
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
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const CASES_FILE = join(ROOT, "evals", "cases", "cases.json");
const FIXTURES = join(ROOT, "evals", "fixtures");
const RUNS_DIR = join(ROOT, "evals", "runs");
const BASELINE = join(ROOT, "evals", "baseline.json");

// 严格参数解析：未知/缺值直接退出，避免拼错时静默按全量跑（费钱）
const BOOL_FLAGS = new Set(["update-baseline", "keep"]);
const VALUE_FLAGS = new Set(["only", "repeat", "concurrency", "timeout", "home", "args"]);
const flags = new Set();
const values = {};
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") ? (eq >= 0 ? arg.slice(2, eq) : arg.slice(2)) : null;
    if (!name) {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
    if (BOOL_FLAGS.has(name)) {
      if (eq >= 0) {
        console.error(`--${name} 不接受值`);
        process.exit(2);
      }
      flags.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      console.error(`未知参数：--${name}`);
      process.exit(2);
    }
    let val;
    if (eq >= 0) val = arg.slice(eq + 1);
    else {
      val = argv[++i];
      if (val === undefined || val.startsWith("--")) {
        console.error(`--${name} 缺少值`);
        process.exit(2);
      }
    }
    values[name] = val;
  }
}
const flag = (name) => flags.has(name);
const value = (name, fallback) => values[name] ?? fallback;
const positiveInt = (name, fallback, { min = 1 } = {}) => {
  const raw = value(name, undefined);
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min) {
    console.error(`--${name} 需要整数（>=${min}），收到：${raw}`);
    process.exit(2);
  }
  return num;
};

const only = value("only", "").split(",").map((id) => id.trim()).filter(Boolean);
const repeat = positiveInt("repeat", 1);
// 默认串行：并发多份 workflow 会触发 provider 节流，单个 attempt 可能挂几十分钟
const concurrency = positiveInt("concurrency", 1);
const timeoutMs = positiveInt("timeout", 600000);
const workflowHome = value("home", join(homedir(), ".pi", "workflows"));
// --args='{"parallel":false}'：给所有 case 追加 workflow 入参（A/B 对比 parallel/isolate/models）
let overrideArgs = {};
{
  const rawArgs = value("args", undefined);
  if (rawArgs !== undefined) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("必须是 JSON 对象");
      overrideArgs = parsed;
    } catch (error) {
      console.error(`--args 需要 JSON 对象：${error.message}`);
      process.exit(2);
    }
  }
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "pi-eval",
  GIT_AUTHOR_EMAIL: "eval@local",
  GIT_COMMITTER_NAME: "pi-eval",
  GIT_COMMITTER_EMAIL: "eval@local",
};

function git(cwd, ...gitArgs) {
  execFileSync("git", gitArgs, { cwd, stdio: "ignore", env: GIT_ENV });
}

const median = (values) => {
  const sorted = values.filter((v) => typeof v === "number").sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};

/** 找到本次 attempt 的 run 目录：projects/<slug>-<sha256(realpath(cwd))[:12]>/sessions/*!/runs/* */
function findRunDir(cwd, startedAt) {
  const projectsDir = join(workflowHome, "projects");
  const hash = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
  if (!existsSync(projectsDir)) return undefined;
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

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** 统计子 agent 自身工具调用（从 run state 的 agentSessions 对应 session jsonl 解析）。 */
function scanAgentToolStats(runDir) {
  const state = readJson(join(runDir, "state.json"), {});
  let agentToolCalls = 0;
  let agentBashCalls = 0;
  let agentBashDuplicate = 0;
  const seen = new Map();
  for (const ref of state.agentSessions ?? []) {
    const file = ref?.locator?.sessionFile;
    if (typeof file !== "string" || !file) continue;
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const content = entry?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type !== "toolCall" || typeof block.name !== "string") continue;
        agentToolCalls += 1;
        if (block.name !== "bash") continue;
        agentBashCalls += 1;
        const cmd = String(block.arguments?.command ?? block.arguments?.cmd ?? "").trim();
        if (!cmd) continue;
        const count = (seen.get(cmd) ?? 0) + 1;
        seen.set(cmd, count);
        if (count === 2) agentBashDuplicate += 1;
      }
    }
  }
  return { agentToolCalls, agentBashCalls, agentBashDuplicate };
}

const activeChildren = new Set();

/** 杀掉 pi 及其子进程组（workflow 会再 spawn 子 agent 进程，单独 kill 父进程会留下孤儿）。 */
function killChildTree(child, signal = "SIGKILL") {
  if (!child || !child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // 进程组可能已退出
    }
  }
  try {
    child.kill(signal);
  } catch {
    // 已退出
  }
}

let signalHandlersInstalled = false;
function installSignalCleanup() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  const handle = (signal) => {
    for (const child of activeChildren) killChildTree(child);
    try {
      cleanupPartial();
    } catch {
      // ignore
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", () => handle("SIGINT"));
  process.on("SIGTERM", () => handle("SIGTERM"));
  process.on("SIGHUP", () => handle("SIGHUP"));
}

/** 异步跑 pi（spawn 才能让 --concurrency 真正并行；超时杀整个进程组）。 */
function runPi(prompt, cwd, timeout) {
  installSignalCleanup();
  return new Promise((resolve) => {
    // stdin 必须 ignore：spawn 默认给 stdin 一个 pipe，pi -p 会等 stdin EOF 而挂住
    // detached: true 让 pi 及其子 agent 落到独立进程组，超时/取消时可以整组 SIGKILL。
    const child = spawn("pi", ["-p", "--no-session", prompt], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({ ...result, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child, "SIGKILL");
    }, timeout);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish({ status: -1, signal: null, error }));
    child.on("close", (code, signal) => finish({ status: code, signal }));
  });
}

/** 跑一次 case 的一次 attempt。 */
async function runAttempt(caseDef) {
  const fixture = join(FIXTURES, caseDef.id);
  if (!existsSync(fixture)) throw new Error(`缺少夹具：${fixture}`);
  const workDir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), `pi-wf-eval-${caseDef.id}-`)));
  cpSync(fixture, workDir, { recursive: true });
  git(workDir, "init", "-q");
  git(workDir, "add", "-A");
  git(workDir, "commit", "-qm", "fixture baseline");

  const workflowArgs = {
    task: caseDef.task,
    verifyCommand: "npm test",
    maxRounds: caseDef.maxRounds ?? 2,
    ...(caseDef.args ?? {}),
    ...overrideArgs,
  };
  const scriptSource = typeof caseDef.script === "string"
    ? caseDef.script
    : `return await ${caseDef.workflow}(args)`;
  const prompt =
    `用 workflow 工具以 foreground: true 运行一次 workflow。` +
    `script 写 ${JSON.stringify(scriptSource)}，name 写 "eval-${caseDef.id}"，` +
    `args 写 ${JSON.stringify(workflowArgs)}。` +
    `跑完后只回复 DONE，不要自己改代码，不要解释。`;

  const startedAt = Date.now();
  const piRun = await runPi(prompt, workDir, timeoutMs);
  const spawnMissing = piRun.error?.code === "ENOENT";
  const timedOut = !spawnMissing && (piRun.timedOut || piRun.signal === "SIGKILL");

  const runDir = findRunDir(workDir, startedAt);
  let attempt;
  if (!runDir) {
    attempt = {
      ok: null,
      verdict: "fail",
      mode: null,
      rounds: null,
      tokens: null,
      costUsd: null,
      durationMs: null,
      agentLaunches: null,
      gateExitCode: null,
      checks: null,
      implementation: null,
      agentToolCalls: null,
      agentBashCalls: null,
      agentBashDuplicate: null,
      history: [],
      timedOut: Boolean(timedOut),
      error: `${spawnMissing ? "找不到 pi 可执行文件（PATH 里没有 pi）" : timedOut ? `attempt 超时（>${Math.round(timeoutMs / 1000)}s，已 SIGKILL）` : `未找到 run 记录（pi exit=${piRun?.status}）`}。stderr/stdout:\n${(piRun?.stderr || piRun?.stdout || "").slice(-1500)}`,
    };
  } else {
    const result = readJson(join(runDir, "result.json"), undefined);
    const summary = readJson(join(runDir, "summary.json"), {});
    const toolStats = scanAgentToolStats(runDir);
    const ok = result?.ok ?? null;
    // 负例（expectOk=false）必须是真的被门禁/结构性阻塞拦住，而不是崩溃/超时/审批失败导致的 ok=false
    // exitCode -1 是 shell 桥超时/启动失败的归一值，不算真实门禁失败
    const gateCode = result?.gate?.exitCode;
    const gateFailed = typeof gateCode === "number" && gateCode > 0;
    const crashed = (result?.history ?? []).some((line) => /^error:/.test(String(line)));
    const blockedEscalation = (result?.history ?? []).some((line) => /^blocked:/.test(String(line)));
    const qaRejected = result?.verify?.passed === false || result?.review?.pass === false;
    // 负例：真实门禁失败 / 结构性 blocked / QA·Review 明确判定未完成（且非 crash、非门禁 shell -1 超时）
    const verdict = caseDef.expectOk
      ? ok === true
      : ok === false && !crashed && gateCode !== -1 && (gateFailed || blockedEscalation || qaRejected);
    attempt = {
      ok,
      verdict: verdict ? "pass" : "fail",
      mode: result?.mode ?? null,
      rounds: result?.rounds ?? null,
      tokens: summary.usage?.tokens ?? null,
      costUsd: summary.usage?.costUsd ?? null,
      durationMs: summary.usage?.durationMs ?? null,
      agentLaunches: summary.usage?.agentLaunches ?? null,
      gateExitCode: result?.gate?.exitCode ?? null,
      checks: result?.checks ?? null,
      implementation: result?.implementation ?? null,
      ...toolStats,
      worktree: result?.worktree ?? null,
      history: result?.history ?? [],
      runId: runDir.split("/").at(-1),
    };
    if (attempt.verdict !== "pass") {
      attempt.detail = {
        verify: result?.verify?.summary?.slice(0, 400),
        review: result?.review?.summary?.slice(0, 400),
        gate: result?.gate?.output?.slice(-400),
      };
    }
  }
  if (!flag("keep")) rmSync(workDir, { recursive: true, force: true });
  return attempt;
}

function aggregateCase(caseDef, attempts) {
  const done = attempts.filter((a) => a.ok !== null);
  const matches = attempts.filter((a) => a.verdict === "pass").length;
  const avg = (key) => {
    const values = done.map((a) => a[key]).filter((v) => typeof v === "number");
    return values.length ? values.reduce((x, y) => x + y, 0) / values.length : null;
  };
  const rounds = done.map((a) => a.rounds).filter((v) => typeof v === "number");
  const variance = rounds.length > 1 ? rounds.reduce((total, r) => total + (r - rounds.reduce((x, y) => x + y, 0) / rounds.length) ** 2, 0) / (rounds.length - 1) : 0;
  return {
    id: caseDef.id,
    workflow: caseDef.workflow,
    expectedOk: caseDef.expectOk,
    attempts: attempts.length,
    matches,
    passAt1: attempts.length ? matches / attempts.length : 0,
    avgRounds: avg("rounds") === null ? null : Number(avg("rounds").toFixed(2)),
    medianRounds: median(rounds),
    roundsVariance: Number(variance.toFixed(3)),
    avgTokens: avg("tokens") === null ? null : Math.round(avg("tokens")),
    avgCostUsd: avg("costUsd") === null ? null : Number(avg("costUsd").toFixed(4)),
    medianCostUsd: median(done.map((a) => a.costUsd)),
    avgDurationMs: avg("durationMs") === null ? null : Math.round(avg("durationMs")),
    avgAgentToolCalls: avg("agentToolCalls") === null ? null : Math.round(avg("agentToolCalls")),
    avgAgentBashCalls: avg("agentBashCalls") === null ? null : Math.round(avg("agentBashCalls")),
    avgAgentBashDuplicate: avg("agentBashDuplicate") === null ? null : Math.round(avg("agentBashDuplicate")),
    modes: [...new Set(done.map((a) => a.mode).filter(Boolean))],
    implementations: [...new Set(done.map((a) => a.implementation).filter(Boolean))],
    attemptsDetail: attempts,
  };
}

function summarize(cases) {
  const attempts = cases.flatMap((c) => c.attemptsDetail);
  const done = attempts.filter((a) => a.ok !== null);
  const matches = attempts.filter((a) => a.verdict === "pass").length;
  const avg = (key) => {
    const values = done.map((a) => a[key]).filter((v) => typeof v === "number");
    return values.length ? values.reduce((x, y) => x + y, 0) / values.length : 0;
  };
  const totalCost = attempts.reduce((total, a) => total + (a.costUsd ?? 0), 0);
  const medianCost = median(done.map((a) => a.costUsd));
  const medianRounds = median(done.map((a) => a.rounds));
  const checkAvg = (key) => {
    const values = done.map((a) => a.checks?.[key]).filter((v) => typeof v === "number");
    return values.length ? Math.round(values.reduce((x, y) => x + y, 0) / values.length) : 0;
  };
  return {
    cases: cases.length,
    attempts: attempts.length,
    matches,
    passRate: attempts.length ? Number((matches / attempts.length).toFixed(3)) : 0,
    avgRounds: Number(avg("rounds").toFixed(2)),
    medianRounds,
    avgTokens: Math.round(avg("tokens")),
    avgCostUsd: Number(avg("costUsd").toFixed(4)),
    medianCostUsd: medianCost === null ? null : Number(medianCost.toFixed(4)),
    avgDurationMs: Math.round(avg("durationMs")),
    avgShellCalls: checkAvg("shellCalls"),
    avgShellMs: checkAvg("shellMs"),
    avgVerifyRuns: checkAvg("verifyRuns"),
    avgGateRuns: checkAvg("gateRuns"),
    avgAgentToolCalls: Math.round(avg("agentToolCalls")),
    avgAgentBashCalls: Math.round(avg("agentBashCalls")),
    avgAgentBashDuplicate: Math.round(avg("agentBashDuplicate")),
    totalCostUsd: Number(totalCost.toFixed(4)),
  };
}

const allCases = JSON.parse(readFileSync(CASES_FILE, "utf8"));
const cases = only.length ? allCases.filter((c) => only.includes(c.id)) : allCases;
if (cases.length === 0) {
  console.error(`没有匹配的 case：--only=${only.join(",")}`);
  process.exit(2);
}

// 参数/夹具/基线预检：都在花 LLM 钱之前完成
const knownIds = new Set(allCases.map((c) => c.id));
const unknownOnly = only.filter((id) => !knownIds.has(id));
if (unknownOnly.length > 0) {
  console.error(`未知 case id：${unknownOnly.join(", ")}`);
  process.exit(2);
}
const missingFixtures = cases.filter((c) => !existsSync(join(FIXTURES, c.id)));
if (missingFixtures.length > 0) {
  console.error(`缺少夹具：${missingFixtures.map((c) => c.id).join(", ")}`);
  process.exit(2);
}
// 跨栈 case 需要运行环境有对应可执行文件，缺工具时在花钱前明确失败
const requiredBins = new Set();
for (const c of cases) {
  const cmd = c.args?.verifyCommand;
  if (typeof cmd !== "string") continue;
  if (/(^|[\s;&|])go\s+test\b/.test(cmd)) requiredBins.add("go");
  if (/(^|[\s;&|])python3?\s+-m\s+unittest\b/.test(cmd)) requiredBins.add("python3");
}
const missingBins = [...requiredBins].filter((bin) => spawnSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status !== 0);
if (missingBins.length > 0) {
  console.error(`当前环境缺少 eval 依赖可执行文件：${missingBins.join(", ")}（相关 case 需要它们；请安装或在 CI 配置 setup-go/setup-python）`);
  process.exit(2);
}
if (flag("update-baseline") && cases.length < allCases.length) {
  const prevBase = existsSync(BASELINE) ? readJson(BASELINE, undefined) : undefined;
  if (prevBase?.schemaVersion !== 1) {
    console.error("分块更新基线需要已有 schemaVersion=1 的 baseline.json（先用全量跑一次）");
    process.exit(2);
  }
}

const jobs = [];
for (const caseDef of cases) for (let i = 0; i < repeat; i += 1) jobs.push({ caseDef, index: i });
const attemptsByCase = new Map(cases.map((c) => [c.id, new Array(repeat).fill(null)]));

let next = 0;
async function worker() {
  while (next < jobs.length) {
    const job = jobs[next];
    next += 1;
    let attempt;
    try {
      attempt = await runAttempt(job.caseDef);
    } catch (error) {
      attempt = {
        ok: null,
        verdict: "fail",
        mode: null,
        rounds: null,
        tokens: null,
        costUsd: null,
        durationMs: null,
        agentLaunches: null,
        gateExitCode: null,
        checks: null,
        implementation: null,
        history: [],
        error: `attempt 异常：${String(error?.message ?? error)}`,
      };
    }
    attemptsByCase.get(job.caseDef.id)[job.index] = attempt;
    const parts = [
      attempt.verdict.toUpperCase(),
      `ok=${attempt.ok}`,
      attempt.mode ? `mode=${attempt.mode}` : null,
      typeof attempt.rounds === "number" ? `rounds=${attempt.rounds}` : "rounds=-",
      typeof attempt.tokens === "number" ? `tokens=${attempt.tokens}` : "tokens=-",
      typeof attempt.costUsd === "number" ? `cost=$${attempt.costUsd.toFixed(4)}` : "cost=-",
      attempt.checks?.revertRed ? `revert=${attempt.checks.revertRed}` : null,
      attempt.worktree ? `isolate=${attempt.worktree.applied ? "applied" : "kept"}` : null,
    ].filter(Boolean);
    console.log(`▶ ${job.caseDef.id}#${job.index + 1} (${job.caseDef.workflow}) … ${parts.join("  ")}`);
    if (attempt.error) console.log(`  ${attempt.error.split("\n")[0]}`);
    writePartial();
  }
}

const PARTIAL_FILE = join(RUNS_DIR, `.partial-${process.pid}.json`);
mkdirSync(RUNS_DIR, { recursive: true });
function cleanupPartial() {
  try {
    rmSync(PARTIAL_FILE, { force: true });
  } catch {
    // ignore
  }
}
process.on("exit", cleanupPartial);
function writePartial() {
  try {
    const doneCases = cases
      .map((caseDef) => aggregateCase(caseDef, attemptsByCase.get(caseDef.id).filter(Boolean)))
      .filter((c) => c.attempts > 0);
    const tmp = `${PARTIAL_FILE}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ generatedAt: new Date().toISOString(), partial: true, cases: doneCases }, null, 2)}\n`);
    renameSync(tmp, PARTIAL_FILE); // 原子替换，避免读方看到半截 JSON
  } catch {
    // 落盘失败不影响主流程
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));

const caseSummaries = cases.map((caseDef) => aggregateCase(caseDef, attemptsByCase.get(caseDef.id)));
const summary = summarize(caseSummaries);

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runFile = join(RUNS_DIR, `${stamp}.json`);
const implementations = [...new Set(caseSummaries.flatMap((c) => c.implementations))].sort();
const implementation = implementations.length === 1 ? implementations[0] : implementations.length > 1 ? `mixed(${implementations.join(",")})` : null;
writeFileSync(
  runFile,
  `${JSON.stringify({ generatedAt: new Date().toISOString(), implementation, repeat, concurrency, summary, cases: caseSummaries }, null, 2)}\n`,
);

console.log("\n=== 本次结果 ===");
console.log(JSON.stringify(summary, null, 2));
console.log("\n| case | pass@1 | 平均轮数 | 平均 tokens | 平均成本 | 模式 | revert-red |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
for (const c of caseSummaries) {
  const revert = [...new Set(c.attemptsDetail.map((a) => a.checks?.revertRed).filter(Boolean))].join("/") || "-";
  console.log(
    `| ${c.id} | ${c.passAt1.toFixed(2)} (${c.matches}/${c.attempts}) | ${c.avgRounds ?? "-"} | ${c.avgTokens ?? "-"} | ${c.avgCostUsd === null ? "-" : `$${c.avgCostUsd}`} | ${c.modes.join("/") || "-"} | ${revert} |`,
  );
}
cleanupPartial();
console.log(`\n记录文件：${runFile}`);

let exitCode = 0;

if (flag("update-baseline")) {
  const freshCases = caseSummaries.map((c) => ({
    id: c.id,
    workflow: c.workflow,
    expectedOk: c.expectedOk,
    passAt1: c.passAt1,
    avgRounds: c.avgRounds,
    medianRounds: c.medianRounds,
    avgTokens: c.avgTokens,
    avgCostUsd: c.avgCostUsd,
    medianCostUsd: c.medianCostUsd,
  }));
  const previous = existsSync(BASELINE) ? readJson(BASELINE, undefined) : undefined;
  const partial = cases.length < allCases.length;
  const mergedCases = (partial
    ? [
        ...(previous.cases ?? []).filter((base) => !freshCases.some((fresh) => fresh.id === base.id)),
        ...freshCases,
      ]
    : freshCases
  )
    .filter((c) => knownIds.has(c.id))
    .sort((a, b) => {
      const ai = allCases.findIndex((x) => x.id === a.id);
      const bi = allCases.findIndex((x) => x.id === b.id);
      return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
    });
  // 只有「全量跑」才覆盖汇总字段；分块合并只更新 cases，汇总沿用旧基线
  const hasInfraFailure = caseSummaries.some((c) => c.attemptsDetail.some((a) => a.ok === null));
  const complete = !partial && mergedCases.length >= allCases.length && !hasInfraFailure;
  // 先把旧基线展开、再写本次元数据：避免旧值把 generatedAt/source/implementation 覆盖回去
  const baseline = {
    ...(partial ? previous ?? {} : {}),
    ...(partial ? {} : summary),
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: runFile,
    repeat,
    implementation: implementation ?? previous?.implementation ?? null,
    stale: partial || !complete,
    ...(partial ? { note: `cases 分块合并（最近一次 ${freshCases.length} 条来自 ${runFile}），汇总字段沿用上一次全量运行，stale=true` } : {}),
    ...(!partial && !complete ? { note: `本次全量运行含 ${hasInfraFailure ? "基础设施失败的 attempt" : "缺 case"}，基线标记 stale=true（汇总阈值暂停）` } : {}),
    cases: mergedCases,
  };
  if (partial) {
    console.log(`分块合并基线：本次 ${freshCases.length} 条，已合并进 ${mergedCases.length}/${allCases.length} 条（汇总字段沿用旧基线）`);
  } else if (!complete) {
    console.log(`全量运行含失败 attempt：基线已写入但标记 stale=true（汇总阈值暂停）`);
  }
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`已写入基线：${BASELINE}`);
} else if (existsSync(BASELINE)) {
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  const regressions = [];
  if (baseline.schemaVersion !== 1) {
    console.log(`\n基线文件版本不兼容（schemaVersion=${baseline.schemaVersion ?? "无"}），跳过基线比对；用 --update-baseline 重建`);
  } else {
    const current = new Map(caseSummaries.map((c) => [c.id, c]));
    for (const base of baseline.cases ?? []) {
      const now = current.get(base.id);
      if (!now) continue;
      if (base.passAt1 === 1 && now.passAt1 < 1) {
        regressions.push(`${base.id} 回归：pass@1 ${base.passAt1} → ${now.passAt1}`);
      }
    }
    // 汇总级阈值只在全量运行、基线汇总未失真（非分块合并产物）且实现版本一致时比较
    const implementationMatch = baseline.implementation === implementation;
    const fullRun = cases.length === allCases.length && baseline.stale !== true && implementationMatch;
    if (!fullRun) {
      const reason = cases.length < allCases.length
        ? "子集运行"
        : baseline.stale === true
          ? "基线汇总 stale"
          : `基线实现版本不匹配（${baseline.implementation} ≠ ${implementation}）`;
      console.log(`\n跳过汇总阈值（原因：${reason}），只做逐 case 回归比对`);
    }
    if (fullRun && summary.passRate < baseline.passRate - 0.1) {
      regressions.push(`通过率下降超过 0.10：${baseline.passRate} → ${summary.passRate}`);
    }
    if (fullRun && baseline.avgRounds > 0 && summary.avgRounds > baseline.avgRounds + 0.5) {
      regressions.push(`平均轮数上升：${baseline.avgRounds} → ${summary.avgRounds}`);
    }
    // 成本用中位数比对（小样本均值被长尾拉偏）：中位数涨 >50% 或均值涨 >100% 判回归
    const baseMedianCost = baseline.medianCostUsd ?? baseline.avgCostUsd;
    if (fullRun && baseMedianCost > 0 && (summary.medianCostUsd ?? summary.avgCostUsd) > baseMedianCost * 1.5) {
      regressions.push(`中位成本上升 >50%：$${baseMedianCost} → $${summary.medianCostUsd}`);
    }
    if (fullRun && baseline.avgCostUsd > 0 && summary.avgCostUsd > baseline.avgCostUsd * 2) {
      regressions.push(`平均成本上升 >100%：$${baseline.avgCostUsd} → $${summary.avgCostUsd}`);
    }
  }
  if (regressions.length) {
    console.log("\n=== 基线回归 ===");
    for (const line of regressions) console.log(`- ${line}`);
    exitCode = 1;
  } else {
    console.log("\n基线比对：无回归");
  }
} else {
  console.log("\n未找到 baseline.json，本次结果仅作记录（用 --update-baseline 建立基线）");
}

process.exit(exitCode);

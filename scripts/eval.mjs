#!/usr/bin/env node
/**
 * evals 执行器：金标夹具 → 真跑 workflow → 记录 ok/rounds/tokens/cost → 与基线比对。
 *
 * 用法：
 *   node scripts/eval.mjs                    # 跑全部 case，输出 evals/runs/<时间戳>.json，并与 baseline.json 比对
 *   node scripts/eval.mjs --only=fix-cache-number-key,feature-chunk
 *   node scripts/eval.mjs --update-baseline  # 跑完把本次结果写成 evals/baseline.json
 *   node scripts/eval.mjs --keep             # 保留临时工作目录（默认删）
 *
 * 每条 case 用 `pi -p --no-session` 在当前夹具临时目录里启动 workflow，
 * 然后从 ~/.pi/workflows 读取该 run 的 result.json / summary.json / state.json。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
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

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const only = value("only", "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const timeoutMs = Number(value("timeout", "900000"));
const workflowHome = value("home", join(homedir(), ".pi", "workflows"));

function git(cwd, ...gitArgs) {
  execFileSync("git", gitArgs, { cwd, stdio: "ignore" });
}

/** 找到本次 case 的 run 目录：projects/<slug>-<sha256(realpath(cwd))[:12]>/sessions/*!/runs/* */
function findRunDir(cwd, startedAt) {
  const projectsDir = join(workflowHome, "projects");
  const hash = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
  if (!existsSync(projectsDir)) return undefined;
  const projectDirs = readdirSync(projectsDir).filter((name) => name.endsWith(`-${hash}`));
  let best;
  for (const project of projectDirs) {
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

const ROLE_LABEL = /^(.*?)\s*\d+$/;
function normalizeRole(label) {
  const match = ROLE_LABEL.exec(label ?? "");
  return match ? match[1] : (label ?? "unknown");
}

function runCase(caseDef) {
  const fixture = join(FIXTURES, caseDef.id);
  if (!existsSync(fixture)) throw new Error(`缺少夹具：${fixture}`);
  const workDir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), `pi-wf-eval-${caseDef.id}-`)));
  cpSync(fixture, workDir, { recursive: true });
  git(workDir, "init", "-q");
  git(workDir, "add", "-A");
  git(workDir, "commit", "-qm", "fixture baseline");

  const fn = caseDef.workflow;
  const workflowArgs = {
    task: caseDef.task,
    verifyCommand: "npm test",
    maxRounds: caseDef.maxRounds ?? 2,
  };
  const prompt =
    `用 workflow 工具以 foreground: true 运行一次 workflow。` +
    `script 写 "return await ${fn}(args)"，name 写 "eval-${caseDef.id}"，` +
    `args 写 ${JSON.stringify(workflowArgs)}。` +
    `跑完后只回复 DONE，不要自己改代码，不要解释。`;

  const startedAt = Date.now();
  let piRun;
  try {
    piRun = spawnSync("pi", ["-p", "--no-session", prompt], {
      cwd: workDir,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    });
  } finally {
    // keep workdir for inspection when requested
    if (!flag("keep")) {
      // cleanup after reading run dir below
    }
  }

  const runDir = findRunDir(workDir, startedAt);
  let record;
  if (!runDir) {
    record = {
      id: caseDef.id,
      workflow: fn,
      expectedOk: caseDef.expectOk,
      ok: null,
      verdict: "fail",
      error: `未找到 run 记录（pi exit=${piRun?.status}）。stderr/stdout:\n${(piRun?.stderr || piRun?.stdout || "").slice(-1500)}`,
    };
  } else {
    const result = readJson(join(runDir, "result.json"), undefined);
    const summary = readJson(join(runDir, "summary.json"), {});
    const state = readJson(join(runDir, "state.json"), {});
    const agents = state.agents ?? [];
    const roleCost = {};
    for (const agent of agents) {
      const role = normalizeRole(agent.label ?? agent.name);
      const acc = agent.accounting ?? {};
      const entry = (roleCost[role] ??= { calls: 0, costUsd: 0, durationMs: 0, tokens: 0 });
      entry.calls += 1;
      entry.costUsd += acc.cost ?? 0;
      entry.durationMs += agent.durationMs ?? 0;
      entry.tokens += (acc.input ?? 0) + (acc.output ?? 0) + (acc.cacheRead ?? 0) + (acc.cacheWrite ?? 0);
    }
    const ok = result?.ok ?? null;
    record = {
      id: caseDef.id,
      workflow: fn,
      expectedOk: caseDef.expectOk,
      ok,
      verdict: ok === caseDef.expectOk ? "pass" : "fail",
      rounds: result?.rounds ?? null,
      tokens: summary.usage?.tokens ?? null,
      costUsd: summary.usage?.costUsd ?? null,
      durationMs: summary.usage?.durationMs ?? null,
      agentLaunches: summary.usage?.agentLaunches ?? null,
      gateExitCode: result?.gate?.exitCode ?? null,
      implementation: result?.implementation ?? null,
      history: result?.history ?? [],
      roleCost,
      runId: runDir.split("/").at(-1),
    };
    if (record.verdict !== "pass") {
      record.detail = {
        verify: result?.verify?.summary?.slice(0, 400),
        review: result?.review?.summary?.slice(0, 400),
        gate: result?.gate?.output?.slice(-400),
      };
    }
  }
  if (!flag("keep")) rmSync(workDir, { recursive: true, force: true });
  return record;
}

function summarize(records) {
  const done = records.filter((r) => r.ok !== null);
  const sum = (key) => records.reduce((total, r) => total + (r[key] ?? 0), 0);
  const avg = (key) => (done.length ? sum(key) / done.length : 0);
  return {
    cases: records.length,
    passed: records.filter((r) => r.verdict === "pass").length,
    failed: records.filter((r) => r.verdict !== "pass").length,
    passRate: records.length ? records.filter((r) => r.verdict === "pass").length / records.length : 0,
    avgRounds: Number(avg("rounds").toFixed(2)),
    avgTokens: Math.round(avg("tokens")),
    avgCostUsd: Number(avg("costUsd").toFixed(4)),
    avgDurationMs: Math.round(avg("durationMs")),
    totalCostUsd: Number(sum("costUsd").toFixed(4)),
  };
}

const allCases = JSON.parse(readFileSync(CASES_FILE, "utf8"));
const cases = only.length ? allCases.filter((c) => only.includes(c.id)) : allCases;
if (cases.length === 0) {
  console.error(`没有匹配的 case：--only=${only.join(",")}`);
  process.exit(2);
}

const records = [];
for (const caseDef of cases) {
  process.stdout.write(`▶ ${caseDef.id} (${caseDef.workflow}) … `);
  const record = runCase(caseDef);
  records.push(record);
  const parts = [
    record.verdict.toUpperCase(),
    `ok=${record.ok}`,
    record.rounds === null ? "rounds=-" : `rounds=${record.rounds}`,
    record.tokens === null ? "tokens=-" : `tokens=${record.tokens}`,
    record.costUsd === null ? "cost=-" : `cost=$${record.costUsd.toFixed(4)}`,
  ];
  console.log(parts.join("  "));
  if (record.error) console.log(`  ${record.error.split("\n")[0]}`);
}

const summary = summarize(records);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runFile = join(RUNS_DIR, `${stamp}.json`);
writeFileSync(runFile, `${JSON.stringify({ generatedAt: new Date().toISOString(), summary, records }, null, 2)}\n`);

console.log("\n=== 本次结果 ===");
console.log(JSON.stringify(summary, null, 2));
console.log(`记录文件：${runFile}`);

let exitCode = summary.failed > 0 ? 1 : 0;

if (flag("update-baseline")) {
  const baseline = {
    generatedAt: new Date().toISOString(),
    source: runFile,
    cases: records.map((r) => ({ id: r.id, workflow: r.workflow, expectedOk: r.expectedOk, ok: r.ok, verdict: r.verdict })),
    implementation: records.find((r) => r.implementation)?.implementation ?? null,
    ...summary,
  };
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`已写入基线：${BASELINE}`);
} else if (existsSync(BASELINE)) {
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  const regressions = [];
  if (summary.passRate < baseline.passRate) {
    regressions.push(`通过率下降：${baseline.passRate} → ${summary.passRate}`);
  }
  if (summary.avgRounds > baseline.avgRounds + 0.5) {
    regressions.push(`平均轮数上升：${baseline.avgRounds} → ${summary.avgRounds}`);
  }
  if (baseline.avgCostUsd > 0 && summary.avgCostUsd > baseline.avgCostUsd * 1.35) {
    regressions.push(`平均成本上升 >35%：$${baseline.avgCostUsd} → $${summary.avgCostUsd}`);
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

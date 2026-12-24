#!/usr/bin/env node
/**
 * evals 执行器：金标夹具 → 真跑 workflow → 记录 ok/rounds/tokens/cost/机器门禁结论 → 与基线比对。
 *
 * 用法：
 *   node scripts/eval.mjs                       # 跑全部 case（每条 1 次），与 baseline.json 比对回归
 *   node scripts/eval.mjs --repeat=3            # 每条跑 3 次，算 pass@1 与成本/轮数均值
 *   node scripts/eval.mjs --only=fix-cache-number-key,feature-chunk
 *   node scripts/eval.mjs --concurrency=3       # 并行 case 数（默认 2）
 *   node scripts/eval.mjs --update-baseline     # 跑完把本次结果写成 evals/baseline.json
 *   node scripts/eval.mjs --keep                # 保留临时工作目录
 *
 * 每条 case 用 `pi -p --no-session` 在夹具临时目录里启动 workflow（foreground: true），
 * 然后从 ~/.pi/workflows 读取该 run 的 result.json / summary.json / state.json。
 *
 * 门禁语义（回归式）：
 * - 基线里已经稳定通过（passAt1 == 1）的 case，现在 < 1 → 回归
 * - 总体 passRate 比基线下降超过 0.10 → 回归
 * - 平均成本超基线 35% / 平均轮数比基线高 0.5 → 回归
 * 基线本身 passRate 可以 < 1（能力 backlog），不因此判失败。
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

const only = value("only", "").split(",").map((id) => id.trim()).filter(Boolean);
const repeat = Math.max(1, Number(value("repeat", "1")) || 1);
// 默认串行：并发多份 workflow 会触发 provider 节流，单个 attempt 可能挂几十分钟
const concurrency = Math.max(1, Number(value("concurrency", "1")) || 1);
const timeoutMs = Number(value("timeout", "600000"));
const workflowHome = value("home", join(homedir(), ".pi", "workflows"));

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

/** 跑一次 case 的一次 attempt。 */
function runAttempt(caseDef) {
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
  };
  const prompt =
    `用 workflow 工具以 foreground: true 运行一次 workflow。` +
    `script 写 "return await ${caseDef.workflow}(args)"，name 写 "eval-${caseDef.id}"，` +
    `args 写 ${JSON.stringify(workflowArgs)}。` +
    `跑完后只回复 DONE，不要自己改代码，不要解释。`;

  const startedAt = Date.now();
  let piRun;
  try {
    piRun = spawnSync("pi", ["-p", "--no-session", prompt], {
      cwd: workDir,
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    piRun = { status: -1, stderr: String(error) };
  }
  const timedOut = piRun?.error?.code === "ETIMEDOUT" || piRun?.signal === "SIGKILL";

  const runDir = findRunDir(workDir, startedAt);
  let attempt;
  if (!runDir) {
    attempt = {
      ok: null,
      verdict: "fail",
      timedOut: Boolean(timedOut),
      error: `${timedOut ? `attempt 超时（>${Math.round(timeoutMs / 1000)}s，已 SIGKILL）` : `未找到 run 记录（pi exit=${piRun?.status}）`}。stderr/stdout:\n${(piRun?.stderr || piRun?.stdout || "").slice(-1500)}`,
    };
  } else {
    const result = readJson(join(runDir, "result.json"), undefined);
    const summary = readJson(join(runDir, "summary.json"), {});
    const ok = result?.ok ?? null;
    // 负例（expectOk=false）必须是真的被门禁拦住，而不是崩溃/超时导致的 ok=false
    const gateFailed = (result?.gate?.exitCode ?? 0) !== 0;
    const hasHistory = (result?.history?.length ?? 0) > 0;
    const verdict = caseDef.expectOk ? ok === true : ok === false && (gateFailed || hasHistory);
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
    totalCostUsd: Number(totalCost.toFixed(4)),
  };
}

const allCases = JSON.parse(readFileSync(CASES_FILE, "utf8"));
const cases = only.length ? allCases.filter((c) => only.includes(c.id)) : allCases;
if (cases.length === 0) {
  console.error(`没有匹配的 case：--only=${only.join(",")}`);
  process.exit(2);
}

const jobs = [];
for (const caseDef of cases) for (let i = 0; i < repeat; i += 1) jobs.push({ caseDef, index: i });
const attemptsByCase = new Map(cases.map((c) => [c.id, new Array(repeat).fill(null)]));

let next = 0;
async function worker() {
  while (next < jobs.length) {
    const job = jobs[next];
    next += 1;
    const attempt = runAttempt(job.caseDef);
    attemptsByCase.get(job.caseDef.id)[job.index] = attempt;
    const parts = [
      attempt.verdict.toUpperCase(),
      `ok=${attempt.ok}`,
      attempt.mode ? `mode=${attempt.mode}` : null,
      attempt.rounds === null ? "rounds=-" : `rounds=${attempt.rounds}`,
      attempt.tokens === null ? "tokens=-" : `tokens=${attempt.tokens}`,
      attempt.costUsd === null ? "cost=-" : `cost=$${attempt.costUsd.toFixed(4)}`,
      attempt.checks?.revertRed ? `revert=${attempt.checks.revertRed}` : null,
    ].filter(Boolean);
    console.log(`▶ ${job.caseDef.id}#${job.index + 1} (${job.caseDef.workflow}) … ${parts.join("  ")}`);
    if (attempt.error) console.log(`  ${attempt.error.split("\n")[0]}`);
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));

const caseSummaries = cases.map((caseDef) => aggregateCase(caseDef, attemptsByCase.get(caseDef.id)));
const summary = summarize(caseSummaries);

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runFile = join(RUNS_DIR, `${stamp}.json`);
const implementation = caseSummaries.flatMap((c) => c.implementations).sort()[0] ?? null;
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
  if (partial && previous?.schemaVersion !== 1) {
    console.error("分块更新基线需要已有 schemaVersion=1 的 baseline.json（先用全量跑一次）");
    process.exit(2);
  }
  const mergedCases = partial
    ? [
        ...(previous.cases ?? []).filter((base) => !freshCases.some((fresh) => fresh.id === base.id)),
        ...freshCases,
      ].sort((a, b) => allCases.findIndex((c) => c.id === a.id) - allCases.findIndex((c) => c.id === b.id))
    : freshCases;
  // 只有「全量跑」才覆盖汇总字段；分块合并只更新 cases，汇总沿用旧基线
  const complete = !partial && mergedCases.length >= allCases.length;
  const baseline = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: runFile,
    repeat,
    implementation: implementation ?? previous?.implementation ?? null,
    ...(complete ? summary : previous ?? {}),
    cases: mergedCases,
    ...(partial ? { note: `cases 分块合并（最近一次 ${freshCases.length} 条来自 ${runFile}），汇总字段沿用上一次全量运行` } : {}),
  };
  if (!complete) {
    console.log(`分块合并基线：本次 ${freshCases.length} 条，已合并进 ${mergedCases.length}/${allCases.length} 条（汇总字段沿用旧基线）`);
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
    // 汇总级阈值只在全量运行时比较：子集跑的均值/中位数与全量基线不可比
    const fullRun = cases.length === allCases.length;
    if (!fullRun) {
      console.log(`\n子集运行（${cases.length}/${allCases.length} 条）：只做逐 case 回归比对，跳过汇总阈值`);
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

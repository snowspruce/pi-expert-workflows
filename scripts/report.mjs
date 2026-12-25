#!/usr/bin/env node
/**
 * 回顾报告：扫描 ~/.pi/workflows 下的历史 run，汇总质量与 token/成本消耗。
 *
 * 用法：
 *   node scripts/report.mjs                 # 打印汇总（Markdown 表格）
 *   node scripts/report.mjs --json          # 输出 JSON
 *   node scripts/report.mjs --limit=100     # 只看最近 100 条 run（默认 200）
 *   node scripts/report.mjs --workflow=fix-e2e   # 只统计某个 workflow 名
 *   node scripts/report.mjs --exclude=eval-      # 排除名字以该前缀开头的 workflow（金标 eval run 默认叫 eval-<case>）
 *
 * 数据来源（只读）：
 *   projects/<slug>-<hash>/sessions/<sid>/runs/<runId>/
 *     summary.json  run 级 usage（tokens/costUsd/durationMs/agentLaunches）+ agents 状态
 *     result.json   workflow 返回值（ok/rounds/history/...）
 *     state.json    每节点 accounting（input/output/cacheRead/cacheWrite/cost/durationMs）与 label
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 严格参数解析（与 eval.mjs 一致：未知/缺值/非法值直接退出 2）
const BOOL_FLAGS = new Set(["json"]);
const VALUE_FLAGS = new Set(["home", "limit", "workflow", "exclude"]);
const bools = new Set();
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
      bools.add(name);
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
const hasFlag = (name) => bools.has(name);
const value = (name, fallback) => values[name] ?? fallback;

const home = value("home", join(homedir(), ".pi", "workflows"));
const rawLimit = value("limit", "200");
const limit = Number(rawLimit);
if (!Number.isInteger(limit) || limit < 1) {
  console.error(`--limit 需要正整数，收到：${rawLimit}`);
  process.exit(2);
}
const onlyWorkflow = value("workflow", "");
const excludePrefix = value("exclude", "");
const asJson = hasFlag("json");

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function collectRuns() {
  const projectsDir = join(home, "projects");
  if (!existsSync(projectsDir)) return [];
  const runs = [];
  for (const project of readdirSync(projectsDir)) {
    const sessionsDir = join(projectsDir, project, "sessions");
    if (!existsSync(sessionsDir)) continue;
    for (const session of readdirSync(sessionsDir)) {
      const runsDir = join(sessionsDir, session, "runs");
      if (!existsSync(runsDir)) continue;
      for (const runId of readdirSync(runsDir)) {
        const dir = join(runsDir, runId);
        const summaryPath = join(dir, "summary.json");
        if (!existsSync(summaryPath)) continue;
        const summary = readJson(summaryPath, undefined);
        if (!summary) continue;
        runs.push({
          dir,
          runId,
          summary,
          stateMtime: statSync(summaryPath).mtimeMs,
        });
      }
    }
  }
  return runs.sort((left, right) => right.stateMtime - left.stateMtime);
}

// `Verify 1` / `Review 1` / `Review fast` 都归一成角色名
const normalizeRole = (label) => String(label ?? "unknown").replace(/\s+(fast|\d+)$/i, "");

const runs = collectRuns()
  .filter((run) => !onlyWorkflow || run.summary.workflowName === onlyWorkflow)
  .filter((run) => !excludePrefix || !String(run.summary.workflowName ?? "").startsWith(excludePrefix))
  .slice(0, limit);

const byWorkflow = new Map();
const roleStats = new Map();
const failures = new Map();
const recent = [];

for (const run of runs) {
  const { summary, dir } = run;
  const name = summary.workflowName ?? "(unnamed)";
  const result = readJson(join(dir, "result.json"), undefined);
  const state = readJson(join(dir, "state.json"), undefined);
  const usage = summary.usage ?? {};
  const bucket = byWorkflow.get(name) ?? {
    workflow: name,
    runs: 0,
    completed: 0,
    ok: 0,
    rounds: [],
    modes: {},
    tokens: 0,
    costUsd: 0,
    durationMs: 0,
    agentLaunches: 0,
  };
  bucket.runs += 1;
  if (summary.state === "completed") bucket.completed += 1;
  if (result?.ok === true) bucket.ok += 1;
  if (Number.isFinite(result?.rounds)) bucket.rounds.push(result.rounds);
  const mode = result?.mode ?? "-";
  bucket.modes[mode] = (bucket.modes[mode] ?? 0) + 1;
  bucket.tokens += usage.tokens ?? 0;
  bucket.costUsd += usage.costUsd ?? 0;
  bucket.durationMs += usage.durationMs ?? 0;
  bucket.agentLaunches += usage.agentLaunches ?? 0;
  byWorkflow.set(name, bucket);

  for (const agent of state?.agents ?? []) {
    const role = normalizeRole(agent.label ?? agent.name);
    const key = `${name}::${role}`;
    const entry = roleStats.get(key) ?? { workflow: name, role, calls: 0, costUsd: 0, durationMs: 0, tokens: 0, failures: 0 };
    const acc = agent.accounting ?? {};
    entry.calls += 1;
    entry.costUsd += acc.cost ?? 0;
    entry.durationMs += agent.durationMs ?? 0;
    entry.tokens += (acc.input ?? 0) + (acc.output ?? 0) + (acc.cacheRead ?? 0) + (acc.cacheWrite ?? 0);
    if (agent.state === "failed") entry.failures += 1;
    roleStats.set(key, entry);
  }

  for (const line of result?.history ?? []) {
    // 只统计真正的失败行（warn/降级/回滚等不算失败；含 "passed" 字样的失败摘要也不会被误过滤）
    const match = /^(round \d+:|fast:|[A-Z][A-Z0-9-]* round \d+:)\s*(?:(verify|review|ui)\s+)?failed\b/.exec(line);
    const crash = /^error:\s*/.test(line);
    if (!match && !crash) continue;
    const reason = line
      .replace(/^(round \d+:|fast:|[A-Z][A-Z0-9-]* round \d+:)\s*/, "")
      .replace(/^[^—]*failed\s*—\s*/, "")
      .replace(/^error:\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    const kindTag = match?.[2] ? ` (${match[2]})` : crash ? " (crash)" : "";
    const label = `${(reason.slice(0, 120) || line.slice(0, 120))}${kindTag}`;
    failures.set(label, (failures.get(label) ?? 0) + 1);
  }

  recent.push({
    at: summary.terminalAt ?? summary.updatedAt ?? summary.createdAt,
    workflow: name,
    state: summary.state,
    ok: result?.ok ?? null,
    rounds: result?.rounds ?? null,
    tokens: usage.tokens ?? null,
    costUsd: usage.costUsd ?? null,
    durationMs: usage.durationMs ?? null,
    implementation: result?.implementation ?? null,
    mode: result?.mode ?? "-",
    revertRed: result?.checks?.revertRed ?? "-",
    runId: run.runId,
  });
}

const esc = (value) => String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const fmtUsd = (value) => `$${Number(value).toFixed(4)}`;
const fmtMs = (ms) => `${(Number(ms) / 1000).toFixed(1)}s`;
const pct = (v) => `${(v * 100).toFixed(0)}%`;

const report = {
  generatedAt: new Date().toISOString(),
  scannedRuns: runs.length,
  workflows: [...byWorkflow.values()].map((b) => ({
    ...b,
    okRate: b.runs ? b.ok / b.runs : 0,
    avgRounds: b.rounds.length ? b.rounds.reduce((a, c) => a + c, 0) / b.rounds.length : 0,
    avgCostUsd: b.runs ? b.costUsd / b.runs : 0,
    avgTokens: b.runs ? Math.round(b.tokens / b.runs) : 0,
    avgDurationMs: b.runs ? Math.round(b.durationMs / b.runs) : 0,
  })),
  roles: [...roleStats.values()].sort((a, b) => b.costUsd - a.costUsd),
  failures: [...failures.entries()].sort((a, b) => b[1] - a[1]).map(([reason, count]) => ({ reason, count })),
  recent: recent.slice(0, 15),
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log(`# Workflow 回顾报告  生成于 ${report.generatedAt}  扫描 ${report.scannedRuns} 条 run\n`);
if (!runs.length) {
  console.log("没有找到 run 记录（检查 --home 或是否跑过 workflow）。");
  process.exit(0);
}

console.log("## 按 workflow\n");
console.log("| workflow | runs | ok 率 | 模式分布 | 平均轮数 | 平均 tokens | 平均成本 | 总成本 | 平均耗时 | 平均节点数 |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const w of report.workflows) {
  const modes = Object.entries(w.modes).map(([mode, count]) => `${mode}:${count}`).join(" ");
  console.log(
    `| ${esc(w.workflow)} | ${w.runs} | ${pct(w.okRate)} (${w.ok}/${w.runs}) | ${esc(modes)} | ${w.avgRounds.toFixed(2)} | ${w.avgTokens} | ${fmtUsd(w.avgCostUsd)} | ${fmtUsd(w.costUsd)} | ${fmtMs(w.avgDurationMs)} | ${(w.agentLaunches / w.runs).toFixed(1)} |`,
  );
}

console.log("\n## 节点（bot）成本与耗时\n");
console.log("| workflow | 节点 | 调用次数 | 总 tokens | 总成本 | 平均耗时 | 失败次数 |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
for (const r of report.roles) {
  console.log(
    `| ${esc(r.workflow)} | ${esc(r.role)} | ${r.calls} | ${r.tokens} | ${fmtUsd(r.costUsd)} | ${fmtMs(r.durationMs / r.calls)} | ${r.failures} |`,
  );
}

if (report.failures.length) {
  console.log("\n## 失败原因分布\n");
  console.log("| 原因 | 次数 |");
  console.log("| --- | --- |");
  for (const f of report.failures.slice(0, 15)) console.log(`| ${esc(f.reason.slice(0, 120))} | ${f.count} |`);
}

console.log("\n## 最近 run\n");
console.log("| 时间 | workflow | state | ok | mode | 轮数 | tokens | 成本 | 耗时 | revert-red | 实现版本 |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const r of report.recent) {
  console.log(
    `| ${String(r.at ?? "").slice(0, 19).replace("T", " ")} | ${r.workflow} | ${r.state} | ${r.ok ?? "-"} | ${r.mode} | ${r.rounds ?? "-"} | ${r.tokens ?? "-"} | ${r.costUsd === null ? "-" : fmtUsd(r.costUsd)} | ${r.durationMs === null ? "-" : fmtMs(r.durationMs)} | ${r.revertRed} | ${r.implementation ?? "-"} |`,
  );
}

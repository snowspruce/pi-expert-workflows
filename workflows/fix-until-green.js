// Saved dynamic workflow: run an implementer and a deterministic gate until the gate passes or rounds run out.
// Usage: workflow({ name: "fix-until-green", scriptPath: "workflows/fix-until-green.js", args: { task, verifyCommand, maxIterations?, engineerBot? }, budget })
const task = String(args?.task ?? "").trim();
const verifyCommand = String(args?.verifyCommand ?? "").trim();
if (!task) throw new Error("fix-until-green: args.task is required");
if (!verifyCommand) throw new Error("fix-until-green: args.verifyCommand is required");
const maxIterations = Number.isInteger(args?.maxIterations)
  ? Math.min(Math.max(args.maxIterations, 1), 5)
  : 3;
const botOpt = args.engineerBot ? { agentBot: String(args.engineerBot) } : {};
const reviewBot = typeof args?.reviewBot === "string" && args.reviewBot.trim() ? args.reviewBot.trim() : "";
const wantReview = args?.review === true || reviewBot !== "";
const reviewOpts = { label: "Review", timeoutMs: 300000, ...(reviewBot ? { agentBot: reviewBot } : {}) };
let feedback = "";
let lastFeedback = "";
let lastGate;

for (let round = 1; round <= maxIterations; round += 1) {
  const text =
    round === 1
      ? `修复以下任务，做最小必要改动：\n\n${task}`
      : `上一轮确定性门禁未通过，请根据输出继续修复（不要修改测试或削弱门禁来通过）：\n\n任务：${task}\n\n门禁输出：\n${feedback}`;
  await agent(text, { label: `Engineer ${round}`, timeoutMs: 600000, ...botOpt });
  lastGate = await shell(verifyCommand, { timeoutMs: 600000 });
  if (lastGate.exitCode === 0) {
    if (wantReview) {
      phase("review");
      const review = await agent(
        `独立审查本次修复是否真正完成原任务、是否削弱测试/门禁或残留风险：\n\n任务：${task}\n\n门禁已通过（${verifyCommand}）。只读审查，给出结论与风险。`,
        reviewOpts,
      );
      return { ok: true, rounds: round, gate: lastGate, review };
    }
    return { ok: true, rounds: round, gate: lastGate };
  }
  const nextFeedback = `${lastGate.stdout ?? ""}\n${lastGate.stderr ?? ""}`.slice(-3000);
  if (nextFeedback === lastFeedback) {
    return { ok: false, rounds: round, gate: lastGate, stopped: "no-progress", feedback: nextFeedback };
  }
  lastFeedback = nextFeedback;
  feedback = nextFeedback;
}
return { ok: false, rounds: maxIterations, gate: lastGate, feedback };

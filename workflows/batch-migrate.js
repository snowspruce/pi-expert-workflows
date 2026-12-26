// Saved dynamic workflow: migrate/transform independent items in parallel. Use small batches first.
// Usage: workflow({ name: "batch-migrate", scriptPath: "workflows/batch-migrate.js", args: { items, instruction, bot?, verifyCommand? }, budget })
const items = Array.isArray(args?.items) ? args.items.map((item) => String(item)) : [];
const instruction = String(args?.instruction ?? "").trim();
if (!instruction) throw new Error("batch-migrate: args.instruction is required");
if (items.length === 0) throw new Error("batch-migrate: args.items must be a non-empty array");
if (items.length > 32) throw new Error("batch-migrate: too many items (max 32)");
const botOpt = args.bot ? { agentBot: String(args.bot) } : {};
const itemsRecord = Object.fromEntries(items.map((item, index) => [`item${index + 1}`, item]));

phase("migrate");
const results = await pipeline("migrate", { ...itemsRecord }, {
  migrate: async (item) => {
    const change = await agent(
      `按以下指令迁移/修改对象，只改必要内容，完成后说明改了什么与风险：\n\n指令：${instruction}\n对象：${item}`,
      { label: `Migrate ${String(item).slice(0, 40)}`, timeoutMs: 600000, ...botOpt },
    );
    return { item, change };
  },
});

const failed = [];
if (typeof args.verifyCommand === "string" && args.verifyCommand.trim()) {
  phase("verify");
  const gate = await shell(args.verifyCommand, { timeoutMs: 600000 });
  if (gate.exitCode !== 0) {
    failed.push({
      command: args.verifyCommand,
      exitCode: gate.exitCode,
      output: `${gate.stdout ?? ""}\n${gate.stderr ?? ""}`.slice(-3000),
    });
  }
}
const reviewBot = typeof args?.reviewBot === "string" && args.reviewBot.trim() ? args.reviewBot.trim() : "";
const wantReview = args?.review === true || reviewBot !== "";
let review;
if (wantReview) {
  phase("review");
  review = await agent(
    `独立审查以下批量迁移改动是否满足指令、是否遗漏/破坏边界：\n\n指令：${instruction}\n对象列表：${items.join(", ")}\n结果摘要：${JSON.stringify(results).slice(0, 30000)}`,
    { label: "Review", timeoutMs: 300000, ...(reviewBot ? { agentBot: reviewBot } : {}) },
  );
}
return { ok: failed.length === 0, items: items.length, results, failed, ...(review !== undefined ? { review } : {}) };

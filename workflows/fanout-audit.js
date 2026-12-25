// Saved dynamic workflow: fan out one read-only audit agent per item, then synthesize.
// Usage: workflow({ name: "fanout-audit", scriptPath: "workflows/fanout-audit.js", args: { items, question, bot?, synthesize? }, budget })
const items = Array.isArray(args?.items) ? args.items.map((item) => String(item)) : [];
const question = String(args?.question ?? "").trim();
if (!question) throw new Error("fanout-audit: args.question is required");
if (items.length === 0) throw new Error("fanout-audit: args.items must be a non-empty array");
if (items.length > 64) throw new Error("fanout-audit: too many items (max 64)");
const botOpt = args.bot ? { agentBot: String(args.bot) } : {};
const itemsRecord = Object.fromEntries(items.map((item, index) => [`item${index + 1}`, item]));

phase("audit");
const audited = await pipeline("audit", { ...itemsRecord }, {
  audit: (item) =>
    agent(
      `只读审查以下对象，不要修改任何文件。报告事实、风险与证据位置（路径:行号），不要猜测：\n\n对象：${item}\n\n问题：${question}`,
      { label: `Audit ${String(item).slice(0, 40)}`, timeoutMs: 300000, ...botOpt },
    ),
});
const reports = Object.entries(audited).map(([key, report]) => ({ key, report }));
if (args.synthesize === false) return { items: items.length, reports };

phase("synthesize");
const summary = await agent(
  prompt("基于以下逐项审查结果，去重合并并按严重度排序；标注仍未验证或信息不足的项：\n\n{reports}", {
    reports: JSON.stringify(reports).slice(0, 60000),
  }),
  { label: "Synthesize", timeoutMs: 300000, ...botOpt },
);
return { items: items.length, reports, summary };

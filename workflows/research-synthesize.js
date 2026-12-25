// Saved dynamic workflow: research a question from several angles in parallel, then synthesize with source confidence.
// Usage: workflow({ name: "research-synthesize", scriptPath: "workflows/research-synthesize.js", args: { question, angles?, bot? }, budget })
const question = String(args?.question ?? "").trim();
if (!question) throw new Error("research-synthesize: args.question is required");
const angles = Array.isArray(args?.angles) && args.angles.length > 0
  ? args.angles.map((angle) => String(angle))
  : ["代码与契约现状", "风险与边界条件", "现有测试与验证缺口"];
if (angles.length > 8) throw new Error("research-synthesize: too many angles (max 8)");
const botOpt = args.bot ? { agentBot: String(args.bot) } : {};

const angleTasks = Object.fromEntries(
  angles.map((angle, index) => [
    `angle${index + 1}`,
    () =>
      agent(
        `只读调研，不要修改文件。从以下视角回答问题，给出证据位置（路径:行号）与不确定性：\n\n问题：${question}\n视角：${angle}`,
        { label: `Research ${index + 1}: ${angle.slice(0, 30)}`, timeoutMs: 300000, ...botOpt },
      ),
  ]),
);
const reports = await parallel("research", { ...angleTasks });
const summary = await agent(
  `综合以下多视角调研结果，回答原问题，区分已确认事实/推断/未验证项：\n\n问题：${question}\n\n结果：${JSON.stringify(reports).slice(0, 60000)}`,
  { label: "Synthesize", timeoutMs: 300000, ...botOpt },
);
return { question, angles, reports, summary };

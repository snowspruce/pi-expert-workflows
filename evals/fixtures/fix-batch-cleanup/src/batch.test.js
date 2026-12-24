import assert from "node:assert/strict";
import test from "node:test";

import { runBatch } from "./batch.js";

test("全部成功时按顺序返回结果且不清理", async () => {
	const cleaned = [];
	const results = await runBatch(["a", "b"], async (job) => job.toUpperCase(), async (done) => {
		cleaned.push(...done);
	});
	assert.deepEqual(results, ["A", "B"]);
	assert.deepEqual(cleaned, []);
});

test("中途失败时用已完成结果调用 cleanup 后重新抛出原错误", async () => {
	const cleaned = [];
	await assert.rejects(
		() =>
			runBatch(
				["a", "b", "c"],
				async (job) => {
					if (job === "c") throw new Error("boom-c");
					return job.toUpperCase();
				},
				async (done) => {
					cleaned.push(...done);
				},
			),
		/boom-c/,
	);
	assert.deepEqual(cleaned, ["A", "B"]);
});

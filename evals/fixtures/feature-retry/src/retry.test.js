import assert from "node:assert/strict";
import test from "node:test";

import { retry } from "./retry.js";

test("失败后重试，成功即返回", async () => {
	let attempts = 0;
	const value = await retry(async () => {
		attempts += 1;
		if (attempts < 3) throw new Error("boom");
		return "ok";
	}, { maxAttempts: 3, delayMs: 0 });
	assert.equal(value, "ok");
	assert.equal(attempts, 3);
});

test("超过最大次数抛出最后一次错误", async () => {
	await assert.rejects(
		() => retry(async () => { throw new Error("always"); }, { maxAttempts: 2, delayMs: 0 }),
		/always/,
	);
});

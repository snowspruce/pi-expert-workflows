import assert from "node:assert/strict";
import test from "node:test";

import { runSerial } from "./queue.js";

test("runSerial 严格按顺序执行并等待上一个完成", async () => {
	const log = [];
	const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const tasks = [
		async () => { log.push("start-1"); await delay(15); log.push("end-1"); return 1; },
		async () => { log.push("start-2"); await delay(1); log.push("end-2"); return 2; },
		async () => { log.push("start-3"); log.push("end-3"); return 3; },
	];
	const results = await runSerial(tasks);
	assert.deepEqual(results, [1, 2, 3]);
	assert.deepEqual(log, ["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
});

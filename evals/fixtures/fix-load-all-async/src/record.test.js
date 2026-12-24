import assert from "node:assert/strict";
import test from "node:test";

import { loadAll } from "./record.js";

test("loadAll 按输入顺序返回全部结果", async () => {
	const load = async (id) => {
		await new Promise((resolve) => setTimeout(resolve, id === 1 ? 20 : 1));
		return `row-${id}`;
	};
	const out = await loadAll([1, 2, 3], load);
	assert.deepEqual(out, ["row-1", "row-2", "row-3"]);
});

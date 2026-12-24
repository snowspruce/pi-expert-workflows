import assert from "node:assert/strict";
import test from "node:test";

import { chunk } from "./chunk.js";

test("按 size 切分数组，最后一块保留余数", () => {
	assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
	assert.deepEqual(chunk([], 3), []);
});

test("size 非正整数时报错", () => {
	assert.throws(() => chunk([1], 0), /size/);
	assert.throws(() => chunk([1], 2.5), /size/);
});

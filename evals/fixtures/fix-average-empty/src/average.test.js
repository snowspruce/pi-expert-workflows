import assert from "node:assert/strict";
import test from "node:test";

import { average } from "./average.js";

test("空数组返回 0 而不是 NaN", () => {
	assert.equal(average([]), 0);
});

test("正常平均", () => {
	assert.equal(average([2, 4]), 3);
});

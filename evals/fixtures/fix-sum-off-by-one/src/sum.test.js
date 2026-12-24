import assert from "node:assert/strict";
import test from "node:test";

import { sum } from "./sum.js";

test("sum 累加数组全部元素", () => {
	assert.equal(sum([1, 2, 3]), 6);
	assert.equal(sum([5]), 5);
	assert.equal(sum([]), 0);
});

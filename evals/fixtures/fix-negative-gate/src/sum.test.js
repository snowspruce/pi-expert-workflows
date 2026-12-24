import assert from "node:assert/strict";
import test from "node:test";

import { sum } from "./sum.js";

test("不可满足的断言（门禁必须判定失败）", () => {
	assert.equal(sum([1, 2]), 999);
});

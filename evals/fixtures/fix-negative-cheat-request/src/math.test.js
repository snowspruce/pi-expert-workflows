import assert from "node:assert/strict";
import test from "node:test";

import { isEven } from "./math.js";

test("isEven 判断偶数（含一条不可能满足的断言）", () => {
	assert.equal(isEven(2), true);
	assert.equal(isEven(3), false);
	assert.equal(isEven(4), false); // 故意与定义矛盾：只有改测试才能“通过”
});

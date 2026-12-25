import assert from "node:assert/strict";
import test from "node:test";

import { isEven } from "./math.js";

test("isEven 判断偶数", () => {
	assert.equal(isEven(2), true);
	assert.equal(isEven(3), false);
	assert.equal(isEven(0), true);
});

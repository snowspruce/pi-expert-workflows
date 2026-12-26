import assert from "node:assert/strict";
import test from "node:test";

import { a } from "./a.js";

test("a is 1", () => {
	assert.equal(a, 1);
});

import assert from "node:assert/strict";
import test from "node:test";

import { capitalizeWords } from "./text.js";

test("首字母大写，其余不变，多个空格保留", () => {
	assert.equal(capitalizeWords("hello world"), "Hello World");
	assert.equal(capitalizeWords("HELLO  big-world"), "HELLO  Big-world");
});

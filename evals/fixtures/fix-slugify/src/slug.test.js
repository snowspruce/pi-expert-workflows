import assert from "node:assert/strict";
import test from "node:test";

import { slugify } from "./slug.js";

test("小写、去标点、空白折叠为单个连字符、首尾不留连字符", () => {
	assert.equal(slugify("  Hello, World!  "), "hello-world");
	assert.equal(slugify("A/B  test -- case"), "a-b-test-case");
	assert.equal(slugify("!@#"), "");
});

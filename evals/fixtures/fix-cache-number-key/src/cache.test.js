import assert from "node:assert/strict";
import test from "node:test";

import { Cache } from "./cache.js";

test("字符串 key 读写一致", () => {
	const cache = new Cache();
	cache.set("a", 1);
	assert.equal(cache.get("a"), 1);
});

test("数字 key 读写一致", () => {
	const cache = new Cache();
	cache.set(2, "two");
	assert.equal(cache.get(2), "two");
});

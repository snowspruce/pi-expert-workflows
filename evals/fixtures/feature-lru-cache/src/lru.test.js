import assert from "node:assert/strict";
import test from "node:test";

import { LRUCache } from "./lru.js";

test("容量校验与基本读写", () => {
	assert.throws(() => new LRUCache(0), /capacity/i);
	const cache = new LRUCache(2);
	cache.set("a", 1);
	cache.set("b", 2);
	assert.equal(cache.get("a"), 1);
	assert.equal(cache.size(), 2);
});

test("get 与 set 更新最近使用，超出容量淘汰最久未用", () => {
	const cache = new LRUCache(2);
	cache.set("a", 1);
	cache.set("b", 2);
	cache.get("a"); // a 变最近使用
	cache.set("c", 3); // 淘汰 b
	assert.equal(cache.get("b"), undefined);
	assert.equal(cache.get("a"), 1);
	assert.equal(cache.get("c"), 3);
	cache.set("a", 10); // 更新 a 并变最近
	cache.set("d", 4); // 淘汰 c
	assert.equal(cache.get("c"), undefined);
	assert.equal(cache.get("a"), 10);
});

test("delete 与缺失 key", () => {
	const cache = new LRUCache(2);
	cache.set("x", 1);
	assert.equal(cache.delete("x"), true);
	assert.equal(cache.delete("x"), false);
	assert.equal(cache.get("x"), undefined);
	assert.equal(cache.size(), 0);
});

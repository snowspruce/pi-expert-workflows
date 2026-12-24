import assert from "node:assert/strict";
import test from "node:test";

import { createTtlCache } from "./ttl.js";

test("在 TTL 内命中，过期后失效", () => {
	let now = 1000;
	const cache = createTtlCache({ ttlMs: 100, now: () => now });
	cache.set("k", "v");
	assert.equal(cache.get("k"), "v");
	now += 99;
	assert.equal(cache.get("k"), "v");
	now += 2;
	assert.equal(cache.get("k"), undefined);
});

test("可单独指定过期时间，delete 与 size 正常", () => {
	let now = 0;
	const cache = createTtlCache({ ttlMs: 50, now: () => now });
	cache.set("a", 1);
	cache.set("b", 2, { ttlMs: 500 });
	assert.equal(cache.size(), 2);
	now = 100;
	assert.equal(cache.get("a"), undefined);
	assert.equal(cache.get("b"), 2);
	cache.delete("b");
	assert.equal(cache.size(), 0);
});

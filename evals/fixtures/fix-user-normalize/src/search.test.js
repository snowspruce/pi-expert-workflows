import assert from "node:assert/strict";
import test from "node:test";

import { normalizeUser } from "./normalize.js";
import { findUsers } from "./search.js";

test("findUsers 对名字和邮箱都不区分大小写", () => {
	const users = [
		normalizeUser({ id: 1, name: "  Ada Lovelace ", email: " Ada@Example.COM " }),
		normalizeUser({ id: 2, name: " grace hopper ", email: "Grace@Navy.mil" }),
	];
	assert.deepEqual(findUsers(users, "ADA").map((u) => u.id), [1]);
	assert.deepEqual(findUsers(users, "grace@").map((u) => u.id), [2]);
	assert.deepEqual(findUsers(users, "Lovelace").map((u) => u.id), [1]);
});

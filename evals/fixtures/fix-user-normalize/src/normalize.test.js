import assert from "node:assert/strict";
import test from "node:test";

import { normalizeUser } from "./normalize.js";

test("normalizeUser 去空白并把 email 转小写", () => {
	assert.deepEqual(normalizeUser({ id: 1, name: "  Ada Lovelace ", email: " Ada@Example.COM " }), {
		id: 1,
		name: "Ada Lovelace",
		email: "ada@example.com",
	});
});

import assert from "node:assert/strict";
import test from "node:test";

import { sortBy } from "./sort.js";

const rows = [
	{ name: "c", score: 3 },
	{ name: "a", score: 1 },
	{ name: "b", score: 2 },
];

test("按数值排序且不修改原数组", () => {
	const snapshot = rows.map((row) => row.name);
	const sorted = sortBy(rows, (row) => row.score);
	assert.deepEqual(sorted.map((row) => row.name), ["a", "b", "c"]);
	assert.deepEqual(rows.map((row) => row.name), snapshot);
});

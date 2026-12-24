import assert from "node:assert/strict";
import test from "node:test";

import { dedupeBy } from "./dedupe.js";

test("保留首次出现，按 keyOf 去重", () => {
	const rows = [
		{ id: 1, name: "a" },
		{ id: 2, name: "b" },
		{ id: 1, name: "c" },
	];
	assert.deepEqual(dedupeBy(rows, (row) => row.id), [
		{ id: 1, name: "a" },
		{ id: 2, name: "b" },
	]);
});

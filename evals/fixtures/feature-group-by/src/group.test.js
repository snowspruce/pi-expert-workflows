import assert from "node:assert/strict";
import test from "node:test";

import { groupBy } from "./group.js";

test("按键分组并保留首次出现顺序", () => {
	const rows = [
		{ team: "b", n: 1 },
		{ team: "a", n: 2 },
		{ team: "b", n: 3 },
	];
	assert.deepEqual(groupBy(rows, (row) => row.team), {
		b: [rows[0], rows[2]],
		a: [rows[1]],
	});
	assert.deepEqual(Object.keys(groupBy(rows, (row) => row.team)), ["b", "a"]);
});

test("空数组返回空对象；数字 key 转字符串", () => {
	assert.deepEqual(groupBy([], (x) => x), {});
	assert.deepEqual(groupBy([1, 2, 3], (n) => n % 2), { 1: [1, 3], 0: [2] });
});

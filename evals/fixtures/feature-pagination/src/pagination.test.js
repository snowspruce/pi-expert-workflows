import assert from "node:assert/strict";
import test from "node:test";

import { paginate } from "./pagination.js";

test("返回当前页数据与分页信息", () => {
	const items = [1, 2, 3, 4, 5, 6, 7];
	assert.deepEqual(paginate(items, 1, 3), { items: [1, 2, 3], total: 7, pages: 3, hasNext: true });
	assert.deepEqual(paginate(items, 3, 3), { items: [7], total: 7, pages: 3, hasNext: false });
	assert.deepEqual(paginate([], 1, 10), { items: [], total: 0, pages: 0, hasNext: false });
});

test("参数非法时抛错", () => {
	assert.throws(() => paginate([1], 0, 1), /page/);
	assert.throws(() => paginate([1], 1, 0), /size/);
	assert.throws(() => paginate([1], 1, 101), /size/);
});

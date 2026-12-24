import assert from "node:assert/strict";
import test from "node:test";

import { buildQuery } from "./query.js";

test("生成参数化 SELECT，值按出现顺序放进 params", () => {
	const result = buildQuery({
		table: "users",
		where: { status: "active", age: { gte: 18 } },
		orderBy: { column: "created_at", direction: "desc" },
		limit: 20,
		offset: 40,
	});
	assert.equal(
		result.sql,
		"SELECT * FROM users WHERE status = $1 AND age >= $2 ORDER BY created_at DESC LIMIT 20 OFFSET 40",
	);
	assert.deepEqual(result.params, ["active", 18]);
});

test("非法表名/列名/排序方向一律抛错（防注入）", () => {
	assert.throws(() => buildQuery({ table: "users; DROP TABLE users" }), /table/);
	assert.throws(() => buildQuery({ table: "users", where: { "name = 'x' OR 1=1": "y" } }), /column/);
	assert.throws(() => buildQuery({ table: "users", orderBy: { column: "id", direction: "sideways" } }), /order/);
});

test("没有 where/orderBy/limit 时只输出基础语句", () => {
	assert.deepEqual(buildQuery({ table: "items" }), { sql: "SELECT * FROM items", params: [] });
});

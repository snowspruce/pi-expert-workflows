import assert from "node:assert/strict";
import test from "node:test";

import { migrations } from "./migrations.js";
import { migrate, rollback } from "./runner.js";

function fakeDb(applied = []) {
	return { applied: [...applied], tables: new Set(), columns: [], log: [] };
}

test("migrate 按 id 顺序执行未应用的迁移并记录 applied", () => {
	const db = fakeDb([1]);
	const result = migrate(db, migrations, 3);
	assert.deepEqual(result.applied, [1, 2, 3]);
	assert.deepEqual(db.log, ["up:add_email", "up:create_orders"]);
	assert.equal(db.tables.has("orders"), true);
});

test("migrate 到指定目标为止；重复执行是幂等的", () => {
	const db = fakeDb();
	migrate(db, migrations, 2);
	assert.deepEqual(db.applied, [1, 2]);
	migrate(db, migrations, 2);
	assert.equal(db.log.length, 2);
});

test("rollback 逆序执行 down 并校验目标存在", () => {
	const db = fakeDb([1, 2, 3]);
	rollback(db, migrations, 1);
	assert.deepEqual(db.applied, [1]);
	assert.deepEqual(db.log, ["down:create_orders", "down:add_email"]);
	assert.throws(() => migrate(db, migrations, 99), /target/);
});

import assert from "node:assert/strict";
import test from "node:test";

import { createOrderMachine } from "./machine.js";

test("合法转移路径", () => {
	const m = createOrderMachine();
	assert.equal(m.state(), "new");
	assert.equal(m.can("pay"), true);
	assert.equal(m.can("ship"), false);
	assert.equal(m.send("pay"), "paid");
	assert.equal(m.send("ship"), "shipped");
	assert.equal(m.send("deliver"), "delivered");
	assert.equal(m.can("cancel"), false);
	assert.deepEqual(m.history(), ["pay", "ship", "deliver"]);
});

test("取消只允许在未发货前", () => {
	const a = createOrderMachine();
	a.send("pay");
	assert.equal(a.can("cancel"), true);
	assert.equal(a.send("cancel"), "cancelled");
	assert.equal(a.can("ship"), false);
	const b = createOrderMachine();
	b.send("pay");
	b.send("ship");
	assert.throws(() => b.send("cancel"), /invalid transition/i);
});

test("非法事件抛错且不改变状态", () => {
	const m = createOrderMachine();
	assert.throws(() => m.send("ship"), /invalid transition/i);
	assert.equal(m.state(), "new");
	assert.deepEqual(m.history(), []);
});

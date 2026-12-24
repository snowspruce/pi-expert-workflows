import assert from "node:assert/strict";
import test from "node:test";

import { createBus } from "./bus.js";

test("按订阅顺序触发，off 取消订阅", () => {
	const bus = createBus();
	const calls = [];
	const off1 = bus.on("tick", (payload) => calls.push(`a:${payload}`));
	bus.on("tick", (payload) => calls.push(`b:${payload}`));
	bus.emit("tick", 1);
	off1();
	bus.emit("tick", 2);
	assert.deepEqual(calls, ["a:1", "b:1", "b:2"]);
});

test("一个处理器抛错不影响其它处理器，错误被收集返回", () => {
	const bus = createBus();
	const calls = [];
	bus.on("save", () => { throw new Error("handler-boom"); });
	bus.on("save", () => calls.push("second"));
	const errors = bus.emit("save", null);
	assert.deepEqual(calls, ["second"]);
	assert.equal(errors.length, 1);
	assert.match(String(errors[0]), /handler-boom/);
});

test("offAll 清空所有订阅且未知事件不报错", () => {
	const bus = createBus();
	const calls = [];
	bus.on("x", () => calls.push("x"));
	bus.offAll("x");
	bus.emit("x");
	bus.emit("never-subscribed");
	assert.deepEqual(calls, []);
});

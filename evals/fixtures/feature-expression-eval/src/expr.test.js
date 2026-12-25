import assert from "node:assert/strict";
import test from "node:test";

import { evaluate } from "./expr.js";

test("四则运算与优先级", () => {
	assert.equal(evaluate("1+2*3"), 7);
	assert.equal(evaluate("(1+2)*3"), 9);
	assert.equal(evaluate("10 - 4 / 2"), 8);
	assert.equal(evaluate("2 * (3 + (4 - 1))"), 12);
});

test("一元负号、小数与空白", () => {
	assert.equal(evaluate("-3 + 5"), 2);
	assert.equal(evaluate("0.5 + 0.25"), 0.75);
	assert.equal(evaluate(" 1.5 * 2 - -1 "), 4);
});

test("非法输入抛错", () => {
	assert.throws(() => evaluate(""), /invalid/i);
	assert.throws(() => evaluate("1+"), /invalid/i);
	assert.throws(() => evaluate("abc"), /invalid/i);
	assert.throws(() => evaluate("1 / 0"), /divide/i);
	assert.throws(() => evaluate("(1+2"), /invalid/i);
});

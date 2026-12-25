import assert from "node:assert/strict";
import test from "node:test";

import { placeOrder } from "./order.js";

test("正常下单扣减库存", () => {
	assert.deepEqual(placeOrder({ apple: 5, pear: 2 }, { apple: 3 }), { apple: 2, pear: 2 });
});

test("库存不足时抛错且原始库存对象不被修改", () => {
	const stock = { apple: 1, pear: 2 };
	assert.throws(() => placeOrder(stock, { apple: 2, pear: 1 }), /insufficient stock/i);
	assert.deepEqual(stock, { apple: 1, pear: 2 });
});

test("请求了未存在的商品按 0 库存处理", () => {
	assert.throws(() => placeOrder({ apple: 1 }, { banana: 1 }), /insufficient stock/i);
});

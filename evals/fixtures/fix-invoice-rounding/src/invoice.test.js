import assert from "node:assert/strict";
import test from "node:test";

import { invoiceTotal } from "./invoice.js";

test("invoiceTotal 返回两位小数，且按未舍入小计计税", () => {
	const items = [{ price: 0.333, qty: 1 }];
	assert.equal(invoiceTotal(items, 0.1), 0.37);
	assert.equal(invoiceTotal([{ price: 10, qty: 2 }], 0.1), 22);
});

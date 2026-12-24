import assert from "node:assert/strict";
import test from "node:test";

import { reportSummary } from "./report.js";

test("reportSummary 小计与合计都两位小数", () => {
	const summary = reportSummary([{ price: 0.333, qty: 1 }], 0.1);
	assert.deepEqual(summary, { subtotal: 0.33, total: 0.37 });
});

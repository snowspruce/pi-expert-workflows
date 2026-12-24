import assert from "node:assert/strict";
import test from "node:test";

import { formatDate } from "./date.js";

test("月份是 1 到 12", () => {
	assert.equal(formatDate(new Date(2026, 0, 5)), "2026-01-05");
	assert.equal(formatDate(new Date(2026, 11, 31)), "2026-12-31");
});

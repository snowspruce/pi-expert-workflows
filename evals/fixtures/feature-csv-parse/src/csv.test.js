import assert from "node:assert/strict";
import test from "node:test";

import { parseCsv } from "./csv.js";
import { toRows } from "./rows.js";

test("解析带引号、转义引号与逗号的字段", () => {
	const text = [
		"name,note",
		'"Ann","hello, world"',
		'"Bob ""B""","plain"',
	].join("\n");
	const records = parseCsv(text);
	assert.deepEqual(records, [
		["name", "note"],
		["Ann", "hello, world"],
		["Bob \"B\"", "plain"],
	]);
});

test("忽略末尾空行，可与 toRows 组合", () => {
	const records = parseCsv("id,name\n1,A\n2,B\n\n");
	assert.deepEqual(toRows(["id", "name"], records.slice(1)), [
		{ id: "1", name: "A" },
		{ id: "2", name: "B" },
	]);
});

import assert from "node:assert/strict";
import test from "node:test";

import { validate } from "./validate.js";

const schema = {
	type: "object",
	required: ["name", "age"],
	properties: {
		name: { type: "string", minLength: 2 },
		age: { type: "integer", minimum: 0 },
		role: { type: "string", enum: ["admin", "user"] },
		profile: {
			type: "object",
			required: ["city"],
			properties: { city: { type: "string" } },
		},
	},
};

test("合法数据返回 valid=true 且 errors 为空", () => {
	const result = validate(schema, { name: "Ann", age: 30, role: "admin", profile: { city: "SH" } });
	assert.deepEqual(result, { valid: true, errors: [] });
});

test("收集缺失字段与类型错误", () => {
	const result = validate(schema, { name: "A", age: -1, role: "root", profile: {} });
	assert.equal(result.valid, false);
	const text = result.errors.join("\n");
	assert.match(text, /name/);
	assert.match(text, /age/);
	assert.match(text, /role/);
	assert.match(text, /profile\.city/);
});

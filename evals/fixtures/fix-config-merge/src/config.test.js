import assert from "node:assert/strict";
import test from "node:test";

import { mergeConfig } from "./config.js";

test("嵌套对象深合并，未提供的字段保留默认值", () => {
	const merged = mergeConfig({ server: { port: 3000 }, debug: true });
	assert.deepEqual(merged, {
		server: { port: 3000, host: "localhost" },
		debug: true,
	});
});

test("不修改 DEFAULTS", () => {
	mergeConfig({ server: { port: 1 } });
	assert.equal(mergeConfig().server.port, 8080);
});

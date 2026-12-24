import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";

test("parseConfig 去掉 key 两侧空白", () => {
	assert.deepEqual(parseConfig(" port = 8080\n host = localhost "), { port: "8080", host: "localhost" });
});

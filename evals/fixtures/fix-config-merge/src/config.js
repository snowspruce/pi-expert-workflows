import { DEFAULTS } from "./defaults.js";

export function mergeConfig(input = {}) {
	return { ...DEFAULTS, ...input };
}

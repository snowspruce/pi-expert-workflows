export function parseConfig(text) {
	const result = {};
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const [key, ...rest] = line.split("=");
		result[key] = rest.join("=").trim();
	}
	return result;
}

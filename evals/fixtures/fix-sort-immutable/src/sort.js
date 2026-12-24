export function sortBy(items, keyOf) {
	return items.sort((left, right) => {
		const a = keyOf(left);
		const b = keyOf(right);
		return a < b ? -1 : a > b ? 1 : 0;
	});
}

export function reserve(stock, request) {
	const next = stock;
	for (const [sku, qty] of Object.entries(request)) {
		next[sku] = (next[sku] ?? 0) - qty;
	}
	return next;
}

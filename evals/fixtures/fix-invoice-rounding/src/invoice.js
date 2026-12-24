export function invoiceTotal(items, taxRate) {
	const subtotal = items.reduce((total, item) => total + item.price * item.qty, 0);
	return subtotal + subtotal * taxRate;
}

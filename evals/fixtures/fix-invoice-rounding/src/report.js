import { invoiceTotal } from "./invoice.js";
import { round2 } from "./math.js";

export function reportSummary(items, taxRate) {
	const subtotal = items.reduce((total, item) => total + item.price * item.qty, 0);
	return { subtotal: round2(subtotal), total: invoiceTotal(items, taxRate) };
}

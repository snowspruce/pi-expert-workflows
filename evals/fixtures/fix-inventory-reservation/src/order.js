import { reserve } from "./stock.js";

export function placeOrder(stock, request) {
	const remaining = reserve(stock, request);
	if (Object.values(remaining).some((value) => value < 0)) {
		throw new Error("insufficient stock");
	}
	return remaining;
}

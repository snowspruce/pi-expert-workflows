import { pad } from "./pad.js";

export function formatDate(date) {
	return `${date.getFullYear()}-${pad(date.getMonth())}-${pad(date.getDate())}`;
}

export function toRows(header, records) {
	return records.map((record) => Object.fromEntries(header.map((key, index) => [key, record[index]])));
}

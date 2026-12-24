export function normalizeUser(row) {
	return { id: row.id, name: row.name, email: row.email };
}

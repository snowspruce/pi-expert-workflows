export function findUsers(users, query) {
	const needle = query.toLowerCase();
	return users.filter((user) => user.email.includes(needle) || user.name.includes(needle));
}

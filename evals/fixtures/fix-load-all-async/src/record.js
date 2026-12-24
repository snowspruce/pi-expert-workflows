export async function loadAll(ids, load) {
	const out = [];
	ids.forEach(async (id) => {
		out.push(await load(id));
	});
	return out;
}

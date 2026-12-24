export async function runSerial(tasks) {
	return Promise.all(tasks.map((task) => task()));
}

export async function runBatch(jobs, run, cleanup) {
	const done = [];
	for (const job of jobs) {
		const result = await run(job);
		done.push(result);
	}
	return done;
}

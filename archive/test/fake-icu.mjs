// Preloaded into the CLI processes that test/intervals-upload.test.ts starts: fetch answers as a
// small intervals.icu would, and every request is written to FAKE_ICU_LOG (one JSON line each), so
// the test sees what the command sent. Anything else throws. FAKE_ICU_EXISTING holds the
// activities intervals.icu already has, as JSON. FAKE_ICU_REFUSE_FROM=n answers the n-th upload and
// every later one with 401; FAKE_ICU_DELAY_MS makes each upload take that long.
import { appendFileSync } from "node:fs";

const existing = JSON.parse(process.env.FAKE_ICU_EXISTING ?? "[]");
const refuseFrom = Number(process.env.FAKE_ICU_REFUSE_FROM ?? Infinity);
const delay = Number(process.env.FAKE_ICU_DELAY_MS ?? 0);
let n = 0;
let posts = 0;
globalThis.fetch = async (input, init = {}) => {
	const url = new URL(String(input));
	if (url.origin !== "https://intervals.icu") throw new Error(`tests do not talk to ${url.origin}`);
	const body = init.body instanceof FormData ? { file: init.body.get("file")?.name, bytes: (await init.body.get("file")?.arrayBuffer())?.byteLength } : init.body ?? null;
	appendFileSync(process.env.FAKE_ICU_LOG, `${JSON.stringify({ method: init.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), auth: init.headers?.Authorization ? "set" : "none", body })}\n`);
	const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
	if ((init.method ?? "GET") === "GET" && url.pathname.endsWith("/activities")) return json(200, existing);
	if (init.method === "POST" && url.pathname.endsWith("/activities")) {
		if (delay) await new Promise((r) => setTimeout(r, delay));
		if (++posts >= refuseFrom) return json(401, { error: "refused" });
		return json(201, { icu_athlete_id: "i1", id: `u${++n}`, activities: [{ id: `i${1000 + n}`, icu_athlete_id: "i1" }] });
	}
	if (init.method === "PUT" && url.pathname.startsWith("/api/v1/activity/")) return json(200, {});
	return json(404, { error: "not in the fake" });
};

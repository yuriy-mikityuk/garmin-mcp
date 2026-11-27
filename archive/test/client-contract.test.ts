// The archive leans on how the pinned Garmin client behaves: what it throws,
// which status its errors carry, when it retries. These tests drive that real
// client (src/vendor) through a fake `fetch`, so a change in the vendored copy
// that breaks the archive's assumptions fails here and not in a nightly run.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { openArchive } from "../src/db.ts";
import type { GarminLike } from "../src/pacer.ts";
import { runSync, type SyncOptions } from "../src/sync.ts";
import { addDays } from "../src/util.ts";
import { _resetCachesForTests, GarminClient, TOKEN_PATH } from "../src/vendor/garmin.ts";
import { MemoryKV } from "../src/vendor/memory-kv.ts";
import { apiError, asFetch, FakeGarmin } from "./fake-garmin.ts";

// Nothing here may reach Garmin: a client that stopped honouring the fetch it is given falls back
// to the global one, and that one refuses.
const noNetwork = () => Promise.reject(new Error("tests do not talk to the network"));
globalThis.fetch = noNetwork;

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const KEY = "GCDC_test-key-that-must-never-be-stored";

/** The moment every run happens at, and the day it is then in the fake's zone (Asia/Tashkent, UTC+5). */
const NOW = Date.parse("2026-11-25T20:00:00Z");
const TODAY = "2026-11-26";

/** A temp archive in front of the real client, and behind that a fake Garmin with five days of data and two activities. */
function setup(o: { tokenStatus?: () => number } = {}) {
	_resetCachesForTests();
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-contract-"));
	const db = openArchive(dir);
	const fake = new FakeGarmin();
	const net = asFetch(fake, o);
	const client = new GarminClient({ apiKey: KEY, kv: new MemoryKV(), fetch: net.fetch }) as GarminLike;
	const logs: string[] = [];
	for (let i = 0; i < 5; i++) fake.addDay(addDays(TODAY, -i));
	fake.addActivity(101, `${addDays(TODAY, -4)} 18:15:00`);
	fake.addActivity(102, `${addDays(TODAY, -1)} 07:00:00`);
	const run = (extra: Partial<SyncOptions> = {}) =>
		runSync({ db, client, dataDir: dir, minIntervalMs: 0, budget: 5000, now: () => new Date(NOW), sleep: async () => {}, log: (l) => logs.push(l), ...extra });
	cleanups.push(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const one = (sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as Record<string, any>;
	return { db, dir, fake, net, logs, run, one };
}

describe("the archive on top of the real Garmin client", () => {
	it("a whole sync: one token exchange with the key, bearer calls after it, everything stored", async () => {
		const t = setup();
		const s = await t.run();
		assert.equal(s.errors, 0, t.logs.join("\n"));
		assert.equal(s.stoppedReason, undefined);
		assert.deepEqual(s.failedSteps, []);
		assert.equal(t.net.tokens(), 1);
		const token = t.net.seen.filter((r) => r.path === TOKEN_PATH);
		assert.deepEqual(token.map((r) => [r.method, r.authorization]), [["POST", `ApiKey ${KEY}`]]);
		assert.ok(t.net.seen.filter((r) => r.path !== TOKEN_PATH).every((r) => r.method === "GET" && /^Bearer e30\./.test(r.authorization ?? "")));
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL").n, 5);
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'hrv_readings' AND payload IS NOT NULL").n, 5);
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200 AND detail_status = 200").n, 2, "both files and both details");
		// An empty 204 body (no HRV in a range) is "nothing", not an error.
		assert.ok(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'hrv_summary' AND payload IS NULL").n > 0);
		const stored = JSON.stringify(t.db.prepare("SELECT * FROM meta").all()) + JSON.stringify(t.db.prepare("SELECT * FROM run").all()) + JSON.stringify(t.db.prepare("SELECT * FROM snapshot").all()) + t.logs.join("\n");
		assert.ok(!stored.includes(KEY) && !/Bearer |ApiKey /.test(stored), "neither the key nor a token is stored or logged");
	});

	it("HTTP 404 for a file or a detail reaches the archive as Garmin's answer about that activity: its status, one request, one look, one error, and the step fails naming the activity", async () => {
		const t = setup();
		t.fake.files.delete(102);
		t.fake.details.delete(101);
		const s = await t.run();
		assert.deepEqual({ ...t.one("SELECT file_status, file_attempts, file_path FROM activity WHERE activity_id = 102") }, { file_status: 404, file_attempts: 1, file_path: null });
		assert.deepEqual({ ...t.one("SELECT detail_status, detail_attempts, detail_json FROM activity WHERE activity_id = 101") }, { detail_status: 404, detail_attempts: 1, detail_json: null });
		assert.equal(t.fake.paths(/^\/download-service\/files\/activity\/102$/).length, 1, "the client does not ask twice for a file Garmin does not have");
		assert.equal(t.fake.paths(/^\/activity-service\/activity\/101$/).length, 1, "nor for a detail");
		assert.equal(t.net.tokens(), 1, "and takes no new token for it");
		assert.deepEqual([s.errors, s.retriedAttempts], [2, 0]);
		assert.deepEqual(s.failedSteps, ["activity_files", "activity_details"]);
		assert.equal(s.steps.activity_files!.note, "Garmin did not give the file of activity 102; asked again later");
		assert.equal(s.steps.activity_details!.note, "Garmin did not give the detail of activity 101; asked again later");
		assert.equal(s.stoppedReason, undefined, "an answer about one activity, not a failure of the run");
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200").n + t.one("SELECT count(*) n FROM activity WHERE detail_status = 200").n, 2, "the other file and the other detail were stored");
	});

	it("a key refused at the token exchange stops the run before any data call", async () => {
		for (const status of [401, 403]) {
			const t = setup({ tokenStatus: () => status });
			const s = await t.run();
			assert.equal(s.stoppedReason, "auth", `token exchange answered ${status}`);
			assert.equal(t.net.seen.filter((r) => r.path !== TOKEN_PATH).length, 0);
		}
	});

	it("a 401 on data: the client fetches a fresh token and retries once; still 401 stops the run", async () => {
		const t = setup();
		t.fake.fail = (c) => (c.path.includes("dailysummaries") ? apiError(401, c.path) : undefined);
		const s = await t.run();
		assert.equal(s.stoppedReason, "auth");
		assert.equal(t.net.tokens(), 2, "the client tried a fresh token before giving up");
		assert.equal(t.fake.paths(/dailysummaries/).length, 2);
		assert.equal(t.fake.paths(/dailySleepSummariesByDate/).length, 0, "nothing after the stop");
	});

	it("HTTP 429 and HTTP 5xx reach the pacing rules with their status", async () => {
		const t = setup();
		t.fake.fail = (c) => (c.path.includes("dailysummaries") ? apiError(429, c.path) : undefined);
		assert.equal((await t.run()).stoppedReason, "rate_limited");

		const u = setup();
		let n = 0;
		u.fake.fail = (c) => (c.path.includes("bodyBattery") && n++ === 0 ? apiError(500, c.path) : undefined);
		const s = await u.run();
		assert.deepEqual(s.failedSteps, []);
		assert.equal(u.one("SELECT count(*) n FROM day_data WHERE dataset = 'body_battery' AND payload IS NOT NULL").n, 5, "the one retry got it");
	});

	it("HTTP 400 reaches the archive as a refusal of that request; the client does not cache answers", async () => {
		const t = setup();
		t.fake.fail = (c) => (c.path.includes("/hrv-service/hrv/daily/") ? apiError(400, c.path, "{}") : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["hrv_summary"]);
		assert.match(s.steps.hrv_summary!.note ?? "", /none of its requests was answered|requests in a row failed/);
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'hrv_summary'").n, 0);

		const u = setup();
		const client = new GarminClient({ apiKey: KEY, kv: new MemoryKV(), fetch: u.net.fetch });
		const a = await client.get("/usersummary-service/v2/dailysummaries", { startDate: "2020-01-01", endDate: "2020-01-02" });
		const b = await client.get("/usersummary-service/v2/dailysummaries", { startDate: "2020-01-01", endDate: "2020-01-02" });
		assert.deepEqual(a, b);
		assert.equal(u.fake.paths(/dailysummaries/).length, 2, "the same question twice is two requests: the archive always sees Garmin's current answer");
	});

	it("a failed request is logged with its status and path, never with the response body", async () => {
		const t = setup();
		t.fake.fail = (c) => (c.path.includes("spo2acclimation") ? apiError(500, c.path) : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["spo2"]);
		const text = t.logs.join("\n") + JSON.stringify(s.steps);
		assert.match(text, /HTTP 500/);
		assert.match(text, /spo2acclimation/);
		assert.doesNotMatch(text, /must not reach the logs|restingHeartRate/);
	});

	it("the global fetch is blocked in this file: a client that is not given a fetch of its own gets the refusal instead of the network", async () => {
		// Checked first, so the call below cannot leave this process whatever happens to the block.
		assert.equal(globalThis.fetch, noNetwork);
		_resetCachesForTests();
		const client = new GarminClient({ apiKey: KEY, kv: new MemoryKV() });
		await assert.rejects(client.get("/userprofile-service/userprofile/settings"), /tests do not talk to the network/);
	});
});

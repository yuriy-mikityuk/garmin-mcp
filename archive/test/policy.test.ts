// The request policy, number by number: how far apart requests are and how many a run
// may make, what a 429, a server error, a refusal or a dead network leads to, when a
// step or the whole run gives up, how failures are counted, and that no key or token
// ends up in a log line or a stored row. The rules themselves are in src/pacer.ts.
//
// Garmin publishes no limits, so these rules are all that keeps an unattended run
// polite. Times are read from a clock that only moves when the code sleeps, at the
// moment a request reaches Garmin: a total over a whole run hides a missing wait
// behind the ordinary pauses.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { ALL_STEPS } from "../src/datasets.ts";
import { openArchive } from "../src/db.ts";
import { type GarminLike, Pacer, RequestFailed, StopRun } from "../src/pacer.ts";
import { runSync, type SyncOptions } from "../src/sync.ts";
import { addDays, describeError } from "../src/util.ts";
import { _resetCachesForTests, type FetchLike, GarminClient, TOKEN_PATH } from "../src/vendor/garmin.ts";
import { MemoryKV } from "../src/vendor/memory-kv.ts";
import { apiError, asFetch, type Call, FakeGarmin } from "./fake-garmin.ts";

// Nothing here may reach Garmin, even if a client were built without the fake fetch.
globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** Local today in the fake's zone (Asia/Tashkent, UTC+5) at the clock every test starts with: 2026-11-26. */
const TODAY = "2026-11-26";
const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** A temp archive and a clock that only moves when the code sleeps; `sleeps` is every wait the code asked for. */
function archive() {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-policy-"));
	const db = openArchive(dir);
	cleanups.push(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const clock = { t: Date.parse("2026-11-25T20:00:00Z") };
	const logs: string[] = [];
	const sleeps: number[] = [];
	/** What every run is given. No interval and no budget: runSync's own apply unless a test adds them. */
	const bare = (client: GarminLike): SyncOptions => ({
		db,
		client,
		dataDir: dir,
		now: () => new Date(clock.t),
		sleep: async (ms) => {
			sleeps.push(ms);
			clock.t += ms;
		},
		log: (l) => logs.push(l),
	});
	// Copies with an ordinary prototype, so rows compare equal to objects written out in a test.
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	return { dir, db, clock, logs, sleeps, bare, rows, one };
}

/** The archive in front of a fake Garmin. `at[i]` is the clock when `fake.calls[i]` reached it. */
function setup() {
	const a = archive();
	const fake = new FakeGarmin();
	const at: number[] = [];
	const client: GarminLike = {
		get: (path, params) => {
			at.push(a.clock.t);
			return fake.get(path, params);
		},
		getBytes: (path) => {
			at.push(a.clock.t);
			return fake.getBytes(path);
		},
	};
	const run = (extra: Partial<SyncOptions> = {}) => runSync({ ...a.bare(client), minIntervalMs: 1000, budget: 10_000, ...extra });
	/** The clock at each request that matches. */
	const when = (match: RegExp | ((c: Call) => boolean)) => at.filter((_, i) => (match instanceof RegExp ? match.test(fake.calls[i]!.path) : match(fake.calls[i]!)));
	return { ...a, fake, at, client, run, when };
}

const KEY = "GCDC_test-key-that-must-never-be-stored";

/**
 * The same with the real vendored client in between, so the errors are the client's own.
 * `http` is every HTTP call that left the client, token exchanges included. With `echo`, every
 * refusal repeats the credential it was sent in its body: the worst an error page could do.
 */
function setupReal(o: { echo?: boolean; intercept?: (path: string) => Response | undefined } = {}) {
	const a = archive();
	const fake = new FakeGarmin();
	/** What the token endpoint answers: the statuses in `next` one after another, then `status`. */
	const token = { status: 200, next: [] as number[] };
	const net = asFetch(fake, { tokenStatus: () => token.next.shift() ?? token.status });
	const http: { path: string; authorization: string; at: number }[] = [];
	const fetch: FetchLike = async (input, init) => {
		// As a real fetch does: a header it cannot send is refused before anything leaves, and the
		// error quotes the value.
		const authorization = new Headers(init?.headers).get("authorization") ?? "";
		const path = new URL(String(input)).pathname;
		http.push({ path, authorization, at: a.clock.t });
		const res = o.intercept?.(path) ?? (await net.fetch(input, init));
		if (!o.echo || res.ok) return res;
		return new Response(JSON.stringify({ error: "refused", received: { authorization } }), { status: res.status });
	};
	// A client as each run of the CLI makes one: a new process, with no token left from the run before.
	const newClient = () => {
		_resetCachesForTests();
		return new GarminClient({ apiKey: KEY, kv: new MemoryKV(), fetch }) as GarminLike;
	};
	const run = (extra: Partial<SyncOptions> = {}) => runSync({ ...a.bare(newClient()), minIntervalMs: 1000, budget: 10_000, ...extra });
	const exchanges = (from = 0) => http.slice(from).filter((r) => r.path === TOKEN_PATH);
	return { ...a, fake, token, http, newClient, run, exchanges };
}

/**
 * Ten days of data ending today and three activities. History starts 30 days before the first
 * activity, so it is 40 days long: one window for the 90-day datasets, two for the 28-day ones.
 */
function smallAccount(fake: FakeGarmin) {
	for (let i = 0; i < 10; i++) fake.addDay(addDays(TODAY, -i));
	fake.addActivity(101, `${addDays(TODAY, -9)} 18:15:00`);
	fake.addActivity(102, `${addDays(TODAY, -4)} 07:00:00`, { type: "road_biking", name: "Ride", distance: 40_000 });
	fake.addActivity(103, `${addDays(TODAY, -1)} 19:00:00`, { type: "breathwork", name: "Когерентность", distance: 0 });
}

/** A fail hook: the requests that match fail with these statuses, one after another, and are answered from then on. */
function inTurn(match: RegExp, ...statuses: number[]) {
	let n = 0;
	return (c: Call) => (match.test(c.path) && n < statuses.length ? apiError(statuses[n++]!, c.path) : undefined);
}

/** The heart rate of the day `back` days ago. One-day datasets are asked newest day first, so 0 is asked first. */
const heartRate = (...back: number[]) => {
	const days = new Set(back.map((i) => addDays(TODAY, -i)));
	return (c: Call) => c.path.includes("dailyHeartRate") && days.has(String(c.params?.date));
};

const withData = (t: { one: ReturnType<typeof archive>["one"] }, dataset: string) => t.one("SELECT count(*) n FROM day_data WHERE dataset = ? AND payload IS NOT NULL", dataset).n;

describe("pacing and budget", () => {
	for (const [how, given] of [
		["left out", {}],
		["passed as undefined, as the CLI does without its flags", { minIntervalMs: undefined, budget: undefined }],
	] as const) {
		it(`with the interval and the budget ${how}, requests are 1.2 s apart and the run stops at 400`, async () => {
			const t = setup();
			// Far more than 400 requests of work: the files and details of 300 activities alone are 600.
			for (let i = 0; i < 300; i++) t.fake.addActivity(5000 + i, `${addDays(TODAY, -(i % 30))} 10:00:00`);
			const start = t.clock.t;
			const s = await runSync({ ...t.bare(t.client), ...given });
			assert.equal(s.stoppedReason, "budget");
			assert.equal(s.requests, 400);
			assert.equal(t.fake.calls.length, 400, "and not one more reached Garmin");
			assert.equal(t.one("SELECT requests FROM run WHERE id = ?", s.runId).requests, 400);
			assert.equal(t.at[0], start, "the first request does not wait");
			const gaps = new Set(t.at.slice(1).map((x, i) => x - t.at[i]!));
			assert.deepEqual([...gaps], [1200], "every other one goes out 1.2 s after the one before");
		});
	}

	it("the pause runs from the end of the previous request, however long that took, and requests never overlap", async () => {
		const t = setup();
		smallAccount(t.fake);
		// One request is refused after taking its time: the pause after a failure runs from its end too.
		t.fake.fail = (c) => (heartRate(3)(c) ? apiError(400, c.path) : undefined);
		const spans: { start: number; end: number }[] = [];
		let open = 0;
		let most = 0;
		// A Garmin that takes its time: 0.3 s to 3.1 s for a call, often longer than the pause itself.
		const slowly = async <T,>(call: () => Promise<T>): Promise<T> => {
			const span = { start: t.clock.t, end: Number.NaN };
			spans.push(span);
			most = Math.max(most, ++open);
			t.clock.t += 300 + (spans.length % 5) * 700;
			try {
				return await call();
			} finally {
				span.end = t.clock.t;
				open--;
			}
		};
		const client: GarminLike = { get: (path, params) => slowly(() => t.fake.get(path, params)), getBytes: (path) => slowly(() => t.fake.getBytes(path)) };
		const s = await t.run({ client });
		assert.equal(s.errors, 1, "the one refused request");
		assert.equal(s.stoppedReason, undefined);
		assert.equal(spans.length, s.requests, "every request of the run was timed");
		assert.ok(s.requests >= 50, "and it was a whole run");
		assert.equal(most, 1, "one request at a time");
		for (let i = 1; i < spans.length; i++) {
			assert.equal(spans[i]!.start - spans[i - 1]!.end, 1000, `request ${i + 1} started ${spans[i]!.start - spans[i - 1]!.end} ms after request ${i} ended (which had taken ${spans[i - 1]!.end - spans[i - 1]!.start} ms)`);
		}
	});

	it("retries are requests too: a run never sends more than its budget", async () => {
		const t = setup();
		smallAccount(t.fake);
		// Every request meets a server error once and is answered on its retry, so each costs two.
		const met = new Set<string>();
		t.fake.fail = (c) => {
			const key = JSON.stringify(c);
			if (met.has(key)) return undefined;
			met.add(key);
			return apiError(503, c.path);
		};
		const s = await t.run({ budget: 20 });
		assert.equal(s.stoppedReason, "budget");
		assert.equal(t.fake.calls.length, 20, "ten requests and their ten retries, then the budget is spent");
		assert.equal(s.requests, 20);
		assert.equal(s.errors, 0, "every one of them was answered in the end");
	});
});

describe("HTTP 429", () => {
	it("the one retry comes at least a minute after the 429, and the run goes on", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = inTurn(/dailysummaries/, 429);
		const s = await t.run();
		const asked = t.when(/dailysummaries/);
		assert.equal(asked.length, 2, "asked once more, and only once");
		assert.ok(asked[1]! - asked[0]! >= 60_000, `the retry came ${asked[1]! - asked[0]!} ms after the 429`);
		assert.equal(s.stoppedReason, undefined, "one 429 is survived");
		assert.equal(s.errors, 0, "and is not an error: the request was answered in the end");
		assert.equal(withData(t, "daily_summary"), 10, "the retry's answer was stored");
		assert.ok(t.logs.some((l) => l.includes("HTTP 429")), "being throttled is said in the log");
	});

	it("a second 429 later in the same run, on another endpoint, stops the run at once: no second wait, no retry", async () => {
		const t = setup();
		smallAccount(t.fake);
		// The daily summaries are throttled once, and many answered requests later one heart-rate day is.
		const later = heartRate(2);
		const throttled = new Set<string>();
		t.fake.fail = (c) => {
			const which = c.path.includes("dailysummaries") ? "summaries" : later(c) ? "heart rate" : undefined;
			if (!which || throttled.has(which)) return undefined;
			throttled.add(which);
			return apiError(429, c.path);
		};
		const s = await t.run();
		assert.equal(s.stoppedReason, "rate_limited");
		assert.equal(t.when(/dailysummaries/).length, 2, "the first 429 got its wait and its retry");
		assert.equal(withData(t, "daily_summary"), 10);
		const second = t.when(later);
		assert.equal(second.length, 1, "the second 429 is not retried");
		assert.ok(later(t.fake.calls.at(-1)!), "and nothing is asked after it");
		assert.ok(t.fake.calls.length - t.fake.paths(/dailysummaries/).length > 20, "although plenty of requests were answered in between");
		assert.equal(t.clock.t, second[0], "the run ends the moment the second 429 arrives");
		assert.deepEqual(t.sleeps.filter((ms) => ms > 5000), [60_000], "one long wait in the whole run");
	});

	it("a 429 on the retry of a server error is still the run's first: it gets its wait and one more try", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = inTurn(/dailysummaries/, 502, 429);
		const s = await t.run();
		const asked = t.when(/dailysummaries/);
		assert.equal(asked.length, 3, "the try, its retry after the server error, and the retry after the 429");
		assert.ok(asked[2]! - asked[1]! >= 60_000, `the last try came ${asked[2]! - asked[1]! } ms after the 429`);
		assert.equal(s.stoppedReason, undefined, "a single 429 never stops a run");
		assert.deepEqual(s.failedSteps, []);
		assert.equal(withData(t, "daily_summary"), 10, "the third try's answer was stored");
	});

	it("no request is sent more than three times: one retry for a server error and one for the 429, in either order", async () => {
		for (const answers of [[502, 429, 502], [429, 502, 502]]) {
			const t = setup();
			smallAccount(t.fake);
			// A fourth try would be answered, so nothing but the limit keeps it from being made.
			t.fake.fail = inTurn(/dailysummaries/, ...answers);
			const s = await t.run();
			assert.equal(t.fake.paths(/dailysummaries/).length, 3, `after ${answers.join(", ")}`);
			assert.equal(s.steps.daily_summary!.errors, 1, "the request counts as failed");
			assert.equal(s.stoppedReason, undefined, "and the run goes on");
		}
	});
});

describe("server errors, refusals and failures without a status", () => {
	it("a server error gets exactly one retry, five seconds later", async () => {
		const t = setup();
		smallAccount(t.fake);
		const thatDay = heartRate(5);
		t.fake.fail = (c) => (thatDay(c) ? apiError(500, c.path) : undefined);
		const s = await t.run();
		const tries = t.when(thatDay);
		assert.equal(tries.length, 2, "the try and one retry, then it is the next day's turn");
		assert.equal(tries[1]! - tries[0]!, 5000);
		assert.equal(withData(t, "heart_rate"), 9, "the other days were fetched");
		assert.deepEqual(s.failedSteps, []);
		assert.equal(s.stoppedReason, undefined);
	});

	for (const status of [400, 403]) {
		it(`HTTP ${status} on a data call refuses that one request: not retried, not waited for, and the run goes on`, async () => {
			const t = setup();
			smallAccount(t.fake);
			const thatDay = heartRate(5);
			t.fake.fail = (c) => (thatDay(c) ? apiError(status, c.path) : undefined);
			const s = await t.run();
			assert.equal(t.when(thatDay).length, 1, "asked once");
			assert.ok(t.sleeps.every((ms) => ms === 1000), "nothing was waited for but the pause between requests");
			assert.equal(s.steps.heart_rate!.errors, 1);
			assert.equal(s.retriedAttempts, 0);
			assert.equal(withData(t, "heart_rate"), 9, "the other days were fetched");
			// Only 401 says the key itself is refused; a 403 here is about this one piece of data.
			assert.equal(s.stoppedReason, undefined);
		});
	}

	for (const [what, outage] of [
		["HTTP 503", (path: string) => apiError(503, path)],
		["a network failure, which has no HTTP status,", () => new TypeError("fetch failed")],
		["a timeout, which has no HTTP status,", () => new DOMException("The operation was aborted due to timeout", "TimeoutError")],
	] as const) {
		it(`${what} is an outage: retried once after 5 s, counted in a row, and never a look at a file or detail`, async () => {
			const t = setup();
			smallAccount(t.fake);
			// Every download and the detail of one activity fail; everything else is answered.
			const down = (c: Call) => c.path.includes("download-service") || c.path === "/activity-service/activity/103";
			t.fake.fail = (c) => (down(c) ? outage(c.path) : undefined);
			const first = await t.run();
			const tries = t.when(down);
			assert.equal(tries.length, 8, "three files and one detail, each tried twice");
			for (let i = 0; i < tries.length; i += 2) assert.equal(tries[i + 1]! - tries[i]!, 5000, "the retry comes 5 s after the try");
			assert.deepEqual(first.failedSteps, ["activity_files"], "three failed requests in a row end the step");
			assert.match(first.steps.activity_files!.note ?? "", /3 requests in a row failed/);
			assert.equal(first.errors, 4, "four requests failed");
			assert.equal(first.retriedAttempts, 8, "in eight attempts");
			assert.equal(first.stoppedReason, undefined);
			assert.deepEqual(t.one("SELECT max(file_attempts) files, max(detail_attempts) details FROM activity"), { files: 0, details: 0 }, "an outage is not an answer: it is not a look at any of them");
			assert.deepEqual([first.pending.activity_files, first.pending.activity_details], [3, 1], "all of them are still to fetch");

			// An outage is asked again on every run, the same day too; a definite answer would wait for another day.
			t.clock.t += HOUR;
			await t.run();
			assert.equal(t.when(down).length, 16);
			assert.deepEqual(t.one("SELECT max(file_attempts) files, max(detail_attempts) details FROM activity"), { files: 0, details: 0 });

			// Everything fails: five requests in a row, across steps, end the run.
			t.clock.t += HOUR;
			const before = t.fake.calls.length;
			t.fake.fail = (c) => outage(c.path);
			const dead = await t.run();
			assert.equal(dead.stoppedReason, "too_many_failures");
			assert.equal(t.fake.calls.length - before, 10, "five requests, each tried twice");
			assert.deepEqual([dead.errors, dead.retriedAttempts], [5, 10]);

			t.clock.t += HOUR;
			t.fake.fail = () => undefined;
			const healed = await t.run();
			assert.deepEqual(healed.failedSteps, []);
			assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200 AND detail_status = 200").n, 3, "everything arrives as soon as the outage is over");
		});
	}
});

describe("failures in a row", () => {
	it("failed requests with an answered one between them never end a step or the run, however many there are", async () => {
		const t = setup();
		smallAccount(t.fake);
		// Ten heart-rate days, newest first: fail, fail, answered, three times over, then one more failure.
		// Each failure is a try and its retry, so four failed attempts in a row are still two failed requests.
		const failing = heartRate(0, 1, 3, 4, 6, 7, 9);
		t.fake.fail = (c) => (failing(c) ? apiError(500, c.path) : undefined);
		const s = await t.run();
		assert.equal(s.steps.heart_rate!.errors, 7, "seven requests failed, never three in a row");
		assert.equal(t.fake.paths(/dailyHeartRate/).length, 17, "all ten days were asked, the seven failing ones twice");
		assert.deepEqual(s.failedSteps, []);
		assert.equal(s.stoppedReason, undefined);
		assert.equal(withData(t, "heart_rate"), 3);
		assert.equal(withData(t, "spo2"), 10, "the steps after it ran");
	});

	it("the third failed request in a row ends the step, and only the step", async () => {
		const t = setup();
		smallAccount(t.fake);
		// Fail, fail, answered, then fail, fail, fail. Refusals, so every request is one call.
		const failing = heartRate(0, 1, 3, 4, 5);
		t.fake.fail = (c) => (failing(c) ? apiError(400, c.path) : undefined);
		const s = await t.run();
		const asked = t.fake.calls.filter((c) => c.path.includes("dailyHeartRate")).map((c) => c.params?.date);
		assert.deepEqual(asked, [0, 1, 2, 3, 4, 5].map((i) => addDays(TODAY, -i)), "two failures and an answer do not end it; the third failure in a row does, and the older days are left for the next run");
		assert.deepEqual(s.failedSteps, ["heart_rate"]);
		assert.match(s.steps.heart_rate!.note ?? "", /3 requests in a row failed/);
		assert.equal(s.steps.heart_rate!.errors, 5, "the request that ended the step is counted once, like the others");
		assert.equal(s.stoppedReason, undefined, "five failures in the run, but not in a row");
		assert.equal(withData(t, "spo2"), 10, "the steps after it ran");
	});

	it("Garmin saying an activity has no file is an answered request for the count in a row: the refusals on either side of it are not three in a row, though each of the four is a look and an error and the step fails for them", async () => {
		const t = setup();
		t.fake.addDay(TODAY);
		// Files are asked newest activity first: refused, refused, no such file, refused.
		[701, 702, 703, 704].forEach((id, i) => t.fake.addActivity(id, `${TODAY} 0${9 - i}:00:00`, id === 703 ? { file: null } : {}));
		t.fake.fail = (c) => (/download-service\/files\/activity\/(701|702|704)$/.test(c.path) ? apiError(400, c.path) : undefined);
		const s = await t.run();
		assert.deepEqual(t.fake.paths(/download-service/).map((p) => Number(p.split("/").pop())), [701, 702, 703, 704], "the step went on past the third request that brought no file");
		assert.deepEqual(t.rows("SELECT file_status, file_attempts FROM activity ORDER BY activity_id"), [400, 400, 404, 400].map((file_status) => ({ file_status, file_attempts: 1 })), "each got Garmin's own status for it, and one look");
		assert.equal(s.steps.activity_files!.errors, 4, "four files not given are four errors, the missing one among them");
		assert.deepEqual(s.failedSteps, ["activity_files"]);
		assert.equal(s.steps.activity_files!.note, "Garmin did not give the file of 4 activities: 701, 702, 703, 704; asked again later", "the step fails for the files it was not given, not for three requests failing in a row");
		assert.equal(s.retriedAttempts, 0);
		assert.equal(s.stoppedReason, undefined);
	});

	it("such an answer breaks the five in a row across steps too: two failed requests before it and four after it do not stop the run", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.files.delete(103);
		// Body Battery's two windows are refused, then the files, newest first: no such file, refused, refused;
		// then the details: refused, refused, answered. Without the answer in between, the fifth failure in a
		// row would be the first detail.
		t.fake.fail = (c) => (/bodyBattery|download-service\/files\/activity\/10[12]$|activity-service\/activity\/10[23]$/.test(c.path) ? apiError(400, c.path) : undefined);
		const s = await t.run();
		assert.equal(s.stoppedReason, undefined, "two failures, an answer, four failures: never five in a row");
		assert.deepEqual(s.failedSteps, ["body_battery", "activity_files", "activity_details"]);
		assert.deepEqual(t.rows("SELECT activity_id, file_status, detail_status FROM activity ORDER BY activity_id"), [
			{ activity_id: 101, file_status: 400, detail_status: 200 },
			{ activity_id: 102, file_status: 400, detail_status: 400 },
			{ activity_id: 103, file_status: 404, detail_status: 400 },
		]);
		assert.deepEqual([s.steps.body_battery!.errors, s.steps.activity_files!.errors, s.steps.activity_details!.errors], [2, 3, 2]);
		assert.equal(withData(t, "spo2"), 10, "the steps after them ran");
	});

	it("four failed requests in a row across steps do not stop the run; the fifth does", async () => {
		// Sleep and the HRV summary have two windows each, VO2 max has one: 2 + 2 (+ 1) failures in a row,
		// and no step reaches three of its own.
		const four = setup();
		smallAccount(four.fake);
		four.fake.fail = (c) => (/dailySleepSummariesByDate|hrv-service\/hrv\/daily/.test(c.path) ? apiError(400, c.path) : undefined);
		const went = await four.run();
		assert.equal(went.stoppedReason, undefined);
		assert.deepEqual(went.failedSteps, ["sleep", "hrv_summary"]);
		assert.equal(four.fake.paths(/hrv-service\/hrv\/daily/).length, 2, "each step counts its own three in a row from zero");
		assert.equal(withData(four, "vo2max"), 10, "the next step was answered and the run went on");
		assert.equal(withData(four, "spo2"), 10);

		const five = setup();
		smallAccount(five.fake);
		five.fake.fail = (c) => (/dailySleepSummariesByDate|hrv-service\/hrv\/daily|maxmet/.test(c.path) ? apiError(400, c.path) : undefined);
		const stopped = await five.run();
		assert.equal(stopped.stoppedReason, "too_many_failures");
		assert.deepEqual(stopped.failedSteps, ["sleep", "hrv_summary", "vo2max"]);
		assert.equal(five.fake.paths(/maxmet/).length, 1, "the fifth failure in a row is the last request of the run");
		assert.ok(five.fake.calls.at(-1)!.path.includes("maxmet"), "nothing is asked after it");
	});

	it("when the fifth failure in a row is also its step's third, the run ends, not only the step", async () => {
		const t = setup();
		smallAccount(t.fake);
		// A healthy run first, so the files and details are in: a refusal for one of those is an answer
		// about that activity and would end the row of failures. A day later Body Battery's two windows
		// fail, nothing is asked for files and details, then the first three days of the one-day summary fail.
		assert.deepEqual((await t.run()).failedSteps, []);
		t.clock.t += 21 * HOUR;
		const asked = t.fake.calls.length;
		t.fake.fail = (c) => (/bodyBattery|usersummary-service\/usersummary\/daily$/.test(c.path) ? apiError(400, c.path) : undefined);
		const s = await t.run();
		assert.equal(s.stoppedReason, "too_many_failures");
		const later = t.fake.calls.slice(asked).map((c) => c.path);
		assert.deepEqual([later.filter((p) => p.includes("bodyBattery")).length, later.filter((p) => /download-service|activity-service\/activity\/\d+$/.test(p)).length, later.filter((p) => p.endsWith("/usersummary/daily")).length], [2, 0, 3]);
		assert.ok(later.at(-1)!.endsWith("/usersummary/daily"), "nothing is asked after it: Garmin is left alone, not just this step");
	});
});

describe("what is an answer and what is a failure", () => {
	it("HTTP 404 for an activity's file or detail is Garmin's answer about that activity: never a failed request in a row, however many there are, but each is a look and an error and the first look fails its step", async () => {
		const t = setup();
		t.fake.addDay(TODAY);
		for (let i = 0; i < 6; i++) {
			t.fake.addActivity(700 + i, `${TODAY} 0${i}:00:00`, { file: null });
			t.fake.details.delete(700 + i);
		}
		const s = await t.run();
		assert.equal(s.stoppedReason, undefined, "twelve of them one after another, and the run went on: none is a failed request");
		assert.equal(t.fake.paths(/^\/download-service\/files\/activity\/\d+$/).length, 6, "every file was asked for, once: the step did not end at the third");
		assert.equal(t.fake.paths(/^\/activity-service\/activity\/\d+$/).length, 6, "and every detail");
		assert.equal(s.retriedAttempts, 0);
		assert.deepEqual(t.one("SELECT sum(file_status = 404) files, sum(detail_status = 404) details, sum(file_attempts + detail_attempts) looks FROM activity"), { files: 6, details: 6, looks: 12 });
		assert.deepEqual([s.steps.activity_files!.errors, s.steps.activity_details!.errors, s.errors], [6, 6, 12], "each answer without the thing is an error");
		assert.deepEqual(s.failedSteps, ["activity_files", "activity_details"], "and a first look that brought nothing fails its step");
		// Newest first. Nothing about requests in a row, and nothing about a step none of whose requests was answered.
		assert.equal(s.steps.activity_files!.note, "Garmin did not give the file of 6 activities: 705, 704, 703, 702, 701, 700; asked again later");
		assert.equal(s.steps.activity_details!.note, "Garmin did not give the detail of 6 activities: 705, 704, 703, 702, 701, 700; asked again later");
		assert.deepEqual([s.pending.activity_files, s.pending.activity_details], [0, 0], "answered, so none of them counts as still to fetch");
		assert.equal(withData(t, "heart_rate"), 1, "the steps after them ran");
	});

	it("anywhere else HTTP 404 is a failed request like any refusal: not retried, counted in a row, and no day is taken for empty", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = (c) => (c.path.includes("dailyHeartRate") ? apiError(404, c.path) : undefined);
		const s = await t.run();
		assert.equal(t.fake.paths(/dailyHeartRate/).length, 3, "three days asked once each, then the step gives up");
		assert.deepEqual(s.failedSteps, ["heart_rate"]);
		assert.equal(s.steps.heart_rate!.errors, 3);
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'heart_rate'").n, 0, "a request that broke says nothing about the day");

		// Also on a path that only begins like an activity's: the list of activity types.
		const u = setup();
		smallAccount(u.fake);
		u.fake.fail = (c) => (/heartRateZones|activityTypes|fitnessage/.test(c.path) ? apiError(404, c.path) : undefined);
		const v = await u.run({ only: ["snapshots"] });
		assert.match(v.steps.snapshots!.note ?? "", /3 requests in a row failed/, "the 404 for the activity types is the second failure of three, not an answer between two");
	});

	it("a download the client refuses as too large is an answer about that file: status 413, a look and an error, no retry, the next file is fetched, and each of the first three looks fails the step", async () => {
		const t = setup();
		smallAccount(t.fake);
		// What the vendored client throws for a file over its size limit: this message and no HTTP status.
		const tooLarge = (path: string) => Object.assign(new Error(`Garmin's file for ${path} is too large to process (31457280 bytes).`), { name: "GarminApiError" });
		t.fake.fail = (c) => (c.path.includes("download-service") ? tooLarge(c.path) : undefined);
		const s = await t.run();
		assert.equal(t.fake.paths(/download-service/).length, 3, "each file asked once: no retry on the spot, and the step went on to the next one");
		assert.ok(t.sleeps.every((ms) => ms === 1000), "nothing was waited for but the pause between requests");
		assert.deepEqual(t.rows("SELECT activity_id, file_status, file_attempts, file_path FROM activity ORDER BY activity_id"), [101, 102, 103].map((activity_id) => ({ activity_id, file_status: 413, file_attempts: 1, file_path: null })));
		assert.equal(s.steps.activity_files!.errors, 3, "each is an error");
		assert.deepEqual(s.failedSteps, ["activity_files"]);
		assert.equal(s.steps.activity_files!.note, "Garmin did not give the file of 3 activities: 103, 102, 101; asked again later", "the step fails for three files it was not given: three answers, not three failures in a row");
		assert.equal(s.retriedAttempts, 0);
		assert.equal(s.pending.activity_files, 0, "answered, so not waiting");
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE detail_status = 200").n, 3, "the run went on");

		// A definite answer is not asked again the same day, unlike an outage.
		t.clock.t += HOUR;
		const sameDay = await t.run();
		assert.equal(t.fake.paths(/download-service/).length, 3);
		assert.deepEqual(sameDay.failedSteps, [], "a run that did not look has nothing to say about them");

		// The second and the third look, each a day after the one before, fail the step again.
		for (const look of [2, 3]) {
			t.clock.t += DAY;
			const again = await t.run();
			assert.equal(t.fake.paths(/download-service/).length, 3 * look, `look ${look}: each file asked once more`);
			assert.deepEqual(t.one("SELECT min(file_attempts) least, max(file_attempts) most, max(file_status) status FROM activity"), { least: look, most: look, status: 413 });
			assert.deepEqual([again.failedSteps, again.steps.activity_files!.errors], [["activity_files"], 3], `look ${look}`);
		}
	});

	it("the real client's own refusal of an oversized download is read as that answer: status 413, one look, one error, and the step says which file it was not given", async () => {
		// A response that declares more bytes than the client is willing to read; it refuses without reading.
		const oversized = () => new Response(new Uint8Array([0x50, 0x4b, 3, 4]), { headers: { "content-length": String(26 * 1024 * 1024) } });
		const t = setupReal({ intercept: (path) => (path.endsWith("/files/activity/102") ? oversized() : undefined) });
		smallAccount(t.fake);
		const s = await t.run();
		assert.deepEqual(t.one("SELECT file_status, file_attempts, file_path FROM activity WHERE activity_id = 102"), { file_status: 413, file_attempts: 1, file_path: null });
		assert.equal(t.http.filter((r) => r.path.endsWith("/files/activity/102")).length, 1, "asked once");
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200").n, 2, "the other files were fetched");
		assert.deepEqual([s.errors, s.retriedAttempts], [1, 0]);
		assert.deepEqual(s.failedSteps, ["activity_files"]);
		assert.equal(s.steps.activity_files!.note, "Garmin did not give the file of activity 102; asked again later");
		assert.equal(s.stoppedReason, undefined);
	});

	it("an error that carries an HTTP status goes by that status even when it is worded like the client's size refusal, and words about size inside another failure are not the refusal", async () => {
		const ways: [string, (path: string) => Error, number][] = [
			["HTTP 500 worded as the refusal", (path) => Object.assign(new Error(`Garmin's file for ${path} is too large to process (31457280 bytes).`), { name: "GarminApiError", status: 500 }), 500],
			["a network failure that speaks of size", (path) => new TypeError(`fetch failed: the answer for ${path} is too large to process`), 0],
		];
		for (const [way, failure, stored] of ways) {
			const t = setup();
			smallAccount(t.fake);
			const thatFile = /\/files\/activity\/102$/;
			t.fake.fail = (c) => (thatFile.test(c.path) ? failure(c.path) : undefined);
			const s = await t.run();
			const tries = t.when(thatFile);
			assert.equal(tries.length, 2, `${way}: an outage, tried once more`);
			assert.equal(tries[1]! - tries[0]!, 5000, `${way}: five seconds later`);
			assert.deepEqual(t.one("SELECT file_status, file_attempts FROM activity WHERE activity_id = 102"), { file_status: stored, file_attempts: 0 }, `${way}: not an answer about the file, so no look and not status 413`);
			assert.deepEqual([s.errors, s.retriedAttempts, s.pending.activity_files], [1, 2, 1], `${way}: the file is still to fetch`);
		}
	});
});

describe("text in Garmin's response body decides nothing, through the real client", () => {
	const RANGE = "/sleep-service/sleep/dailySleepSummariesByDate";
	const FILE = "/download-service/files/activity/102";
	const DETAIL = "/activity-service/activity/102";

	/** The client's own messages, word for word: what the pacer's three message tests go by. */
	const OWN = {
		tooLarge: `Garmin's file for ${FILE} is too large to process (31457280 bytes).`,
		tokenFailed: "Garmin token exchange failed (HTTP 400): refused",
		noToken: "Garmin's token endpoint did not return a JWT with an exp claim",
		keyRefused: "Garmin rejected the Personal API key (it may have expired or been deleted).",
		noKey: "GARMIN_API_KEY is not set.",
	};
	/** An error body that repeats such a message, inside a JSON field and again at the start of a line: the worst a body could do. */
	const saying = (...words: string[]) => `${JSON.stringify({ message: words.join(" ") })}\n${words.join("\n")}`;
	const answering = (status: number, ...words: string[]) => () => new Response(saying(...words), { status });
	/** A response that declares more bytes than the client is willing to read. */
	const oversized = () => new Response(new Uint8Array([0x50, 0x4b, 3, 4]), { headers: { "content-length": String(26 * 1024 * 1024) } });

	type Answers = { token?: () => Response; data?: () => Response };

	/** One request through the real client and a pacer of its own, as the first request of a step. */
	async function ask(path: string, garmin: Answers) {
		const t = setupReal({ intercept: (p) => (p === TOKEN_PATH ? garmin.token : garmin.data)?.() });
		const o = t.bare(t.newClient());
		const pacer = new Pacer(o.client, { minIntervalMs: 1000, budget: 10, sleep: o.sleep, now: () => t.clock.t });
		let end: string;
		try {
			await (path === FILE ? pacer.getBytes(path) : pacer.getJson(path));
			end = "is answered with the thing itself";
		} catch (err) {
			if (err instanceof StopRun) end = `stops the run: ${err.reason}`;
			else if (err instanceof RequestFailed) end = `is ${pacer.answered ? "an answer" : "a failed request"} with ${err.status === undefined ? "no status" : `status ${err.status}`}`;
			else throw err;
		}
		return { end, sent: t.http.map((r) => (r.path === TOKEN_PATH ? "token" : "data")).join(", "), attempts: pacer.requests, retried: pacer.retried, waits: t.sleeps };
	}

	// What reached Garmin is written out: a retry shows as a second call, 5 s after the first.
	const cases: [what: string, path: string, garmin: Answers, end: string, sent: string][] = [
		["a range request answered HTTP 400 with the client's size refusal in the body", RANGE, { data: answering(400, OWN.tooLarge) }, "is a failed request with status 400", "token, data"],
		["a range request answered HTTP 500 with the size refusal in the body", RANGE, { data: answering(500, OWN.tooLarge) }, "is a failed request with status 500", "token, data, data"],
		["a download answered HTTP 400 with the size refusal of that very file in the body", FILE, { data: answering(400, OWN.tooLarge) }, "is an answer with status 400", "token, data"],
		["a download answered HTTP 503 with the size refusal of that very file in the body", FILE, { data: answering(503, OWN.tooLarge) }, "is a failed request with status 503", "token, data, data"],
		["a token exchange answered HTTP 500 with the size refusal in the body, while a file is asked for,", FILE, { token: answering(500, OWN.tooLarge) }, "is a failed request with no status", "token, token"],
		["a download answered HTTP 400 with a failed token exchange in the body", FILE, { data: answering(400, OWN.tokenFailed) }, "is an answer with status 400", "token, data"],
		["a detail answered HTTP 500 with a failed token exchange in the body", DETAIL, { data: answering(500, OWN.tokenFailed) }, "is a failed request with status 500", "token, data, data"],
		["a download answered HTTP 400 with the words for a token that is no token in the body", FILE, { data: answering(400, OWN.noToken) }, "is an answer with status 400", "token, data"],
		["a range request answered HTTP 400 with the key's refusal in the body", RANGE, { data: answering(400, OWN.keyRefused) }, "is a failed request with status 400", "token, data"],
		["a range request answered HTTP 502 with the key's refusal in the body", RANGE, { data: answering(502, OWN.keyRefused) }, "is a failed request with status 502", "token, data, data"],
		["a range request answered HTTP 400 with the words for a missing key in the body", RANGE, { data: answering(400, OWN.noKey) }, "is a failed request with status 400", "token, data"],
		["a token exchange answered HTTP 500 with the key's refusal in the body", RANGE, { token: answering(500, OWN.keyRefused) }, "is a failed request with no status", "token, token"],
		// What the client says itself still counts.
		["the client's own refusal of an oversized download, which has no status,", FILE, { data: oversized }, "is an answer with status 413", "token, data"],
		["the client's own refusal of the key, HTTP 401 at the exchange,", RANGE, { token: () => new Response("refused", { status: 401 }) }, "stops the run: auth", "token"],
		["the client's own refusal of the key, HTTP 403 at the exchange,", FILE, { token: () => new Response("refused", { status: 403 }) }, "stops the run: auth", "token"],
		["the client's own failed exchange, HTTP 404 at the token endpoint while a detail is asked for,", DETAIL, { token: () => new Response("refused", { status: 404 }) }, "is a failed request with no status", "token"],
	];
	for (const [what, path, garmin, end, sent] of cases) {
		const calls = sent.split(", ").length;
		const retried = calls === 3 || sent === "token, token";
		it(`${what} ${end}${end.startsWith("is a failed") ? (retried ? ", tried twice" : ", tried once") : ""}`, async () => {
			const got = await ask(path, garmin);
			assert.deepEqual(got, { end, sent, attempts: retried ? 2 : 1, retried: retried ? 2 : 0, waits: retried ? [5000] : [] });
		});
	}

	for (const status of [400, 500]) {
		it(`an endpoint that answers every request HTTP ${status} with a body that speaks of size fails its step like any other, and the log keeps the status`, async () => {
			const t = setupReal({ intercept: (path) => (path.includes("dailysummaries") ? answering(status, OWN.tooLarge)() : undefined) });
			smallAccount(t.fake);
			const s = await t.run();
			assert.deepEqual(s.failedSteps, ["daily_summary"]);
			assert.match(s.steps.daily_summary!.note ?? "", /none of its requests was answered/);
			assert.equal(s.steps.daily_summary!.errors, 1);
			assert.equal(t.http.filter((r) => r.path.includes("dailysummaries")).length, status === 500 ? 2 : 1, status === 500 ? "a server error, so tried once more" : "a refusal, so asked once");
			assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'daily_summary'").n, 0);
			const text = t.logs.join("\n");
			assert.match(text, new RegExp(`daily_summary .*HTTP ${status}`));
			assert.doesNotMatch(text, /HTTP 413/, "nothing was too large; Garmin only said so");
			assert.doesNotMatch(text, /31457280/, "and what it said stays out of the log");
		});
	}

	it("a download keeps the status Garmin gave it in the archive, whatever the body says about size and tokens: 400 is that refusal and a look, 500 is an outage and none", async () => {
		const body = [OWN.tooLarge, OWN.tokenFailed, OWN.noToken];
		const t = setupReal({
			intercept: (path) => (path.endsWith("/files/activity/103") ? answering(400, ...body)() : path.endsWith("/files/activity/102") ? answering(500, ...body)() : undefined),
		});
		smallAccount(t.fake);
		const s = await t.run();
		assert.deepEqual(t.rows("SELECT activity_id, file_status, file_attempts FROM activity ORDER BY activity_id"), [
			{ activity_id: 101, file_status: 200, file_attempts: 0 },
			{ activity_id: 102, file_status: 500, file_attempts: 0 },
			{ activity_id: 103, file_status: 400, file_attempts: 1 },
		]);
		assert.equal(t.http.filter((r) => r.path.endsWith("/files/activity/103")).length, 1, "the refusal was not retried");
		assert.equal(t.http.filter((r) => r.path.endsWith("/files/activity/102")).length, 2, "the server error was, once");
		assert.equal(t.exchanges().length, 1, "and no token was fetched anew for either");
		assert.deepEqual([s.errors, s.retriedAttempts, s.pending.activity_files], [2, 2, 1]);
		assert.equal(s.steps.activity_files!.note, "Garmin did not give the file of activity 103; asked again later");
	});

	it("words about the key in the body of a refused or failed data request do not stop the run: the run goes on and is not an auth stop", async () => {
		const body = [OWN.keyRefused, OWN.noKey];
		const t = setupReal({
			intercept: (path) => (path.includes("dailySleepSummariesByDate") ? answering(400, ...body)() : path.includes("/hrv-service/hrv/daily/") ? answering(502, ...body)() : undefined),
		});
		smallAccount(t.fake);
		const s = await t.run();
		assert.equal(s.stoppedReason, undefined, "the key is fine: Garmin answered everything else with it");
		assert.deepEqual(s.failedSteps, ["sleep", "hrv_summary"]);
		assert.equal(t.http.filter((r) => r.path.includes("dailySleepSummariesByDate")).length, 2, "both sleep windows were asked");
		assert.equal(withData(t, "daily_summary"), 10);
		assert.equal(withData(t, "spo2"), 10, "the run went on to its last step");
		assert.equal(t.exchanges().length, 1);
	});

	it("a token endpoint that fails with HTTP 500 and speaks of a rejected key is an outage, retried, and ends the run as too many failures, not as a refused key", async () => {
		const t = setupReal({ intercept: (path) => (path === TOKEN_PATH ? answering(500, OWN.keyRefused, OWN.noKey)() : undefined) });
		smallAccount(t.fake);
		const s = await t.run();
		assert.equal(s.stoppedReason, "too_many_failures");
		assert.deepEqual(t.http.map((r) => r.path), Array(10).fill(TOKEN_PATH), "five requests, the exchange tried twice for each, and not one data call");
		assert.deepEqual([s.errors, s.retriedAttempts], [5, 10]);
	});
});

describe("counting", () => {
	it("a request that answers 500 twice is one error and two retried attempts", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = inTurn(/dailysummaries/, 500, 500);
		const s = await t.run();
		assert.equal(s.errors, 1);
		assert.equal(s.retriedAttempts, 2);
		const row = t.one("SELECT errors, summary_json FROM run WHERE id = ?", s.runId);
		assert.equal(row.errors, 1, "the run row says the same");
		assert.equal(JSON.parse(row.summary_json).retriedAttempts, 2);
	});

	it("a 500 whose retry works is no error and one retried attempt", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = inTurn(/dailysummaries/, 500);
		const s = await t.run();
		assert.equal(s.errors, 0);
		assert.equal(s.retriedAttempts, 1);
		assert.deepEqual(s.failedSteps, []);
		assert.equal(withData(t, "daily_summary"), 10, "the retry's answer was stored");
		const row = t.one("SELECT errors, summary_json FROM run WHERE id = ?", s.runId);
		assert.equal(row.errors, 0);
		assert.equal(JSON.parse(row.summary_json).retriedAttempts, 1);
	});

	it("five failed requests in a row are five errors, in the summary and in the run row", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = (c) => apiError(503, c.path);
		const s = await t.run();
		assert.equal(s.stoppedReason, "too_many_failures");
		assert.equal(s.requests, 10, "five requests, each tried twice");
		// Among the five are the request that ended a step and the one that ended the run: each counts once.
		assert.equal(s.errors, 5);
		assert.equal(s.retriedAttempts, 10, "attempts are counted apart from errors");
		const row = t.one("SELECT requests, errors, stopped_reason, summary_json FROM run WHERE id = ?", s.runId);
		assert.deepEqual([row.requests, row.errors, row.stopped_reason], [10, 5, "too_many_failures"]);
		const stored = JSON.parse(row.summary_json);
		assert.equal(Object.values(stored.steps as Record<string, { errors: number }>).reduce((n, step) => n + step.errors, 0), 5);
		assert.equal(stored.retriedAttempts, 10);
	});
});

describe("a failed token exchange, through the real client", () => {
	const untouched = ["activity_files", "activity_details"];

	it("a token endpoint answering 404 ends the run after five exchanges: no data call, no activity touched, no day row touched", async () => {
		const t = setupReal();
		smallAccount(t.fake);
		// A healthy run first that leaves the files and details to fetch: something a wrong 404 could be written on.
		const healthy = await t.run({ only: ALL_STEPS.filter((s) => !untouched.includes(s)) });
		assert.equal(healthy.errors, 0, t.logs.join("\n"));
		const days = t.rows("SELECT * FROM day_data ORDER BY dataset, day");
		const activities = t.rows("SELECT * FROM activity ORDER BY activity_id");
		assert.ok(days.length > 100 && activities.length === 3);

		// The next day's run, so a row that was touched would show it.
		t.clock.t += DAY;
		t.token.status = 404;
		const mark = t.http.length;
		const s = await t.run();
		assert.equal(s.stoppedReason, "too_many_failures");
		assert.deepEqual(t.http.slice(mark).map((r) => r.path), Array(5).fill(TOKEN_PATH), "five exchanges, each refused and not retried, and not one data call");
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 404 OR detail_status = 404").n, 0, "the token endpoint's 404 says nothing about any activity");
		assert.deepEqual(t.rows("SELECT * FROM activity ORDER BY activity_id"), activities, "no activity was touched");
		assert.deepEqual(t.rows("SELECT * FROM day_data ORDER BY dataset, day"), days, "no day row was written or touched");
	});

	it("the same in a run of files and details only: nothing is marked 404, no look is counted, everything is still to fetch", async () => {
		const t = setupReal();
		smallAccount(t.fake);
		await t.run({ only: ["activity_list"] });
		t.clock.t += HOUR;
		t.token.status = 404;
		const mark = t.http.length;
		const s = await t.run({ only: untouched });
		assert.equal(s.stoppedReason, "too_many_failures");
		assert.deepEqual(t.http.slice(mark).map((r) => r.path), Array(5).fill(TOKEN_PATH), "five exchanges and not one data call");
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status > 0 OR detail_status > 0").n, 0, "no file or detail was asked for, so none has a status from Garmin: not 404, not anything");
		assert.deepEqual(t.one("SELECT max(file_attempts) files, max(detail_attempts) details FROM activity"), { files: 0, details: 0 }, "and no look was counted");
		assert.deepEqual([s.pending.activity_files, s.pending.activity_details], [3, 3]);

		t.clock.t += HOUR;
		t.token.status = 200;
		await t.run({ only: untouched });
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200 AND detail_status = 200").n, 3, "the next healthy run, the same day, fetches them all");
	});

	it("a token endpoint answering 500 is retried like any server error, and ends the run the same way", async () => {
		const t = setupReal();
		smallAccount(t.fake);
		await t.run({ only: ["activity_list"] });
		t.clock.t += HOUR;
		t.token.status = 500;
		const mark = t.http.length;
		const s = await t.run({ only: untouched });
		const calls = t.http.slice(mark);
		assert.equal(s.stoppedReason, "too_many_failures");
		assert.deepEqual(calls.map((r) => r.path), Array(10).fill(TOKEN_PATH), "five requests, the exchange tried twice for each, and not one data call");
		for (let i = 0; i < calls.length; i += 2) assert.equal(calls[i + 1]!.at - calls[i]!.at, 5000, "the retry comes 5 s after the try");
		assert.deepEqual([s.errors, s.retriedAttempts], [5, 10]);
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status > 0 OR detail_status > 0").n, 0, "the token endpoint's 500 is not written on any file or detail either");
		assert.deepEqual(t.one("SELECT max(file_attempts) files, max(detail_attempts) details FROM activity"), { files: 0, details: 0 });
	});

	it("HTTP 429 at the exchange is the rate-limit rule: a minute's wait, one more try, and a second 429 stops the run", async () => {
		const t = setupReal();
		smallAccount(t.fake);
		t.token.status = 429;
		const s = await t.run();
		assert.equal(s.stoppedReason, "rate_limited");
		assert.deepEqual(t.http.map((r) => r.path), [TOKEN_PATH, TOKEN_PATH], "two exchanges and not one data call");
		assert.ok(t.http[1]!.at - t.http[0]!.at >= 60_000, `the second exchange came ${t.http[1]!.at - t.http[0]!.at} ms after the 429`);
	});

	it("a 429 at the exchange that is survived is the run's one 429: the run goes on, and stops at the next one on a data call", async () => {
		const t = setupReal();
		smallAccount(t.fake);
		t.token.next = [429];
		const later = heartRate(2);
		t.fake.fail = (c) => (later(c) ? apiError(429, c.path) : undefined);
		const s = await t.run();
		assert.equal(t.exchanges().length, 2, "the exchange was tried again after the wait, and worked");
		assert.equal(withData(t, "daily_summary"), 10, "the run went on");
		assert.equal(s.stoppedReason, "rate_limited");
		assert.equal(t.fake.calls.filter(later).length, 1, "the 429 on the data call is the second of the run: not retried");
		assert.deepEqual(t.sleeps.filter((ms) => ms > 5000), [60_000], "one long wait in the whole run");
	});

	for (const status of [401, 403]) {
		it(`HTTP ${status} at the exchange is the key being refused: the run stops at the first call`, async () => {
			const t = setupReal();
			smallAccount(t.fake);
			t.token.status = status;
			const start = t.clock.t;
			const s = await t.run();
			assert.equal(s.stoppedReason, "auth");
			assert.deepEqual(t.http.map((r) => r.path), [TOKEN_PATH], "one exchange: not retried, and not one data call");
			assert.equal(t.clock.t, start, "nothing was waited for");
		});
	}
});

describe("secrets", () => {
	/** Everything a run leaves for a person or a program to read: the log, the run rows, meta, and the summary the CLI prints. */
	const leftBehind = (t: ReturnType<typeof setupReal>, summaries: unknown[]) =>
		[...t.logs, JSON.stringify(t.rows("SELECT * FROM run")), JSON.stringify(t.rows("SELECT * FROM meta")), JSON.stringify(summaries)].join("\n");

	/** Each piece of each credential the client sent: the key, and every token it was given. */
	const sent = (t: ReturnType<typeof setupReal>) => [...new Set(t.http.flatMap((r) => r.authorization.split(/\s+/).slice(1)))];

	it("neither the key nor a token reaches the log, the run rows or meta, whichever way the requests fail", async () => {
		const ways: [string, (t: ReturnType<typeof setupReal>) => void, RegExp][] = [
			["a data call answers HTTP 500", (t) => (t.fake.fail = (c) => (c.path.includes("spo2acclimation") ? apiError(500, c.path) : undefined)), /spo2 .*HTTP 500/],
			["a data call answers HTTP 400", (t) => (t.fake.fail = (c) => (c.path.includes("/hrv-service/hrv/daily/") ? apiError(400, c.path) : undefined)), /hrv_summary .*HTTP 400/],
			["Garmin answers HTTP 429 twice", (t) => (t.fake.fail = (c) => (c.path.includes("dailysummaries") ? apiError(429, c.path) : undefined)), /HTTP 429 on .*stopped: rate_limited/s],
			["a data call answers HTTP 401, also with a fresh token", (t) => (t.fake.fail = (c) => (c.path.includes("dailysummaries") ? apiError(401, c.path) : undefined)), /stopped: auth/],
			["the token exchange answers HTTP 500", (t) => (t.token.status = 500), /token exchange failed \(HTTP 500\)/],
			["the token exchange answers HTTP 404", (t) => (t.token.status = 404), /token exchange failed \(HTTP 404\)/],
			["the token exchange answers HTTP 403", (t) => (t.token.status = 403), /stopped: auth/],
		];
		for (const [way, arrange, reported] of ways) {
			const t = setupReal({ echo: true });
			smallAccount(t.fake);
			arrange(t);
			const text = leftBehind(t, [await t.run()]);
			assert.match(text, reported, `${way}: the failure is reported`);
			const credentials = sent(t);
			assert.ok(credentials.includes(KEY) && credentials.every((c) => c.length > 20), `${way}: the key was sent, and whatever else was sent is long enough to look for`);
			for (const secret of credentials) assert.ok(!text.includes(secret), `${way}: a credential the client sent turned up in what the run left behind`);
			assert.doesNotMatch(text, /Bearer |ApiKey /, `${way}: text out of an Authorization header`);
		}
	});

	it("a token that arrives with a line break in it, which the runtime quotes when it rejects the header, still never reaches the log", async () => {
		// Garmin's token endpoint answers 200 with a token wrapped onto a second line. The client puts it
		// in a header, and the runtime refuses the header with an error that quotes its whole value.
		const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString("base64url");
		const wrapped = `e30.${payload}.first-line-of-the-signature\r\nsecond-line-of-the-signature`;
		const t = setupReal({ intercept: (path) => (path === TOKEN_PATH ? new Response(wrapped) : undefined) });
		smallAccount(t.fake);
		const s = await t.run();
		assert.equal(s.stoppedReason, "too_many_failures");
		const text = leftBehind(t, [s]);
		assert.ok(text.includes("Bearer (removed)"), "the runtime's error did quote the header, and what followed the word was cut");
		for (const secret of [KEY, payload, "first-line-of-the-signature", "second-line-of-the-signature"]) assert.ok(!text.includes(secret), `${secret} is in what the run left behind`);
		assert.doesNotMatch(text, /(Bearer|ApiKey) (?!\(removed\))/);
		assert.ok(t.logs.every((l) => !/[\r\n]/.test(l)), "and every log line is still one line");
	});

	it("describeError drops whatever follows Bearer or ApiKey, across line breaks too, and returns one line", () => {
		const safe = (text: string) => {
			assert.doesNotMatch(text, /first-half|second-half|third-line/, "part of the credential is left");
			assert.doesNotMatch(text, /[\r\n]/, "more than one line");
			return text;
		};
		for (const word of ["Bearer", "ApiKey"]) {
			// As the runtime words it when it refuses a header, with the credential wrapped over three lines.
			const quoted = safe(describeError(new TypeError(`Headers.append: "${word} first-half\r\nsecond-half\nthird-line" is an invalid header value.`)));
			assert.ok(quoted.startsWith(`TypeError: Headers.append: "${word}`), "what comes before the credential still says what went wrong");
			// Not only errors are described: anything that was thrown is.
			assert.ok(safe(describeError(`refused: ${word} first-half\nsecond-half`)).startsWith("refused: "));
			// A line break before the word must not hide the word.
			assert.ok(safe(describeError(new Error(`bad header\r\n${word} first-half`))).startsWith("Error: bad header"));
		}
		const folded = safe(describeError(new TypeError("fetch failed\n  cause: socket hang up\r\n")));
		assert.match(folded, /^TypeError: fetch failed\s+cause: socket hang up\s*$/, "line breaks without a credential are folded, and nothing else is lost");
		assert.equal(safe(describeError(apiError(500, "/some/path", "Bearer first-half\nsecond-half"))), "GarminApiError HTTP 500: Garmin request to /some/path failed (HTTP 500)", "the response body is left out as before, credential or not");
	});
});

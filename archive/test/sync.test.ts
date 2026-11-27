import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { DAY_DATASETS, RANGE_DATASETS, SNAPSHOTS } from "../src/datasets.ts";
import { freshness, getMeta, openArchive } from "../src/db.ts";
import { runSync, type SyncOptions } from "../src/sync.ts";
import { addDays, daysBetween, describeError, todayIn } from "../src/util.ts";
import { apiError, FakeGarmin } from "./fake-garmin.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A temp archive, a fake Garmin and a clock that only moves when the code sleeps. */
function setup(at = "2026-11-25T20:00:00Z") {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-test-"));
	const db = openArchive(dir);
	const clock = { t: Date.parse(at) };
	const fake = new FakeGarmin();
	const logs: string[] = [];
	const run = (extra: Partial<SyncOptions> = {}) =>
		runSync({
			db,
			client: fake,
			dataDir: dir,
			now: () => new Date(clock.t),
			sleep: async (ms) => {
				clock.t += ms;
			},
			minIntervalMs: 1000,
			budget: 10_000,
			log: (l) => logs.push(l),
			...extra,
		});
	cleanups.push(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const rows = (sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as Record<string, any>[];
	const one = (sql: string, ...args: (string | number)[]) => db.prepare(sql).get(...args) as Record<string, any>;
	return { dir, db, clock, fake, logs, run, rows, one };
}

/** Local today in the fake's zone (Asia/Tashkent, UTC+5) at the default clock: 2026-11-26. */
const TODAY = "2026-11-26";
const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Ten days of data ending today and three activities; history therefore starts 30 days before the first activity. */
function smallAccount(fake: FakeGarmin) {
	for (let i = 0; i < 10; i++) fake.addDay(addDays(TODAY, -i));
	fake.addActivity(101, `${addDays(TODAY, -9)} 18:15:00`);
	fake.addActivity(102, `${addDays(TODAY, -4)} 07:00:00`, { type: "road_biking", name: "Ride", distance: 40_000 });
	fake.addActivity(103, `${addDays(TODAY, -1)} 19:00:00`, { type: "breathwork", name: "Когерентность", distance: 0 });
}

const allZero = Object.fromEntries([...RANGE_DATASETS.map((d) => d.name), "activity_files", "activity_details", ...DAY_DATASETS.map((d) => d.name)].map((n) => [n, 0]));

describe("a first run and a second run", () => {
	it("archives everything, then changes nothing and downloads no file twice", async () => {
		const t = setup();
		smallAccount(t.fake);
		const first = await t.run();
		assert.equal(first.stoppedReason, undefined);
		assert.deepEqual(first.failedSteps, []);
		assert.equal(first.today, TODAY, "today is the profile's day, not UTC's");
		assert.equal(first.historyStart, addDays(TODAY, -9 - 30));
		assert.equal(first.errors, 0);
		assert.deepEqual(first.pending, allZero);

		assert.equal(t.one("SELECT count(*) n FROM activity").n, 3);
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200 AND detail_status = 200").n, 3);
		for (const ds of RANGE_DATASETS) {
			const c = t.one("SELECT sum(payload IS NOT NULL) have, count(*) asked FROM day_data WHERE dataset = ?", ds.name);
			assert.equal(c.have, 10, ds.name);
			assert.equal(c.asked, daysBetween(first.historyStart, TODAY) + 1, `${ds.name}: one row per day of history`);
		}
		for (const ds of DAY_DATASETS) assert.equal(t.one("SELECT sum(payload IS NOT NULL) have FROM day_data WHERE dataset = ?", ds.name).have, 10, ds.name);
		assert.equal(t.one("SELECT count(*) n FROM snapshot").n, SNAPSHOTS.length);
		assert.equal(getMeta(t.db, "time_zone"), "Asia/Tashkent");

		const before = t.fake.calls.length;
		const second = await t.run();
		assert.equal(second.errors, 0);
		for (const [name, s] of Object.entries(second.steps)) assert.equal(s.changed, 0, `${name} changed on an identical second run`);
		assert.equal(t.fake.paths(/download-service/).length, 3, "files are not downloaded again");
		assert.equal(t.fake.paths(/activity-service\/activity\/\d+$/).length, 3, "details are not fetched again");
		assert.equal(t.one("SELECT count(*) n FROM snapshot").n, SNAPSHOTS.length, "unchanged snapshots add no rows");
		// The fixed daily cost: the snapshots, the list (one page and the empty one that ends it), the newest
		// window of each range dataset, and each one-day dataset for the days still young enough to change.
		const young = [0, 1, 2, 3].length; // fetched on day -1 (UTC): days 0..-3 are not yet 3 days old
		assert.equal(t.fake.calls.length - before, SNAPSHOTS.length + 2 + RANGE_DATASETS.length + young * DAY_DATASETS.length);
	});

	it("picks up a day that changed while it was still young", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const day = addDays(TODAY, -2);
		t.fake.addDay(day, { steps: 12_345 });
		t.clock.t += HOUR;
		const second = await t.run();
		assert.equal(second.steps.daily_summary!.changed, 1);
		assert.equal(t.one("SELECT steps FROM v_daily WHERE day = ?", day).steps, 12_345);
		const row = t.one("SELECT changed_at, first_fetched_at, fetched_at FROM day_data WHERE dataset = 'daily_summary' AND day = ?", day);
		assert.equal(row.changed_at, row.fetched_at);
		assert.notEqual(row.changed_at, row.first_fetched_at);
	});

	it("a week without runs loses nothing: a day is fetched again until it was fetched late enough", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		// The watch syncs late: today's heart rate and summary get more data after the run. Then no run for ten days.
		const ms = Date.parse(`${TODAY}T00:00:00Z`);
		t.fake.heart.set(TODAY, { calendarDate: TODAY, heartRateValues: [[ms, 55], [ms + 120_000, 60], [ms + 240_000, 65], [ms + 360_000, 70]] });
		t.fake.addDay(addDays(TODAY, -1), { steps: 20_000 });
		t.clock.t += 10 * DAY;
		const before = t.fake.calls.length;
		const s = await t.run();
		assert.equal(s.errors, 0);
		assert.equal(t.rows("SELECT bpm FROM v_heart_rate_samples WHERE day = ?", TODAY).length, 4, "the day fetched too early was fetched again");
		assert.equal(t.one("SELECT steps FROM v_daily WHERE day = ?", addDays(TODAY, -1)).steps, 20_000);
		const asked = t.fake.calls.slice(before).filter((c) => c.path.includes("dailyHeartRate")).map((c) => c.params?.date);
		assert.ok(asked.includes(TODAY) && asked.includes(addDays(TODAY, -3)), "every day that was last fetched young");
		assert.ok(!asked.includes(addDays(TODAY, -4)), "but not days that had already been fetched late enough");

		// Now every stored day was fetched late enough: the next run asks for none of them again.
		t.clock.t += HOUR;
		const mark = t.fake.calls.length;
		await t.run();
		assert.equal(t.fake.calls.slice(mark).filter((c) => c.path.includes("dailyHeartRate")).length, 0);
	});
});

describe("days Garmin has nothing for", () => {
	it("are stored as empty, asked once more on a later day, then left alone", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const old = addDays(TODAY, -20); // inside history, long past, no data
		assert.deepEqual({ ...t.one("SELECT payload, asked_count FROM day_data WHERE dataset = 'sleep' AND day = ?", old) }, { payload: null, asked_count: 1 });

		// The same day again an hour later: too soon to count as a second answer.
		t.clock.t += HOUR;
		await t.run();
		assert.equal(t.one("SELECT asked_count FROM day_data WHERE dataset = 'sleep' AND day = ?", old).asked_count, 1);

		// The next day: asked a second time. Data that had been late is picked up.
		t.fake.addDay(old, { sleepSeconds: 5 * 3600 });
		t.clock.t += DAY;
		const third = await t.run();
		assert.ok(third.steps.sleep!.changed >= 1);
		assert.equal(t.one("SELECT sleep_h FROM v_sleep WHERE day = ?", old).sleep_h, 5);
		assert.equal(t.one("SELECT changed_at FROM day_data WHERE dataset = 'sleep' AND day = ?", old).changed_at, null, "first data for an empty day is new, not changed");

		// A day that stays empty, in a window that is not fetched daily, is settled after the
		// second ask: its window is then skipped and it costs nothing more.
		const empty = addDays(TODAY, -35);
		assert.equal(t.one("SELECT asked_count FROM day_data WHERE dataset = 'sleep' AND day = ?", empty).asked_count, 2);
		t.clock.t += DAY;
		const before = t.fake.paths(/dailySleepSummariesByDate/).length;
		await t.run();
		assert.equal(t.one("SELECT asked_count FROM day_data WHERE dataset = 'sleep' AND day = ?", empty).asked_count, 2);
		assert.equal(t.fake.paths(/dailySleepSummariesByDate/).length - before, 1, "only the newest window is asked again");
	});

	it("never replace stored data", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const day = addDays(TODAY, -1);
		for (const store of [t.fake.daily, t.fake.sleep, t.fake.hrv, t.fake.heart]) store.delete(day);
		t.clock.t += HOUR;
		await t.run();
		assert.equal(t.one("SELECT steps FROM v_daily WHERE day = ?", day).steps, 8000);
		assert.equal(t.one("SELECT sleep_h FROM v_sleep WHERE day = ?", day).sleep_h, 7);
		assert.ok(t.one("SELECT payload FROM day_data WHERE dataset = 'heart_rate' AND day = ?", day).payload);
		const row = t.one("SELECT changed_at, first_fetched_at, fetched_at FROM day_data WHERE dataset = 'daily_summary' AND day = ?", day);
		assert.equal(row.changed_at, null);
		assert.notEqual(row.fetched_at, row.first_fetched_at, "the look is noted, so a day Garmin no longer returns can still settle");
	});

	it("an answer with nothing for the days asked is counted and logged, so a quiet failure would show", async () => {
		const t = setup();
		smallAccount(t.fake);
		const s = await t.run();
		// History is 40 days, data the last 10: the older sleep window comes back as an empty list.
		assert.equal(s.steps.sleep!.emptyAnswers, 1);
		assert.equal(s.steps.hrv_summary!.emptyAnswers, 1);
		assert.ok(t.logs.some((l) => /^sleep \d{4}-\d\d-\d\d\.\.\d{4}-\d\d-\d\d: nothing for these days \(empty list\)$/.test(l)), t.logs.join("\n"));
		assert.ok(t.logs.some((l) => /^hrv_summary .*nothing for these days \(empty body\)$/.test(l)));
		assert.equal(s.steps.daily_summary!.emptyAnswers, undefined, "its one 90-day window holds the ten days");
		assert.deepEqual(s.failedSteps, [], "an empty answer is not an error");
	});

	it("an answer of the wrong shape writes nothing and fails that step only; the step still asks for its other windows", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.override = (c) => (c.path.includes("dailySleepSummariesByDate") ? { value: { error: "maintenance" } } : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["sleep"]);
		// History is 40 days: two sleep windows, both answered like that.
		assert.equal(s.steps.sleep!.requests, 2, "the step did not end at the first bad answer");
		assert.equal(s.steps.sleep!.errors, 2, "each refused answer is an error");
		const span = RANGE_DATASETS.find((d) => d.name === "sleep")!.maxSpanDays;
		const newest = `${addDays(TODAY, -(span - 1))}..${TODAY}`;
		assert.equal(s.steps.sleep!.note, `unexpected answer shape, nothing stored: ${newest}: expected a list, got an object with error (and 1 more)`);
		assert.ok(t.logs.includes(`sleep ${newest}: unexpected answer shape (expected a list, got an object with error), nothing stored`), t.logs.join("\n"));
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'sleep'").n, 0, "no empty days were invented");
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL").n, 10, "other datasets carry on");
		assert.equal(s.stoppedReason, undefined);
	});

	it("a one-day answer dated differently from the day asked for is refused, and three such answers in a row end the step", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.override = (c) => (c.path.includes("dailyHeartRate") ? { value: { calendarDate: "2020-01-01", heartRateValues: [[1, 60]] } } : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["heart_rate"]);
		assert.equal(s.steps.heart_rate!.note, `unexpected answer shape, nothing stored: asked for ${TODAY}, the answer is dated 2020-01-01 (and 2 more); stopped asking after 3 in a row`);
		assert.deepEqual([s.steps.heart_rate!.requests, s.steps.heart_rate!.errors], [3, 3], "ten days to ask for, three asked");
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'heart_rate'").n, 0);
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'spo2' AND payload IS NOT NULL").n, 10, "the steps after it ran");
	});
});

describe("spans", () => {
	it("never asks for more days than a dataset's span", async () => {
		const t = setup();
		for (let i = 0; i < 200; i += 7) t.fake.addDay(addDays(TODAY, -i));
		t.fake.addActivity(1, `${addDays(TODAY, -196)} 10:00:00`);
		await t.run();
		const spanOf = (c: { path: string; params?: Record<string, unknown> }): number | undefined => {
			const m = c.path.match(/(\d{4}-\d\d-\d\d)\/(\d{4}-\d\d-\d\d)$/);
			const [a, b] = m ? [m[1]!, m[2]!] : [c.params?.startDate as string | undefined, c.params?.endDate as string | undefined];
			return a && b ? daysBetween(a, b) + 1 : undefined;
		};
		for (const ds of RANGE_DATASETS) {
			const probe = ds.request("2026-01-01", "2026-01-02").path.replace(/\d{4}-\d\d-\d\d\/\d{4}-\d\d-\d\d$/, "");
			const spans = t.fake.calls.filter((c) => c.path.startsWith(probe)).map(spanOf).filter((n): n is number => n !== undefined);
			assert.ok(spans.length > 0, ds.name);
			assert.ok(Math.max(...spans) <= ds.maxSpanDays, `${ds.name}: asked for ${Math.max(...spans)} days`);
		}
	});
});

describe("when requests fail", () => {
	it("a spent budget ends the run cleanly and the next run carries on", async () => {
		const t = setup();
		smallAccount(t.fake);
		const first = await t.run({ budget: 12 });
		assert.equal(first.stoppedReason, "budget");
		assert.equal(first.requests, 12);
		assert.ok(Object.values(first.pending).some((n) => n > 0));
		const run = t.one("SELECT requests, stopped_reason, finished_at FROM run WHERE id = ?", first.runId);
		assert.deepEqual({ ...run, finished_at: !!run.finished_at }, { requests: 12, stopped_reason: "budget", finished_at: true });
		assert.equal(freshness(t.db, new Date(t.clock.t)).warning, undefined, "running out of budget is a normal end");

		t.clock.t += HOUR;
		const second = await t.run();
		assert.equal(second.stoppedReason, undefined);
		assert.deepEqual(second.pending, allZero);
		assert.equal(t.fake.paths(/download-service/).length, 3, "each file exactly once across both runs");
	});

	it("HTTP 429: one wait and one retry, a second 429 stops the run", async () => {
		const t = setup();
		smallAccount(t.fake);
		let hits = 0;
		t.fake.fail = (c) => (c.path.includes("dailysummaries") && hits++ === 0 ? apiError(429, c.path) : undefined);
		const before = t.clock.t;
		const ok = await t.run();
		assert.equal(ok.stoppedReason, undefined, "one 429 is survived");
		assert.ok(t.clock.t - before >= 60_000, "waited before retrying");
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL").n, 10);

		const u = setup();
		smallAccount(u.fake);
		u.fake.fail = (c) => (c.path.includes("dailysummaries") ? apiError(429, c.path) : undefined);
		const stopped = await u.run();
		assert.equal(stopped.stoppedReason, "rate_limited");
		assert.equal(u.fake.paths(/dailysummaries/).length, 2, "asked twice, not hammered");
		assert.equal(u.fake.paths(/download-service/).length, 0, "nothing after the stop");
		assert.match(freshness(u.db, new Date(u.clock.t)).warning ?? "", /the newest run: Garmin throttled the key/, "a run Garmin throttled did not do its job");
	});

	it("a refused key stops at once, whether at the token exchange or as a 401 on data", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = () => Object.assign(new Error("Garmin rejected the Personal API key (it may have expired or been deleted)."), { name: "GarminApiError", status: 403 });
		const s = await t.run();
		assert.equal(s.stoppedReason, "auth");
		assert.equal(t.fake.calls.length, 1);
		assert.match(freshness(t.db, new Date(t.clock.t)).warning ?? "", /refused the API key/);

		const u = setup();
		smallAccount(u.fake);
		u.fake.fail = (c) => (c.path.includes("dailysummaries") ? apiError(401, c.path) : undefined);
		const v = await u.run();
		assert.equal(v.stoppedReason, "auth");
		assert.equal(u.fake.paths(/dailysummaries/).length, 1);
	});

	it("server errors get one retry", async () => {
		const t = setup();
		smallAccount(t.fake);
		let n = 0;
		t.fake.fail = (c) => (c.path.includes("dailyHeartRate") && n++ === 0 ? apiError(500, c.path, "boom") : undefined);
		const ok = await t.run();
		assert.equal(ok.stoppedReason, undefined);
		assert.deepEqual(ok.failedSteps, []);
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'heart_rate' AND payload IS NOT NULL").n, 10, "the retry got it");
	});

	it("an endpoint that keeps failing ends its own step after three requests; the rest of the run goes on", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = (c) => (c.path.includes("download-service") ? apiError(503, c.path) : undefined);
		const s = await t.run();
		assert.equal(s.stoppedReason, undefined);
		assert.deepEqual(s.failedSteps, ["activity_files"]);
		assert.match(s.steps.activity_files!.note ?? "", /3 requests in a row failed/);
		assert.equal(t.fake.paths(/download-service/).length, 6, "three files, each tried twice");
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE detail_status = 200").n, 3, "details still fetched");
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'spo2' AND payload IS NOT NULL").n, 10, "later steps still ran");
		// An outage must not use up the attempts: the files come as soon as the endpoint is back.
		assert.equal(t.one("SELECT max(file_attempts) a FROM activity").a, 0);
		assert.match(freshness(t.db, new Date(t.clock.t)).warning ?? "", /these steps failed: activity_files/);
		t.fake.fail = () => undefined;
		t.clock.t += HOUR;
		const again = await t.run();
		assert.deepEqual(again.failedSteps, []);
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200").n, 3);
		assert.equal(freshness(t.db, new Date(t.clock.t)).warning, undefined);
	});

	it("a refused range (HTTP 400) is a failed request, not a reason to probe: three and the step ends", async () => {
		const t = setup();
		for (let i = 0; i < 120; i++) t.fake.addDay(addDays(TODAY, -i));
		t.fake.addActivity(1, `${addDays(TODAY, -100)} 10:00:00`);
		t.fake.fail = (c) => (c.path.includes("/hrv-service/hrv/daily/") ? apiError(400, c.path, "{}") : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["hrv_summary"]);
		assert.equal(t.fake.paths(/hrv-service\/hrv\/daily/).length, 3);
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'hrv_summary'").n, 0, "no day was marked empty because of a refusal");
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'vo2max' AND payload IS NOT NULL").n, 120);
	});

	it("two steps with failing requests mean Garmin or the network is down: the run stops", async () => {
		const t = setup();
		for (let i = 0; i < 120; i++) t.fake.addDay(addDays(TODAY, -i));
		t.fake.addActivity(1, `${addDays(TODAY, -100)} 10:00:00`);
		t.fake.fail = (c) => (/dailysummaries|dailySleepSummariesByDate/.test(c.path) ? apiError(502, c.path) : undefined);
		const s = await t.run();
		assert.equal(s.stoppedReason, "too_many_failures");
		assert.deepEqual(s.failedSteps, ["daily_summary", "sleep"]);
		assert.equal(s.steps.daily_summary!.note, "none of its requests was answered");
		assert.equal(t.fake.paths(/hrv-service/).length, 0, "nothing after the stop");
		assert.equal(t.one("SELECT count(*) n FROM day_data").n, 0);
		// Five requests in a row went unanswered (two windows of one dataset, three of the next), each tried twice.
		assert.equal(t.fake.paths(/dailysummaries|dailySleepSummariesByDate/).length, 10);
	});

	it("a single failed request among answered ones fails nothing", async () => {
		const t = setup();
		smallAccount(t.fake);
		// One day's heart rate fails twice (the try and its retry); every other request is answered.
		const day = addDays(TODAY, -5);
		t.fake.fail = (c) => (c.path.includes("dailyHeartRate") && c.params?.date === day ? apiError(500, c.path) : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, []);
		assert.equal(s.stoppedReason, undefined);
		assert.equal(s.steps.heart_rate!.errors, 1);
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'heart_rate' AND payload IS NOT NULL").n, 9);
		assert.equal(s.pending.heart_rate, 1, "the day that failed is still to fetch");
		t.fake.fail = () => undefined;
		t.clock.t += HOUR;
		assert.equal((await t.run()).pending.heart_rate, 0);
	});
});

describe("activities", () => {
	it("stores files privately, skips manual activities, and keeps asking for a file Garmin does not have: on three separate days, then once a week", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.addActivity(201, `${addDays(TODAY, -3)} 08:00:00`, { manual: true });
		t.fake.addActivity(202, `${addDays(TODAY, -2)} 08:00:00`, { file: null });
		const first = await t.run();
		const notGiven = "Garmin did not give the file of activity 202; asked again later";
		assert.deepEqual([first.failedSteps, first.steps.activity_files!.note, first.steps.activity_files!.errors], [["activity_files"], notGiven, 1], "a file Garmin does not give fails the step: the owner hears of it");
		const a = t.one("SELECT file_path, file_bytes, file_sha256, file_status FROM activity WHERE activity_id = 101");
		assert.equal(a.file_path, join("files", "activities", "101.zip"));
		const path = join(t.dir, a.file_path);
		assert.deepEqual([...readFileSync(path)], [0x50, 0x4b, 3, 4, 101]);
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.equal(statSync(join(t.dir, "garmin.sqlite")).mode & 0o777, 0o600);
		assert.equal(a.file_bytes, 5);
		assert.equal(t.one("SELECT file_status FROM activity WHERE activity_id = 201").file_status, null, "manual: never asked");
		assert.equal(t.one("SELECT file_status FROM activity WHERE activity_id = 202").file_status, 404);
		assert.ok(!t.fake.paths().some((p) => p.endsWith("/201") && p.includes("download")));

		assert.ok(t.logs.some((l) => /activity file 202: Garmin has no file for it \(HTTP 404\)/.test(l)), "a missing file is said in the log");
		t.clock.t += HOUR;
		const soon = await t.run();
		assert.equal(t.fake.paths(/download-service\/files\/activity\/202$/).length, 1, "not asked again the same day");
		assert.equal(soon.pending.activity_files, 0, "it was answered, so it is not waiting");
		assert.deepEqual(soon.failedSteps, [], "a run that does not ask for it is a good one");
		// A file that turns up on a later day is still picked up...
		t.fake.addActivity(203, `${addDays(TODAY, -1)} 08:00:00`, { file: null });
		await t.run();
		t.fake.files.set(203, new Uint8Array([0x50, 0x4b, 3, 4, 203]));
		t.clock.t += DAY;
		const second = await t.run();
		assert.equal(t.one("SELECT file_status FROM activity WHERE activity_id = 203").file_status, 200, "the second look found the file");
		assert.deepEqual([second.failedSteps, second.steps.activity_files!.note], [["activity_files"], notGiven], "202 had its second look in the same run, and only 202 is named");
		// ...and one that does not gets a third look the day after, and from then on one a week.
		const looks = () => t.fake.paths(/download-service\/files\/activity\/202$/).length;
		const failedOn: string[][] = [];
		for (let i = 0; i < 6; i++) {
			t.clock.t += DAY;
			failedOn.push((await t.run()).failedSteps);
		}
		assert.equal(looks(), 3, "three looks on three days, then none for the rest of the week");
		assert.deepEqual(failedOn, [["activity_files"], [], [], [], [], []], "the third look failed its run; the days without a look are good runs");
		t.clock.t += 3 * DAY;
		const weekly = await t.run();
		assert.equal(looks(), 4, "eight days after the third look: the first of the weekly ones");
		assert.deepEqual({ ...t.one("SELECT file_status, file_attempts FROM activity WHERE activity_id = 202") }, { file_status: 404, file_attempts: 4 });
		assert.deepEqual([weekly.failedSteps, weekly.steps.activity_files!.errors, weekly.steps.activity_files!.note], [[], 1, undefined], "counted, but a weekly look does not fail the run");
		assert.ok(t.logs.some((l) => /activity file 202: Garmin has no file for it \(HTTP 404\); answer 4 without the file, asked again once a week/.test(l)), "it is in the log");
		assert.equal(freshness(t.db, new Date(t.clock.t)).warning, undefined, "and the archive counts as up to date");
		const files = join(t.dir, "files", "activities");
		assert.equal(existsSync(files) ? readdirSync(files).filter((f) => f.endsWith(".tmp")).length : 0, 0, "no temp files left behind");
	});

	it("flags activities gone from Garmin and unflags them when they return; an empty listing flags nothing", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const removed = t.fake.activities.splice(0, 1)[0]!;
		t.clock.t += HOUR;
		const s = await t.run();
		assert.match(s.steps.activity_list!.note ?? "", /1 no longer/);
		assert.ok(t.one("SELECT missing_since FROM activity WHERE activity_id = ?", removed.activityId as number).missing_since);
		assert.equal(t.one("SELECT count(*) n FROM activity").n, 3, "nothing is deleted from the archive");

		t.fake.activities.push(removed);
		t.clock.t += HOUR;
		await t.run();
		assert.equal(t.one("SELECT missing_since FROM activity WHERE activity_id = ?", removed.activityId as number).missing_since, null);

		t.fake.override = (c) => (c.path.includes("activitylist") ? { value: [] } : undefined);
		t.clock.t += HOUR;
		const empty = await t.run();
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE missing_since IS NOT NULL").n, 0);
		assert.deepEqual(empty.failedSteps, ["activity_list"], "an empty list from an account with activities is a failure to show, not a fact");
		assert.match(empty.steps.activity_list!.note ?? "", /came back empty while the archive holds 3 activities/);
		assert.match(freshness(t.db, new Date(t.clock.t)).warning ?? "", /these steps failed: activity_list/);
	});

	it("a listing that lost many activities at once fails the run that sees it, and clears by itself either way", async () => {
		const t = setup();
		for (let i = 0; i < 40; i++) t.fake.addActivity(500 + i, `${addDays(TODAY, -i)} 10:00:00`, { file: null });
		await t.run({ only: ["activity_list"] });
		const kept = t.fake.activities.splice(0, 10); // ten of forty gone: more than max(5, 2 %)
		t.clock.t += HOUR;
		const s = await t.run({ only: ["activity_list"] });
		assert.match(s.steps.activity_list!.note ?? "", /10 of 40 activities are absent from Garmin's list at once/);
		assert.equal(s.steps.activity_list!.errors, 1);
		assert.deepEqual(s.failedSteps, ["activity_list"], "too many to pass without a word");
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE missing_since IS NOT NULL").n, 10, "marked all the same: the mark is reversible");
		assert.equal(t.one("SELECT count(*) n FROM activity").n, 40, "and nothing is deleted");

		// It was a real deletion: the next run has nothing new to report and is a good one.
		t.clock.t += HOUR;
		const next = await t.run({ only: ["activity_list"] });
		assert.deepEqual(next.failedSteps, []);
		assert.equal(next.steps.activity_list!.errors, 0);

		// It was a listing cut short: the activities come back and the marks go.
		t.fake.activities.push(...kept.slice(3));
		t.clock.t += HOUR;
		const back = await t.run({ only: ["activity_list"] });
		assert.deepEqual(back.failedSteps, []);
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE missing_since IS NOT NULL").n, 3, "the three that stayed away keep their mark");

		// A few at a time is nothing unusual.
		t.fake.activities.splice(0, 2);
		t.clock.t += HOUR;
		const few = await t.run({ only: ["activity_list"] });
		assert.match(few.steps.activity_list!.note ?? "", /2 no longer in Garmin's list/);
		assert.deepEqual(few.failedSteps, []);
	});

	it("keeps only what is a zip or a FIT file; anything else is not stored and is asked for again like a file Garmin does not have: on three days, then once a week", async () => {
		const t = setup();
		t.fake.addDay(TODAY);
		const fit = new Uint8Array([14, 16, 0, 0, 0, 0, 0, 0, 0x2e, 0x46, 0x49, 0x54, 0, 0]);
		t.fake.addActivity(301, `${TODAY} 08:00:00`, { file: fit });
		t.fake.addActivity(302, `${TODAY} 09:00:00`, { file: new TextEncoder().encode("<html>Service unavailable</html>") });
		const s = await t.run();
		assert.deepEqual({ ...t.one("SELECT file_path, file_status FROM activity WHERE activity_id = 301") }, { file_path: join("files", "activities", "301.fit"), file_status: 200 });
		assert.deepEqual({ ...t.one("SELECT file_path, file_status, file_attempts FROM activity WHERE activity_id = 302") }, { file_path: null, file_status: 415, file_attempts: 1 });
		assert.equal(s.steps.activity_files!.errors, 1);
		assert.deepEqual([s.failedSteps, s.steps.activity_files!.note], [["activity_files"], "Garmin did not give the file of activity 302; asked again later"]);
		assert.ok(t.logs.includes("activity file 302: the answer is neither a zip nor a FIT file (32 bytes), not stored; answer 1 without the file, asked again on a later day"), t.logs.join("\n"));
		assert.deepEqual(readdirSync(join(t.dir, "files", "activities")), ["301.fit"], "nothing of 302 is on disk under any name");
		const looks = () => t.fake.paths(/download-service\/files\/activity\/302$/).length;
		t.clock.t += HOUR;
		await t.run({ only: ["activity_files"] });
		assert.equal(looks(), 1, "not asked again within the day");
		const failedOn: string[][] = [];
		for (let i = 0; i < 4; i++) {
			t.clock.t += DAY;
			failedOn.push((await t.run({ only: ["activity_files"] })).failedSteps);
		}
		assert.equal(looks(), 3, "three refusals on three days, then none for the rest of the week");
		assert.deepEqual(failedOn, [["activity_files"], ["activity_files"], [], []], "each of the three failed its run");
		assert.equal(t.one("SELECT file_attempts FROM activity WHERE activity_id = 302").file_attempts, 3);

		// A week after the third the item is asked for once more, and by then Garmin sends the file itself.
		t.fake.files.set(302, new Uint8Array([0x50, 0x4b, 3, 4, 46]));
		t.clock.t += 4 * DAY;
		await t.run({ only: ["activity_files"] });
		assert.equal(looks(), 3, "six days after the third look is too soon");
		t.clock.t += DAY;
		const weekly = await t.run({ only: ["activity_files"] });
		assert.equal(looks(), 4);
		assert.deepEqual(weekly.failedSteps, []);
		assert.deepEqual({ ...t.one("SELECT file_path, file_status, file_attempts FROM activity WHERE activity_id = 302") }, { file_path: join("files", "activities", "302.zip"), file_status: 200, file_attempts: 3 });
		assert.deepEqual([...readFileSync(join(t.dir, "files", "activities", "302.zip"))], [0x50, 0x4b, 3, 4, 46]);
	});

	it("pages by what arrives, stops on an empty page, and asks for the legs of multisport activities too", async () => {
		const t = setup();
		for (let i = 0; i < 250; i++) t.fake.addActivity(1000 + i, `${addDays(TODAY, -i)} 10:00:00`, { file: null });
		Object.assign(t.fake.activities[0]!, { isParent: true });
		Object.assign(t.fake.activities[1]!, { parentId: 1000 });
		await t.run({ only: ["activity_list"] });
		assert.equal(t.one("SELECT count(*) n FROM activity").n, 250);
		assert.deepEqual(t.fake.calls.map((c) => c.params?.start), ["0", "100", "200", "250"]);
		assert.ok(t.fake.calls.every((c) => c.params?.excludeChildren === "false" && c.params?.sortBy === "startLocal"));
		assert.deepEqual({ ...t.one("SELECT is_parent, parent_id FROM v_activities WHERE activity_id = 1000") }, { is_parent: 1, parent_id: null });
		assert.equal(t.one("SELECT parent_id FROM v_activities WHERE activity_id = 1001").parent_id, 1000);
		assert.equal(t.one("SELECT count(*) n FROM v_activities WHERE parent_id IS NULL").n, 249, "totals leave the legs out");
	});
});

describe("views", () => {
	it("turn the stored JSON into plain columns with units", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const d = t.one("SELECT * FROM v_daily WHERE day = ?", TODAY);
		assert.deepEqual([d.steps, d.resting_hr, d.stress_avg, d.body_battery_max, d.distance_km, d.hours_recorded], [8000, 50, 30, 80, 6, 24]);
		const s = t.one("SELECT * FROM v_sleep WHERE day = ?", TODAY);
		assert.deepEqual([s.sleep_h, s.deep_h, s.rem_h, s.score, s.start_local], [7, 1, 2, 80, `${TODAY} 00:00:00`]);
		assert.equal(t.one("SELECT last_night_avg_ms v FROM v_hrv WHERE day = ?", TODAY).v, 40);
		assert.equal(t.one("SELECT vo2max v FROM v_vo2max WHERE day = ?", TODAY).v, 45.6);
		const run = t.one("SELECT * FROM v_activities WHERE activity_id = 101");
		assert.deepEqual([run.sport, run.distance_km, run.duration_min, run.avg_hr, run.pace_min_per_km, run.training_load, run.has_file, run.has_detail], ["running", 8.126, 61.5, 141, 7.57, 51.6, 1, 1]);
		assert.equal(t.one("SELECT sport FROM v_activities WHERE activity_id = 102").sport, "cycling");
		assert.equal(t.one("SELECT sport FROM v_activities WHERE activity_id = 103").sport, "mind_body");
		assert.deepEqual(t.rows("SELECT bpm FROM v_heart_rate_samples WHERE day = ? ORDER BY ts_gmt", TODAY).map((r) => r.bpm), [55, 57]);
		assert.equal(t.rows("SELECT hrv_ms FROM v_hrv_readings WHERE day = ?", TODAY)[0]!.hrv_ms, 38);
		assert.equal(t.rows("SELECT level FROM v_body_battery_samples WHERE day = ?", TODAY).length, 2);
		// Local times come from Garmin's own offset for that day (five hours here), in one format everywhere.
		assert.deepEqual({ ...t.one("SELECT ts_gmt, ts_local FROM v_heart_rate_samples WHERE day = ? ORDER BY ts_gmt LIMIT 1", TODAY) }, { ts_gmt: `${TODAY} 00:00:00`, ts_local: `${TODAY} 05:00:00` });
		assert.deepEqual({ ...t.one("SELECT ts_gmt, ts_local FROM v_body_battery_samples WHERE day = ? ORDER BY ts_gmt LIMIT 1", TODAY) }, { ts_gmt: `${TODAY} 00:00:00`, ts_local: `${TODAY} 05:00:00` });
		assert.deepEqual({ ...t.one("SELECT ts_gmt, ts_local FROM v_hrv_readings WHERE day = ?", TODAY) }, { ts_gmt: `${TODAY} 00:05:00`, ts_local: `${TODAY} 05:05:00` });
		const e = t.one("SELECT * FROM v_daily_extra WHERE day = ?", TODAY);
		assert.deepEqual([e.body_battery_at_wake, e.body_battery_gained_in_sleep, e.resting_hr_7d_avg, e.sedentary_h, e.active_h, e.sleeping_h], [72, 55, 51, 10, 2, 7]);
		assert.equal(JSON.parse(t.one("SELECT payload FROM snapshot WHERE dataset = 'fitness_age'").payload).fitnessAge, 31.5);
		const cov = t.one("SELECT * FROM v_coverage WHERE dataset = 'sleep'");
		assert.deepEqual([cov.first_day_with_data, cov.last_day_with_data, cov.days_with_data], [addDays(TODAY, -9), TODAY, 10]);
		const perSport = t.rows("SELECT sport, count(*) n, round(sum(distance_km), 1) km FROM v_activities WHERE parent_id IS NULL GROUP BY sport ORDER BY sport");
		assert.deepEqual(perSport.map((r) => ({ ...r })), [{ sport: "cycling", n: 1, km: 40 }, { sport: "mind_body", n: 1, km: 0 }, { sport: "running", n: 1, km: 8.1 }]);
	});
});

describe("answers as Garmin really sends them", () => {
	const sleep = RANGE_DATASETS.find((d) => d.name === "sleep")!;
	const night = (day: string) => ({ calendarDate: day, sleepTimeSeconds: 25_000, sleepNeed: { calendarDate: day } });

	it("sleep: one object per day in order; need-only, nap-only and next-need-only days are kept, empty shells dropped", () => {
		const answer = [
			night("2026-06-12"),
			{ calendarDate: null, deviceRemCapable: true, retro: false, sleepNeed: { calendarDate: "2026-06-13" } },
			{ calendarDate: null, deviceRemCapable: true, retro: false, nextSleepNeed: { calendarDate: "2026-06-15" } },
			{ calendarDate: null, deviceRemCapable: true, retro: false },
			{ calendarDate: null, napTimeSeconds: 1200, dailyNapDTOS: [{ calendarDate: "2026-06-16" }] },
			{ calendarDate: null, deviceRemCapable: true, retro: false, napTimeSeconds: 600 },
		];
		const out = sleep.split(answer, "2026-06-12", "2026-06-17");
		assert.deepEqual([...out.keys()], ["2026-06-12", "2026-06-13", "2026-06-14", "2026-06-16", "2026-06-17"], "the shell of 06-15 is dropped; the undated last one is placed by its position");
		assert.equal((out.get("2026-06-14") as any).nextSleepNeed.calendarDate, "2026-06-15");
		assert.equal((out.get("2026-06-17") as any).napTimeSeconds, 600);
		assert.deepEqual([...sleep.split(null, "2026-06-12", "2026-06-17").keys()], []);
		assert.throws(() => sleep.split({ error: "x" }, "2026-06-12", "2026-06-17"), /expected a list/);
	});

	it("sleep: an object whose own date disagrees with its place, or an undated one in a list that is not one-per-day, is refused", () => {
		assert.throws(() => sleep.split([night("2026-06-12"), night("2026-06-14")], "2026-06-12", "2026-06-13"), /dated 2026-06-14 but stands in the place of 2026-06-13/);
		// Fewer objects than days: each must say its own day.
		assert.deepEqual([...sleep.split([night("2026-06-13")], "2026-06-12", "2026-06-14").keys()], ["2026-06-13"]);
		assert.throws(() => sleep.split([{ calendarDate: null, napTimeSeconds: 600 }], "2026-06-12", "2026-06-14"), /no calendar date/);
		assert.throws(() => sleep.split([night("2026-06-13"), night("2026-06-13")], "2026-06-12", "2026-06-15"), /two items for 2026-06-13/);
	});

	it("body battery: asks for every reading and drops the placeholder Garmin sends for a day without data", () => {
		const bb = RANGE_DATASETS.find((d) => d.name === "body_battery")!;
		assert.equal(bb.request("2026-11-01", "2026-11-28").params?.chunks, "480");
		const placeholder = { date: "2025-01-15", charged: null, drained: null, bodyBatteryValuesArray: [[1736899200001, null], [1736899200002, null]], bodyBatteryValueDescriptorDTOList: null };
		const real = { date: "2025-01-16", charged: 60, drained: 55, bodyBatteryValuesArray: [[1736985600000, 40]] };
		const levelsOnly = { date: "2025-01-17", charged: null, drained: null, bodyBatteryValuesArray: [[1737072000000, null], [1737072180000, 12]] };
		assert.deepEqual([...bb.split([placeholder, real, levelsOnly], "2025-01-15", "2025-01-17").keys()], ["2025-01-16", "2025-01-17"]);
		assert.throws(() => bb.split([real, real], "2025-01-15", "2025-01-17"), /two items for 2025-01-16/);
		// Readings in a form the code does not know are not a placeholder to drop.
		const keyed = { date: "2025-01-18", charged: null, drained: null, bodyBatteryValuesArray: { "1737158400000": 40 } };
		assert.throws(() => bb.split([keyed], "2025-01-18", "2025-01-18"), /the readings of 2025-01-18 are not a list/);
	});

	it("vo2max: an item dated only in its cycling or rowing slot is still placed", () => {
		const vo2 = RANGE_DATASETS.find((d) => d.name === "vo2max")!;
		const out = vo2.split(
			[{ generic: { calendarDate: "2026-11-01", vo2MaxPreciseValue: 45 } }, { generic: null, cycling: { calendarDate: "2026-11-02", vo2MaxPreciseValue: 50 } }, { generic: null, cycling: null, rowing: { calendarDate: "2026-11-03" } }],
			"2026-11-01",
			"2026-11-03",
		);
		assert.deepEqual([...out.keys()], ["2026-11-01", "2026-11-02", "2026-11-03"]);
		assert.throws(() => vo2.split([{ generic: null, cycling: null }], "2026-11-01", "2026-11-03"), /no calendar date/);
	});
});

describe("small things", () => {
	it("today follows the given time zone and survives a bad one", () => {
		const at = new Date("2026-11-25T20:00:00Z");
		assert.equal(todayIn("Asia/Tashkent", at), "2026-11-26");
		assert.equal(todayIn("America/Los_Angeles", at), "2026-11-25");
		assert.match(todayIn("Not/AZone", at), /^\d{4}-\d\d-\d\d$/);
	});

	it("error descriptions for logs carry the status and path but not the response body", () => {
		const text = describeError(apiError(500, "/sleep-service/sleep/dailySleep", '{"restingHeartRate":49,"secret":"x"}'));
		assert.match(text, /HTTP 500/);
		assert.match(text, /sleep-service/);
		assert.doesNotMatch(text, /restingHeartRate|secret/);
	});

	it("requests are spaced at least the interval apart", async () => {
		const t = setup();
		smallAccount(t.fake);
		const start = t.clock.t;
		const s = await t.run({ minIntervalMs: 1500 });
		assert.ok(t.clock.t - start >= (s.requests - 1) * 1500);
	});

	it("nothing that looks like a key or token reaches the database or the logs", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const dump = JSON.stringify(t.rows("SELECT * FROM meta")) + JSON.stringify(t.rows("SELECT * FROM run")) + t.logs.join("\n");
		assert.doesNotMatch(dump, /GCDC_|Bearer |ApiKey /);
	});

	it("says so when the archive has gone stale or was never synced", async () => {
		const t = setup();
		assert.match(freshness(t.db, new Date(t.clock.t)).warning ?? "", /never been synced/);
		smallAccount(t.fake);
		await t.run();
		assert.equal(freshness(t.db, new Date(t.clock.t + 30 * HOUR)).warning, undefined);
		assert.match(freshness(t.db, new Date(t.clock.t + 3 * DAY)).warning ?? "", /out of date: last good sync .* \(3 days ago\)/);
	});
});

describe("defaults and bugs", () => {
	it("runs with the real clock and sleep when none are injected", async () => {
		const dir = mkdtempSync(join(tmpdir(), "garmin-archive-test-"));
		const db = openArchive(dir);
		cleanups.push(() => {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		});
		const fake = new FakeGarmin();
		const today = todayIn(fake.timeZone);
		fake.addDay(today);
		fake.addActivity(1, `${today} 08:00:00`);
		const s = await runSync({ db, client: fake, dataDir: dir, minIntervalMs: 1, budget: 500, only: ["snapshots", "activity_list", "daily_summary", "activity_files"] });
		assert.equal(s.errors, 0, JSON.stringify(s.steps));
		assert.equal(s.stoppedReason, undefined);
		assert.equal((db.prepare("SELECT count(*) n FROM activity WHERE file_status = 200").get() as { n: number }).n, 1);
	});

	it("a bug inside a step is recorded once and does not repeat for every item", async () => {
		const t = setup();
		smallAccount(t.fake);
		// An answer that cannot be turned into JSON text: the failure is a bug, not a failed request.
		const cyclic: Record<string, unknown> = { calendarDate: TODAY };
		cyclic.self = cyclic;
		t.fake.override = (c) => (c.path.includes("dailysummaries") ? { value: { data: [cyclic] } } : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["daily_summary"]);
		assert.equal(s.steps.daily_summary!.errors, 1);
		assert.equal(s.steps.daily_summary!.requests, 1, "the step stopped at the first failure");
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'daily_summary'").n, 0, "the window's transaction was rolled back");
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'sleep' AND payload IS NOT NULL").n, 10, "other steps still ran");
	});
});

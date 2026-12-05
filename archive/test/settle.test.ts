// When something is asked again, where history starts, and what a listing or a
// request that fails or is cut short does to the rest. The same fake Garmin and
// the same clock as in sync.test.ts: time passes only when the code sleeps or a
// test moves the clock.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { activityDetailPath, activityFilePath, ALL_STEPS, DAY_DATASETS, type DayDataset, RANGE_DATASETS, type RangeDataset, SNAPSHOTS } from "../src/datasets.ts";
import { type Freshness, freshness, getMeta, openArchive } from "../src/db.ts";
import { notGivenCounts, type RunSummary, runSync, type SyncOptions } from "../src/sync.ts";
import { addDays, isDay, type Obj } from "../src/util.ts";
import { apiError, type Call, FakeGarmin } from "./fake-garmin.ts";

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
type Bench = ReturnType<typeof setup>;

/** Local today in the fake's zone (Asia/Tashkent, UTC+5) at the default clock: 2026-11-26. */
const TODAY = "2026-11-26";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** The day n days before TODAY. */
const ago = (n: number) => addDays(TODAY, -n);
const iso = (ms: number) => new Date(ms).toISOString();

/** Ten days of data ending today and three activities. */
function smallAccount(fake: FakeGarmin) {
	for (let i = 0; i < 10; i++) fake.addDay(ago(i));
	fake.addActivity(101, `${ago(9)} 18:15:00`);
	fake.addActivity(102, `${ago(4)} 07:00:00`, { type: "road_biking", name: "Ride", distance: 40_000 });
	fake.addActivity(103, `${ago(1)} 19:00:00`, { type: "breathwork", name: "Когерентность", distance: 0 });
}
/** Where the small account's history starts when nothing is said about it: 30 days before its first activity. */
const SMALL_START = ago(9 + 30);

const allZero = Object.fromEntries([...RANGE_DATASETS.map((d) => d.name), "activity_files", "activity_details", ...DAY_DATASETS.map((d) => d.name)].map((n) => [n, 0]));

/** Where the fake keeps the days of a dataset. */
function storeOf(fake: FakeGarmin, dataset: string): Map<string, Obj> {
	const stores: Record<string, Map<string, Obj>> = {
		daily_summary: fake.daily,
		sleep: fake.sleep,
		hrv_summary: fake.hrv,
		vo2max: fake.vo2,
		body_battery: fake.battery,
		daily_extra: fake.extra,
		heart_rate: fake.heart,
		hrv_readings: fake.hrvReadings,
		spo2: fake.spo2,
	};
	const store = stores[dataset];
	assert.ok(store, `the fake has no store for ${dataset}`);
	return store;
}

/** "first..last" when the call is this range dataset's request for those days. */
function windowOf(ds: RangeDataset, c: Call): string | undefined {
	const m = c.path.match(/\/(\d{4}-\d\d-\d\d)\/(\d{4}-\d\d-\d\d)$/);
	const [start, end] = m ? [m[1], m[2]] : [c.params?.startDate, c.params?.endDate];
	return isDay(start) && isDay(end) && ds.request(start, end).path === c.path ? `${start}..${end}` : undefined;
}

/** The windows of a range dataset asked for since call number `from`, in the order asked. */
const windowsAsked = (fake: FakeGarmin, ds: RangeDataset, from = 0) => fake.calls.slice(from).map((c) => windowOf(ds, c)).filter((w): w is string => w !== undefined);

/** How many times a one-day dataset was asked for `day`. */
function timesAsked(fake: FakeGarmin, ds: DayDataset, day: string): number {
	const req = ds.request(day);
	return fake.calls.filter((c) => c.path === req.path && Object.entries(req.params ?? {}).every(([k, v]) => c.params?.[k] === v)).length;
}

/** A stored day as the tests compare it: what is kept and how many times Garmin answered. */
const stored = (t: Bench, dataset: string, day: string) => ({ ...t.one("SELECT payload, asked_count FROM day_data WHERE dataset = ? AND day = ?", dataset, day) });
const fetchedAt = (t: Bench, dataset: string, day: string) => Date.parse(t.one("SELECT fetched_at FROM day_data WHERE dataset = ? AND day = ?", dataset, day).fetched_at);

describe("range datasets: a day is asked again until it was fetched 7 days after its own date", () => {
	/**
	 * Two runs a day apart. The second, on 2026-11-26 at 21:00 UTC, asks for every window again (the
	 * empty days get their second look), so from then on every row was last fetched that evening:
	 * the days up to TODAY-8 on the eighth day after their own date or later, which settles them,
	 * TODAY-7 and the days after it too early. History is long enough for every dataset to have
	 * windows in which all days are settled.
	 */
	async function twoRunsADayApart(ds: RangeDataset) {
		const t = setup();
		for (let i = 0; i < 10; i++) t.fake.addDay(ago(i));
		t.fake.addActivity(101, `${ago(170)} 18:15:00`);
		const only = ["snapshots", "activity_list", ds.name];
		await t.run({ only });
		t.clock.t += 25 * HOUR;
		const second = await t.run({ only });
		const fetched = t.one("SELECT min(fetched_at) first, max(fetched_at) last FROM day_data WHERE dataset = ?", ds.name);
		assert.ok(fetched.first >= second.startedAt && fetched.last < "2026-11-27", `every ${ds.name} row was last fetched in the second run`);
		return { t, only };
	}

	for (const ds of RANGE_DATASETS) {
		// The newest window is asked on every run whatever the rule is. So the run comes when TODAY-7, the
		// oldest day that was fetched too early, has just left it and is the newest day of the window before.
		const gap = ds.maxSpanDays - 7;

		it(`${ds.name}: after ${gap} days without a run the window with days fetched too early is asked again and what changed is picked up; settled windows are not asked`, async () => {
			const { t, only } = await twoRunsADayApart(ds);
			const day = ago(7);
			// The watch synced late: what Garmin has for that day is no longer what the archive holds.
			t.fake.addDay(day, { steps: 12_345, sleepSeconds: 6 * 3600, hrv: 55, vo2: 47.1 });
			t.fake.battery.set(day, { ...t.fake.battery.get(day)!, charged: 75 });
			const sent = JSON.stringify(storeOf(t.fake, ds.name).get(day));
			const row = () => t.one("SELECT payload, changed_at, fetched_at FROM day_data WHERE dataset = ? AND day = ?", ds.name, day);
			assert.notEqual(row().payload, sent, "the archive holds the earlier version");

			t.clock.t = Date.parse(`${addDays(TODAY, gap)}T06:00:00Z`);
			const mark = t.fake.calls.length;
			const s = await t.run({ only });
			assert.equal(s.today, addDays(TODAY, gap));
			assert.deepEqual(
				windowsAsked(t.fake, ds, mark),
				[`${ago(6)}..${addDays(TODAY, gap)}`, `${ago(6 + ds.maxSpanDays)}..${day}`],
				"the newest window, then the one before it: by today's date its days are long settled, by when they were fetched they are not. Nothing older.",
			);
			assert.equal(row().payload, sent, "the late version is in the archive");
			assert.equal(row().changed_at, row().fetched_at);
			assert.equal(s.steps[ds.name]!.changed, 1);
		});

		it(`${ds.name}: a window whose newest day was fetched on the eighth day after its own date is not asked again`, async () => {
			const { t, only } = await twoRunsADayApart(ds);
			// One day sooner than above: TODAY-7 is still in the newest window and the one before it ends on TODAY-8.
			t.clock.t = Date.parse(`${addDays(TODAY, gap - 1)}T06:00:00Z`);
			const mark = t.fake.calls.length;
			await t.run({ only });
			assert.deepEqual(windowsAsked(t.fake, ds, mark), [`${ago(7)}..${addDays(TODAY, gap - 1)}`]);
		});
	}
});

describe("a day Garmin had nothing for: two looks are two answers only when they are 20 hours apart", () => {
	const sleep = RANGE_DATASETS.find((d) => d.name === "sleep")!;
	/** How many sleep requests since call number `from` covered `day`. */
	const sleepAskedFor = (t: Bench, day: string, from: number) => windowsAsked(t.fake, sleep, from).filter((w) => w.slice(0, 10) <= day && day <= w.slice(12)).length;
	const nothingOnce = { payload: null, asked_count: 1 };
	const nothingTwice = { payload: null, asked_count: 2 };

	it("a range day in a window that is asked anyway: nothing again after 19 hours, or one second short of 20, is not a second answer; after 20 hours it is", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const day = ago(20); // no data, and inside the newest sleep window, which every run asks for
		const first = fetchedAt(t, "sleep", day);
		// Runs of this one step: its first request is the newest window, made at the very time the clock is set to.
		for (const tooSoon of [19 * HOUR, 20 * HOUR - 1000]) {
			t.clock.t = first + tooSoon;
			const mark = t.fake.calls.length;
			await t.run({ only: ["sleep"] });
			assert.equal(sleepAskedFor(t, day, mark), 1, "the day was asked for");
			assert.deepEqual(stored(t, "sleep", day), nothingOnce, `${tooSoon / HOUR} h after the first answer`);
			// The first answer stays the one the 20 hours are counted from, or runs every few hours would never get there.
			assert.equal(fetchedAt(t, "sleep", day), first);
		}
		t.clock.t = first + 20 * HOUR;
		await t.run({ only: ["sleep"] });
		assert.deepEqual(stored(t, "sleep", day), nothingTwice);
		assert.equal(fetchedAt(t, "sleep", day), first + 20 * HOUR);
	});

	it("a range day outside the newest window: its window is asked again 20 hours after the first answer, not sooner, and never after the second", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const day = ago(35); // no data, in the older sleep window, which is asked only when one of its days needs it
		const first = fetchedAt(t, "sleep", day);
		for (const tooSoon of [19 * HOUR, 20 * HOUR - 1000]) {
			t.clock.t = first + tooSoon;
			const mark = t.fake.calls.length;
			await t.run({ only: ["sleep"] });
			assert.equal(sleepAskedFor(t, day, mark), 0, `${tooSoon / HOUR} h after the first answer is too soon`);
		}
		t.clock.t = first + 20 * HOUR;
		let mark = t.fake.calls.length;
		await t.run({ only: ["sleep"] });
		assert.equal(sleepAskedFor(t, day, mark), 1, "20 hours after the first answer");
		assert.deepEqual(stored(t, "sleep", day), nothingTwice);

		// Nothing twice is final: the day costs no request the next day, days later or a month later.
		for (const later of [21 * HOUR, 3 * DAY, 30 * DAY]) {
			t.clock.t += later;
			mark = t.fake.calls.length;
			await t.run({ only: ["sleep"] });
			assert.equal(sleepAskedFor(t, day, mark), 0, "left alone after the second answer");
		}
		assert.deepEqual(stored(t, "sleep", day), nothingTwice);
	});

	it("a one-day row that is settled by its date is asked exactly once more, 20 hours or more after the first answer: late data is taken, nothing twice is final", async () => {
		const t = setup();
		smallAccount(t.fake);
		const day = ago(8); // old enough for its first fetch to be final by date: only the second look can bring it back
		for (const ds of DAY_DATASETS) storeOf(t.fake, ds.name).delete(day);
		const s = await t.run();
		for (const ds of DAY_DATASETS) {
			assert.deepEqual(stored(t, ds.name, day), nothingOnce, ds.name);
			assert.equal(s.steps[ds.name]!.emptyAnswers, 1, `${ds.name}: the empty answer is counted`);
		}
		assert.equal(s.errors, 0, "nothing for a day is an answer, not an error");
		// The four rows were written within a minute of each other; the hours are counted from the last of them.
		const first = Math.max(...DAY_DATASETS.map((ds) => fetchedAt(t, ds.name, day)));

		t.clock.t = first + 19 * HOUR;
		await t.run();
		for (const ds of DAY_DATASETS) assert.equal(timesAsked(t.fake, ds, day), 1, `${ds.name}: 19 hours later is too soon`);

		// By the second look that day's heart rate has reached Garmin; the other three still have nothing.
		const late = { calendarDate: day, heartRateValues: [[Date.parse(`${day}T00:00:00Z`), 61]] };
		t.fake.heart.set(day, late);
		t.clock.t = first + 20 * HOUR;
		await t.run();
		for (const ds of DAY_DATASETS) assert.equal(timesAsked(t.fake, ds, day), 2, `${ds.name}: asked a second time 20 hours later`);
		assert.deepEqual({ ...t.one("SELECT payload, changed_at FROM day_data WHERE dataset = 'heart_rate' AND day = ?", day) }, { payload: JSON.stringify(late), changed_at: null });
		for (const ds of DAY_DATASETS.filter((d) => d.name !== "heart_rate")) assert.deepEqual(stored(t, ds.name, day), nothingTwice, ds.name);

		for (const later of [21 * HOUR, 3 * DAY, 30 * DAY]) {
			t.clock.t += later;
			await t.run();
		}
		for (const ds of DAY_DATASETS) assert.equal(timesAsked(t.fake, ds, day), 2, `${ds.name}: once more and no more`);
	});

	it("a one-day row that is still young is asked on every run, but nothing again counts only 20 hours after the first answer", async () => {
		const t = setup();
		smallAccount(t.fake);
		for (const ds of DAY_DATASETS) storeOf(t.fake, ds.name).delete(TODAY);
		await t.run();
		const first = Math.max(...DAY_DATASETS.map((ds) => fetchedAt(t, ds.name, TODAY)));
		const state = () => DAY_DATASETS.map((ds) => [ds.name, timesAsked(t.fake, ds, TODAY), stored(t, ds.name, TODAY).asked_count]);

		t.clock.t = first + 19 * HOUR;
		await t.run();
		assert.deepEqual(state(), DAY_DATASETS.map((ds) => [ds.name, 2, 1]), "asked, because today can still change, but 19 hours is too soon for a second answer");

		t.clock.t = first + 20 * HOUR;
		await t.run();
		assert.deepEqual(state(), DAY_DATASETS.map((ds) => [ds.name, 3, 2]), "20 hours after the first answer it counts");
	});
});

describe("where history starts", () => {
	/** 250 activities, one a day, the newest today: three pages of Garmin's list. Day data on five days only, to keep the one-day requests few. */
	function longAccount(fake: FakeGarmin) {
		for (let i = 0; i < 250; i++) fake.addActivity(1000 + i, `${ago(i)} 10:00:00`);
		for (const back of [0, 1, 100, 200, 270]) fake.addDay(ago(back));
	}
	const firstDayAsked = (t: Bench) => t.one("SELECT min(day) first FROM day_data WHERE dataset = 'daily_summary'").first;

	it("a first run cut short by its budget leaves a provisional start; the next full run moves it to 30 days before the oldest activity and fetches everything", async () => {
		const t = setup();
		longAccount(t.fake);
		// Four snapshots and one page of the list: the hundred newest activities, the oldest of them 99 days back.
		const first = await t.run({ budget: 5 });
		assert.equal(first.stoppedReason, "budget");
		assert.equal(t.one("SELECT count(*) n FROM activity").n, 100);
		assert.equal(first.historyStart, ago(99 + 30), "provisional: 30 days before the oldest activity seen so far");
		assert.equal(first.historyStartPinned, false);

		t.clock.t += HOUR;
		const second = await t.run();
		const start = ago(249 + 30);
		assert.equal(second.stoppedReason, undefined);
		assert.deepEqual(second.failedSteps, []);
		assert.equal(t.one("SELECT count(*) n FROM activity").n, 250);
		assert.equal(second.historyStart, start, "the start moved back once the whole list was in");
		assert.equal(getMeta(t.db, "history_start"), start);
		assert.equal(second.historyStartPinned, false);
		assert.deepEqual(second.pending, allZero);
		for (const ds of RANGE_DATASETS) {
			const c = t.one("SELECT count(*) asked, sum(payload IS NOT NULL) have, min(day) first FROM day_data WHERE dataset = ?", ds.name);
			assert.deepEqual({ ...c }, { asked: 280, have: 5, first: start }, `${ds.name}: every day of history, the two days with data before the provisional start among them`);
		}
		for (const ds of DAY_DATASETS) assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = ? AND payload IS NOT NULL", ds.name).n, 5, ds.name);
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200 AND detail_status = 200").n, 250);
	});

	for (const [where, back] of [["later", 5], ["earlier", 100]] as const) {
		it(`a start given as a date is pinned: ordinary runs keep it when it is ${where} than 30 days before the first activity`, async () => {
			const t = setup();
			smallAccount(t.fake);
			const pin = ago(back);
			const given = await t.run({ historyStart: pin });
			assert.deepEqual([given.historyStart, given.historyStartPinned], [pin, true]);

			// The next run is told nothing about the start. Left to itself it would take SMALL_START.
			t.clock.t += DAY;
			const next = await t.run();
			assert.deepEqual([next.historyStart, next.historyStartPinned], [pin, true], "the pin holds, and the summary says the start is a pinned one");
			assert.equal(getMeta(t.db, "history_start"), pin);
			assert.equal(firstDayAsked(t), pin, "no day before the pin was asked for, and every day from it was");
			assert.deepEqual(next.pending, allZero);
		});
	}

	it('"auto" unpins: the start goes back to 30 days before the first activity, from a pin on either side, and follows the activities again', async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run({ historyStart: ago(5) });
		assert.equal(firstDayAsked(t), ago(5));
		t.clock.t += HOUR;
		const auto = await t.run({ historyStart: "auto" });
		assert.deepEqual([auto.historyStart, auto.historyStartPinned], [SMALL_START, false]);
		assert.equal(firstDayAsked(t), SMALL_START, "the days the pin had left out were fetched by the same run");
		assert.deepEqual(auto.pending, allZero);

		// From a pin earlier than the derived day: "auto" is the one way the start moves later.
		t.clock.t += HOUR;
		const pinned = await t.run({ historyStart: ago(100) });
		assert.deepEqual([pinned.historyStart, pinned.historyStartPinned], [ago(100), true]);
		t.clock.t += HOUR;
		const again = await t.run({ historyStart: "auto" });
		assert.deepEqual([again.historyStart, again.historyStartPinned], [SMALL_START, false]);
		t.clock.t += HOUR;
		const next = await t.run();
		assert.deepEqual([next.historyStart, next.historyStartPinned], [SMALL_START, false], "an ordinary run after it finds the derived day, not the old pin");
		assert.equal(getMeta(t.db, "history_start"), SMALL_START);

		// Unpinned for good: an older activity moves the start again.
		t.fake.addActivity(99, `${ago(60)} 09:00:00`);
		t.clock.t += HOUR;
		assert.equal((await t.run()).historyStart, ago(60 + 30));
	});

	it('"auto" on an account without activities forgets the pinned day: no start is stored, later runs decide it again and do not go back to the pin, and the first activity sets it', async () => {
		const t = setup();
		for (const back of [0, 1, 2]) t.fake.addDay(ago(back));
		const pin = ago(100);
		const given = await t.run({ historyStart: pin });
		assert.deepEqual([given.historyStart, given.historyStartPinned, getMeta(t.db, "history_start")], [pin, true, pin]);

		// Nothing to work a start out from: a year back for this run, and nothing kept as if it had been worked out.
		t.clock.t += HOUR;
		const auto = await t.run({ historyStart: "auto" });
		assert.deepEqual([auto.historyStart, auto.historyStartPinned], [ago(365), false]);
		assert.equal(getMeta(t.db, "history_start"), undefined, "the pinned day is not left behind");
		assert.equal(getMeta(t.db, "history_start_pinned"), "0");

		for (const what of ["the next run", "the one after it"]) {
			t.clock.t += HOUR;
			const plain = await t.run();
			assert.deepEqual([plain.today, plain.historyStart, plain.historyStartPinned], [TODAY, ago(365), false], `${what} does not go back to the pinned day`);
			assert.equal(getMeta(t.db, "history_start"), undefined);
		}

		// The first activity: the start is 30 days before it, although the old pin lies earlier.
		t.fake.addActivity(101, `${ago(3)} 18:15:00`);
		t.clock.t += HOUR;
		const first = await t.run();
		assert.deepEqual([first.historyStart, first.historyStartPinned, getMeta(t.db, "history_start")], [ago(3 + 30), false, ago(3 + 30)]);
	});

	it("without a pin an older activity that turns up later moves the start earlier, and an earliest activity that is newer never moves it later", async () => {
		const t = setup();
		smallAccount(t.fake);
		assert.equal((await t.run()).historyStart, SMALL_START);

		// An old activity reaches Garmin late (uploaded from another device, say).
		t.fake.addActivity(99, `${ago(60)} 09:00:00`);
		t.clock.t += HOUR;
		const earlier = await t.run();
		assert.deepEqual([earlier.historyStart, earlier.historyStartPinned], [ago(60 + 30), false]);
		assert.equal(getMeta(t.db, "history_start"), ago(60 + 30));
		assert.equal(firstDayAsked(t), ago(60 + 30), "the days that came into history were asked for in the same run");
		assert.deepEqual(earlier.pending, allZero);

		// Its date is corrected in Garmin Connect to a later one: the earliest activity the archive knows is newer now.
		t.fake.activities.find((a) => a.activityId === 99)!.startTimeLocal = `${ago(20)} 09:00:00`;
		t.clock.t += HOUR;
		const kept = await t.run();
		assert.equal(t.one("SELECT min(substr(start_local, 1, 10)) day FROM activity").day, ago(20), "the correction arrived");
		assert.equal(kept.historyStart, ago(60 + 30), "days that were in history stay in it");
		assert.equal(getMeta(t.db, "history_start"), ago(60 + 30));
	});

	it('a historyStart that is neither a date nor "auto" throws before a run row is created or anything is asked', async () => {
		const t = setup();
		smallAccount(t.fake);
		for (const bad of ["yesterday", "2026-02-30", "26.11.2026", "2026-11-26T00:00:00Z", ""]) {
			await assert.rejects(t.run({ historyStart: bad }), /historyStart must be a date written as YYYY-MM-DD, or "auto"/, JSON.stringify(bad));
		}
		// A run row without an end reads as a sync that died: a typo must not leave one.
		assert.equal(t.one("SELECT count(*) n FROM run").n, 0);
		assert.equal(t.fake.calls.length, 0);
		assert.equal(getMeta(t.db, "history_start"), undefined);
		assert.equal(getMeta(t.db, "history_start_pinned"), undefined);
	});
});

describe("a listing ended early by a stray empty page", () => {
	/** The second page of the list comes back empty, which is also how a list ends: the run cannot tell. */
	const strayEmptyPage = (c: Call) => (c.path.includes("activitylist") && c.params?.start === "100" ? { value: [] } : undefined);
	const only = ["activity_list"];
	const marked = (t: Bench) => t.rows("SELECT activity_id FROM activity WHERE missing_since IS NOT NULL ORDER BY activity_id").map((r) => r.activity_id);
	const activities = (t: Bench) => t.one("SELECT count(*) n FROM activity").n;

	it("the first listing: the start of history is too late and a repeat marks activities as gone; the next complete listing corrects the start and clears the marks", async () => {
		const t = setup();
		for (let i = 0; i < 250; i++) t.fake.addActivity(1000 + i, `${ago(i)} 10:00:00`);
		t.fake.override = strayEmptyPage;
		const first = await t.run({ only });
		assert.equal(activities(t), 100);
		assert.equal(first.historyStart, ago(99 + 30), "150 days too late");

		// It happens again the next day, after two new activities: the two oldest of the hundred have slid
		// onto the page that is lost. Two at a time is few enough to be believed.
		t.fake.addActivity(2000, `${addDays(TODAY, 1)} 08:00:00`);
		t.fake.addActivity(2001, `${addDays(TODAY, 1)} 18:00:00`);
		t.clock.t += DAY;
		const second = await t.run({ only });
		assert.deepEqual(marked(t), [1098, 1099]);
		assert.deepEqual(second.failedSteps, []);
		assert.equal(second.historyStart, ago(99 + 30));

		t.fake.override = () => undefined;
		t.clock.t += DAY;
		const third = await t.run({ only });
		assert.equal(activities(t), 252);
		assert.equal(third.historyStart, ago(249 + 30), "the start of history is where the whole list puts it");
		assert.equal(getMeta(t.db, "history_start"), ago(249 + 30));
		assert.deepEqual(marked(t), [], "and nothing is marked as gone any more");
	});

	it("on an archive that holds everything: what the short list lacks is marked as gone and the step fails; the next complete listing clears every mark", async () => {
		const t = setup();
		for (let i = 0; i < 250; i++) t.fake.addActivity(1000 + i, `${ago(i)} 10:00:00`);
		const start = (await t.run({ only })).historyStart;
		assert.equal(start, ago(249 + 30));

		t.fake.override = strayEmptyPage;
		t.clock.t += DAY;
		const short = await t.run({ only });
		assert.equal(marked(t).length, 150);
		assert.deepEqual(short.failedSteps, ["activity_list"], "150 at once is not believed without a word");
		assert.match(short.steps.activity_list!.note ?? "", /150 of 250 activities are absent from Garmin's list at once/);
		assert.equal(short.historyStart, start, "the start of history does not follow a short list");

		t.fake.override = () => undefined;
		t.clock.t += DAY;
		const whole = await t.run({ only });
		assert.deepEqual(marked(t), []);
		assert.deepEqual(whole.failedSteps, []);
		assert.equal(activities(t), 250);
		assert.equal(whole.historyStart, start);
	});
});

describe("activities absent from Garmin's list: how many at once are believed", () => {
	const only = ["activity_list"];
	const gone = (t: Bench) => t.one("SELECT count(*) n FROM activity WHERE missing_since IS NOT NULL").n;
	/** What a listing run says: how many are marked as gone, whether the step failed, its errors. */
	const said = (t: Bench, s: RunSummary) => ({ gone: gone(t), failed: s.failedSteps, errors: s.steps.activity_list!.errors });

	// The larger of 5 and 2 % of the activities known: 5 of 100, 8 of 400.
	for (const [known, believed] of [[100, 5], [400, 8]] as const) {
		it(`of ${known} activities, ${believed} absent at once are marked as gone without a word; ${believed + 1} are marked and fail the step`, async () => {
			const t = setup();
			for (let i = 0; i < known; i++) t.fake.addActivity(1000 + i, `${ago(i % 200)} 10:00:00`);
			await t.run({ only });
			const all = [...t.fake.activities];

			t.fake.activities = all.slice(believed);
			t.clock.t += DAY;
			const few = await t.run({ only });
			assert.deepEqual(said(t, few), { gone: believed, failed: [], errors: 0 });
			assert.equal(few.steps.activity_list!.note, `${believed} no longer in Garmin's list`);

			// They come back, and the day after one more than that is missing.
			t.fake.activities = all;
			t.clock.t += DAY;
			await t.run({ only });
			assert.equal(gone(t), 0);
			t.fake.activities = all.slice(believed + 1);
			t.clock.t += DAY;
			const many = await t.run({ only });
			assert.deepEqual(said(t, many), { gone: believed + 1, failed: ["activity_list"], errors: 1 });
			assert.match(many.steps.activity_list!.note ?? "", new RegExp(`^${believed + 1} of ${known} activities are absent from Garmin's list at once`));
		});
	}
});

describe("snapshots", () => {
	for (const snap of SNAPSHOTS) {
		it(`${snap.name} not answered: the other three are stored, the step fails with a note that names it, and the run goes on`, async () => {
			const t = setup();
			smallAccount(t.fake);
			const path = snap.request("2000-01-01").path.replace(/\d{4}-\d\d-\d\d$/, "");
			t.fake.fail = (c) => (c.path.startsWith(path) ? apiError(500, c.path) : undefined);
			const s = await t.run();
			const others = SNAPSHOTS.map((x) => x.name).filter((n) => n !== snap.name);
			assert.deepEqual(t.rows("SELECT dataset FROM snapshot ORDER BY dataset").map((r) => r.dataset), others.sort());
			// Each snapshot is one request a run: one that fails every time would otherwise never show.
			assert.deepEqual(s.failedSteps, ["snapshots"]);
			assert.equal(s.steps.snapshots!.note, `not answered: ${snap.name}`);
			assert.deepEqual({ written: s.steps.snapshots!.written, errors: s.steps.snapshots!.errors }, { written: 3, errors: 1 });
			assert.ok(t.logs.some((l) => l.startsWith(`snapshots/${snap.name}: `) && l.includes("HTTP 500")), t.logs.join("\n"));

			assert.equal(s.stoppedReason, undefined);
			assert.deepEqual(Object.keys(s.steps), ALL_STEPS, "every later step ran");
			assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200 AND detail_status = 200").n, 3);
			assert.ok(s.steps.spo2!.written > 0, "down to the last step, which stored its days");
			assert.match(freshness(t.db, new Date(t.clock.t)).warning ?? "", /the newest run: these steps failed: snapshots/);
		});
	}
});

/** The two things kept per activity: where each is asked for, where its state is stored, and how the fake loses it and gets it back. */
const KINDS = [
	{
		what: "file",
		step: "activity_files",
		path: activityFilePath,
		status: "file_status",
		looks: "file_attempts",
		fetched: "file_fetched_at",
		notThere: "Garmin has no file for it (HTTP 404)",
		lose: (fake: FakeGarmin, id: number) => fake.files.delete(id),
		give: (fake: FakeGarmin, id: number) => fake.files.set(id, new Uint8Array([0x50, 0x4b, 3, 4, id % 256])),
	},
	{
		what: "detail",
		step: "activity_details",
		path: activityDetailPath,
		status: "detail_status",
		looks: "detail_attempts",
		fetched: "detail_fetched_at",
		notThere: "Garmin says there is no such activity (HTTP 404)",
		lose: (fake: FakeGarmin, id: number) => fake.details.delete(id),
		give: (fake: FakeGarmin, id: number) => fake.details.set(id, { activityId: id, summaryDTO: { distance: 8126.4 } }),
	},
];
type Kind = (typeof KINDS)[number];

/** The activities whose file (or detail) was asked for since call number `from`, in the order asked. */
const askedFor = (k: Kind, t: Bench, from = 0) =>
	t.fake.calls.slice(from).flatMap((c) => {
		const id = Number(c.path.slice(c.path.lastIndexOf("/") + 1));
		return c.path === k.path(id) ? [id] : [];
	});
/** The activities whose file (or detail) is stored. */
const haveOf = (k: Kind, t: Bench) => t.rows(`SELECT activity_id FROM activity WHERE ${k.status} = 200 ORDER BY activity_id`).map((r) => r.activity_id);
/** What the archive notes about one activity's file (or detail): Garmin's last answer and how many answers came without the thing. */
const stateOf = (k: Kind, t: Bench, id: number) => ({ ...t.one(`SELECT ${k.status} status, ${k.looks} looks FROM activity WHERE activity_id = ?`, id) });
/** When that file (or detail) was last asked for. */
const lastAsked = (k: Kind, t: Bench, id: number) => Date.parse(t.one(`SELECT ${k.fetched} at FROM activity WHERE activity_id = ?`, id).at);
/** What a run says about the step: how many errors, whether it failed, and its note. */
const saidOf = (k: Kind, s: RunSummary) => ({ errors: s.steps[k.step]!.errors, failed: s.failedSteps, note: s.steps[k.step]!.note });
/** Twelve activities, one a day: 600 is today's and so the first in line, 611 the oldest. */
const twelve = (fake: FakeGarmin) => {
	for (let i = 0; i < 12; i++) fake.addActivity(600 + i, `${ago(i)} 10:00:00`);
};
/** A request that never reached Garmin: the error carries no status. */
const networkDown = () => new TypeError("fetch failed");

describe("files and details that keep failing do not hold up the rest", () => {
	for (const k of KINDS) {
		const only = ["activity_list", k.step];
		const asked = (t: Bench, from = 0) => askedFor(k, t, from);
		const have = (t: Bench) => haveOf(k, t);

		it(`one ${k.what} that always answers 500: the others all come in the first run whose budget covers them, and later the stuck one is asked after anything never tried`, async () => {
			const t = setup();
			twelve(t.fake);
			t.fake.fail = (c) => (c.path === k.path(600) ? apiError(500, c.path) : undefined);

			// Two requests list the activities, two go to the stuck one (it is retried once), four to others.
			const first = await t.run({ only, budget: 8 });
			assert.equal(first.stoppedReason, "budget");
			assert.deepEqual(asked(t), [600, 600, 601, 602, 603, 604]);

			// Seven were never tried, and this budget is the list and exactly those seven.
			t.clock.t += HOUR;
			let mark = t.fake.calls.length;
			await t.run({ only, budget: 9 });
			assert.deepEqual(asked(t, mark), [605, 606, 607, 608, 609, 610, 611], "the stuck one did not take the budget of the ones never tried");
			assert.deepEqual(have(t), [601, 602, 603, 604, 605, 606, 607, 608, 609, 610, 611]);

			// Two more turn up: one recorded the next day, and one from a month ago that reached Garmin late.
			t.fake.addActivity(620, `${addDays(TODAY, 1)} 08:00:00`);
			t.fake.addActivity(621, `${ago(30)} 08:00:00`);
			t.clock.t += DAY;
			mark = t.fake.calls.length;
			const third = await t.run({ only });
			assert.deepEqual(asked(t, mark), [620, 621, 600, 600], "never tried first, the one that is older than the stuck one too");
			assert.deepEqual(have(t), [601, 602, 603, 604, 605, 606, 607, 608, 609, 610, 611, 620, 621]);
			// A server error says nothing about the item: it is no look at it, and the item is still to fetch.
			assert.deepEqual(stateOf(k, t, 600), { status: 500, looks: 0 });
			assert.equal(third.pending[k.step], 1);
		});

		it(`three ${k.what}s in a row that always answer 500 end the step, but the next run fetches everything behind them`, async () => {
			const t = setup();
			twelve(t.fake);
			const stuck = [600, 601, 602];
			t.fake.fail = (c) => (stuck.some((id) => c.path === k.path(id)) ? apiError(500, c.path) : undefined);
			const first = await t.run({ only });
			assert.deepEqual(first.failedSteps, [k.step]);
			assert.match(first.steps[k.step]!.note ?? "", /3 requests in a row failed/);
			assert.deepEqual(have(t), [], "the step ended before it reached a good one");

			t.clock.t += HOUR;
			const mark = t.fake.calls.length;
			const second = await t.run({ only });
			assert.deepEqual(have(t), [603, 604, 605, 606, 607, 608, 609, 610, 611]);
			// 602 is left out of the order: its failure ended the first run's step, and whether that counts as a try is not the point.
			assert.deepEqual(asked(t, mark).filter((id) => id !== 602), [603, 604, 605, 606, 607, 608, 609, 610, 611, 600, 600, 601, 601], "the ones never tried, then the ones that failed last time");
			assert.equal(second.pending[k.step], 3);
		});

		it(`three newer ${k.what}s that always answer 500 keep neither an older one Garmin answered with 404 from its second look nor one that met a network failure from its retry; among those that met an outage the one tried longest ago is asked first`, async () => {
			const t = setup();
			twelve(t.fake);
			const stuck = [600, 601, 602];
			k.lose(t.fake, 605);
			let offline = true;
			t.fake.fail = (c) => {
				if (stuck.some((id) => c.path === k.path(id))) return apiError(500, c.path);
				return offline && c.path === k.path(607) ? networkDown() : undefined;
			};

			// The first run gets no further than the three, as in the test above. The second reaches the rest.
			await t.run({ only });
			t.clock.t += HOUR;
			await t.run({ only });
			assert.deepEqual(have(t), [603, 604, 606, 608, 609, 610, 611]);
			assert.deepEqual([stateOf(k, t, 605), stateOf(k, t, 607)], [{ status: 404, looks: 1 }, { status: 0, looks: 0 }]);
			// In that run 602 was tried first, 607 in its turn, 600 and 601 at the very end.
			assert.deepEqual(asked(t).slice(-4), [600, 600, 601, 601]);

			// The day 605 is due again the network is back. Nothing is left that was never tried.
			offline = false;
			t.clock.t = lastAsked(k, t, 605) + 20 * HOUR;
			let mark = t.fake.calls.length;
			const third = await t.run({ only });
			assert.deepEqual(
				asked(t, mark),
				[605, 602, 602, 607, 600, 600, 601, 601],
				"the one Garmin answered comes before every outage, and the outages go by when they were last tried, not by how new the activity is",
			);
			assert.deepEqual(stateOf(k, t, 605), { status: 404, looks: 2 }, "the second look took place");
			assert.deepEqual(stateOf(k, t, 607), { status: 200, looks: 0 }, "the retry took place and brought it in");
			assert.doesNotMatch(third.steps[k.step]!.note ?? "", /requests in a row failed/, "the three did not end the step: answered requests stood between them");

			// With nothing else to ask, the three are alone with each other: again the one tried longest ago first.
			t.clock.t += HOUR;
			mark = t.fake.calls.length;
			await t.run({ only });
			assert.deepEqual(asked(t, mark), [602, 602, 600, 600, 601, 601]);
		});
	}
});

describe("a file or detail Garmin answers without giving it is asked again: three times loudly, then once a week", () => {
	for (const k of KINDS) {
		const only = ["activity_list", k.step];
		const asked = (t: Bench, from = 0) => askedFor(k, t, from);
		const have = (t: Bench) => haveOf(k, t);
		const notGiven = (ids: string) => `Garmin did not give the ${k.what} of ${ids}; asked again later`;
		/** The log line for one such answer: which one it was for this activity and when the next look comes. */
		const logged = (id: number, look: number, next: string) => `activity ${k.what} ${id}: ${k.notThere}; answer ${look} without the ${k.what}, ${next}`;

		it(`a ${k.what} Garmin does not have (HTTP 404): three looks, each at least 20 hours after the one before, each an error and a failed step that names the activity; then one look in 7 days, only logged, for as long as it takes; the look that finds it stores it`, async () => {
			const t = setup();
			t.fake.addActivity(301, `${ago(1)} 08:00:00`);
			t.fake.addActivity(302, `${ago(2)} 08:00:00`);
			k.lose(t.fake, 302);
			const looks = () => asked(t).filter((id) => id === 302).length;
			const state = () => stateOf(k, t, 302);
			const loud = { errors: 1, failed: [k.step], note: notGiven("activity 302") };
			const logOnly = { errors: 1, failed: [], note: undefined };
			const notAsked = { errors: 0, failed: [], note: undefined };

			const first = await t.run({ only });
			assert.deepEqual(state(), { status: 404, looks: 1 });
			assert.deepEqual(saidOf(k, first), loud, "the first answer without it is an error and fails the step");
			assert.equal(first.pending[k.step], 0, "it was answered, so it is not waiting to be fetched");
			assert.ok(t.logs.includes(logged(302, 1, "asked again on a later day")), t.logs.join("\n"));

			// Runs of this one step: what to ask for is decided at the very time the clock is set to.
			for (const look of [2, 3]) {
				const before = lastAsked(k, t, 302);
				for (const tooSoon of [HOUR, 19 * HOUR, 20 * HOUR - 1000]) {
					t.clock.t = before + tooSoon;
					assert.deepEqual(saidOf(k, await t.run({ only: [k.step] })), notAsked, `${tooSoon / HOUR} h after look ${look - 1}: a run that does not ask has nothing to complain of`);
					assert.equal(looks(), look - 1, `${tooSoon / HOUR} h after look ${look - 1} is too soon`);
				}
				t.clock.t = before + 20 * HOUR;
				assert.deepEqual(saidOf(k, await t.run({ only: [k.step] })), loud, `look ${look} is an error and fails the step`);
				assert.equal(looks(), look, `look ${look}, 20 hours after the one before`);
				assert.deepEqual(state(), { status: 404, looks: look });
			}
			assert.ok(t.logs.includes(logged(302, 2, "asked again on a later day")));
			assert.ok(t.logs.includes(logged(302, 3, "asked again once a week")), "the third answer says what comes next");

			// From here on a look a week. The owner has heard of it three times: now it is counted and logged, and the run is a good one.
			for (const look of [4, 5, 6]) {
				const before = lastAsked(k, t, 302);
				for (const tooSoon of [20 * HOUR, DAY, 6 * DAY, 7 * DAY - 1000]) {
					t.clock.t = before + tooSoon;
					assert.deepEqual(saidOf(k, await t.run({ only: [k.step] })), notAsked);
					assert.equal(looks(), look - 1, `${tooSoon / DAY} days after look ${look - 1} is too soon`);
				}
				t.clock.t = before + 7 * DAY;
				assert.deepEqual(saidOf(k, await t.run({ only: [k.step] })), logOnly, `look ${look} is counted, but the step does not fail for it`);
				assert.equal(looks(), look, `look ${look}, 7 days after the one before: nothing is given up`);
				assert.deepEqual(state(), { status: 404, looks: look });
				assert.ok(t.logs.includes(logged(302, look, "asked again once a week")), `look ${look} is in the log`);
			}

			// It was Garmin's route that was broken: the thing is there after all, and the next weekly look brings it in.
			k.give(t.fake, 302);
			const before = lastAsked(k, t, 302);
			t.clock.t = before + 7 * DAY - 1000;
			await t.run({ only: [k.step] });
			assert.deepEqual(have(t), [301], "not before its week is over");
			t.clock.t = before + 7 * DAY;
			const found = await t.run({ only: [k.step] });
			assert.deepEqual(saidOf(k, found), notAsked, "nothing to complain of");
			assert.equal(found.steps[k.step]!.written, 1);
			assert.deepEqual(state(), { status: 200, looks: 6 });
			assert.deepEqual(have(t), [301, 302]);

			// Stored is done.
			for (const later of [20 * HOUR, 7 * DAY, 30 * DAY]) {
				t.clock.t += later;
				await t.run({ only });
			}
			assert.equal(looks(), 7, "never asked again once it is stored");
			assert.deepEqual(asked(t).filter((id) => id === 301), [301], "the one Garmin had from the start was fetched once");
		});

		it(`a ${k.what} Garmin refuses (HTTP 403) is such an answer too: one look each time, the next at least 20 hours later, the fourth a week after the third, and the note names the activity`, async () => {
			const t = setup();
			t.fake.addActivity(301, `${ago(1)} 08:00:00`);
			t.fake.addActivity(302, `${ago(2)} 08:00:00`);
			t.fake.fail = (c) => (c.path === k.path(302) ? apiError(403, c.path) : undefined);
			/** A run of this one step `after` the last look: whether 302 was asked for, and the step's note. */
			const runAfter = async (after: number) => {
				t.clock.t = lastAsked(k, t, 302) + after;
				const mark = t.fake.calls.length;
				const s = await t.run({ only: [k.step] });
				return { asked: asked(t, mark), note: s.steps[k.step]!.note ?? "" };
			};

			const first = await t.run({ only });
			assert.deepEqual(stateOf(k, t, 302), { status: 403, looks: 1 });
			assert.deepEqual(saidOf(k, first), { errors: 1, failed: [k.step], note: notGiven("activity 302") });
			assert.equal(first.pending[k.step], 0, "refused is an answer: the item is not waiting to be fetched");
			for (const look of [2, 3]) {
				assert.deepEqual((await runAfter(20 * HOUR - 1000)).asked, [], "too soon");
				const again = await runAfter(20 * HOUR);
				// Asked once: a refusal is not retried the way an outage is.
				assert.deepEqual(again.asked, [302]);
				assert.ok(again.note.includes(notGiven("activity 302")), again.note);
				assert.deepEqual(stateOf(k, t, 302), { status: 403, looks: look });
			}
			assert.deepEqual((await runAfter(7 * DAY - 1000)).asked, [], "after the third look, a week");
			assert.deepEqual((await runAfter(7 * DAY)).asked, [302]);
			assert.deepEqual(stateOf(k, t, 302), { status: 403, looks: 4 });
			assert.deepEqual(have(t), [301]);
		});

		it(`a ${k.what} that was never asked for comes before one that is due for another look, older though its activity is`, async () => {
			const t = setup();
			t.fake.addActivity(302, `${ago(2)} 08:00:00`);
			k.lose(t.fake, 302);
			await t.run({ only });
			// By the time 302 is due again two more activities are there: tomorrow's, and one a month old that reached Garmin late.
			t.fake.addActivity(303, `${ago(30)} 08:00:00`);
			t.fake.addActivity(304, `${addDays(TODAY, 1)} 08:00:00`);
			t.clock.t = lastAsked(k, t, 302) + 20 * HOUR;
			const mark = t.fake.calls.length;
			await t.run({ only });
			assert.deepEqual(asked(t, mark), [304, 303, 302]);
			assert.deepEqual(have(t), [303, 304]);
			assert.deepEqual(stateOf(k, t, 302), { status: 404, looks: 2 });
		});

		for (const [how, outage, status] of [["answers 500", (c: Call) => apiError(500, c.path), 500], ["meets a network failure", networkDown, 0]] as const) {
			it(`a ${k.what} that ${how} on the day a look is due: no look is used up and the look is not put off, the next run asks again`, async () => {
				const t = setup();
				t.fake.addActivity(302, `${ago(2)} 08:00:00`);
				k.lose(t.fake, 302);
				const state = () => stateOf(k, t, 302);
				const down = () => {
					t.fake.fail = (c) => (c.path === k.path(302) ? outage(c) : undefined);
				};
				const up = () => {
					t.fake.fail = () => undefined;
				};
				/** A run of this one step at `at`: which activities it asked for and what it says. */
				const runAt = async (at: number) => {
					t.clock.t = at;
					const mark = t.fake.calls.length;
					const s = await t.run({ only: [k.step] });
					return { asked: asked(t, mark), ...saidOf(k, s) };
				};
				const loud = { asked: [302], errors: 1, failed: [k.step], note: notGiven("activity 302") };
				const unanswered = { asked: [302, 302], errors: 1, failed: [k.step], note: "none of its requests was answered" };
				const notAsked = { asked: [], errors: 0, failed: [], note: undefined };

				await t.run({ only });
				assert.deepEqual(state(), { status: 404, looks: 1 });
				const first = lastAsked(k, t, 302);

				// The second look is due and Garmin is down. That is no answer about the item.
				down();
				assert.deepEqual(await runAt(first + 20 * HOUR), unanswered, "tried and retried; the step fails as an unanswered one, not as a look");
				assert.deepEqual(state(), { status, looks: 1 }, "no look was used up");
				// An hour later Garmin is back: the look takes place then, not 20 hours after the try that failed.
				up();
				assert.deepEqual(await runAt(first + 21 * HOUR), loud, "this is the second of the three loud looks");
				assert.deepEqual(state(), { status: 404, looks: 2 });
				// The third look goes by the second: 20 hours after it and not sooner.
				assert.deepEqual(await runAt(first + 41 * HOUR - 1000), notAsked);
				assert.deepEqual(await runAt(first + 41 * HOUR), loud);
				assert.deepEqual(state(), { status: 404, looks: 3 });

				// The same once the item is down to a look a week.
				const third = lastAsked(k, t, 302);
				assert.deepEqual(await runAt(third + 7 * DAY - 1000), notAsked);
				down();
				assert.deepEqual(await runAt(third + 7 * DAY), unanswered);
				assert.deepEqual(state(), { status, looks: 3 });
				up();
				assert.deepEqual(await runAt(third + 7 * DAY + HOUR), { asked: [302], errors: 1, failed: [], note: undefined }, "the fourth look, an hour after the outage: only logged, as a fourth look is");
				assert.deepEqual(state(), { status: 404, looks: 4 });
				assert.deepEqual(await runAt(third + 14 * DAY + HOUR - 1000), notAsked, "and the fifth comes a week after the fourth");
				assert.deepEqual((await runAt(third + 14 * DAY + HOUR)).asked, [302]);
				assert.deepEqual(state(), { status: 404, looks: 5 });
			});
		}

		it(`a budget that runs out right after a look at a ${k.what} does not swallow it: the run stops for the budget and the step is still a failed one that names the activity`, async () => {
			const t = setup();
			twelve(t.fake);
			k.lose(t.fake, 600);
			await t.run({ only: ["activity_list"] });
			// One request: the newest activity, the one Garmin does not have it for. The step ends on the second.
			const s = await t.run({ only: [k.step], budget: 1 });
			assert.deepEqual(asked(t), [600]);
			assert.deepEqual([s.stoppedReason, s.requests], ["budget", 1]);
			assert.deepEqual(saidOf(k, s), { errors: 1, failed: [k.step], note: notGiven("activity 600") });
			assert.deepEqual(stateOf(k, t, 600), { status: 404, looks: 1 });
			// A spent budget is a normal end, but this run is not a good one: the owner hears of it.
			assert.equal(freshness(t.db, new Date(t.clock.t)).lastRunProblem, `these steps failed: ${k.step}`);
		});

		it(`a look at a ${k.what} followed by three requests that answer 500: the step ends for those, and its note still names the activity that was not given`, async () => {
			const t = setup();
			twelve(t.fake);
			k.lose(t.fake, 600);
			t.fake.fail = (c) => ([601, 602, 603].some((id) => c.path === k.path(id)) ? apiError(500, c.path) : undefined);
			const s = await t.run({ only });
			assert.deepEqual(asked(t), [600, 601, 601, 602, 602, 603, 603], "the step ended at the third failure in a row");
			assert.deepEqual([s.stoppedReason, s.failedSteps], [undefined, [k.step]]);
			const note = s.steps[k.step]!.note ?? "";
			assert.match(note, /3 requests in a row failed/);
			assert.ok(note.includes(notGiven("activity 600")), note);
			assert.deepEqual(stateOf(k, t, 600), { status: 404, looks: 1 });
		});

		it(`${k.what}s not given in one run are named in one note: all of them up to ten, then how many more`, async () => {
			const t = setup();
			twelve(t.fake);
			t.fake.addActivity(612, `${ago(12)} 10:00:00`);
			// Thirteen activities, and Garmin has the thing for one in the middle only. Ten such answers one
			// after another would end the step for the run (test/round5.test.ts); the one that is stored
			// stands between six and six, so all thirteen are asked for and twelve are not given.
			const middle = 606;
			for (let id = 600; id <= 612; id++) if (id !== middle) k.lose(t.fake, id);
			const all = await t.run({ only });
			assert.deepEqual(asked(t), [600, 601, 602, 603, 604, 605, 606, 607, 608, 609, 610, 611, 612], "every one was asked for, the newest first");
			assert.deepEqual(saidOf(k, all), { errors: 12, failed: [k.step], note: notGiven("12 activities: 600, 601, 602, 603, 604, 605, 607, 608, 609, 610 and 2 more") });
			assert.deepEqual(have(t), [middle]);
			assert.ok(!t.logs.some((l) => l.includes("answers in a row")), "no ten of them stood in a row, and the log does not say so");

			// By the next day Garmin has nine of them. The other three are named, the newest first.
			for (let id = 603; id <= 612; id++) k.give(t.fake, id);
			t.clock.t += DAY;
			const three = await t.run({ only });
			assert.deepEqual(saidOf(k, three), { errors: 3, failed: [k.step], note: notGiven("3 activities: 600, 601, 602") });
			assert.deepEqual(have(t), [603, 604, 605, 606, 607, 608, 609, 610, 611, 612]);
		});

		it(`eleven ${k.what}s not given in one run: ten are named and the note ends "and 1 more"; exactly ten are all named, with no word of more`, async () => {
			const cases = [
				[12, "11 activities: 600, 601, 602, 603, 604, 606, 607, 608, 609, 610 and 1 more"],
				[11, "10 activities: 600, 601, 602, 603, 604, 606, 607, 608, 609, 610"],
			] as const;
			for (const [activities, named] of cases) {
				const t = setup();
				for (let i = 0; i < activities; i++) t.fake.addActivity(600 + i, `${ago(i)} 10:00:00`);
				// All but 605 are not given: five, the one that is stored, and the rest. No ten of them stand in a row.
				for (let i = 0; i < activities; i++) if (600 + i !== 605) k.lose(t.fake, 600 + i);
				const s = await t.run({ only });
				assert.equal(asked(t).length, activities, "every one was asked for");
				assert.deepEqual(saidOf(k, s), { errors: activities - 1, failed: [k.step], note: notGiven(named) });
				assert.deepEqual(have(t), [605]);
			}
		});
	}
});

describe("how many files and details Garmin did not give", () => {
	it("counts what was answered without the thing, whatever the answer was; not what is stored, was never asked, met an outage, the file of a manual activity, or an activity marked as gone", async () => {
		const t = setup();
		// Eight activities, 701 the newest. What Garmin does with the file and the detail of each:
		// 701 gives both. 702 has neither (404). 703 sends a page that is no file, and another activity's detail.
		// 704 answers both with an empty body. 705 answers 500, 706 cannot be reached. 707 and 708 have neither, like 702.
		for (let i = 1; i <= 8; i++) t.fake.addActivity(700 + i, `${ago(i)} 10:00:00`);
		const file = KINDS[0]!;
		const detail = KINDS[1]!;
		for (const id of [702, 707, 708]) for (const k of KINDS) k.lose(t.fake, id);
		t.fake.files.set(703, new TextEncoder().encode("<html>Service unavailable</html>"));
		t.fake.details.set(703, { activityId: 799, summaryDTO: { distance: 1 } });
		t.fake.files.set(704, new Uint8Array());
		t.fake.override = (c) => (c.path === detail.path(704) ? { value: null } : undefined);
		t.fake.fail = (c) => {
			if (KINDS.some((k) => c.path === k.path(705))) return apiError(500, c.path);
			return KINDS.some((k) => c.path === k.path(706)) ? networkDown() : undefined;
		};
		assert.deepEqual(notGivenCounts(t.db), { files: 0, details: 0 }, "an empty archive");

		const only = ["activity_list", "activity_files", "activity_details"];
		await t.run({ only });
		const statuses = (k: Kind) => Object.fromEntries(t.rows(`SELECT activity_id id, ${k.status} status FROM activity ORDER BY activity_id`).map((r) => [r.id, r.status]));
		assert.deepEqual(statuses(file), { 701: 200, 702: 404, 703: 415, 704: 204, 705: 500, 706: 0, 707: 404, 708: 404 });
		assert.deepEqual(statuses(detail), { 701: 200, 702: 404, 703: 422, 704: 204, 705: 500, 706: 0, 707: 404, 708: 404 });
		assert.deepEqual(notGivenCounts(t.db), { files: 5, details: 5 }, "702, 703, 704, 707 and 708: not the stored one, not the two that met an outage");

		// 707 is deleted at Garmin. 708 turns out to be a manual entry, which has no file to give. 709 is new and not asked for yet.
		t.fake.activities = t.fake.activities.filter((a) => a.activityId !== 707);
		t.fake.activities.find((a) => a.activityId === 708)!.manualActivity = true;
		t.fake.addActivity(709, `${TODAY} 10:00:00`);
		t.clock.t += HOUR;
		await t.run({ only: ["activity_list"] });
		assert.deepEqual({ ...t.one("SELECT missing_since IS NOT NULL gone FROM activity WHERE activity_id = 707") }, { gone: 1 });
		assert.deepEqual({ ...t.one("SELECT file_status, detail_status FROM activity WHERE activity_id = 709") }, { file_status: null, detail_status: null });
		assert.deepEqual(notGivenCounts(t.db), { files: 3, details: 4 }, "files 702, 703, 704; details those and 708, whose detail is owed whether it is manual or not");

		// The day after, Garmin has the file of 702: one fewer.
		file.give(t.fake, 702);
		t.clock.t += DAY;
		await t.run({ only: ["activity_files"] });
		assert.equal(stateOf(file, t, 702).status, 200);
		assert.deepEqual(notGivenCounts(t.db), { files: 2, details: 4 });
	});
});

describe("freshness: which runs count as good", () => {
	/** The row a sync writes when it starts: a run with no end yet. */
	const startRun = (t: Bench) => t.db.prepare("INSERT INTO run (started_at) VALUES (?)").run(iso(t.clock.t));
	const fresh = (t: Bench, syncRunning = false) => freshness(t.db, new Date(t.clock.t), 36, syncRunning);
	/** The parts of the judgement the tests compare, present or not. */
	const seen = (f: Freshness) => ({ warning: f.warning, problem: f.lastRunProblem, lastGood: f.lastGoodRun });
	/** A run with a step that failed: sleep answers in a shape that is not its own. */
	async function badRun(t: Bench) {
		t.fake.override = (c) => (c.path.includes("dailySleepSummariesByDate") ? { value: { error: "maintenance" } } : undefined);
		const s = await t.run();
		t.fake.override = () => undefined;
		assert.deepEqual(s.failedSteps, ["sleep"]);
		return s;
	}

	it("a run Garmin throttled is not a good run, however many follow each other", async () => {
		const t = setup();
		smallAccount(t.fake);
		const good = await t.run();
		t.fake.fail = (c) => apiError(429, c.path);
		for (let day = 1; day <= 3; day++) {
			t.clock.t = Date.parse(good.finishedAt) + day * DAY;
			const s = await t.run();
			// It finished and no step failed: only the reason it stopped says the run did not do its job.
			assert.deepEqual([s.stoppedReason, s.failedSteps, s.requests], ["rate_limited", [], 2]);
		}
		const f = fresh(t);
		assert.equal(f.lastGoodRun, good.finishedAt, "the last good run is the one before the throttling began");
		assert.ok(f.hoursSinceGoodRun! >= 72, "and the hours are counted from it");
		assert.equal(f.lastRunProblem, "Garmin throttled the key (HTTP 429)");
		assert.match(f.warning ?? "", new RegExp(`last good sync ${good.finishedAt.slice(0, 10)} \\d\\d:\\d\\d UTC \\(3 days ago\\); the newest run: Garmin throttled the key`));
	});

	it("a run that ended on a spent budget is a good run, and ends a bad streak", async () => {
		const t = setup();
		smallAccount(t.fake);
		await badRun(t);
		assert.match(fresh(t).warning ?? "", /no good sync yet; the newest run: these steps failed: sleep/);

		t.clock.t += HOUR;
		const s = await t.run({ budget: 5 });
		assert.equal(s.stoppedReason, "budget");
		assert.ok(s.pending.sleep! > 0, "it stopped long before the end");
		assert.deepEqual(seen(fresh(t)), { warning: undefined, problem: undefined, lastGood: s.finishedAt });
	});

	it("after more than 50 failed runs in a row the warning still names the day of the last good one", async () => {
		const t = setup();
		smallAccount(t.fake);
		const good = await t.run();
		// The key expired while the owner was away: two months of daily runs, each refused at its first request.
		t.fake.fail = (c) => apiError(401, c.path);
		for (let day = 1; day <= 60; day++) {
			t.clock.t = Date.parse(good.finishedAt) + day * DAY;
			assert.equal((await t.run()).stoppedReason, "auth");
		}
		const f = fresh(t);
		assert.equal(f.lastGoodRun, good.finishedAt);
		assert.match(f.warning ?? "", new RegExp(`last good sync ${good.finishedAt.slice(0, 10)} \\d\\d:\\d\\d UTC \\(60 days ago\\); the newest run: Garmin refused the API key`));
	});

	it("an unfinished newest run is a sync that did not finish; while a sync is running it is left out and the runs before it decide", async () => {
		const t = setup();
		smallAccount(t.fake);
		const good = await t.run();
		t.clock.t += DAY;
		startRun(t);
		t.clock.t += 5 * 60_000;

		const died = fresh(t);
		assert.equal(died.lastRunProblem, "did not finish");
		assert.match(died.warning ?? "", /\(1 days ago\); the newest run: did not finish\.$/);
		assert.equal(died.lastGoodRun, good.finishedAt);

		// The same rows while a sync holds the lock: the run before it was good and is a day old.
		assert.deepEqual(seen(fresh(t, true)), { warning: undefined, problem: undefined, lastGood: good.finishedAt });

		// Only the running sync's row is left out, not the age of the data: three days on, the good run is too old.
		t.clock.t += 3 * DAY;
		const stale = fresh(t, true);
		assert.match(stale.warning ?? "", /last good sync .* \(4 days ago\)\.$/);
		assert.equal(stale.lastRunProblem, undefined);
	});

	it("while a sync is running, a failure of the run before it still shows", async () => {
		const t = setup();
		smallAccount(t.fake);
		await badRun(t);
		t.clock.t += DAY;
		startRun(t);
		const f = fresh(t, true);
		assert.equal(f.lastRunProblem, "these steps failed: sleep");
		assert.match(f.warning ?? "", /no good sync yet; the newest run: these steps failed: sleep\.$/);
	});

	it("while a sync is running, only its own row is left out: a finished newest run counts, and so does a dead run below the running one", async () => {
		const t = setup();
		smallAccount(t.fake);
		// The lock is taken before the run row is written: for a moment the newest row is the previous, finished run.
		await badRun(t);
		assert.equal(fresh(t, true).lastRunProblem, "these steps failed: sleep", "a finished run is never left out");

		// A run died yesterday and left its row; today's run is at work.
		t.clock.t += HOUR;
		const good = await t.run();
		t.clock.t += DAY;
		startRun(t);
		t.clock.t += DAY;
		startRun(t);
		const f = fresh(t, true);
		assert.equal(f.lastRunProblem, "did not finish", "the dead run is the newest that is not the running sync's");
		assert.equal(f.lastGoodRun, good.finishedAt);
	});

	it("the very first sync, still running, is not an archive that was never synced", async () => {
		const t = setup();
		assert.match(fresh(t).warning ?? "", /never been synced/);
		const nothingToSay = { warning: undefined, problem: undefined, lastGood: undefined };
		assert.deepEqual(seen(fresh(t, true)), nothingToSay, "the lock is held and the run row is not written yet");
		startRun(t);
		assert.deepEqual(seen(fresh(t, true)), nothingToSay);
		assert.match(fresh(t).warning ?? "", /no good sync yet; the newest run: did not finish/, "without a running sync the same row is a first run that died");
	});
});

describe("freshness: a run limited to some steps says nothing about the archive as a whole", () => {
	const fresh = (t: Bench) => freshness(t.db, new Date(t.clock.t));
	const seen = (f: Freshness) => ({ warning: f.warning, problem: f.lastRunProblem, lastGood: f.lastGoodRun });
	const summaryOf = (t: Bench, runId: number) => JSON.parse(t.one("SELECT summary_json FROM run WHERE id = ?", runId).summary_json) as Record<string, unknown>;
	/** The sleep step fails for as long as this is in force: its answer is not the endpoint's own. */
	const breakSleep = (t: Bench) => {
		t.fake.override = (c) => (c.path.includes("dailySleepSummariesByDate") ? { value: { error: "maintenance" } } : undefined);
	};
	const mend = (t: Bench) => {
		t.fake.override = () => undefined;
	};
	const noCompleteSync = "WARNING: the archive has had no complete sync yet, only runs limited with --only.";

	it("the run row says which steps a limited run was limited to, and that a complete run was not limited", async () => {
		const t = setup();
		smallAccount(t.fake);
		const limited = await t.run({ only: ["activity_list", "sleep"] });
		const complete = await t.run();
		assert.deepEqual(summaryOf(t, limited.runId).only, ["activity_list", "sleep"]);
		assert.equal(summaryOf(t, complete.runId).only, null);
	});

	it("a limited run that went well is not the good sync the warning waits for: the complete run that failed before it still shows", async () => {
		const t = setup();
		smallAccount(t.fake);
		breakSleep(t);
		assert.deepEqual((await t.run()).failedSteps, ["sleep"]);
		const warned = { warning: "WARNING: the archive may be out of date: no good sync yet; the newest run: these steps failed: sleep.", problem: "these steps failed: sleep", lastGood: undefined };
		assert.deepEqual(seen(fresh(t)), warned);

		mend(t);
		t.clock.t += HOUR;
		const limited = await t.run({ only: ["activity_list", "sleep"] });
		assert.deepEqual([limited.failedSteps, limited.stoppedReason, limited.steps.sleep!.written > 0], [[], undefined, true], "the limited run itself was a good one, the sleep step included");
		assert.deepEqual(seen(fresh(t)), { ...warned, warning: warned.warning.replace("the newest run", "the last run before those limited with --only (a complete sync clears this)") }, "the same problem, and the warning says it is no longer the newest run's");

		// A complete run that goes well is what clears it.
		t.clock.t += HOUR;
		const complete = await t.run();
		assert.deepEqual(seen(fresh(t)), { warning: undefined, problem: undefined, lastGood: complete.finishedAt });
	});

	it("a limited run that went well is not the last good sync either: the age that counts is that of the complete run before it", async () => {
		const t = setup();
		smallAccount(t.fake);
		const good = await t.run();
		t.clock.t += HOUR;
		await t.run({ only: ["activity_list"] });
		assert.deepEqual(seen(fresh(t)), { warning: undefined, problem: undefined, lastGood: good.finishedAt }, "an hour later: the last good sync is the complete one");

		// Three days of limited runs and no complete one: the archive is three days old.
		for (let day = 1; day <= 3; day++) {
			t.clock.t = Date.parse(good.finishedAt) + day * DAY;
			assert.deepEqual((await t.run({ only: ["snapshots", "activity_list", "daily_summary"] })).failedSteps, []);
		}
		const f = fresh(t);
		assert.equal(f.lastGoodRun, good.finishedAt);
		assert.ok(f.hoursSinceGoodRun! >= 72, "the hours are counted from the complete run");
		assert.equal(f.warning, `WARNING: the archive may be out of date: last good sync ${good.finishedAt.slice(0, 16).replace("T", " ")} UTC (3 days ago).`);
		assert.equal(f.lastRunProblem, undefined, "and the limited runs are no problem to report");
	});

	it("a limited run that failed shows its problem until the good runs after it have, between them, run every step it was limited to", async () => {
		const t = setup();
		smallAccount(t.fake);
		const good = await t.run();
		breakSleep(t);
		t.clock.t += HOUR;
		assert.deepEqual((await t.run({ only: ["sleep", "activity_list"] })).failedSteps, ["sleep"]);
		const warned = {
			warning: `WARNING: the archive may be out of date: last good sync ${good.finishedAt.slice(0, 16).replace("T", " ")} UTC (0 days ago); the newest run: these steps failed: sleep.`,
			problem: "these steps failed: sleep",
			lastGood: good.finishedAt,
		};
		assert.deepEqual(seen(fresh(t)), warned);

		mend(t);
		t.clock.t += HOUR;
		assert.deepEqual((await t.run({ only: ["sleep"] })).failedSteps, []);
		assert.deepEqual(seen(fresh(t)), { ...warned, warning: warned.warning.replace("the newest run", "the last run before those limited with --only (a complete sync clears this)") }, "one of its two steps run again is not enough: the failed one still counts");

		// The other step, in a run of its own: between them the two have run both, and its trouble is over.
		t.clock.t += HOUR;
		const last = await t.run({ only: ["activity_list"] });
		assert.deepEqual(seen(fresh(t)), { warning: undefined, problem: undefined, lastGood: good.finishedAt }, "the last good complete sync is still the one that counts for the age");
		assert.equal(fresh(t).lastFineRun, last.finishedAt, "the last good run of any kind is the limited one");
	});

	it("a limited run that failed is mended at once by a complete run that goes well; a complete run that failed is not mended by limited ones", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		breakSleep(t);
		t.clock.t += HOUR;
		assert.deepEqual((await t.run({ only: ["sleep"] })).failedSteps, ["sleep"]);
		mend(t);
		t.clock.t += HOUR;
		const complete = await t.run();
		assert.deepEqual(seen(fresh(t)), { warning: undefined, problem: undefined, lastGood: complete.finishedAt });
		assert.equal(fresh(t).lastFineRun, complete.finishedAt);

		breakSleep(t);
		t.clock.t += HOUR;
		assert.deepEqual((await t.run()).failedSteps, ["sleep"]);
		mend(t);
		t.clock.t += HOUR;
		await t.run({ only: ["sleep"] });
		assert.equal(fresh(t).lastRunProblem, "these steps failed: sleep", "the complete run's other steps were never run again");
	});

	it("a limited run Garmin refused the key for shows like any other run that was refused", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = (c) => apiError(401, c.path);
		assert.equal((await t.run({ only: ["activity_list"] })).stoppedReason, "auth");
		assert.deepEqual(seen(fresh(t)), { warning: "WARNING: the archive may be out of date: no good sync yet; the newest run: Garmin refused the API key.", problem: "Garmin refused the API key", lastGood: undefined });
	});

	it("an archive that has had only limited runs, all of them good, says it has had no complete sync yet", async () => {
		const t = setup();
		smallAccount(t.fake);
		assert.match(fresh(t).warning ?? "", /never been synced/);
		await t.run({ only: ["snapshots", "activity_list"] });
		assert.deepEqual(seen(fresh(t)), { warning: noCompleteSync, problem: undefined, lastGood: undefined });
		t.clock.t += DAY;
		// Every step, but named one by one: still a run that was limited.
		assert.deepEqual((await t.run({ only: [...ALL_STEPS] })).failedSteps, []);
		assert.deepEqual(seen(fresh(t)), { warning: noCompleteSync, problem: undefined, lastGood: undefined });

		t.clock.t += HOUR;
		const complete = await t.run();
		assert.deepEqual(seen(fresh(t)), { warning: undefined, problem: undefined, lastGood: complete.finishedAt });
	});

	it("a run row written before runs said whether they were limited counts as a complete run", async () => {
		const t = setup();
		smallAccount(t.fake);
		const good = await t.run();
		// The row as an older version of the program wrote it: the same summary without the field.
		t.db.prepare("UPDATE run SET summary_json = json_remove(summary_json, '$.only') WHERE id = ?").run(good.runId);
		assert.ok(!("only" in summaryOf(t, good.runId)), "the field is gone from the row");
		assert.deepEqual(seen(fresh(t)), { warning: undefined, problem: undefined, lastGood: good.finishedAt });

		// And it stays the last good sync when limited runs follow.
		t.clock.t += HOUR;
		await t.run({ only: ["activity_list"] });
		assert.deepEqual(seen(fresh(t)), { warning: undefined, problem: undefined, lastGood: good.finishedAt });
	});
});

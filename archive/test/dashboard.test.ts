// The dashboard (src/dashboard.ts and `bin/archive dashboard`): the numbers it reads from the archive,
// the planned workouts it asks intervals.icu for, the Muse recordings it reads from REMind's data
// folder, the exclusion list, the page it writes, and the command around them.
// Archives here are filled by hand with answers shaped like Garmin's and Strava's, on a fixed clock,
// and every number below was worked out by hand. intervals.icu is a fetch that answers in memory;
// the processes started here have their fetch replaced (test/no-network.mjs), so nothing here
// talks to the network. All data is invented.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it, mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectDashboard, type DashboardData, type Eeg, fetchPlans, normalBand, onDays, type Plans, readEeg, readExclusions, renderDashboard, rollingMean, SPORTS } from "../src/dashboard.ts";
import { clockText, collectSleepRegime, goalMinutes, readWakeGoals, type SleepRegime, type WakeGoal } from "../src/sleep-regime.ts";
import { openArchive, setMeta } from "../src/db.ts";
import { IMPORT_VIEWS } from "../src/imports-schema.ts";
import { addDays, todayIn } from "../src/util.ts";
import { FakeGarmin } from "./fake-garmin.ts";

// Every archive this file opens itself lies in the temp folder; one anywhere else is refused.
process.env.GARMIN_ARCHIVE_ONLY_UNDER = tmpdir();

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/", import.meta.url));
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NO_NETWORK = fileURLToPath(new URL("./no-network.mjs", import.meta.url));
const PAGE_SCRIPT = readFileSync(new URL("../src/dashboard-page.js", import.meta.url), "utf8");

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(prefix = "garmin-archive-dashboard-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * Preloaded after test/no-network.mjs into the processes started here: it writes every request to
 * DASHBOARD_FETCH_LOG (one JSON line each) and answers with DASHBOARD_EVENTS when that is set.
 * Without it the request goes on to no-network.mjs, which refuses it.
 */
const SHARED = mkdtempSync(join(tmpdir(), "garmin-archive-dashboard-shared-"));
after(() => rmSync(SHARED, { recursive: true, force: true }));
const RECORDER = join(SHARED, "record-fetch.mjs");
writeFileSync(
	RECORDER,
	`import { appendFileSync } from "node:fs";
const blocked = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
	const headers = new Headers(init.headers);
	appendFileSync(process.env.DASHBOARD_FETCH_LOG, JSON.stringify({ url: String(input), method: init.method ?? "GET", authorization: headers.get("authorization"), timeout: init.signal instanceof AbortSignal }) + "\\n");
	if (process.env.DASHBOARD_EVENTS === undefined) return blocked(input, init);
	return new Response(process.env.DASHBOARD_EVENTS, { status: 200, headers: { "Content-Type": "application/json" } });
};
`,
);

// ---- an archive filled by hand ---------------------------------------------------------------

const AT = "2026-11-29T00:00:00.000Z";
/** Garmin's "local" timestamps: the wall-clock time in milliseconds, read as if it were UTC. */
const localMs = (wall: string) => Date.parse(`${wall}Z`);

/** A daytime nap on the wall clock, "YYYY-MM-DDTHH:MM:SS"; offset: minutes ahead of GMT (Tashkent's 300 unless told), null for none. */
type Nap = { start: string; end: string; offset?: number | null };
const gmtText = (wall: string, offset: number) => new Date(localMs(wall) - offset * 60000).toISOString().slice(0, 19);
const napDto = (n: Nap) => {
	const offset = n.offset === undefined ? 300 : n.offset;
	return {
		calendarDate: n.start.slice(0, 10),
		napTimeSec: (localMs(n.end) - localMs(n.start)) / 1000,
		napStartTimestampGMT: gmtText(n.start, offset ?? 300),
		napEndTimestampGMT: gmtText(n.end, offset ?? 300),
		napFeedback: null,
		...(offset === null ? {} : { napStartTimeOffset: offset, napEndTimeOffset: offset }),
	};
};

/**
 * An archive in a temp folder (or in `dir`), with the profile's zone, and ways to put into it what
 * the sync and the imports would: day answers, activities, Strava rows, export records, runs.
 * `collect` reads it the way the command does, through a read-only connection of its own.
 */
function bench(zone: string | null = "Asia/Tashkent", dir = tempDir()) {
	const db = openArchive(dir);
	cleanups.push(() => {
		if (db.isOpen) db.close();
	});
	if (zone) setMeta(db, "time_zone", zone);
	let n = 0;
	const sha = () => `sha-${++n}`;
	const dayData = (dataset: string, day: string, payload: object) =>
		db.prepare("INSERT INTO day_data (dataset, day, payload, sha256, first_fetched_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?)").run(dataset, day, JSON.stringify(payload), sha(), AT, AT);
	return {
		dir,
		db,
		/** A day of the daily summary; null is a day without a resting heart rate. */
		daily: (day: string, restingHr: number | null) => dayData("daily_summary", day, { calendarDate: day, heartRate: restingHr === null ? { minValue: 41 } : { restingValue: restingHr, minValue: 41 } }),
		/** A night of `hours`, filed under the day of waking up. Clock times are "YYYY-MM-DDTHH:MM:SS" on the wall. */
		night: (day: string, hours: number, o: { start?: string; end?: string; deep?: number; rem?: number; light?: number; awake?: number; score?: number; naps?: Nap[] } = {}) =>
			dayData("sleep", day, {
				calendarDate: day,
				sleepTimeSeconds: Math.round(hours * 3600),
				...(o.naps ? { dailyNapDTOS: o.naps.map(napDto) } : {}),
				...(o.start ? { sleepStartTimestampLocal: localMs(o.start), sleepStartTimestampGMT: localMs(o.start) - 5 * 3600_000 } : {}),
				...(o.end ? { sleepEndTimestampLocal: localMs(o.end), sleepEndTimestampGMT: localMs(o.end) - 5 * 3600_000 } : {}),
				...(o.deep !== undefined ? { deepSleepSeconds: Math.round(o.deep * 3600) } : {}),
				...(o.rem !== undefined ? { remSleepSeconds: Math.round(o.rem * 3600) } : {}),
				...(o.light !== undefined ? { lightSleepSeconds: Math.round(o.light * 3600) } : {}),
				...(o.awake !== undefined ? { awakeSleepSeconds: Math.round(o.awake * 3600) } : {}),
				...(o.score !== undefined ? { sleepScores: { overall: { value: o.score, qualifierKey: "GOOD" } } } : {}),
			}),
		/** A day with daytime naps and no night, as Garmin answers it. */
		naps: (day: string, naps: Nap[]) => dayData("sleep", day, { calendarDate: null, sleepTimeSeconds: null, napTimeSeconds: 1, sleepStartTimestampLocal: null, dailyNapDTOS: naps.map(napDto) }),
		hrv: (day: string, o: { night: number; weekly: number; status: string; low: number; high: number }) =>
			dayData("hrv_summary", day, { calendarDate: day, lastNightAvg: o.night, lastNight5MinHigh: o.night + 20, weeklyAvg: o.weekly, status: o.status, baseline: { lowUpper: o.low - 4, balancedLow: o.low, balancedUpper: o.high } }),
		wake: (day: string, bodyBattery: number) => dayData("daily_extra", day, { calendarDate: day, bodyBatteryAtWakeTime: bodyBattery, bodyBatteryDuringSleep: 50 }),
		vo2: (day: string, value: number | null) => dayData("vo2max", day, { generic: { calendarDate: day, vo2MaxPreciseValue: value, vo2MaxValue: value === null ? null : Math.round(value) }, cycling: null }),
		/** Garmin's list of activity types, which tells a road ride is cycling. */
		types: () => db.prepare("INSERT INTO snapshot (dataset, fetched_at, sha256, payload) VALUES ('activity_types', ?, ?, ?)").run(AT, sha(), JSON.stringify(new FakeGarmin().activityTypes)),
		/** A Garmin activity; `start` is its local start, "YYYY-MM-DD HH:MM:SS". */
		activity: (id: number, start: string, o: { type: string; minutes: number; km?: number; isParent?: boolean; parentId?: number }) => {
			const list = {
				activityId: id,
				activityName: "Тренировка",
				startTimeLocal: start,
				startTimeGMT: start,
				activityType: { typeKey: o.type },
				duration: o.minutes * 60,
				...(o.km !== undefined ? { distance: Math.round(o.km * 1000) } : {}),
				...(o.isParent ? { isParent: true } : {}),
				...(o.parentId ? { parentId: o.parentId } : {}),
			};
			db.prepare("INSERT INTO activity (activity_id, start_local, start_gmt, type_key, name, list_json, list_sha256, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
				id,
				start,
				start,
				o.type,
				"Тренировка",
				JSON.stringify(list),
				sha(),
				AT,
				AT,
			);
		},
		/** A row of Strava's activities.csv as the import keeps it: cells as text, by position. `garminId`: the same workout is Garmin's. */
		strava: (id: number, start: string, o: { type: string; sport: string; movingS: number; elapsedS: number; km: number; garminId?: number }) => {
			const row = Array.from({ length: 35 }, () => "");
			row[0] = String(id);
			row[15] = String(o.elapsedS);
			row[16] = String(o.movingS);
			row[17] = String(Math.round(o.km * 1000));
			db.prepare(
				"INSERT INTO strava_activity (strava_id, start_gmt, start_local, type, sport, name, row_json, row_sha256, garmin_activity_id, garmin_match, first_run, last_run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)",
			).run(id, start, start, o.type, o.sport, "Тренировка", JSON.stringify(row), sha(), o.garminId ?? null, o.garminId ? "start" : null);
		},
		/** One record of Garmin's account export. */
		record: (kind: string, day: string, payload: object) =>
			db.prepare("INSERT INTO export_record (source, kind, sha256, day, payload, first_run, last_run) VALUES ('garmin_export', ?, ?, ?, ?, 1, 1)").run(kind, sha(), day, JSON.stringify(payload)),
		/** A sync run; finished null is one that has not finished. */
		run: (startedAt: string, finishedAt: string | null) =>
			db.prepare("INSERT INTO run (started_at, finished_at, requests, errors, summary_json) VALUES (?, ?, 10, 0, '{}')").run(startedAt, finishedAt),
		/** The archive as a program from before the imports left it: none of their tables, none of their views. */
		dropImports: () => {
			for (const view of Object.keys(IMPORT_VIEWS)) db.exec(`DROP VIEW IF EXISTS ${view}`);
			db.exec("DROP TABLE import_run; DROP TABLE export_record; DROP TABLE export_file; DROP TABLE strava_activity;");
		},
		collect: (now: string, o: { syncRunning?: boolean; exclude?: Set<string>; wakeGoals?: { goals: WakeGoal[]; bad: number } } = {}) => {
			const ro = openArchive(dir, { readOnly: true });
			try {
				return collectDashboard(ro, { now: new Date(now), ...o });
			} finally {
				ro.close();
			}
		},
	};
}
type Bench = ReturnType<typeof bench>;

/** The numbers inside a page, as the page's script reads them. */
function pageData(html: string): DashboardData {
	const m = /<script type="application\/json" id="dashboard-data">([\s\S]*?)<\/script>/.exec(html);
	assert.ok(m, "the page has its data element");
	return JSON.parse(m[1]!) as DashboardData;
}

/** Tashkent is five hours ahead of UTC: 09:00 there on 29 November. */
const NOW = "2026-11-29T04:00:00Z";

// ---- the series helpers -------------------------------------------------------------------------

describe("rollingMean, normalBand and onDays", () => {
	it("rollingMean averages the window that ends on the day, over the days that have a value, and is null below the minimum count", () => {
		const values = [10, 11, null, 13, 14, null, null, 17, 18, 19];
		// Index 3 has three values of the four it needs. Index 7 no longer reaches index 0 (11+13+14+17)/4 = 13.75,
		// index 9 reaches back to index 3: (13+14+17+18+19)/5 = 16.2.
		assert.deepEqual(rollingMean(values, 7, 4), [null, null, null, null, 12, 12, 12, 13.8, 15.5, 16.2]);
		// The window at the start is what there is of it.
		assert.deepEqual(rollingMean([1, 2, 3, 4], 3, 3), [null, null, 2, 3]);
		// One decimal: 5/3 is 1.7.
		assert.deepEqual(rollingMean([1, 2, 2], 3, 1), [1, 1.5, 1.7]);
		// Zero is a value like any other.
		assert.deepEqual(rollingMean([0, 0, 0, 0], 7, 4), [null, null, null, 0]);
		assert.deepEqual(rollingMean([], 7, 4), []);
	});

	it("normalBand is the mean plus and minus the population standard deviation, from 30 values of the last 60 days", () => {
		// 30 values, 40 and 60 by turns: mean 50, population SD 10 (the sample SD would be 10.17: 39.8 .. 60.2).
		const values = [...Array.from({ length: 30 }, (_, i) => (i % 2 ? 60 : 40)), ...Array.from({ length: 31 }, () => null)];
		const band = normalBand(values, 60, 30);
		const nulls = (k: number) => Array.from({ length: k }, () => null);
		// Index 28 has 29 values, index 29 the 30th; index 60 is 60 days after index 0 and has lost it: 29 again.
		assert.deepEqual(band.low, [...nulls(29), ...Array.from({ length: 31 }, () => 40), null]);
		assert.deepEqual(band.high, [...nulls(29), ...Array.from({ length: 31 }, () => 60), null]);
	});

	it("normalBand skips the gaps, rounds to one decimal and lets go of the day that leaves the window", () => {
		// 2, 4, 4, 4, 5, 5, 7, 9: mean 5, population SD 2. The last day brings a 2 as the first one leaves: the same eight.
		const band = normalBand([2, null, 4, 4, 4, null, 5, 5, 7, 9, 2], 10, 8);
		assert.deepEqual(band.low, [null, null, null, null, null, null, null, null, null, 3, 3]);
		assert.deepEqual(band.high, [null, null, null, null, null, null, null, null, null, 7, 7]);
		// 1, 2, 4: mean 2.333, population SD 1.247 (the sample SD, 1.528, would give 0.8 .. 3.9).
		assert.deepEqual(normalBand([1, 2, 4], 3, 3), { low: [null, null, 1.1], high: [null, null, 3.6] });
	});

	it("rollingMean and normalBand keep one decimal unless told how many digits to keep", () => {
		// 5/3 = 1.6667. 1, 2, 4: mean 2.3333, population SD 1.2472.
		assert.deepEqual(rollingMean([1, 2, 2], 3, 1, 3), [1, 1.5, 1.667]);
		assert.deepEqual(rollingMean([1, 2, 2], 3, 1, 0), [1, 2, 2]);
		assert.deepEqual(normalBand([1, 2, 4], 3, 3, 3), { low: [null, null, 1.086], high: [null, null, 3.581] });
		assert.deepEqual(normalBand([1, 2, 4], 3, 3, 0), { low: [null, null, 1], high: [null, null, 4] });
	});

	it("onDays puts each row on its day from `from` to `to`; a day without a row, or with no number, is null", () => {
		const rows = [
			{ day: "2026-02-26", value: 1 },
			{ day: "2026-02-27", value: 5 },
			{ day: "2026-03-01", value: 0 },
			{ day: "2026-03-02", value: "61" },
			{ day: "2026-03-03", value: Number.POSITIVE_INFINITY },
			{ day: "2026-03-04", value: null },
			{ day: "2026-03-05", value: 9 },
		];
		// 2026 has no 29 February: six days.
		assert.deepEqual(onDays(rows, "2026-02-27", "2026-03-04"), [5, null, 0, null, null, null]);
		assert.deepEqual(onDays([{ day: "2028-02-29", value: 7 }], "2028-02-28", "2028-03-01"), [null, 7, null]);
		assert.deepEqual(onDays([], "2026-11-29", "2026-11-29"), [null]);
	});
});

// ---- what collectDashboard reads ----------------------------------------------------------------

/**
 * Thirty days of resting heart rate (29 of 50, then 62 on the 28th, none on the 29th), seven nights
 * with one missing, two days of HRV and of Body Battery at waking, and one good sync.
 */
function cardsArchive(): Bench {
	const b = bench();
	for (let d = "2026-10-30"; d <= "2026-11-27"; d = addDays(d, 1)) b.daily(d, 50);
	b.daily("2026-11-28", 62);
	b.daily("2026-11-29", null);
	const nights: [string, number][] = [
		["2026-11-22", 9],
		["2026-11-23", 6.3],
		["2026-11-24", 7],
		["2026-11-25", 8],
		["2026-11-27", 6.5],
		["2026-11-28", 7.5],
	];
	for (const [day, hours] of nights) b.night(day, hours);
	b.night("2026-11-29", 7.25, { start: "2026-11-28T23:40:00", end: "2026-11-29T07:10:00", deep: 1.5, rem: 1.75, light: 4, awake: 0.25, score: 83 });
	b.hrv("2026-11-28", { night: 41, weekly: 43, status: "BALANCED", low: 37, high: 51 });
	b.hrv("2026-11-29", { night: 47, weekly: 44, status: "UNBALANCED", low: 38, high: 52 });
	b.wake("2026-11-28", 33);
	b.wake("2026-11-29", 71);
	b.run("2026-11-29T00:50:00.000Z", "2026-11-29T01:00:00.000Z");
	return b;
}

describe("collectDashboard: today and last night", () => {
	for (const [zone, before, afterMidnight] of [
		["Pacific/Kiritimati", "2026-11-28T09:59:59Z", "2026-11-28T10:00:00Z"],
		["Pacific/Pago_Pago", "2026-11-29T10:59:59Z", "2026-11-29T11:00:00Z"],
	] as const) {
		it(`today is the calendar day in the profile's zone, ${zone}: the second before local midnight is still the 28th, the one after is the 29th`, () => {
			const b = bench(zone);
			b.night("2026-11-28", 7);
			b.night("2026-11-29", 8);
			b.activity(301, "2026-11-22 10:00:00", { type: "running", minutes: 30, km: 5 });
			b.activity(302, "2026-11-29 00:30:00", { type: "running", minutes: 20, km: 3 });
			const late = b.collect(before);
			assert.equal(late.today, "2026-11-28");
			assert.equal(late.timeZone, zone);
			assert.equal(late.night?.day, "2026-11-28", "the night filed under the 29th has not happened yet");
			assert.deepEqual(late.week, { workouts: 1, minutes: 30, breathing: 0 }, "the 22nd is in the week, the run after midnight is not yet");
			assert.match(renderDashboard(late), /Собрано 28 ноября в 23:59/);

			const early = b.collect(afterMidnight);
			assert.equal(early.today, "2026-11-29");
			assert.equal(early.night?.day, "2026-11-29");
			assert.deepEqual(early.week, { workouts: 1, minutes: 20, breathing: 0 }, "the 22nd has left the week, the run after midnight is in it");
			assert.match(renderDashboard(early), /Собрано 29 ноября в 00:00/, "the page tells the time in the profile's zone");
		});
	}

	it("last night is the newest night up to today: today's without a note, else yesterday's with its day named, else an older one with the other note", () => {
		const b = bench();
		b.night("2026-11-20", 6);
		b.night("2026-11-25", 7);
		b.night("2026-11-26", 8);
		const late = /последняя ночь в архиве/;
		const notYet = /сегодняшней в архиве ещё нет/;
		const on = (now: string) => {
			const d = b.collect(now);
			return { night: d.night?.day, page: renderDashboard(d) };
		};
		const today = on("2026-11-26T04:00:00Z");
		assert.equal(today.night, "2026-11-26");
		assert.doesNotMatch(today.page, late);
		assert.doesNotMatch(today.page, notYet);
		const yesterday = on("2026-11-27T04:00:00Z");
		assert.equal(yesterday.night, "2026-11-26");
		assert.doesNotMatch(yesterday.page, late);
		assert.ok(yesterday.page.includes('<div class="card-line">ночь на 26 ноября, сегодняшней в архиве ещё нет</div></div>'), "yesterday's night is named, with no alarm");
		const old = on("2026-11-28T04:00:00Z");
		assert.equal(old.night, "2026-11-26");
		assert.ok(old.page.includes('<div class="card-line">последняя ночь в архиве: 26 ноября</div></div>'), "two days back is older than yesterday");
		assert.doesNotMatch(old.page, notYet);
		// A night filed under a day after today is not last night.
		assert.equal(on("2026-11-25T04:00:00Z").night, "2026-11-25");

		const empty = bench().collect(NOW);
		assert.equal(empty.night, null);
		assert.ok(renderDashboard(empty).includes('<p class="empty">В архиве ещё нет ни одной ночи.</p>'));
	});

	it("every value of last night: how long and when it slept (no score, no stages), HRV with Garmin's band, Body Battery of that day, resting heart rate of the newest day that has one, with that day's band", () => {
		const d = cardsArchive().collect(NOW);
		assert.equal(d.today, "2026-11-29");
		assert.equal(d.timeZone, "Asia/Tashkent");
		assert.equal(d.generatedAt, "2026-11-29T04:00:00.000Z");
		assert.equal(d.lastGoodSync, "2026-11-29T01:00:00.000Z");
		assert.equal(d.lastFineSync, "2026-11-29T01:00:00.000Z", "the same run: the header names it once");
		assert.equal(d.warning, null);
		assert.deepEqual(d.plans, { state: "off", note: "не запрашивались", items: [] }, "the plans are filled in later");
		assert.deepEqual(d.night, {
			day: "2026-11-29",
			start: "2026-11-28 23:40:00",
			end: "2026-11-29 07:10:00",
			sleepH: 7.25,
			hrv: 47,
			hrvWeekly: 44,
			hrvStatus: "UNBALANCED",
			hrvLow: 38,
			hrvHigh: 52,
			// The 29th has no resting heart rate: the 28th's, against the 30 values up to it,
			// mean 50.4 and SD 2.154 (29 times 50 and one 62).
			restingHr: 62,
			restingHrDay: "2026-11-28",
			restingLow: 48.2,
			restingHigh: 52.6,
			bbWake: 71,
		});
		// The archive has the night's score and stages; neither reaches the card nor the page's data.
		const page = renderDashboard(d);
		assert.ok(page.includes('<div class="card"><div class="card-title">Сон</div><div class="card-value">7 ч 15 мин</div><div class="card-line">23:40 – 07:10</div></div>'));
		for (const word of ["оценка", "глубокий", "лёгкий", "в среднем за 7 дней", "score", "deepH", "remH"]) assert.ok(!page.includes(word), word);
	});

	it("the series for the charts run from their first value to today: 7-day averages from the fourth value, normal ranges from the thirtieth", () => {
		const r = cardsArchive().collect(NOW).recovery;
		const times = (k: number, v: number) => Array.from({ length: k }, () => v);
		assert.deepEqual(r.restingHr, { from: "2026-10-30", values: [...times(29, 50), 62, null] });
		// The 28th: (6 x 50 + 62) / 7; the 29th: (5 x 50 + 62) / 6, its own day has no value.
		assert.deepEqual(r.restingAvg7, { from: "2026-11-02", values: [...times(26, 50), 51.7, 52] });
		assert.deepEqual(r.restingLow, { from: "2026-11-28", values: [48.2, 48.2] });
		assert.deepEqual(r.restingHigh, { from: "2026-11-28", values: [52.6, 52.6] });
		assert.deepEqual(r.sleep, { from: "2026-11-22", values: [9, 6.3, 7, 8, null, 6.5, 7.5, 7.25] });
		// 25th: (9 + 6.3 + 7 + 8) / 4; 26th: the same four; 27th: five nights, 36.8 / 5; 28th: six, 44.3 / 6;
		// 29th: the 22nd has left the window, 42.55 / 6. Three decimals of an hour.
		assert.deepEqual(r.sleepAvg7, { from: "2026-11-25", values: [7.575, 7.575, 7.36, 7.383, 7.092] });
		assert.deepEqual(r.sleepLow, { from: "2026-10-30", values: [] }, "seven nights are no normal range");
		assert.deepEqual(r.sleepHigh, { from: "2026-10-30", values: [] });
		assert.deepEqual(r.hrvNightly, { from: "2026-11-28", values: [41, 47] });
		assert.deepEqual(r.hrvWeekly, { from: "2026-11-28", values: [43, 44] });
		assert.deepEqual(r.hrvLow, { from: "2026-11-28", values: [37, 38] }, "HRV's band is Garmin's balanced baseline");
		assert.deepEqual(r.hrvHigh, { from: "2026-11-28", values: [51, 52] });
	});

	it("sleep's 7-day average and normal range keep three decimals of an hour, resting heart rate's one decimal", () => {
		const b = bench();
		// Thirty days, 31 October to today: nights of 7, 8 and 6 hours by turns, resting heart rate 50, 52 and 48.
		for (let i = 0; i < 30; i++) {
			const day = addDays("2026-10-31", i);
			b.night(day, [7, 8, 6][i % 3]!);
			b.daily(day, [50, 52, 48][i % 3]!);
		}
		const d = b.collect(NOW);
		// Sleep: mean 7, population SD 0.8165: 6.1835 .. 7.8165. Resting: mean 50, SD 1.633: 48.367 .. 51.633.
		assert.deepEqual(d.recovery.sleepLow, { from: "2026-11-29", values: [6.184] });
		assert.deepEqual(d.recovery.sleepHigh, { from: "2026-11-29", values: [7.816] });
		assert.deepEqual(d.recovery.restingLow, { from: "2026-11-29", values: [48.4] });
		assert.deepEqual(d.recovery.restingHigh, { from: "2026-11-29", values: [51.6] });
		// The last seven days, 23rd to 29th: 6, 7, 8, 6, 7, 8, 6 hours = 48 / 7; 348 / 7 beats.
		assert.equal(d.recovery.sleepAvg7.values.at(-1), 6.857);
		assert.equal(d.recovery.restingAvg7.values.at(-1), 49.7);
		const page = renderDashboard(d);
		assert.ok(!page.includes("в среднем за 7 дней"), "the night card has its length and times only; the average is the recovery chart's");
		assert.ok(page.includes('<div class="card"><div class="card-title">Пульс покоя</div><div class="card-value">48 уд/мин</div><div class="card-line">обычно 48,4–51,6, сейчас ниже полосы</div></div>'));
	});

	it("last night's sleep, HRV and Body Battery are of the night's own day; resting heart rate and its band are today's when today has one", () => {
		const b = bench();
		// Yesterday's night is last night.
		for (const [day, hours] of [["2026-11-22", 9], ["2026-11-25", 6], ["2026-11-26", 7], ["2026-11-27", 8], ["2026-11-28", 7]] as const) b.night(day, hours);
		b.hrv("2026-11-28", { night: 41, weekly: 43, status: "BALANCED", low: 37, high: 51 });
		b.hrv("2026-11-29", { night: 47, weekly: 44, status: "LOW", low: 38, high: 52 });
		b.wake("2026-11-28", 33);
		b.wake("2026-11-29", 71);
		// The band of the 28th is 48.2 .. 52.6 as in cardsArchive; today's 55 moves it to 48.3 .. 52.8 (31 values, mean 50.548, SD 2.270).
		for (let d = "2026-10-30"; d <= "2026-11-27"; d = addDays(d, 1)) b.daily(d, 50);
		b.daily("2026-11-28", 62);
		b.daily("2026-11-29", 55);
		const d = b.collect(NOW);
		assert.equal(d.night?.day, "2026-11-28");
		assert.deepEqual(
			{ sleep: d.night?.sleepH, hrv: d.night?.hrv, weekly: d.night?.hrvWeekly, status: d.night?.hrvStatus, low: d.night?.hrvLow, high: d.night?.hrvHigh, bb: d.night?.bbWake },
			{ sleep: 7, hrv: 41, weekly: 43, status: "BALANCED", low: 37, high: 51, bb: 33 },
		);
		assert.deepEqual({ hr: d.night?.restingHr, day: d.night?.restingHrDay, low: d.night?.restingLow, high: d.night?.restingHigh }, { hr: 55, day: "2026-11-29", low: 48.3, high: 52.8 });
		const page = renderDashboard(d);
		assert.ok(
			page.includes('<div class="card warn"><div class="card-title">Пульс покоя</div><div class="card-value">55 уд/мин</div><div class="card-line">обычно 48,3–52,8, сейчас выше полосы</div></div>'),
			"today's value needs no day; the band with one decimal",
		);
	});

	it("a sync that holds the lock right now: its unfinished run is not reported as one that did not finish", () => {
		const b = bench();
		b.run("2026-11-29T00:50:00.000Z", "2026-11-29T01:00:00.000Z");
		b.run("2026-11-29T03:30:00.000Z", null);
		const idle = b.collect(NOW);
		assert.match(idle.warning ?? "", /the newest run: did not finish/);
		const busy = b.collect(NOW, { syncRunning: true });
		assert.equal(busy.warning, null);
		assert.equal(busy.lastGoodSync, "2026-11-29T01:00:00.000Z");
	});
});

/**
 * Garmin's activities from New Year's Eve 2025 to today, among them a multisport parent with two
 * legs, breathing and meditation, yoga, one after today; and four workouts only Strava has, from
 * June 2025, one of them of a group the page does not know, plus one Strava has from Garmin.
 */
function fillVolume(b: Bench) {
	b.types();
	b.activity(201, "2025-12-31 23:30:00", { type: "running", minutes: 30, km: 5 });
	b.activity(202, "2026-01-01 07:00:00", { type: "road_biking", minutes: 90, km: 40.4 });
	b.activity(203, "2026-01-15 21:00:00", { type: "breathwork", minutes: 12 });
	b.activity(204, "2026-11-27 08:00:00", { type: "multi_sport", minutes: 95, km: 30.6, isParent: true });
	b.activity(205, "2026-11-27 08:00:00", { type: "road_biking", minutes: 60, km: 25.2, parentId: 204 });
	b.activity(206, "2026-11-27 09:05:00", { type: "running", minutes: 30, km: 5.4, parentId: 204 });
	b.activity(207, "2026-11-29 06:00:00", { type: "meditation", minutes: 15 });
	b.activity(208, "2026-11-29 08:00:00", { type: "strength_training", minutes: 54 });
	b.activity(209, "2026-11-22 18:00:00", { type: "running", minutes: 30, km: 6 });
	b.activity(210, "2026-11-23 07:00:00", { type: "running", minutes: 42, km: 8.3 });
	b.activity(211, "2026-11-24 19:00:00", { type: "yoga", minutes: 48 });
	b.activity(212, "2026-11-30 07:00:00", { type: "running", minutes: 25, km: 4 });
	b.strava(9001, "2025-06-10 08:00:00", { type: "Ride", sport: "cycling", movingS: 3600, elapsedS: 4200, km: 30.2 });
	b.strava(9002, "2025-06-12 07:00:00", { type: "Run", sport: "running", movingS: 0, elapsedS: 1800, km: 5 });
	b.strava(9003, "2025-07-04 10:00:00", { type: "Walk", sport: "walking_hiking", movingS: 5400, elapsedS: 6000, km: 7.6 });
	b.strava(9004, "2025-08-01 12:00:00", { type: "Kitesurf", sport: "water_sports", movingS: 7200, elapsedS: 7500, km: 15 });
	b.strava(9005, "2026-11-23 07:00:00", { type: "Run", sport: "running", movingS: 2500, elapsedS: 2600, km: 8.3, garminId: 210 });
}

/** Eighteen months, June 2025 to November 2026: a value at the months named, zero elsewhere. */
const MONTHS = ["2025-06", "2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"];
const byMonth = (months: string[], at: Record<string, number>) => months.map((m) => at[m] ?? 0);

/** Garmin's 2026 in fillVolume: seven workouts (the parent and the two breathing sessions not among them). */
const YEAR_2026 = { year: "2026", workouts: 7, hours: 5.9, km: 85, km_running: 20, km_cycling: 66, km_walking: 0, breathing: 2 };

describe("collectDashboard: training volume and the last seven days", () => {
	it("the last seven days count every workout once, today included and the seventh day back not, multisport by its legs, breathing apart", () => {
		const b = bench();
		fillVolume(b);
		// 23rd to 29th: legs 205 and 206, 208, 210, 211; meditation 207. The run of the 22nd is out, so is the parent 204.
		assert.deepEqual(b.collect(NOW).week, { workouts: 5, minutes: 60 + 30 + 54 + 42 + 48, breathing: 1 });
	});

	it("hours per month and sport, breathing sessions per month and the year table take Garmin's rows and the rows only Strava has, each workout once", () => {
		const b = bench();
		fillVolume(b);
		const v = b.collect(NOW).volume;
		assert.deepEqual(v.months, MONTHS, "from the month of the first activity to today's month");
		assert.deepEqual(v.sports, SPORTS);
		assert.deepEqual(v.hours, {
			// Strava's run without a moving time counts its elapsed time.
			running: byMonth(MONTHS, { "2025-06": 0.5, "2025-12": 0.5, "2026-11": 1.7 }),
			cycling: byMonth(MONTHS, { "2025-06": 1, "2026-01": 1.5, "2026-11": 1 }),
			walking_hiking: byMonth(MONTHS, { "2025-07": 1.5 }),
			swimming: byMonth(MONTHS, {}),
			gym: byMonth(MONTHS, { "2026-11": 0.9 }),
			// Yoga is training time; breathing and meditation are not.
			mind_body: byMonth(MONTHS, { "2026-11": 0.8 }),
			other: byMonth(MONTHS, { "2025-08": 2 }),
		});
		assert.deepEqual(v.breathing, byMonth(MONTHS, { "2026-01": 1, "2026-11": 1 }));
		assert.deepEqual(v.years, [
			// 40.4 + 25.2 + 5.4 + 6 + 8.3 km; running 5.4 + 6 + 8.3, cycling 40.4 + 25.2.
			YEAR_2026,
			// The run at 23:30 on New Year's Eve is 2025's; four rows only Strava has.
			{ year: "2025", workouts: 5, hours: 5.5, km: 63, km_running: 10, km_cycling: 30, km_walking: 8, breathing: 0 },
		]);
		assert.equal(v.withStrava, true);
		assert.equal(v.excluded, 0);
	});

	it("without the import views the volume comes from Garmin's own activities", () => {
		const b = bench();
		fillVolume(b);
		b.dropImports();
		const d = b.collect(NOW);
		const months = MONTHS.slice(MONTHS.indexOf("2025-12"));
		assert.deepEqual(d.volume.months, months);
		assert.deepEqual(d.volume.hours.running, byMonth(months, { "2025-12": 0.5, "2026-11": 1.7 }));
		assert.deepEqual(d.volume.years, [YEAR_2026, { year: "2025", workouts: 1, hours: 0.5, km: 5, km_running: 5, km_cycling: 0, km_walking: 0, breathing: 0 }]);
		assert.deepEqual(d.week, { workouts: 5, minutes: 234, breathing: 1 });
		assert.equal(d.volume.withStrava, false, "the page must not claim Strava's rows");
		const page = renderDashboard(d);
		assert.ok(page.includes('<p class="note">Только тренировки Garmin: архива Strava здесь нет (bin/archive import). Дыхательные практики и медитации в часы не входят.</p>'));
		assert.ok(!page.includes("Garmin и Strava вместе"));
	});

	it("with the import views the volume note says Garmin's and Strava's rows are counted together", () => {
		const b = bench();
		fillVolume(b);
		assert.ok(renderDashboard(b.collect(NOW)).includes('<p class="note">Garmin и Strava вместе, каждая тренировка один раз. Время у Strava это время в движении. Дыхательные практики и медитации в часы не входят.</p>'));
	});

	it("rows whose day is not a real date are passed over, and the months after a year below 1000 keep four digits", () => {
		const b = bench();
		b.types();
		// What substr(start_local, 1, 10) gives for an odd start: nothing, a year alone, a day that does not exist.
		b.activity(401, "", { type: "running", minutes: 30, km: 5 });
		b.activity(402, "2019", { type: "running", minutes: 30, km: 5 });
		b.activity(403, "2026-02-30 10:00:00", { type: "running", minutes: 30, km: 5 });
		b.activity(404, "2026-11-20 10:00:00", { type: "running", minutes: 30, km: 5 });
		b.activity(405, "2026-11-28 10:00:00", { type: "running", minutes: 45, km: 8 });
		const d = b.collect(NOW);
		assert.deepEqual(d.volume.months, ["2026-11"], "the months begin with the first real day");
		assert.deepEqual(d.volume.hours.running, [1.3], "75 minutes");
		assert.deepEqual(d.volume.years, [{ year: "2026", workouts: 2, hours: 1.3, km: 13, km_running: 13, km_cycling: 0, km_walking: 0, breathing: 0 }]);
		assert.deepEqual(d.week, { workouts: 1, minutes: 45, breathing: 0 });
		assert.equal(d.volume.excluded, 0, "passed over is not left out by the list");

		// A year below 1000 is a real date: the months from it keep four digits, and the rows after it still count.
		b.activity(406, "0999-11-30 10:00:00", { type: "running", minutes: 60, km: 10 });
		const v = b.collect(NOW).volume;
		assert.equal(v.months.length, (2026 - 999) * 12 + 1);
		assert.deepEqual(v.months.slice(0, 3), ["0999-11", "0999-12", "1000-01"]);
		assert.equal(v.months.at(-1), "2026-11");
		assert.deepEqual([v.hours.running[0], v.hours.running.at(-1)], [1, 1.3]);
		assert.deepEqual(
			v.years.map((y) => [y.year, y.workouts]),
			[
				["2026", 2],
				["0999", 1],
			],
		);
	});
});

describe("the exclusion list", () => {
	it("readExclusions takes one key per line, strava:<id> or garmin:<id>; # starts a comment, any other line is passed over, a missing file is an empty list", () => {
		const dir = tempDir();
		const file = join(dir, "dashboard-exclude");
		writeFileSync(
			file,
			[
				"# a flight recorded as a ride, and the second record of one ride",
				"strava:9004",
				"garmin:210   # the same ride twice",
				"  strava:9001\t",
				"strava:9001",
				"STRAVA:9002",
				"strava: 9002",
				"strava:abc",
				"strava:9003 strava:9005",
				"garmin:",
				"garmin:-5",
				"garmin:1.5",
				"polar:77",
				"#strava:9002",
				"",
				"strava:9003\r",
				"garmin:212",
			].join("\n"),
		);
		assert.deepEqual([...readExclusions(file)].sort(), ["garmin:210", "garmin:212", "strava:9001", "strava:9003", "strava:9004"]);
		writeFileSync(file, "strava:1\r\ngarmin:2\r\n");
		assert.deepEqual([...readExclusions(file)].sort(), ["garmin:2", "strava:1"], "Windows line ends");
		writeFileSync(file, "");
		assert.deepEqual(readExclusions(file), new Set());
		assert.deepEqual(readExclusions(join(dir, "no-such-file")), new Set());
	});

	it("the rows on the list are left out of the volume, the year table and the week line and counted in volume.excluded, which the note names", () => {
		const b = bench();
		fillVolume(b);
		// Out: the two June rows only Strava has, the run of the 23rd and today's meditation. The run 210 is named twice, by
		// its own key and by its Strava twin's (9005), and is one row left out. The other three leave nothing out:
		// 204 is a parent, 212 is after today, 999 is no one.
		const d = b.collect(NOW, { exclude: new Set(["strava:9001", "strava:9002", "garmin:210", "garmin:207", "strava:9005", "garmin:204", "garmin:212", "garmin:999"]) });
		const months = MONTHS.slice(1);
		assert.deepEqual(d.volume.months, months, "the months begin with the first row counted");
		assert.deepEqual(d.volume.hours, {
			running: byMonth(months, { "2025-12": 0.5, "2026-11": 1 }),
			cycling: byMonth(months, { "2026-01": 1.5, "2026-11": 1 }),
			walking_hiking: byMonth(months, { "2025-07": 1.5 }),
			swimming: byMonth(months, {}),
			gym: byMonth(months, { "2026-11": 0.9 }),
			mind_body: byMonth(months, { "2026-11": 0.8 }),
			other: byMonth(months, { "2025-08": 2 }),
		});
		assert.deepEqual(d.volume.breathing, byMonth(months, { "2026-01": 1 }));
		assert.deepEqual(d.volume.years, [
			// 90 + 60 + 30 + 54 + 30 + 48 minutes; 40.4 + 25.2 + 5.4 + 6 km.
			{ year: "2026", workouts: 6, hours: 5.2, km: 77, km_running: 11, km_cycling: 66, km_walking: 0, breathing: 1 },
			{ year: "2025", workouts: 3, hours: 4, km: 28, km_running: 5, km_cycling: 0, km_walking: 8, breathing: 0 },
		]);
		assert.deepEqual(d.week, { workouts: 4, minutes: 60 + 30 + 54 + 48, breathing: 0 });
		assert.equal(d.volume.excluded, 4);
		assert.equal(d.volume.unmatched, 3);
		const page = renderDashboard(d);
		assert.ok(page.includes(" Дыхательные практики и медитации в часы не входят. Не учтены записи из списка data/dashboard-exclude: 4. Ключей из этого списка, которые ни с чем не совпали: 3.</p>"));
		const none = b.collect(NOW);
		assert.equal(none.volume.unmatched, 0);
		const quiet = renderDashboard(none);
		assert.ok(!quiet.includes("dashboard-exclude") && !quiet.includes("ни с чем не совпали"), "nothing left out, nothing said");
	});

	it("a key names its source: strava:<n> does not leave out Garmin's row n, nor garmin:<n> Strava's; without the import views garmin:<n> still works", () => {
		const b = bench();
		fillVolume(b);
		const all = b.collect(NOW);
		const other = b.collect(NOW, { exclude: new Set(["strava:210", "garmin:9004", "210", "9004"]) });
		// The run 210's Strava twin is 9005, not 210: none of the four leaves anything out, and each is counted as such.
		assert.deepEqual(other.volume, { ...all.volume, unmatched: 4 });
		assert.deepEqual(other.week, all.week);
		b.dropImports();
		const garmin = b.collect(NOW, { exclude: new Set(["garmin:210", "strava:9001"]) });
		assert.equal(garmin.volume.excluded, 1);
		assert.equal(garmin.volume.unmatched, 1, "without Strava's rows, strava:9001 is no one");
		assert.deepEqual(garmin.week, { workouts: 4, minutes: 192, breathing: 1 });
	});

	it("a Garmin row also answers to the Strava key of its twin; keys that leave nothing out are counted in volume.unmatched, which the note names", () => {
		const b = bench();
		fillVolume(b);
		const all = b.collect(NOW);
		// 9005 is Strava's record of Garmin's run 210 of the 23rd (42 minutes): the id the owner sees on Strava's page.
		const twin = b.collect(NOW, { exclude: new Set(["strava:9005"]) });
		assert.deepEqual([twin.volume.excluded, twin.volume.unmatched], [1, 0]);
		assert.deepEqual(twin.week, { workouts: 4, minutes: 60 + 30 + 54 + 48, breathing: 1 });
		assert.deepEqual(twin, b.collect(NOW, { exclude: new Set(["garmin:210"]) }), "the same as Garmin's own key");
		const twinPage = renderDashboard(twin);
		assert.ok(twinPage.includes(" Не учтены записи из списка data/dashboard-exclude: 1.</p>"), "no word of unmatched keys when there are none");
		// Both keys of one row: one row left out, and each key did leave it out.
		const both = b.collect(NOW, { exclude: new Set(["strava:9005", "garmin:210"]) });
		assert.deepEqual([both.volume.excluded, both.volume.unmatched], [1, 0]);
		// A typo, a multisport parent (its legs are the rows), a row after today: nothing left out, three keys unmatched.
		const none = b.collect(NOW, { exclude: new Set(["strava:1", "garmin:204", "garmin:212"]) });
		assert.deepEqual(none.volume, { ...all.volume, unmatched: 3 });
		assert.deepEqual(none.week, all.week);
		const page = renderDashboard(none);
		assert.ok(page.includes(" Дыхательные практики и медитации в часы не входят. Ключей из этого списка, которые ни с чем не совпали: 3.</p>"));
		assert.ok(!page.includes("Не учтены записи"));
		// Without the import views a Garmin row has no twin to answer for: strava:9005 is no one there, nor is strava:210.
		b.dropImports();
		const garmin = b.collect(NOW, { exclude: new Set(["strava:9005", "strava:210"]) });
		assert.deepEqual([garmin.volume.excluded, garmin.volume.unmatched], [0, 2]);
		assert.deepEqual(garmin.week, { workouts: 5, minutes: 234, breathing: 1 });
	});
});

/** Training status, race predictions and fitness age as the account export has them, each ending on another day; VO2 max from the API. */
function fillGarmin(b: Bench) {
	b.record("TrainingHistory", "2026-11-20", { trainingStatus: "PRODUCTIVE", timestamp: "2026-11-20T18:00:00.0" });
	b.record("TrainingHistory", "2026-11-21", { timestamp: "2026-11-21T18:00:00.0" });
	b.record("TrainingHistory", "2026-11-24", { trainingStatus: "MAINTAINING", timestamp: "2026-11-24T18:00:00.0" });
	b.record("RunRacePredictions", "2026-11-22", { raceTime5K: 1500, raceTime10K: 3150, timestamp: "2026-11-22T18:00:00.0" });
	b.record("RunRacePredictions", "2026-11-25", { raceTime5K: 1490, raceTime10K: 3120, timestamp: "2026-11-25T18:00:00.0" });
	b.record("fitnessAgeData", "2026-11-26", { currentBioAge: 31.46, chronologicalAge: 40, createTimestamp: "2026-11-26T18:00:00.0" });
	b.vo2("2026-11-27", 45.6);
	b.vo2("2026-11-28", null);
	b.vo2("2026-11-29", 46.1);
}

/** The Garmin block of fillGarmin, on the 29th. */
const GARMIN = {
	exportThrough: "2026-11-26",
	status: { days: ["2026-11-20", "2026-11-21", "2026-11-24"], values: ["PRODUCTIVE", "NO_STATUS", "MAINTAINING"] },
	vo2max: { days: ["2026-11-27", "2026-11-29"], values: [45.6, 46.1] },
	race5k: { days: ["2026-11-22", "2026-11-25"], values: [1500, 1490] },
	race10k: { days: ["2026-11-22", "2026-11-25"], values: [3150, 3120] },
	fitnessAge: { days: ["2026-11-26"], values: [31.5] },
	age: { days: ["2026-11-26"], values: [40] },
};
const GARMIN_NOW = '<p class="now">Сейчас: статус: поддержание (24 ноября); VO2 max 46 (29 ноября); прогноз: 5 км 24:50, 10 км 52:00; фитнес-возраст 31,5 при возрасте 40.</p>';

describe("collectDashboard: what only Garmin computes", () => {
	it("training status, race predictions and fitness age come from the export, VO2 max from the API, and exportThrough is the latest last day of the three", () => {
		const b = bench();
		fillGarmin(b);
		const d = b.collect(NOW);
		assert.deepEqual(d.garmin, GARMIN);
		const page = renderDashboard(d);
		assert.ok(page.includes(GARMIN_NOW));
		assert.ok(page.includes("здесь они по 26 ноября."));
	});

	it("rows dated after today are left out, so the 'now' line and exportThrough stop at today as the charts do", () => {
		const b = bench();
		fillGarmin(b);
		b.record("TrainingHistory", "2026-11-30", { trainingStatus: "PEAKING", timestamp: "2026-11-30T18:00:00.0" });
		b.record("RunRacePredictions", "2026-12-01", { raceTime5K: 1400, raceTime10K: 3000, timestamp: "2026-12-01T18:00:00.0" });
		b.record("fitnessAgeData", "2026-11-30", { currentBioAge: 30, chronologicalAge: 40, createTimestamp: "2026-11-30T18:00:00.0" });
		b.vo2("2026-11-30", 50.2);
		const d = b.collect(NOW);
		assert.deepEqual(d.garmin, GARMIN, "today's VO2 max is in, tomorrow's of each is not");
		const page = renderDashboard(d);
		assert.ok(page.includes(GARMIN_NOW));
		assert.ok(page.includes("здесь они по 26 ноября."));
		// On the 30th they are today's.
		const next = b.collect("2026-11-30T04:00:00Z").garmin;
		assert.deepEqual([next.exportThrough, next.status.values.at(-1), next.vo2max.values.at(-1), next.fitnessAge.values.at(-1)], ["2026-11-30", "PEAKING", 50.2, 30]);
		assert.deepEqual(next.race5k.days.at(-1), "2026-11-25");
	});

	it("without the import views the Garmin block has VO2 max only, and says the rest comes with the account export", () => {
		const b = bench();
		fillGarmin(b);
		b.dropImports();
		const d = b.collect(NOW);
		const none = { days: [], values: [] };
		assert.deepEqual(d.garmin, { exportThrough: null, status: none, vo2max: { days: ["2026-11-27", "2026-11-29"], values: [45.6, 46.1] }, race5k: none, race10k: none, fitnessAge: none, age: none });
		const page = renderDashboard(d);
		assert.ok(page.includes('<p class="now">Сейчас: VO2 max 46 (29 ноября).</p>'));
		assert.ok(page.includes('<p class="note">VO2 max приходит из API каждый день. Статус, прогнозы и фитнес-возраст появятся после загрузки экспорта аккаунта Garmin.</p>'));
	});
});

// ---- the planned workouts from intervals.icu ------------------------------------------------------

const ICU_KEY = "k3y-Of.The_Fake~0nly";
const basic = (key: string) => `Basic ${Buffer.from(`API_KEY:${key}`).toString("base64")}`;

/** A fetch that answers with `answer` and keeps every request. */
function icu(answer: () => Response | Promise<Response> = () => Response.json([])) {
	const calls: { url: string; init: RequestInit }[] = [];
	const fetch = async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return answer();
	};
	return { calls, fetch };
}

describe("fetchPlans", () => {
	it("asks intervals.icu once for the events from today to today + 6, with the key as Basic auth and a signal to stop it by", async () => {
		const f = icu();
		const p = await fetchPlans({ apiKey: ` ${ICU_KEY}\n`, athleteId: " i42 ", today: "2026-12-28", fetch: f.fetch });
		assert.equal(p.state, "ok");
		assert.equal(f.calls.length, 1);
		const { url, init } = f.calls[0]!;
		assert.equal(url, "https://intervals.icu/api/v1/athlete/i42/events?oldest=2026-12-28&newest=2027-01-03");
		assert.equal(init.method ?? "GET", "GET");
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), basic(ICU_KEY), "the key without the blanks around it");
		assert.equal(headers.get("accept"), "application/json");
		assert.ok(init.signal instanceof AbortSignal);
		assert.equal(init.signal.aborted, false);
		const g = icu();
		await fetchPlans({ apiKey: ICU_KEY, athleteId: "42", today: "2026-11-29", days: 3, fetch: g.fetch });
		assert.equal(g.calls[0]!.url, "https://intervals.icu/api/v1/athlete/42/events?oldest=2026-11-29&newest=2026-12-01");
	});

	it("the time limit is 20 seconds unless told otherwise, on a timer of fetchPlans' own: still waiting at 19.999 s, given up at 20 s", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		try {
			let signal: AbortSignal | null | undefined;
			let result: Plans | undefined;
			void fetchPlans({
				apiKey: ICU_KEY,
				athleteId: "i42",
				today: "2026-11-29",
				fetch: (_url, init) => {
					signal = init.signal;
					return new Promise<Response>(() => {});
				},
			}).then((p) => {
				result = p;
			});
			const settle = () => new Promise((r) => setImmediate(r));
			mock.timers.tick(19_999);
			await settle();
			assert.equal(result, undefined, "still waiting");
			assert.equal(signal?.aborted, false);
			mock.timers.tick(1);
			await settle();
			assert.deepEqual(result, { state: "failed", note: "не удалось получить планы из intervals.icu: intervals.icu did not answer in time", items: [] });
			assert.equal(signal?.aborted, true, "the request is told to stop");
			assert.equal((signal?.reason as Error).name, "TimeoutError");
		} finally {
			mock.timers.reset();
		}
	});

	it("an answer in time, of any kind, clears the deadline: the request's signal is never aborted afterwards", async () => {
		const answers: [string, (url: string, init: RequestInit) => Promise<Response>][] = [
			["a list", async () => Response.json([])],
			["a refused key", async () => new Response("", { status: 401 })],
			["a body that is not JSON", async () => new Response("busy", { status: 200 })],
			["a rejection", async () => Promise.reject(new TypeError("fetch failed"))],
		];
		for (const [what, answer] of answers) {
			mock.timers.enable({ apis: ["setTimeout"] });
			try {
				let signal: AbortSignal | null | undefined;
				await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch: (url, init) => ((signal = init.signal), answer(url, init)) });
				mock.timers.tick(20_000);
				assert.equal(signal?.aborted, false, what);
			} finally {
				mock.timers.reset();
			}
		}
	});

	it("the events come sorted by day and time; 00:00 or no time is no time of day, minutes come from moving_time, and what is not an event is passed over", async () => {
		const events = [
			{ start_date_local: "2026-12-30T18:30:00", category: "WORKOUT", type: "Run", name: "  Tempo  ", moving_time: 2730, icu_training_load: 55 },
			{ start_date_local: "2026-12-29T00:00:00", category: "NOTE", name: "Rest", moving_time: 0 },
			{ start_date_local: "2026-12-30T07:15:00", category: "WORKOUT", type: "Ride", name: "Endurance", moving_time: 5400, icu_training_load: 70.5 },
			{ start_date_local: "2026-12-31", category: "HOLIDAY", name: "Off" },
			{ start_date_local: "2026-12-30T00:00:00", category: "RACE_B", name: "", type: null },
			{ start_date_local: "2026-12-28T12:00:00", type: "WeightTraining", name: "Gym", moving_time: "3600", icu_training_load: "40" },
			"not an event",
			null,
			[{ start_date_local: "2026-12-28T10:00:00" }],
			{ name: "no date" },
			{ start_date_local: 20261229, name: "a number" },
			{ start_date_local: "2026-02-30T10:00:00", name: "no such day" },
		];
		const f = icu(() => Response.json(events));
		const p = await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-12-28", fetch: f.fetch });
		assert.deepEqual(p, {
			state: "ok",
			note: "",
			items: [
				{ day: "2026-12-28", time: "12:00", category: "", type: "WeightTraining", name: "Gym", minutes: null, load: null },
				{ day: "2026-12-29", time: null, category: "NOTE", type: null, name: "Rest", minutes: null, load: null },
				{ day: "2026-12-30", time: null, category: "RACE_B", type: null, name: "", minutes: null, load: null },
				{ day: "2026-12-30", time: "07:15", category: "WORKOUT", type: "Ride", name: "Endurance", minutes: 90, load: 70.5 },
				// 2730 s is 45.5 minutes.
				{ day: "2026-12-30", time: "18:30", category: "WORKOUT", type: "Run", name: "Tempo", minutes: 46, load: 55 },
				{ day: "2026-12-31", time: null, category: "HOLIDAY", type: null, name: "Off", minutes: null, load: null },
			],
		});
	});

	it("an empty calendar is an answer, with a note that says so", async () => {
		assert.deepEqual(await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch: icu().fetch }), {
			state: "ok",
			note: "на ближайшие 7 дней в календаре intervals.icu ничего нет",
			items: [],
		});
	});

	it("without a key nothing is asked, and the note says why", async () => {
		for (const apiKey of [undefined, "", "  \n"]) {
			const f = icu();
			const p = await fetchPlans({ apiKey, athleteId: "not an id", today: "2026-11-29", fetch: f.fetch });
			assert.deepEqual(p, { state: "off", note: "ключа intervals.icu нет, планы не запрашивались", items: [] }, JSON.stringify(apiKey));
			assert.equal(f.calls.length, 0);
		}
	});

	it("a key a header cannot carry, or an athlete id that is not one, fails before any request, and the note does not quote the key", async () => {
		for (const apiKey of ["two words", "ключ", "tab\there", "line\nbreak", "del\u007f"]) {
			const f = icu();
			const p = await fetchPlans({ apiKey, athleteId: "i42", today: "2026-11-29", fetch: f.fetch });
			assert.deepEqual(p, { state: "failed", note: "в INTERVALS_API_KEY пробел или знак, которого в ключе быть не может", items: [] }, JSON.stringify(apiKey));
			assert.equal(f.calls.length, 0);
		}
		for (const athleteId of [undefined, "", "i", "abc", "i12a", "../i42", "i42/x", "-42", "I42", "i1234567890123"]) {
			const f = icu();
			const p = await fetchPlans({ apiKey: ICU_KEY, athleteId, today: "2026-11-29", fetch: f.fetch });
			assert.deepEqual(p, { state: "failed", note: "INTERVALS_ATHLETE_ID должен выглядеть как i123456", items: [] }, JSON.stringify(athleteId));
			assert.equal(f.calls.length, 0);
		}
		for (const athleteId of ["i1", "7", "i123456789012"]) {
			const f = icu();
			assert.equal((await fetchPlans({ apiKey: ICU_KEY, athleteId, today: "2026-11-29", fetch: f.fetch })).state, "ok", athleteId);
			assert.equal(f.calls.length, 1);
		}
	});

	it("a refused key, another HTTP status, an answer that is not a list or not JSON: each a note of its own that quotes nothing of the body, and never a throw", async () => {
		const cases: [() => Response, string][] = [
			[() => new Response(`{"error":"bad key ${ICU_KEY}"}`, { status: 401 }), "intervals.icu не принял ключ (HTTP 401)"],
			[() => new Response("", { status: 403 }), "intervals.icu не принял ключ (HTTP 403)"],
			[() => new Response("", { status: 404 }), "intervals.icu ответил HTTP 404"],
			[() => new Response("[]", { status: 500 }), "intervals.icu ответил HTTP 500"],
			[() => Response.json({ events: [] }), "intervals.icu ответил не списком событий"],
			[() => Response.json(null), "intervals.icu ответил не списком событий"],
		];
		for (const [answer, note] of cases) {
			assert.deepEqual(await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch: icu(answer).fetch }), { state: "failed", note, items: [] }, note);
		}
		// The parser's own message would quote the start of the body: none of it goes into the note.
		for (const body of ["<html>busy</html>", `API_KEY:${ICU_KEY} is not a list`, basic(ICU_KEY), "[{", ""]) {
			const p = await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch: icu(() => new Response(body, { status: 200 })).fetch });
			assert.deepEqual(p, { state: "failed", note: "intervals.icu ответил не JSON", items: [] }, body);
		}
	});

	it("a fetch that throws: the note keeps its message without the key, the header or its base64 part, on one line", async () => {
		const auth = basic(ICU_KEY);
		const message = `Headers.append: "${auth}" is an invalid header value for key ${ICU_KEY}\nsecond line\u001b[31m`;
		const throwers: [string, (url: string, init: RequestInit) => Promise<Response>][] = [
			["a rejection", async () => Promise.reject(new TypeError(message))],
			["a throw before any promise", ((() => {
				throw new Error(message);
			}) as unknown) as (url: string, init: RequestInit) => Promise<Response>],
			["a thrown string", async () => Promise.reject(message)],
		];
		for (const [what, fetch] of throwers) {
			const p = await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch });
			assert.equal(p.state, "failed", what);
			assert.deepEqual(p.items, []);
			assert.equal(p.note, 'не удалось получить планы из intervals.icu: Headers.append: "(removed)" is an invalid header value for key (removed) second line [31m', what);
			assert.ok(!p.note.includes(ICU_KEY) && !p.note.includes(auth.slice(6)), what);
		}
		// The base64 part alone decodes to API_KEY:<key>: it goes too.
		const token = await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch: async () => Promise.reject(new Error(`token ${auth.slice(6)} refused; key ${ICU_KEY}`)) });
		assert.equal(token.note, "не удалось получить планы из intervals.icu: token (removed) refused; key (removed)");
		const long = await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch: async () => Promise.reject(new Error("x".repeat(500))) });
		assert.equal(long.note, `не удалось получить планы из intervals.icu: ${"x".repeat(200)}`, "the message is cut at 200 characters");
	});

	// Without a time limit of its own, a fetchPlans that never gives up would leave this test waiting until its timeout.
	it("a request, or its body, that never settles is given up at the time limit, whether or not it listens to the signal: a note, never a throw", { timeout: 5_000 }, async () => {
		const late = { state: "failed", note: "не удалось получить планы из intervals.icu: intervals.icu did not answer in time", items: [] };
		const ask = (fetch: (url: string, init: RequestInit) => Promise<Response>) => fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch, timeoutMs: 30 });
		// Holds no handle and never settles: only the deadline can end it.
		assert.deepEqual(await ask(() => new Promise<Response>(() => {})), late, "a request that never settles");
		let reason: unknown;
		const listens = (_url: string, init: RequestInit) =>
			new Promise<Response>((_, reject) => {
				init.signal?.addEventListener("abort", () => reject((reason = init.signal?.reason)));
			});
		assert.deepEqual(await ask(listens), late, "a request that gives up when told");
		assert.equal((reason as Error).name, "TimeoutError");
		// The headers came, the body never ends.
		const body = () => new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("[{")) });
		assert.deepEqual(await ask(async () => new Response(body(), { status: 200 })), late, "a body that never ends");
	});

	it("the time limit keeps the process alive: a request that holds no handle still ends with a note, the process does not just stop", () => {
		const script = join(tempDir(), "hang.mjs");
		writeFileSync(
			script,
			`import { fetchPlans } from ${JSON.stringify(pathToFileURL(join(SRC, "dashboard.ts")).href)};
const waits = (_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
console.log(JSON.stringify(await fetchPlans({ apiKey: "k3y", athleteId: "i42", today: "2026-11-29", fetch: waits, timeoutMs: 50 })));
`,
		);
		const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
		assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
		assert.deepEqual(JSON.parse(r.stdout), { state: "failed", note: "не удалось получить планы из intervals.icu: intervals.icu did not answer in time", items: [] });
	});

	it("an answer that is not ok has its body let go before the note; a good answer's body is read", async () => {
		const answer = (status: number, text: string, end: boolean) => {
			const seen = { cancelled: 0 };
			const body = new ReadableStream({
				start: (c) => {
					c.enqueue(new TextEncoder().encode(text));
					if (end) c.close();
				},
				cancel: () => void seen.cancelled++,
			});
			return { seen, fetch: async () => new Response(body, { status }) };
		};
		for (const [status, note] of [
			[401, "intervals.icu не принял ключ (HTTP 401)"],
			[403, "intervals.icu не принял ключ (HTTP 403)"],
			[404, "intervals.icu ответил HTTP 404"],
			[502, "intervals.icu ответил HTTP 502"],
		] as const) {
			const a = answer(status, "refused ", false);
			assert.deepEqual(await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch: a.fetch }), { state: "failed", note, items: [] });
			assert.equal(a.seen.cancelled, 1, `${status}: the body that has not ended is cancelled`);
		}
		const ok = answer(200, "[]", true);
		assert.equal((await fetchPlans({ apiKey: ICU_KEY, athleteId: "i42", today: "2026-11-29", fetch: ok.fetch })).state, "ok");
		assert.equal(ok.seen.cancelled, 0);
	});

	it("a refused key or an HTTP error whose body never ends: the process still ends at once, with the note", () => {
		const script = join(tempDir(), "stall.mjs");
		writeFileSync(
			script,
			`import { fetchPlans } from ${JSON.stringify(pathToFileURL(join(SRC, "dashboard.ts")).href)};
// A body that keeps the process open, as its socket would, until it is let go.
const stalled = (status) => async () => {
	let timer;
	const body = new ReadableStream({
		start: (c) => {
			c.enqueue(new TextEncoder().encode("refused "));
			timer = setInterval(() => {}, 1000);
		},
		cancel: () => clearInterval(timer),
	});
	return new Response(body, { status });
};
for (const status of [401, 502]) console.log(JSON.stringify(await fetchPlans({ apiKey: "k3y", athleteId: "i42", today: "2026-11-29", fetch: stalled(status) })));
`,
		);
		// Well inside the 20 s time limit, which has nothing to do with it: the deadline is cleared once the status is known.
		const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
		assert.equal(r.signal, null, `still running after 10 s: ${r.stdout}${r.stderr}`);
		assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
		assert.deepEqual(
			r.stdout.trim().split("\n").map((line) => JSON.parse(line)),
			[
				{ state: "failed", note: "intervals.icu не принял ключ (HTTP 401)", items: [] },
				{ state: "failed", note: "intervals.icu ответил HTTP 502", items: [] },
			],
		);
	});

	it("the key is scrubbed in any letter case, and as the text it is: a sign a pattern would read means only itself", async () => {
		const note = async (apiKey: string, message: string) => (await fetchPlans({ apiKey, athleteId: "i42", today: "2026-11-29", fetch: async () => Promise.reject(new Error(message)) })).note;
		const say = "не удалось получить планы из intervals.icu: ";
		assert.equal(await note(ICU_KEY, `echo ${ICU_KEY.toUpperCase()}; ${ICU_KEY.toLowerCase()}; k3Y-oF.tHE_fAKE~0NLY`), `${say}echo (removed); (removed); (removed)`);
		// The key's "." is a dot: a text that has another character there is not the key.
		const near = ICU_KEY.replace(".", "x");
		assert.equal(await note(ICU_KEY, `near ${near}`), `${say}near ${near}`);
		// A key a header can carry may hold every sign a pattern gives a meaning to, unbalanced ones too: no throw, and removed.
		const odd = "a.b*c+d?e^f$g{1}h(i)j|k[l]m(n[o\\";
		assert.equal(await note(odd, `key ${odd.toUpperCase()} and ${odd}`), `${say}key (removed) and (removed)`);
	});
});

// ---- the Muse recordings in REMind's data folder ---------------------------------------------------

/**
 * REMind's data folder as remind-eeg leaves it: recordings/<kind>/<name>/summary.json. `summary` is
 * written as JSON, a string as it is, and without it the folder has no summary.json. All invented.
 */
function remind(recordings: { kind: string; name: string; summary?: unknown }[], dir = tempDir("garmin-archive-dashboard-remind-")): string {
	mkdirSync(join(dir, "recordings"), { recursive: true });
	for (const r of recordings) {
		const folder = join(dir, "recordings", r.kind, r.name);
		mkdirSync(folder, { recursive: true });
		if (r.summary !== undefined) writeFileSync(join(folder, "summary.json"), typeof r.summary === "string" ? r.summary : JSON.stringify(r.summary));
	}
	return dir;
}

/** A summary.json shaped like REMind's, with fields the dashboard must not take. */
const summary = (startedAt: unknown, seconds: unknown) => ({
	started_at: startedAt,
	duration_seconds: seconds,
	ended_at: "2026-01-01T00:00:00+05:00",
	device_name: "Muse-FAKE-0000",
	raw_path: "raw.bin",
	frame_count: 1234,
	stop_reason: "user",
});

/** Every case readEeg tells apart, on 29 November in Tashkent (UTC+5). */
function museFolder(): string {
	const dir = remind([
		{ kind: "session", name: "20260815_210000", summary: summary("2026-08-15T21:00:00+05:00", 1830) },
		// 20:30 UTC on the 30th of September is 01:30 on the 1st of October in Tashkent.
		{ kind: "session", name: "20260930_203000", summary: summary("2026-09-30T20:30:00Z", 1800) },
		{ kind: "session", name: "20261012_210344", summary: summary("2026-10-12T21:03:44.123456+05:00", 2700.4) },
		// Tests: calibration and smoke runs by name, whatever their summary says, and a start broken off within a minute.
		{ kind: "session", name: "20261012_220000_calibration", summary: summary("2026-10-12T22:00:00+05:00", 3600) },
		{ kind: "session", name: "20261013_090000_Calibration_line2_p05" },
		{ kind: "session", name: "smoke_muse_h10_20261014_090000", summary: summary("2026-10-14T09:00:00+05:00", 120) },
		{ kind: "session", name: "20261015_080000", summary: summary("2026-10-15T08:00:00+05:00", 59.9) },
		{ kind: "session", name: "20261015_080500", summary: summary("2026-10-15T08:05:00+05:00", 60) },
		// Passed over: still running (no summary yet), broken off while writing it, and summaries without a usable start or length.
		{ kind: "session", name: "20261016_070000" },
		{ kind: "session", name: "20261016_080000", summary: '{ "started_at": "2026-10-16T08:00:00+05:00", "durat' },
		{ kind: "session", name: "20261016_090000", summary: [] },
		{ kind: "session", name: "20261016_100000", summary: { duration_seconds: 600 } },
		{ kind: "session", name: "20261016_110000", summary: summary("not a date", 600) },
		{ kind: "session", name: "20261016_113000", summary: summary(1792141200000, 600) },
		{ kind: "session", name: "20261016_120000", summary: summary("2026-10-16T12:00:00+05:00", "600") },
		{ kind: "session", name: "20261016_130000", summary: summary("2026-10-16T13:00:00+05:00", -5) },
		{ kind: "session", name: "20261016_140000", summary: summary("2026-10-16T14:00:00+05:00", null) },
		{ kind: "session", name: "20261129_061500", summary: summary("2026-11-29T06:15:00+05:00", 1234) },
		// 19:30 UTC on the 29th is half past midnight on the 30th in Tashkent: after today.
		{ kind: "session", name: "20261130_003000", summary: summary("2026-11-29T19:30:00Z", 900) },
		{ kind: "night", name: "20261020_230500", summary: summary("2026-10-20T23:05:00+05:00", 25200) },
		{ kind: "nap", name: "20261102_140000", summary: summary("2026-11-02T14:00:00+05:00", 1500) },
		{ kind: "lucid", name: "20261110_030000", summary: summary("2026-11-10T03:00:00+05:00", 900.04) },
	]);
	// Files beside the folders are not recordings, nor tests.
	writeFileSync(join(dir, "recordings", "README.md"), "notes");
	writeFileSync(join(dir, "recordings", "session", "index.json"), "[]");
	writeFileSync(join(dir, "recordings", "session", "calibration-notes.txt"), "notes");
	return dir;
}

describe("readEeg", () => {
	it("reads when each recording started, on the profile's clock, and how long it ran, and nothing else; calibration, smoke and sub-minute runs are counted as tests", () => {
		const e = readEeg(museFolder(), "Asia/Tashkent", "2026-11-29");
		assert.deepEqual(e, {
			state: "ok",
			note: "",
			recordings: [
				// Two decimals of a minute: 1830 s is 30.5 minutes, 2700.4 s 45.01, 1234 s 20.57, 900.04 s 15.00; 60 s is a minute and no test.
				{ start: "2026-08-15 21:00", kind: "session", minutes: 30.5 },
				{ start: "2026-10-01 01:30", kind: "session", minutes: 30 },
				{ start: "2026-10-12 21:03", kind: "session", minutes: 45.01 },
				{ start: "2026-10-15 08:05", kind: "session", minutes: 1 },
				{ start: "2026-10-20 23:05", kind: "night", minutes: 420 },
				{ start: "2026-11-02 14:00", kind: "nap", minutes: 25 },
				{ start: "2026-11-10 03:00", kind: "lucid", minutes: 15 },
				{ start: "2026-11-29 06:15", kind: "session", minutes: 20.57 },
			],
			tests: 4,
			// The folder without a summary.json and the one broken off while writing it; the calibration without one is a test,
			// and the summaries that were read but have no usable start or length are passed over, not unfinished.
			unfinished: 2,
			// From the first recording's month to today's; September has none on Tashkent's clock.
			months: ["2026-08", "2026-09", "2026-10", "2026-11"],
			minutes: {
				// October: 30 + 45.01 + 1 = 76.01, November 20.57: a month's sum keeps one decimal.
				session: [30.5, 0, 76, 20.6],
				night: [0, 0, 420, 0],
				nap: [0, 0, 0, 25],
				lucid: [0, 0, 0, 15],
			},
		});
		assert.ok(!JSON.stringify(e).includes("Muse-FAKE"), "no device name, no path, no frame count");
	});

	it("an unreadable summary.json is passed over like a missing one", { skip: process.getuid?.() === 0 ? "root reads anything" : false }, () => {
		const dir = remind([
			{ kind: "session", name: "20261101_080000", summary: summary("2026-11-01T08:00:00+05:00", 600) },
			{ kind: "session", name: "20261102_080000", summary: summary("2026-11-02T08:00:00+05:00", 600) },
		]);
		chmodSync(join(dir, "recordings", "session", "20261102_080000", "summary.json"), 0);
		assert.deepEqual(readEeg(dir, "Asia/Tashkent", "2026-11-29").recordings, [{ start: "2026-11-01 08:00", kind: "session", minutes: 10 }]);
	});

	it("months run over the turn of a year, each kind has a number for every month, and a month's sum is kept to a tenth", () => {
		const dir = remind([
			{ kind: "session", name: "a", summary: summary("2026-12-20T10:00:00+05:00", 600) },
			{ kind: "night", name: "b", summary: summary("2027-01-02T23:00:00+05:00", 66) },
			{ kind: "night", name: "c", summary: summary("2027-01-03T23:00:00+05:00", 132) },
		]);
		const e = readEeg(dir, "Asia/Tashkent", "2027-01-05");
		assert.deepEqual(e.months, ["2026-12", "2027-01"]);
		// 1.1 + 2.2 minutes is 3.3000000000000003 in floating point.
		assert.deepEqual(e.minutes, { session: [10, 0], night: [0, 3.3] });
	});

	it("a zone this Node does not know, or none: the starts are on the computer's clock, as today and the header are, and nothing throws", () => {
		const dir = museFolder();
		const utc = readEeg(dir, "UTC", "2026-11-29");
		assert.deepEqual(
			utc.recordings.map((r) => r.start),
			["2026-08-15 16:00", "2026-09-30 20:30", "2026-10-12 16:03", "2026-10-15 03:05", "2026-10-20 18:05", "2026-11-02 09:00", "2026-11-09 22:00", "2026-11-29 01:15", "2026-11-29 19:30"],
			"on UTC's clock the recording at 19:30 is still today's",
		);
		// The zone this process runs in (TZ, or the computer's own). That it is not UTC whatever the computer says is the
		// next test's, in a process of its own with TZ set.
		const computer = new Intl.DateTimeFormat().resolvedOptions().timeZone;
		const own = readEeg(dir, computer, "2026-11-29");
		for (const zone of ["Mars/Olympus_Mons", null, ""]) assert.deepEqual(readEeg(dir, zone, "2026-11-29"), own, String(zone));
	});

	it("a zone this Node does not know, or none, on a computer in Los Angeles: the starts on Los Angeles' clock, not UTC's", () => {
		const dir = museFolder();
		const script = join(tempDir(), "zone.mjs");
		writeFileSync(
			script,
			`import { readEeg } from ${JSON.stringify(pathToFileURL(join(SRC, "dashboard.ts")).href)};
const starts = (zone) => readEeg(${JSON.stringify(dir)}, zone, "2026-11-29").recordings.map((r) => r.start);
console.log(JSON.stringify({ unknown: starts("Mars/Olympus_Mons"), none: starts(null), named: starts("America/Los_Angeles") }));
`,
		);
		const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TZ: "America/Los_Angeles" } });
		assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
		// Summer time (UTC-7) to 1 November, then UTC-8. Tashkent's 08:05 on 15 October is 20:05 on the 14th here, and
		// 19:30 UTC on the 29th is 11:30 the same day: today's here too.
		const la = ["2026-08-15 09:00", "2026-09-30 13:30", "2026-10-12 09:03", "2026-10-14 20:05", "2026-10-20 11:05", "2026-11-02 01:00", "2026-11-09 14:00", "2026-11-28 17:15", "2026-11-29 11:30"];
		assert.deepEqual(JSON.parse(r.stdout), { unknown: la, none: la, named: la });
	});

	it("no folder named: off, and nothing is read; a folder with no recordings, or only tests: a note that says so", () => {
		const off = { state: "off", note: "", recordings: [], tests: 0, unfinished: 0, months: [], minutes: {} };
		assert.deepEqual(readEeg(undefined, "Asia/Tashkent", "2026-11-29"), off);
		assert.deepEqual(readEeg("", "Asia/Tashkent", "2026-11-29"), off);
		const none = { state: "ok", note: "записей в папке REMind нет", recordings: [], tests: 0, unfinished: 0, months: [], minutes: {} };
		assert.deepEqual(readEeg(remind([]), "Asia/Tashkent", "2026-11-29"), none);
		const tests = remind([
			{ kind: "session", name: "20261101_calibration", summary: summary("2026-11-01T08:00:00+05:00", 300) },
			{ kind: "session", name: "20261102_080000", summary: summary("2026-11-02T08:00:00+05:00", 12) },
			{ kind: "session", name: "20261130_080000", summary: summary("2026-11-30T08:00:00+05:00", 600) },
		]);
		assert.deepEqual(readEeg(tests, "Asia/Tashkent", "2026-11-29"), { ...none, tests: 2 });
	});

	it("a recordings folder that cannot be read: failed, with the error code alone in the note, and never a throw", () => {
		const failed = (code: string) => ({ state: "failed", note: `папку записей REMind не удалось прочитать: ${code}`, recordings: [], tests: 0, unfinished: 0, months: [], minutes: {} });
		const empty = tempDir("garmin-archive-dashboard-remind-");
		assert.deepEqual(readEeg(empty, "Asia/Tashkent", "2026-11-29"), failed("ENOENT"), "no recordings folder");
		const file = tempDir("garmin-archive-dashboard-remind-");
		writeFileSync(join(file, "recordings"), "not a folder");
		assert.deepEqual(readEeg(file, "Asia/Tashkent", "2026-11-29"), failed("ENOTDIR"));
		if (process.getuid?.() !== 0) {
			const locked = museFolder();
			chmodSync(join(locked, "recordings"), 0);
			cleanups.push(() => chmodSync(join(locked, "recordings"), 0o700));
			const e = readEeg(locked, "Asia/Tashkent", "2026-11-29");
			assert.deepEqual(e, failed("EACCES"));
			assert.ok(!e.note.includes(locked), "no path in the note");
		}
	});

	it("a recording with REMind's own marker, calibration/cues.jsonl, is a test whatever its folder is called; other calibration files are not that marker", () => {
		const dir = remind([
			// The calibration REMind's app knows by its cue file: as long as a real session, and named like one.
			{ kind: "session", name: "20261009_133855", summary: summary("2026-10-09T13:38:55+05:00", 1407.19) },
			// Its cue file and no summary.json: a test, not an unfinished recording.
			{ kind: "session", name: "20261009_150000" },
			{ kind: "night", name: "20261009_230000", summary: summary("2026-10-09T23:00:00+05:00", 25200) },
			// A calibration folder without the cue file, and a cue file outside the calibration folder: recordings.
			{ kind: "session", name: "20261010_080000", summary: summary("2026-10-10T08:00:00+05:00", 900) },
			{ kind: "session", name: "20261011_080000", summary: summary("2026-10-11T08:00:00+05:00", 600) },
		]);
		const at = (...parts: string[]) => join(dir, "recordings", ...parts);
		for (const rec of [at("session", "20261009_133855"), at("session", "20261009_150000"), at("night", "20261009_230000")]) {
			mkdirSync(join(rec, "calibration"));
			writeFileSync(join(rec, "calibration", "cues.jsonl"), '{"cue": "invented"}\n');
		}
		mkdirSync(join(at("session", "20261010_080000"), "calibration"));
		writeFileSync(join(at("session", "20261010_080000"), "calibration", "plan.json"), "{}");
		writeFileSync(join(at("session", "20261011_080000"), "cues.jsonl"), "");
		const e = readEeg(dir, "Asia/Tashkent", "2026-11-29");
		assert.deepEqual(
			{ recordings: e.recordings, tests: e.tests, unfinished: e.unfinished, minutes: e.minutes },
			{
				recordings: [
					{ start: "2026-10-10 08:00", kind: "session", minutes: 15 },
					{ start: "2026-10-11 08:00", kind: "session", minutes: 10 },
				],
				tests: 3,
				unfinished: 0,
				minutes: { session: [25, 0] },
			},
		);
	});

	it("folders without a readable summary.json are counted as unfinished, in every kind; a test without one is a test", { skip: process.getuid?.() === 0 ? "root reads anything" : false }, () => {
		const dir = remind([
			{ kind: "session", name: "20261101_080000", summary: summary("2026-11-01T08:00:00+05:00", 600) },
			// Still running, broken off while writing it, a folder where the file should be, a file that cannot be read.
			{ kind: "session", name: "20261108_080000" },
			{ kind: "session", name: "20261109_080000", summary: '{ "started_at": "2026-11-09T08' },
			{ kind: "night", name: "20261110_230000" },
			{ kind: "session", name: "20261111_080000_calibration" },
			{ kind: "session", name: "20261112_080000", summary: summary("2026-11-12T08:00:00+05:00", 600) },
		]);
		mkdirSync(join(dir, "recordings", "night", "20261113_230000", "summary.json"), { recursive: true });
		chmodSync(join(dir, "recordings", "session", "20261112_080000", "summary.json"), 0);
		const e = readEeg(dir, "Asia/Tashkent", "2026-11-29");
		assert.deepEqual({ recordings: e.recordings, tests: e.tests, unfinished: e.unfinished }, { recordings: [{ start: "2026-11-01 08:00", kind: "session", minutes: 10 }], tests: 1, unfinished: 5 });
		// Nothing but a recording that is still running: no recordings, and the count is kept all the same.
		assert.deepEqual(readEeg(remind([{ kind: "session", name: "20261129_080000" }]), "Asia/Tashkent", "2026-11-29"), {
			state: "ok",
			note: "записей в папке REMind нет",
			recordings: [],
			tests: 0,
			unfinished: 1,
			months: [],
			minutes: {},
		});
	});

	it("summary.json is read only as a plain file of at most 1,000,000 bytes: one byte more, a pipe or a device is unfinished, and nothing waits on it", () => {
		// Valid summaries padded with blanks: read, the one at the limit counts and the one past it does not.
		const padded = (startedAt: string, size: number) => {
			const text = JSON.stringify(summary(startedAt, 600));
			return text + " ".repeat(size - Buffer.byteLength(text));
		};
		const sizes = remind([
			{ kind: "session", name: "20261101_080000", summary: padded("2026-11-01T08:00:00+05:00", 1_000_000) },
			{ kind: "session", name: "20261102_080000", summary: padded("2026-11-02T08:00:00+05:00", 1_000_001) },
		]);
		assert.equal(statSync(join(sizes, "recordings", "session", "20261101_080000", "summary.json")).size, 1_000_000);
		const e = readEeg(sizes, "Asia/Tashkent", "2026-11-29");
		assert.deepEqual({ recordings: e.recordings, unfinished: e.unfinished }, { recordings: [{ start: "2026-11-01 08:00", kind: "session", minutes: 10 }], unfinished: 1 });

		// A pipe no one writes to, and a link to a device that never ends: a read of either would never return, so the
		// call runs in a process of its own that is stopped if it hangs.
		const dir = remind([
			{ kind: "session", name: "20261103_080000", summary: summary("2026-11-03T08:00:00+05:00", 600) },
			{ kind: "session", name: "20261104_080000" },
			{ kind: "session", name: "20261105_080000" },
		]);
		const fifo = spawnSync("mkfifo", [join(dir, "recordings", "session", "20261104_080000", "summary.json")], { encoding: "utf8" });
		assert.equal(fifo.status, 0, fifo.stderr);
		symlinkSync("/dev/zero", join(dir, "recordings", "session", "20261105_080000", "summary.json"));
		const script = join(tempDir(), "pipe.mjs");
		writeFileSync(
			script,
			`import { readEeg } from ${JSON.stringify(pathToFileURL(join(SRC, "dashboard.ts")).href)};
const e = readEeg(${JSON.stringify(dir)}, "Asia/Tashkent", "2026-11-29");
console.log(JSON.stringify({ recordings: e.recordings, unfinished: e.unfinished }));
`,
		);
		const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { encoding: "utf8", timeout: 15_000, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
		assert.equal(r.signal, null, `still reading after 15 s: ${r.stdout}${r.stderr}`);
		assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
		assert.deepEqual(JSON.parse(r.stdout), { recordings: [{ start: "2026-11-03 08:00", kind: "session", minutes: 10 }], unfinished: 2 });
	});

	it("a start whose day on the clock is not a real date (year 0001, a year before Christ) is passed over, and the page is made", () => {
		const dir = remind([
			// Python's datetime.min, and a year Date.parse takes with a sign: Intl writes them "1-01-01" and "101-01-01".
			{ kind: "session", name: "00010101_000000", summary: summary("0001-01-01T00:00:00+00:00", 600) },
			{ kind: "session", name: "bc", summary: summary("-000100-01-01T00:00:00Z", 600) },
			{ kind: "session", name: "20261120_080000", summary: summary("2026-11-20T08:00:00+05:00", 600) },
		]);
		const one = { state: "ok", note: "", recordings: [{ start: "2026-11-20 08:00", kind: "session", minutes: 10 }], tests: 0, unfinished: 0, months: ["2026-11"], minutes: { session: [10] } };
		assert.deepEqual(readEeg(dir, "Asia/Tashkent", "2026-11-29"), one);
		assert.deepEqual(readEeg(dir, "UTC", "2026-11-29"), { ...one, recordings: [{ start: "2026-11-20 03:00", kind: "session", minutes: 10 }] });
		const d = sample();
		d.eeg = one as Eeg;
		assert.ok(renderDashboard(d).includes('<p class="now">Записей 1 (сессия 1), всего 10 мин. Последняя 20 ноября, 9 дней назад.</p>'));
	});

	it("kinds named like properties of Object (constructor, __proto__, toString) are kinds like any other in the minutes, and nothing shared is written to", () => {
		const kinds = ["constructor", "__proto__", "toString", "hasOwnProperty", "session"];
		const dir = remind(kinds.map((kind, i) => ({ kind, name: `2026110${i + 1}_080000`, summary: summary(`2026-11-0${i + 1}T08:00:00+05:00`, 600) })));
		const e = readEeg(dir, "Asia/Tashkent", "2026-11-29");
		assert.equal(e.recordings.length, 5);
		assert.equal(Object.getPrototypeOf(e.minutes), Object.prototype, "a plain object, as the page's JSON gives it back");
		assert.deepEqual(Object.keys(e.minutes).sort(), [...kinds].sort());
		for (const k of kinds) assert.ok(Object.hasOwn(e.minutes, k) && JSON.stringify(e.minutes[k]) === "[10]", k);
		const untouched = [{}, Object, Object.prototype.toString, Object.prototype.hasOwnProperty].map((o) => (o as unknown as Record<number, unknown>)[0]);
		assert.deepEqual(untouched, [undefined, undefined, undefined, undefined]);
		const d = sample();
		d.eeg = e;
		assert.deepEqual(pageData(renderDashboard(d)).eeg.minutes, e.minutes, "the chart gets every kind");
	});

	it("a recording's minutes keep two decimals and a month's sum one: 1407.19 s is 23.45 minutes and is printed as 23 мин", () => {
		const dir = remind([
			{ kind: "session", name: "20261009_133855", summary: summary("2026-10-09T13:38:55+05:00", 1407.19) },
			{ kind: "session", name: "20261020_080000", summary: summary("2026-10-20T08:00:00+05:00", 610) },
		]);
		const e = readEeg(dir, "Asia/Tashkent", "2026-10-31");
		// 1407.19 / 60 = 23.4532, 610 / 60 = 10.1667. The month: 23.45 + 10.17 = 33.62, kept as 33.6
		// (tenths first would give 23.5 + 10.2 = 33.7).
		assert.deepEqual(e.recordings.map((r) => r.minutes), [23.45, 10.17]);
		assert.deepEqual([e.months, e.minutes], [["2026-10"], { session: [33.6] }]);
		const d = { ...sample(), today: "2026-10-31", eeg: e };
		const page = renderDashboard(d);
		assert.ok(page.includes('<li><span class="plan-day">пт, 9 октября 13:38</span> <span class="plan-name">сессия</span> <span class="muted">23 мин</span></li>'));
		assert.ok(page.includes("всего 34 мин."));
	});
});

// ---- the page --------------------------------------------------------------------------------------

/** A dashboard with something in every place, written by hand. */
/** The sleep block of a week with the goal 12:00 in force since the 23rd; today, the 29th, counted. */
function regimeSample(): SleepRegime {
	return {
		episodes: [
			{ start: "2026-11-28 02:10", end: "2026-11-28 11:40", nap: false },
			{ start: "2026-11-28 15:00", end: "2026-11-28 15:50", nap: true },
			{ start: "2026-11-29 01:30", end: "2026-11-29 10:20", nap: false },
		],
		goals: [{ from: "2026-11-23", time: "12:00" }],
		badGoalLines: 0,
		days: [
			{ day: "2026-11-28", onset: 490, wake: 1060, goal: "12:00", counted: true, napMinutes: 50, nightHours: 9.2 },
			{ day: "2026-11-29", onset: 450, wake: 980, goal: "12:00", counted: true, napMinutes: 0, nightHours: 8.6 },
		],
		weeks: [
			{ from: "2026-11-23", days: 2, onsetMedian: 470, wakeMedian: 1020, wakeEarliest: 980, wakeLatest: 1060, napDays: 1, shortNights: 0 },
			{ from: "2026-10-26", days: 7, onsetMedian: 300, wakeMedian: 900, wakeEarliest: 841, wakeLatest: 1199, napDays: 0, shortNights: 3 },
		],
		streak: 2,
		todayState: "counted",
		napsFrom: "2026-05-20",
	};
}

function sample(): DashboardData {
	return {
		generatedAt: "2026-11-29T04:00:00.000Z",
		today: "2026-11-29",
		timeZone: "Asia/Tashkent",
		lastGoodSync: "2026-11-29T01:00:00.000Z",
		lastFineSync: "2026-11-29T01:00:00.000Z",
		warning: null,
		night: {
			day: "2026-11-29",
			start: "2026-11-28 23:40:00",
			end: "2026-11-29 07:10:00",
			sleepH: 7.25,
			hrv: 47,
			hrvWeekly: 44,
			hrvStatus: "UNBALANCED",
			hrvLow: 38,
			hrvHigh: 52,
			restingHr: 62,
			restingHrDay: "2026-11-28",
			restingLow: 48.2,
			restingHigh: 52.6,
			bbWake: 71,
		},
		sleepRegime: regimeSample(),
		week: { workouts: 5, minutes: 234, breathing: 1 },
		plans: {
			state: "ok",
			note: "",
			items: [
				{ day: "2026-11-30", time: "07:15", category: "WORKOUT", type: "Ride", name: "Endurance", minutes: 90, load: 70.5 },
				{ day: "2026-12-01", time: null, category: "RACE_B", type: "Run", name: "", minutes: null, load: null },
			],
		},
		recovery: {
			hrvNightly: { from: "2026-11-28", values: [41, 47] },
			hrvWeekly: { from: "2026-11-28", values: [43, 44] },
			hrvLow: { from: "2026-11-28", values: [37, 38] },
			hrvHigh: { from: "2026-11-28", values: [51, 52] },
			restingHr: { from: "2026-11-27", values: [50, 62, null] },
			restingAvg7: { from: "2026-11-27", values: [50, 51.7, 52] },
			restingLow: { from: "2026-11-28", values: [48.2, 48.2] },
			restingHigh: { from: "2026-11-28", values: [52.6, 52.6] },
			sleep: { from: "2026-11-27", values: [6.5, 7.5, 7.25] },
			sleepAvg7: { from: "2026-11-27", values: [7.4, 7.4, 7.1] },
			sleepLow: { from: "2026-11-27", values: [] },
			sleepHigh: { from: "2026-11-27", values: [] },
		},
		garmin: {
			exportThrough: "2026-11-26",
			status: { days: ["2026-11-20", "2026-11-24"], values: ["PRODUCTIVE", "MAINTAINING"] },
			vo2max: { days: ["2026-11-27", "2026-11-29"], values: [45.6, 46.1] },
			race5k: { days: ["2026-11-25"], values: [1490] },
			race10k: { days: ["2026-11-25"], values: [3120] },
			fitnessAge: { days: ["2026-11-26"], values: [31.5] },
			age: { days: ["2026-11-26"], values: [40] },
		},
		volume: {
			months: ["2026-10", "2026-11"],
			sports: [...SPORTS],
			hours: { running: [3.5, 1.7], cycling: [0, 1], walking_hiking: [0, 0], swimming: [0, 0], gym: [0, 0.9], mind_body: [0, 0.8], other: [0, 0] },
			breathing: [0, 1],
			years: [
				{ year: "2026", workouts: 1234, hours: 312.4, km: 2345, km_running: 20, km_cycling: 66, km_walking: 0, breathing: 2 },
				{ year: "2025", workouts: 5, hours: 5.5, km: 63, km_running: 10, km_cycling: 30, km_walking: 8, breathing: 0 },
			],
			withStrava: true,
			excluded: 0,
			unmatched: 0,
		},
		eeg: { state: "off", note: "", recordings: [], tests: 0, unfinished: 0, months: [], minutes: {} },
	};
}

/** A dashboard of an archive that has nothing yet. */
function bare(): DashboardData {
	const series = { from: "2026-11-29", values: [] };
	const none = { days: [], values: [] };
	return {
		generatedAt: "2026-11-29T04:00:00.000Z",
		today: "2026-11-29",
		timeZone: "Asia/Tashkent",
		lastGoodSync: null,
		lastFineSync: null,
		warning: "The archive has never been synced.",
		night: null,
		sleepRegime: { episodes: [], goals: [], badGoalLines: 0, days: [], weeks: [], streak: 0, todayState: "none", napsFrom: null },
		week: { workouts: 0, minutes: 0, breathing: 0 },
		plans: { state: "off", note: "ключа intervals.icu нет, планы не запрашивались", items: [] },
		recovery: {
			hrvNightly: series,
			hrvWeekly: series,
			hrvLow: series,
			hrvHigh: series,
			restingHr: series,
			restingAvg7: series,
			restingLow: series,
			restingHigh: series,
			sleep: series,
			sleepAvg7: series,
			sleepLow: series,
			sleepHigh: series,
		},
		garmin: { exportThrough: null, status: none, vo2max: none, race5k: none, race10k: none, fitnessAge: none, age: none },
		volume: { months: [], sports: [...SPORTS], hours: Object.fromEntries(SPORTS.map((s) => [s, []])), breathing: [], years: [], withStrava: true, excluded: 0, unmatched: 0 },
		eeg: { state: "off", note: "", recordings: [], tests: 0, unfinished: 0, months: [], minutes: {} },
	};
}

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`;

describe("renderDashboard", () => {
	it("the page loads nothing: its policy allows nothing from anywhere, and it has no src=, href=, url( or link to follow", () => {
		const page = renderDashboard(sample());
		assert.ok(page.startsWith("<!doctype html>\n"));
		assert.ok(page.includes(CSP));
		assert.doesNotMatch(page, /\b(?:src|href)\s*=/i);
		assert.doesNotMatch(page, /url\(|@import|<link|<img|<iframe|<object|<embed|<form|<base/i);
		assert.deepEqual([...new Set(page.match(/\bhttps?:\/\/[^\s"'`)]*/g))], ["http://www.w3.org/2000/svg"], "the only address is the SVG namespace, which is a name, not a place");
		assert.deepEqual(page.match(/<script\b[^>]*>/g), ['<script type="application/json" id="dashboard-data">', "<script>"]);
		assert.ok(page.includes(`<script>${PAGE_SCRIPT}</script>`), "the chart script is inside the page");
		assert.ok(!PAGE_SCRIPT.toLowerCase().includes("</script"), "and nothing in it can end its element");
	});

	it("text from the data is escaped in the HTML, and the data element gives back the same object, with no '<' in its JSON", () => {
		const evil = `x</script><!--<img src=x onerror=alert(1)>"'&`;
		const escaped = "x&lt;/script&gt;&lt;!--&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;";
		const d = sample();
		d.warning = evil;
		d.night!.hrvStatus = evil;
		d.plans.items[0]!.name = evil;
		d.plans.items[0]!.type = evil;
		d.plans.items[1]!.category = evil;
		d.garmin.status.values[1] = evil;
		d.eeg = { state: "ok", note: "", recordings: [{ start: "2026-11-28 21:00", kind: evil, minutes: 5 }], tests: 0, unfinished: 0, months: ["2026-11"], minutes: { [evil]: [5] } };
		const page = renderDashboard(d);
		const json = /<script type="application\/json" id="dashboard-data">([\s\S]*?)<\/script>/.exec(page)![1]!;
		assert.ok(!json.includes("<"), "no '<' in the JSON, so nothing in it can end the element");
		assert.deepEqual(JSON.parse(json), d);
		const html = page.replace(json, "");
		assert.ok(!html.includes(evil));
		assert.doesNotMatch(html, /<img|<!--/);
		assert.equal(page.split("</script>").length - 1, 2, "two script elements, and no other end of one");
		assert.ok(html.includes(`<div class="warning">${escaped}</div>`), "the warning");
		assert.ok(html.includes(`<div class="card-line">статус: ${escaped}</div>`), "HRV's status");
		assert.ok(html.includes(`<span class="plan-name">${escaped}</span>`), "a plan's name");
		assert.ok(html.includes(`<span class="muted">${escaped}, 90 мин, нагрузка 71</span>`), "a plan's type");
		assert.ok(html.includes(`<span class="plan-name">${escaped}</span> <span class="tag">${escaped}</span>`), "a category with no name to stand in for");
		assert.ok(html.includes(`<p class="now">Сейчас: статус: ${escaped} (24 ноября);`), "a training status");
		assert.ok(html.includes(`<p class="now">Записей 1 (${escaped} 1), всего 5 мин. Последняя 28 ноября.</p>`), "a Muse recording's kind in the summary");
		assert.ok(html.includes(`<span class="plan-name">${escaped}</span> <span class="muted">5 мин</span>`), "and in the list");
	});

	it("a value named like a property of Object (constructor, __proto__, toString) has no label and is shown as itself", () => {
		const d = sample();
		d.garmin.status.values[1] = "constructor";
		d.night!.hrvStatus = "__proto__";
		d.plans.items = [
			{ day: "2026-11-30", time: null, category: "constructor", type: "__proto__", name: "", minutes: 90, load: 70.5 },
			{ day: "2026-12-01", time: null, category: "toString", type: "constructor", name: "", minutes: null, load: null },
		];
		d.eeg = {
			state: "ok",
			note: "",
			recordings: [
				{ start: "2026-11-27 21:00", kind: "__proto__", minutes: 10 },
				{ start: "2026-11-28 21:00", kind: "constructor", minutes: 20 },
			],
			tests: 0,
			unfinished: 0,
			months: ["2026-11"],
			minutes: { ["__proto__"]: [10], constructor: [20] },
		};
		const page = renderDashboard(d);
		assert.ok(page.includes('<p class="now">Сейчас: статус: constructor (24 ноября);'));
		assert.ok(page.includes('<div class="card-line">статус: __proto__</div>'));
		assert.ok(page.includes('<span class="plan-name">constructor</span> <span class="tag">constructor</span> <span class="muted">__proto__, 90 мин, нагрузка 71</span>'));
		assert.ok(page.includes('<span class="plan-name">toString</span> <span class="tag">tostring</span> <span class="muted">constructor</span>'));
		assert.ok(page.includes('<p class="now">Записей 2 (__proto__ 1, constructor 1), всего 30 мин. Последняя 28 ноября.</p>'));
		assert.ok(page.includes('<span class="plan-name">constructor</span> <span class="muted">20 мин</span></li><li><span class="plan-day">пт, 27 ноября 21:00</span> <span class="plan-name">__proto__</span>'));
		assert.doesNotMatch(page, /native code|\[object Object\]/);
	});

	it("the header names the last good sync of any kind and the last complete one when they are different runs", () => {
		const d = sample();
		d.lastFineSync = "2026-11-29T03:05:00.000Z";
		assert.ok(renderDashboard(d).includes('<div class="muted">Собрано 29 ноября в 09:00, данные обновлены 29 ноября в 08:05, полная синхронизация 29 ноября в 06:00.</div>'));
		d.lastGoodSync = null;
		assert.ok(renderDashboard(d).includes('<div class="muted">Собрано 29 ноября в 09:00, данные обновлены 29 ноября в 08:05.</div>'));
	});

	it("lastFineSync comes from the last good run of any kind, an hourly one limited with --only included; an hourly run that failed and was mended by one after it is no warning", () => {
		const b = bench();
		b.run("2026-11-28T06:30:00.000Z", "2026-11-28T06:40:00.000Z");
		const limited = (at: string, failedSteps: string[]) =>
			b.db.prepare("INSERT INTO run (started_at, finished_at, requests, errors, summary_json) VALUES (?, ?, 14, ?, ?)").run(at, at.replace(":00.000Z", ":30.000Z"), failedSteps.length, JSON.stringify({ only: ["sleep", "daily_summary"], failedSteps }));
		limited("2026-11-29T02:05:00.000Z", ["sleep"]);
		assert.match(b.collect(NOW).warning ?? "", /these steps failed: sleep/);
		limited("2026-11-29T03:05:00.000Z", []);
		const d = b.collect(NOW);
		assert.deepEqual([d.lastGoodSync, d.lastFineSync, d.warning], ["2026-11-28T06:40:00.000Z", "2026-11-29T03:05:30.000Z", null]);
		assert.ok(renderDashboard(d).includes("данные обновлены 29 ноября в 08:05, полная синхронизация 28 ноября в 11:40."));
	});

	it("a time under an hour is minutes alone; from an hour on, hours and minutes", () => {
		const d = sample();
		Object.assign(d.night!, { sleepH: 0.5 });
		d.week = { workouts: 1, minutes: 45, breathing: 0 };
		const page = renderDashboard(d);
		assert.ok(page.includes('<div class="card-title">Сон</div><div class="card-value">30 мин</div>'));
		d.night!.sleepH = 59.4 / 60;
		assert.ok(renderDashboard(d).includes('<div class="card-title">Сон</div><div class="card-value">59 мин</div>'));
		d.night!.sleepH = 59.6 / 60;
		assert.ok(renderDashboard(d).includes('<div class="card-title">Сон</div><div class="card-value">1 ч 00 мин</div>'), "59.6 minutes round to the hour");
		assert.ok(page.includes("За последние 7 дней: 1 тренировка, 45 мин."));
		d.week = { workouts: 2, minutes: 0, breathing: 0 };
		assert.ok(renderDashboard(d).includes("За последние 7 дней: 2 тренировки, 0 мин."));
	});

	it("a profile zone this Node does not know, or none: the page is made, its two times on the computer's clock", () => {
		const computer = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
		const header = `<div class="muted">Собрано ${computer.format(new Date("2026-11-29T04:00:00.000Z"))}, последняя удачная синхронизация ${computer.format(new Date("2026-11-29T01:00:00.000Z"))}.</div>`;
		for (const timeZone of ["Mars/Olympus_Mons", null]) {
			const page = renderDashboard({ ...sample(), timeZone });
			assert.ok(page.includes(header), String(timeZone));
			assert.equal(pageData(page).timeZone, timeZone);
		}
	});

	it("the cards, the plan, the week, the Garmin line and the year table show the numbers of the data", () => {
		const page = renderDashboard(sample());
		const cards = [
			'<div class="card"><div class="card-title">Сон</div><div class="card-value">7 ч 15 мин</div><div class="card-line">23:40 – 07:10</div></div>',
			'<div class="card warn"><div class="card-title">HRV за ночь</div><div class="card-value">47 мс</div><div class="card-line">статус: вне нормы</div><div class="card-line">среднее за 7 дней 44 мс</div><div class="card-line">норма по Garmin 38–52 мс</div></div>',
			'<div class="card warn"><div class="card-title">Пульс покоя</div><div class="card-value">62 уд/мин</div><div class="card-line">за 28 ноября</div><div class="card-line">обычно 48,2–52,6, сейчас выше полосы</div></div>',
			'<div class="card"><div class="card-title">Body Battery утром</div><div class="card-value">71</div><div class="card-line">из 100</div></div>',
		];
		assert.ok(page.includes(`<section class="block" data-block="today">\n<h2>Прошлая ночь и ближайшие дни</h2>\n<div class="cards">${cards.join("")}</div>`), "the four cards in their order");
		assert.ok(
			page.includes(
				'<ul class="plans"><li><span class="plan-day">пн, 30 ноября 07:15</span> <span class="plan-name">Endurance</span> <span class="muted">вело, 90 мин, нагрузка 71</span></li><li><span class="plan-day">вт, 1 декабря</span> <span class="plan-name">старт B</span> <span class="tag">старт B</span> <span class="muted">бег</span></li></ul><p class="muted">За последние 7 дней: 5 тренировок, 3 ч 54 мин, дыхательных сессий 1.</p>',
			),
		);
		assert.ok(page.includes('<div class="muted">Собрано 29 ноября в 09:00, последняя удачная синхронизация 29 ноября в 06:00.</div>'), "times in the profile's zone");
		assert.ok(page.includes('<p class="now">Сейчас: статус: поддержание (24 ноября); VO2 max 46 (29 ноября); прогноз: 5 км 24:50, 10 км 52:00; фитнес-возраст 31,5 при возрасте 40.</p>'));
		assert.ok(page.includes("Статус, прогнозы и фитнес-возраст есть только в экспорте аккаунта Garmin, здесь они по 26 ноября."));
		assert.ok(page.includes(" HRV в архиве есть с 28 ноября.</p>"));
		assert.ok(
			page.includes(
				"<tbody><tr><td>2026</td><td>1 234</td><td>312</td><td>2 345</td><td>20</td><td>66</td><td>0</td><td>2</td></tr><tr><td>2025</td><td>5</td><td>6</td><td>63</td><td>10</td><td>30</td><td>8</td><td>0</td></tr></tbody>",
			),
			"years newest first: workouts, hours, km in all, running, cycling, walking and hiking, breathing sessions",
		);
		assert.doesNotMatch(page, /class="warning"/, "no warning when there is none");

		// The other side of each comparison.
		const d = sample();
		Object.assign(d.night!, { hrvStatus: "BALANCED", restingHr: 48, restingHrDay: "2026-11-29" });
		const calm = renderDashboard(d);
		assert.ok(calm.includes('<div class="card"><div class="card-title">HRV за ночь</div><div class="card-value">47 мс</div><div class="card-line">статус: в норме</div>'));
		assert.ok(calm.includes('<div class="card"><div class="card-title">Пульс покоя</div><div class="card-value">48 уд/мин</div><div class="card-line">обычно 48,2–52,6, сейчас ниже полосы</div></div>'), "48 is below 48.2");
		for (const edge of [48.2, 52.6]) {
			d.night!.restingHr = edge;
			assert.ok(renderDashboard(d).includes('<div class="card-line">обычно 48,2–52,6, сейчас в полосе</div></div>'), `${edge}: the edges of the band are inside it`);
		}
		// Whole numbers keep their decimal.
		Object.assign(d.night!, { restingHr: 61, restingLow: 48, restingHigh: 60 });
		assert.ok(renderDashboard(d).includes('<div class="card warn"><div class="card-title">Пульс покоя</div><div class="card-value">61 уд/мин</div><div class="card-line">обычно 48,0–60,0, сейчас выше полосы</div></div>'));
	});

	it("what is missing is said in words: no night, no values, no plan, no Garmin metrics, no export, no workouts, a warning", () => {
		const page = renderDashboard(bare());
		assert.ok(page.includes('<p class="empty">В архиве ещё нет ни одной ночи.</p>'));
		assert.ok(page.includes('<p class="muted">ключа intervals.icu нет, планы не запрашивались</p><p class="muted">За последние 7 дней: тренировок нет.</p>'));
		assert.ok(page.includes('<p class="empty">Этих показателей в архиве нет. Они приходят с экспортом аккаунта Garmin: bin/archive import.</p>'));
		assert.ok(page.includes('<p class="note">VO2 max приходит из API каждый день. Статус, прогнозы и фитнес-возраст появятся после загрузки экспорта аккаунта Garmin.</p>'));
		assert.ok(page.includes('<div class="warning">The archive has never been synced.</div>'));
		assert.ok(page.includes('<div class="muted">Собрано 29 ноября в 09:00.</div>'), "no last good sync to name");
		assert.ok(!page.includes("<table"), "no year table without a workout");
		assert.ok(!page.includes("HRV в архиве есть с"));

		const d = bare();
		d.night = { ...sample().night!, start: null, end: null, sleepH: null, hrv: null, hrvWeekly: null, hrvStatus: null, hrvLow: null, hrvHigh: null, restingHr: null, restingHrDay: null, restingLow: null, restingHigh: null, bbWake: null };
		d.plans = { state: "failed", note: "intervals.icu не принял ключ (HTTP 401)", items: [] };
		d.week = { workouts: 0, minutes: 0, breathing: 3 };
		const empty = renderDashboard(d);
		for (const title of ["Сон", "HRV за ночь", "Пульс покоя", "Body Battery утром"]) {
			assert.ok(empty.includes(`<div class="card"><div class="card-title">${title}</div><div class="card-value">нет данных</div></div>`), title);
		}
		assert.ok(empty.includes('<p class="muted">intervals.icu не принял ключ (HTTP 401)</p><p class="muted">За последние 7 дней: тренировок нет, дыхательных сессий 3.</p>'));
		d.plans = { state: "ok", note: "на ближайшие 7 дней в календаре intervals.icu ничего нет", items: [] };
		assert.ok(renderDashboard(d).includes('<p class="muted">на ближайшие 7 дней в календаре intervals.icu ничего нет</p>'));
	});
});

// ---- the sleep block ---------------------------------------------------------------------------

/** HH:MM as the block keeps it: minutes from 18:00 the day before. */
const at = (time: string) => goalMinutes(time);
const NOON = [{ from: "2026-11-01", time: "12:00" }];
const regime = (b: Bench, today: string, now: string, goals: WakeGoal[] = NOON) => {
	const ro = openArchive(b.dir, { readOnly: true });
	try {
		return collectSleepRegime(ro, { today, now, goals });
	} finally {
		ro.close();
	}
};
const pick = (r: SleepRegime, ...days: string[]) =>
	Object.fromEntries(
		days.map((day) => {
			const d = r.days.find((x) => x.day === day);
			return [day, d ? { onset: d.onset, wake: d.wake, counted: d.counted } : "no row"];
		}),
	);

describe("the sleep block: goals and clock", () => {
	it("readWakeGoals takes 'YYYY-MM-DD HH:MM' a line, sorted by day; a second line for a day replaces the first; # starts a comment; a time from 18:00 on, a day or time that does not exist, or any other text is a bad line", () => {
		const dir = tempDir();
		const file = join(dir, "wake-goals");
		writeFileSync(file, "# goals\n2026-11-30 12:00\n2026-12-10 7:30   # early\n2026-12-05\t11:00\n2026-11-30 11:45\nnot a goal\n2026-02-30 10:00\n2026-12-20 18:00\n2026-12-21 9:60\n   \n");
		assert.deepEqual(readWakeGoals(file), {
			goals: [
				{ from: "2026-11-30", time: "11:45" },
				{ from: "2026-12-05", time: "11:00" },
				{ from: "2026-12-10", time: "07:30" },
			],
			bad: 4,
		});
		assert.deepEqual(readWakeGoals(join(dir, "missing")), { goals: [], bad: 0 });
	});

	it("times are minutes from 18:00 the day before: 18:00 is 0, midnight 360, noon 1080, 17:59 is 1439; clockText reads them back on a 24-hour clock", () => {
		assert.deepEqual(["18:00", "00:00", "12:00", "17:59", "12:17"].map(goalMinutes), [0, 360, 1080, 1439, 1097]);
		assert.deepEqual([0, 360, 1080, 1439, 1440, -30, 1097].map(clockText), ["18:00", "00:00", "12:00", "17:59", "18:00", "17:30", "12:17"]);
	});
});

describe("the sleep block: collectSleepRegime", () => {
	it("stretches of sleep: the night from the watch's clock, naps from GMT plus their own offset, seconds dropped; a nap without its offset, a second copy of one, and a night filed after today are left out", () => {
		const b = bench();
		b.night("2026-11-27", 2.4, {
			start: "2026-11-27T02:10:36",
			end: "2026-11-27T07:05:36",
			deep: 1,
			score: 50,
			naps: [
				{ start: "2026-11-27T08:15:59", end: "2026-11-27T11:05:59" },
				{ start: "2026-11-27T11:31:59", end: "2026-11-27T12:14:59" },
				{ start: "2026-11-27T13:20:59", end: "2026-11-27T15:00:59" },
			],
		});
		// Three hours ahead of GMT; the second nap has no offset.
		b.naps("2026-07-15", [
			{ start: "2026-07-15T14:00:00", end: "2026-07-15T15:00:00", offset: 180 },
			{ start: "2026-07-15T16:00:00", end: "2026-07-15T16:30:00", offset: null },
		]);
		b.naps("2026-11-28", [{ start: "2026-11-27T13:20:59", end: "2026-11-27T15:00:59" }]);
		b.night("2026-11-30", 7, { start: "2026-11-30T01:00:00", end: "2026-11-30T08:00:00" });
		const r = regime(b, "2026-11-29", "2026-11-29 09:00", []);
		assert.deepEqual(r.episodes, [
			{ start: "2026-07-15 14:00", end: "2026-07-15 15:00", nap: true },
			{ start: "2026-11-27 02:10", end: "2026-11-27 07:05", nap: false },
			{ start: "2026-11-27 08:15", end: "2026-11-27 11:05", nap: true },
			{ start: "2026-11-27 11:31", end: "2026-11-27 12:14", nap: true },
			{ start: "2026-11-27 13:20", end: "2026-11-27 15:00", nap: true },
		]);
		assert.equal(r.napsFrom, "2026-07-15");
		// Without a goal there is no wake-up; the night and the naps are there all the same.
		assert.deepEqual(r.days, [
			{ day: "2026-07-15", onset: null, wake: null, goal: null, counted: null, napMinutes: 60, nightHours: null },
			// 02:10 is 490 minutes after 18:00; naps of 170, 43 and 100 minutes.
			{ day: "2026-11-27", onset: 490, wake: null, goal: null, counted: null, napMinutes: 313, nightHours: 2.4 },
		]);
		assert.deepEqual(Object.keys(r.days[0]!).sort(), ["counted", "day", "goal", "napMinutes", "nightHours", "onset", "wake"], "no score, no stages");
		assert.equal(r.todayState, "none");
		assert.equal(r.streak, 0);
	});

	it("the wake-up is the end of the last stretch that began in the day (from 18:00) before the goal, when a night is among them; counted up to the goal plus 30 minutes", () => {
		const b = bench();
		// An evening nap, then the night: the night ends it.
		b.night("2026-11-21", 8, { start: "2026-11-21T01:00:00", end: "2026-11-21T09:00:00", naps: [{ start: "2026-11-20T19:00:00", end: "2026-11-20T19:40:00" }] });
		// An evening nap, then a night that began only after noon: no wake-up, though the nap began before the goal.
		b.night("2026-11-22", 4, { start: "2026-11-22T13:00:00", end: "2026-11-22T17:00:00", naps: [{ start: "2026-11-21T20:00:00", end: "2026-11-21T21:00:00" }] });
		// Begun at 17:30, before the 24th's day began: it is the 23rd's, and after the 23rd's goal.
		b.night("2026-11-24", 15.5, { start: "2026-11-23T17:30:00", end: "2026-11-24T09:00:00" });
		b.night("2026-11-25", 8.5, { start: "2026-11-25T04:00:00", end: "2026-11-25T12:30:00" });
		b.night("2026-11-26", 7.5, { start: "2026-11-26T05:00:00", end: "2026-11-26T12:31:00" });
		b.night("2026-11-27", 2.4, {
			start: "2026-11-27T02:10:36",
			end: "2026-11-27T07:05:36",
			naps: [
				{ start: "2026-11-27T08:15:59", end: "2026-11-27T11:05:59" },
				{ start: "2026-11-27T11:31:59", end: "2026-11-27T12:14:59" },
				{ start: "2026-11-27T13:20:59", end: "2026-11-27T15:00:59" },
			],
		});
		// The 28th: a nap in the evening before, then only naps after noon. No night, so no wake-up.
		b.naps("2026-11-28", [
			{ start: "2026-11-27T20:05:00", end: "2026-11-27T21:20:00" },
			{ start: "2026-11-28T13:00:00", end: "2026-11-28T15:00:00" },
		]);
		const r = regime(b, "2026-11-29", "2026-11-29 18:00");
		assert.deepEqual(pick(r, "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"), {
			"2026-11-21": { onset: at("01:00"), wake: at("09:00"), counted: true },
			"2026-11-22": { onset: at("13:00"), wake: null, counted: false },
			"2026-11-23": { onset: null, wake: null, counted: false },
			"2026-11-24": { onset: -30, wake: null, counted: false },
			"2026-11-25": { onset: at("04:00"), wake: at("12:30"), counted: true },
			"2026-11-26": { onset: at("05:00"), wake: at("12:31"), counted: false },
			// The nap that began at 11:31 is the last before noon; the one at 13:20 is daytime sleep.
			"2026-11-27": { onset: at("02:10"), wake: at("12:14"), counted: true },
			"2026-11-28": { onset: null, wake: null, counted: false },
		});
		assert.equal(r.days.find((d) => d.day === "2026-11-28")?.napMinutes, 75 + 120);
		// Today has nothing yet: open, so the count starts from yesterday, which has no night: nothing.
		assert.equal(r.todayState, "waiting");
		assert.equal(r.streak, 0);
		// Nor do days without a night go into the medians of the week.
		const week = r.weeks.find((w) => w.from === "2026-11-23")!;
		assert.deepEqual([week.wakeMedian, week.wakeEarliest, week.wakeLatest].map((v) => (v === null ? null : clockText(v))), ["12:30", "12:14", "12:31"]);
	});

	it("each day takes the goal in force on it: a later goal changes both which stretches count and the deadline", () => {
		const b = bench();
		b.night("2026-11-19", 9, { start: "2026-11-19T03:00:00", end: "2026-11-19T12:20:00" });
		b.night("2026-11-21", 7, { start: "2026-11-21T03:00:00", end: "2026-11-21T10:20:00" });
		b.night("2026-11-22", 7, { start: "2026-11-22T03:00:00", end: "2026-11-22T10:31:00" });
		b.night("2026-11-23", 6, {
			start: "2026-11-23T03:00:00",
			end: "2026-11-23T09:00:00",
			naps: [
				{ start: "2026-11-23T10:00:00", end: "2026-11-23T10:10:00" },
				{ start: "2026-11-23T10:30:00", end: "2026-11-23T11:00:00" },
			],
		});
		const r = regime(b, "2026-11-23", "2026-11-23 20:00", [
			{ from: "2026-11-01", time: "12:00" },
			{ from: "2026-11-20", time: "10:00" },
		]);
		assert.deepEqual(
			r.days.map((d) => [d.day, d.goal, d.wake === null ? null : clockText(d.wake), d.counted]),
			[
				["2026-11-19", "12:00", "12:20", true],
				["2026-11-21", "10:00", "10:20", true],
				["2026-11-22", "10:00", "10:31", false],
				// The naps began at 10:00 and 10:30, not before the goal of 10:00: daytime sleep, not the night's end.
				["2026-11-23", "10:00", "09:00", true],
			],
		);
		assert.deepEqual([r.todayState, r.streak], ["counted", 1]);
	});

	it("the count: days counted in a row up to today, or up to yesterday while today is open; a day without sleep in the archive, or one before the goal, ends it", () => {
		const build = (o: { today?: [string, string]; gap?: string; nap?: [string, string] } = {}) => {
			const b = bench();
			for (let day = "2026-11-21"; day <= "2026-11-28"; day = addDays(day, 1)) {
				if (day !== o.gap) b.night(day, 8, { start: `${day}T02:00:00`, end: `${day}T10:00:00` });
			}
			if (o.today) b.night("2026-11-29", 8, { start: `2026-11-29T${o.today[0]}:00`, end: `2026-11-29T${o.today[1]}:00` });
			if (o.nap) b.naps("2026-11-29", [{ start: `2026-11-29T${o.nap[0]}:00`, end: `2026-11-29T${o.nap[1]}:00` }]);
			return b;
		};
		const goal = [{ from: "2026-11-25", time: "12:00" }];
		const state = (b: Bench, now: string) => {
			const r = regime(b, "2026-11-29", `2026-11-29 ${now}`, goal);
			return [r.todayState, r.streak];
		};
		// The 25th to the 28th are counted; the days before the goal are not, and stop the count.
		const plain = build();
		assert.deepEqual(state(plain, "11:00"), ["waiting", 4]);
		assert.deepEqual(state(plain, "15:00"), ["waiting", 4], "no sleep in the archive yet: the watch may not have synced");
		assert.deepEqual(pick(regime(plain, "2026-11-29", "2026-11-29 11:00", goal), "2026-11-24"), { "2026-11-24": { onset: at("02:00"), wake: at("10:00"), counted: null } });
		assert.deepEqual(state(build({ today: ["03:00", "11:50"] }), "13:00"), ["counted", 5]);
		assert.deepEqual(state(build({ today: ["03:00", "12:45"] }), "13:00"), ["missed", 0]);
		assert.deepEqual(state(build({ today: ["03:00", "11:50"], gap: "2026-11-27" }), "13:00"), ["counted", 2], "the 27th has no sleep: today and the 28th");
		// Only a nap today, and no night: open, at 12:25 or long after; the night may not have synced.
		assert.deepEqual(state(build({ nap: ["12:10", "12:20"] }), "12:25"), ["waiting", 4]);
		assert.deepEqual(state(build({ nap: ["12:10", "12:20"] }), "16:00"), ["waiting", 4]);
		// A night that began after the goal is a miss once the goal plus 30 minutes has passed.
		assert.deepEqual(state(build({ today: ["12:40", "16:00"] }), "16:30"), ["missed", 0]);
		// A day without a night before today ends the count, whatever its naps.
		const napOnly = build({ gap: "2026-11-27" });
		napOnly.naps("2026-11-27", [{ start: "2026-11-26T20:00:00", end: "2026-11-26T21:00:00" }]);
		assert.deepEqual(state(napOnly, "11:00"), ["waiting", 1]);
	});

	it("weeks run Monday to Sunday, newest first: medians of falling asleep and waking up (across midnight; an even count is the mean of the middle two), the earliest and latest wake-up, days with more than 30 minutes of naps, nights under six hours", () => {
		const b = bench();
		// An evening nap and no night: a day of the week with a nap, but no wake-up for the medians.
		b.naps("2026-11-20", [{ start: "2026-11-19T20:00:00", end: "2026-11-19T21:00:00" }]);
		b.night("2026-11-21", 8, { start: "2026-11-20T23:00:00", end: "2026-11-21T07:00:00" });
		b.night("2026-11-22", 6, { start: "2026-11-22T04:00:00", end: "2026-11-22T10:00:00" });
		b.night("2026-11-23", 9.5, { start: "2026-11-22T23:30:00", end: "2026-11-23T09:00:00" });
		b.night("2026-11-24", 5.99, { start: "2026-11-24T01:30:00", end: "2026-11-24T10:00:00" });
		b.night("2026-11-25", 6, { start: "2026-11-25T02:00:00", end: "2026-11-25T12:40:00" });
		b.naps("2026-11-26", [{ start: "2026-11-26T14:00:00", end: "2026-11-26T14:31:00" }]);
		b.night("2026-11-27", 8, { start: "2026-11-27T00:00:00", end: "2026-11-27T08:00:00", naps: [{ start: "2026-11-27T15:00:00", end: "2026-11-27T15:30:00" }] });
		b.night("2026-11-29", 8, { start: "2026-11-29T03:00:00", end: "2026-11-29T11:00:00" });
		const r = regime(b, "2026-11-29", "2026-11-29 20:00");
		const t = (v: number | null) => (v === null ? null : clockText(v));
		assert.deepEqual(
			r.weeks.map((w) => ({ ...w, onsetMedian: t(w.onsetMedian), wakeMedian: t(w.wakeMedian), wakeEarliest: t(w.wakeEarliest), wakeLatest: t(w.wakeLatest) })),
			[
				// Onsets 23:30, 01:30, 02:00, 00:00, 03:00: the middle one is 01:30. Wake-ups 09:00, 10:00,
				// 12:40, 08:00, 11:00: the middle one is 10:00. The 26th has no night, and its nap began
				// after noon; 31 minutes of it count, the 27th's 30 do not. 5.99 hours is short, 6 is not.
				{ from: "2026-11-23", days: 6, onsetMedian: "01:30", wakeMedian: "10:00", wakeEarliest: "08:00", wakeLatest: "12:40", napDays: 1, shortNights: 1 },
				// 23:00 and 04:00 have 01:30 between them; 07:00 and 10:00, 08:30. The 20th's nap is not a wake-up.
				{ from: "2026-11-16", days: 3, onsetMedian: "01:30", wakeMedian: "08:30", wakeEarliest: "07:00", wakeLatest: "10:00", napDays: 1, shortNights: 0 },
			],
		);
	});
});

describe("the sleep block on the page", () => {
	const block = (page: string) => {
		const from = page.indexOf('<section class="block" data-block="sleep">');
		return page.slice(from, page.indexOf("</section>", from) + 10);
	};

	it("comes right after the first block: the count, the chart's place, the weeks newest first with their Sunday, and the note; no score, stages, sleep debt or SpO2", () => {
		const page = renderDashboard(sample());
		const s = block(page);
		assert.ok(page.indexOf('data-block="today"') < page.indexOf('data-block="sleep"') && page.indexOf('data-block="sleep"') < page.indexOf('data-block="garmin"'));
		assert.ok(s.startsWith('<section class="block" data-block="sleep">\n<div class="head"><h2>Режим сна</h2><div class="ranges" role="group" aria-label="Период"><button type="button" data-range="90" aria-pressed="true">90 дней</button>'));
		assert.ok(
			s.includes(
				'<div class="cards"><div class="card"><div class="card-title">Подъём к цели подряд</div><div class="card-value">2 дня</div><div class="card-line">цель 12:00, засчитывается до 12:30</div><div class="card-line">сегодня подъём в 10:20, засчитан</div></div></div>',
			),
		);
		assert.ok(s.includes('<h3>Сон по суткам, с 18:00 до 18:00</h3><div class="mount" id="sleep-chart"></div>'));
		assert.ok(
			s.includes(
				'<tbody><tr data-end="2026-11-29"><td>23–29 ноября 2026</td><td>2</td><td>01:50</td><td>11:00</td><td>10:20</td><td>11:40</td><td>1</td><td>0</td></tr><tr data-end="2026-11-01"><td>26 октября – 1 ноября 2026</td><td>7</td><td>23:00</td><td>09:00</td><td>08:01</td><td>13:59</td><td>0</td><td>3</td></tr></tbody>',
			),
		);
		assert.ok(s.includes("Дневной сон это то, что Garmin записал как дневной сон, в архиве он есть с 20 мая 2026.</p>"));
		for (const word of ["оценк", "стади", "глубок", "rem", "долг", "spo2", "сатурац"]) assert.ok(!s.toLowerCase().includes(word), word);
		assert.deepEqual(pageData(page).sleepRegime, regimeSample(), "the chart's numbers are in the page's data");
	});

	it("says what today is: up in time, up late, a night only after the goal, or not decided yet; the count in the right form of the word", () => {
		const d = sample();
		const line = () => /<div class="card-line">(сегодня[^<]*)<\/div>/.exec(renderDashboard(d))?.[1];
		assert.equal(line(), "сегодня подъём в 10:20, засчитан");
		Object.assign(d.sleepRegime, { todayState: "missed", streak: 0 });
		d.sleepRegime.days[1]!.wake = at("12:45");
		assert.equal(line(), "сегодня подъём в 12:45, не засчитан");
		d.sleepRegime.days[1]!.wake = null;
		assert.equal(line(), "сегодня ночной сон начался после 12:00, не засчитан");
		d.sleepRegime.todayState = "waiting";
		assert.equal(line(), "сегодня ещё не ясно: ночного сна в архиве пока нет");
		d.sleepRegime.days = [];
		assert.equal(line(), "сегодня ещё не ясно: ночного сна в архиве пока нет", "no row for today is no throw");
		for (const [n, word] of [[1, "день"], [3, "дня"], [5, "дней"], [11, "дней"], [21, "день"]] as const) {
			d.sleepRegime.streak = n;
			assert.ok(renderDashboard(d).includes(`<div class="card-value">${n} ${word}</div>`), String(n));
		}
	});

	it("before the first goal the count waits for it; without goals, a line on where to put one; bad lines of the file are counted in the note; without sleep, a line that says so", () => {
		const d = sample();
		d.sleepRegime.goals = [{ from: "2026-12-01", time: "11:30" }];
		assert.ok(block(renderDashboard(d)).includes('<div class="card-value">—</div><div class="card-line">цель 11:30 действует с 1 декабря</div>'));
		d.sleepRegime.goals = [];
		d.sleepRegime.badGoalLines = 2;
		const s = block(renderDashboard(d));
		assert.ok(s.includes('<p class="muted">Цель подъёма не задана: строка «ГГГГ-ММ-ДД ЧЧ:ММ» в data/wake-goals.</p>'));
		assert.ok(s.includes(" Строк в data/wake-goals, которые не удалось прочитать: 2.</p>"));
		d.sleepRegime.napsFrom = null;
		assert.ok(block(renderDashboard(d)).includes(" Дневного сна в архиве нет."));
		assert.ok(block(renderDashboard(bare())).includes('<p class="empty">Сна в архиве нет.</p>'));
	});

	it("nothing of Garmin's diary reaches the page: lifestyle logging, food and water logs in the archive stay out of it", () => {
		const b = cardsArchive();
		b.record("LifestyleLogging", "2026-11-28", { dailyLogList: [{ behaviourName: "Pills-marker-7741", status: "YES", calendarDate: [2026, 11, 28] }], trackedBehaviourList: [{ behaviourName: "Mood-marker-7742" }] });
		b.record("nutritionLogs", "2026-11-28", { food: "Food-marker-7743" });
		b.record("HydrationLogFile", "2026-11-28", { note: "Water-marker-7744" });
		const page = renderDashboard(b.collect(NOW, { wakeGoals: { goals: NOON, bad: 0 } }));
		for (const word of ["marker-774", "behaviour", "Lifestyle", "nutrition", "Hydration"]) assert.ok(!page.includes(word), word);
	});
});

/** Ten recordings, the last of them three days before the 29th; four tests left out. */
function museSample(): Eeg {
	return {
		state: "ok",
		note: "",
		recordings: [
			{ start: "2026-10-03 21:10", kind: "session", minutes: 45 },
			{ start: "2026-10-05 22:00", kind: "session", minutes: 30.5 },
			{ start: "2026-10-20 23:05", kind: "night", minutes: 420 },
			{ start: "2026-11-02 14:00", kind: "nap", minutes: 25 },
			{ start: "2026-11-05 07:30", kind: "session", minutes: 1 },
			{ start: "2026-11-10 03:00", kind: "lucid", minutes: 15 },
			{ start: "2026-11-12 21:00", kind: "session", minutes: 59.6 },
			{ start: "2026-11-15 21:00", kind: "meditation", minutes: 12.4 },
			{ start: "2026-11-20 06:45", kind: "session", minutes: 60 },
			{ start: "2026-11-26 21:30", kind: "session", minutes: 75.3 },
		],
		tests: 4,
		unfinished: 0,
		months: ["2026-10", "2026-11"],
		minutes: { session: [75.5, 195.9], night: [420, 0], nap: [0, 25], lucid: [0, 15], meditation: [0, 12.4] },
	};
}

describe("renderDashboard: the Muse section", () => {
	it("is not on the page when REMind's folder is not known", () => {
		const html = renderDashboard(sample()).replace(/<script\b[\s\S]*?<\/script>/g, "");
		assert.ok(!html.includes('data-block="eeg"'));
		assert.ok(!html.includes("Muse"));
		assert.ok(!html.includes("REMind"));
		assert.ok(html.includes("</section>\n\n</main>"), "the volume block is the last");
	});

	it("has the summary line, the place of the chart, the last eight recordings newest first and a note on what is read", () => {
		const d = sample();
		d.eeg = museSample();
		const page = renderDashboard(d);
		const list = [
			["чт, 26 ноября 21:30", "сессия", "1 ч 15 мин"],
			["пт, 20 ноября 06:45", "сессия", "1 ч 00 мин"],
			["вс, 15 ноября 21:00", "медитация", "12 мин"],
			["чт, 12 ноября 21:00", "сессия", "1 ч 00 мин"],
			["вт, 10 ноября 03:00", "lucid", "15 мин"],
			["чт, 5 ноября 07:30", "сессия", "1 мин"],
			["пн, 2 ноября 14:00", "дневной сон", "25 мин"],
			["вт, 20 октября 23:05", "ночь", "7 ч 00 мин"],
		]
			.map(([day, kind, time]) => `<li><span class="plan-day">${day}</span> <span class="plan-name">${kind}</span> <span class="muted">${time}</span></li>`)
			.join("");
		// 743.8 minutes in all; kinds in the order they first appear.
		const section = `<section class="block" data-block="eeg">
<h2>Muse: записи REMind</h2>
<p class="now">Записей 10 (сессия 6, ночь 1, дневной сон 1, lucid 1, медитация 1), всего 12 ч 24 мин. Последняя 26 ноября, 3 дня назад.</p>
<h3>Минуты записи в месяц</h3><div class="mount" id="eeg-minutes"></div>
<h3>Последние записи</h3><ul class="plans">${list}</ul>
<p class="note">Из папки данных REMind берутся только время начала и длительность записей, сам сигнал страница не читает. Калибровки, пробные записи и записи короче минуты (4) не считаются.</p>
</section>`;
		assert.ok(page.includes(`${section}\n</main>`), "after the volume block, the last of the page");
		assert.deepEqual(pageData(page).eeg, d.eeg, "the chart's numbers are in the page's data");
		d.eeg.tests = 0;
		assert.ok(renderDashboard(d).includes('<p class="note">Из папки данных REMind берутся только время начала и длительность записей, сам сигнал страница не читает.</p>'), "no tests, no word of them");
	});

	it("the note names how many folders have no summary.json, after the tests, and says nothing of them when there are none", () => {
		const d = sample();
		d.eeg = { ...museSample(), unfinished: 2 };
		const read = "Из папки данных REMind берутся только время начала и длительность записей, сам сигнал страница не читает.";
		assert.ok(renderDashboard(d).includes(`<p class="note">${read} Калибровки, пробные записи и записи короче минуты (4) не считаются. Папок без summary.json (запись идёт или была прервана): 2.</p>`));
		d.eeg.tests = 0;
		assert.ok(renderDashboard(d).includes(`<p class="note">${read} Папок без summary.json (запись идёт или была прервана): 2.</p>`));
		d.eeg.unfinished = 0;
		assert.ok(!renderDashboard(d).includes("Папок без summary.json"));
	});

	it("says how long ago the last recording was, in the right form of the word, and nothing for today or yesterday", () => {
		const d = sample();
		d.eeg = museSample();
		const said = (today: string) => /Последняя 26 ноября([^.]*)\./.exec(renderDashboard({ ...d, today }))?.[1];
		assert.equal(said("2026-11-26"), "");
		assert.equal(said("2026-11-27"), "");
		assert.equal(said("2026-11-28"), ", 2 дня назад");
		assert.equal(said("2026-12-01"), ", 5 дней назад");
		assert.equal(said("2026-12-07"), ", 11 дней назад");
		assert.equal(said("2026-12-17"), ", 21 день назад");
		assert.equal(said("2026-12-18"), ", 22 дня назад");
	});

	it("an empty or unreadable folder is the note alone", () => {
		const d = sample();
		d.eeg = { state: "ok", note: "записей в папке REMind нет", recordings: [], tests: 3, unfinished: 0, months: [], minutes: {} };
		assert.ok(renderDashboard(d).includes('<section class="block" data-block="eeg">\n<h2>Muse: записи REMind</h2>\n<p class="muted">записей в папке REMind нет</p>\n</section>\n</main>'));
		d.eeg = { state: "failed", note: "папку записей REMind не удалось прочитать: EACCES", recordings: [], tests: 0, unfinished: 0, months: [], minutes: {} };
		const page = renderDashboard(d);
		assert.ok(page.includes('<section class="block" data-block="eeg">\n<h2>Muse: записи REMind</h2>\n<p class="muted">папку записей REMind не удалось прочитать: EACCES</p>\n</section>\n</main>'));
		assert.ok(!page.includes('id="eeg-minutes"'));
	});
});

// ---- the command -------------------------------------------------------------------------------

const ZONE = "Asia/Tashkent";
const ATHLETE = "i42";

/** Runs the command line to its end, its fetch recorded and refused unless `events` answers it. */
function cli(args: string[], o: { env?: Record<string, string>; events?: unknown } = {}) {
	const log = join(tempDir(), "fetch.log");
	const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK, "--import", RECORDER, CLI, ...args], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			GARMIN_ARCHIVE_ONLY_UNDER: tmpdir(),
			DASHBOARD_FETCH_LOG: log,
			...(o.events !== undefined ? { DASHBOARD_EVENTS: JSON.stringify(o.events) } : {}),
			...o.env,
		},
	});
	return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, requests: requestsIn(log) };
}

/** The requests the recorder wrote down. */
const requestsIn = (log: string) =>
	existsSync(log)
		? readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { url: string; method: string; authorization: string | null; timeout: boolean })
		: [];

/**
 * An archive for the command, closed, with a good sync an hour ago and one night two days back in
 * the profile's zone (the command reads the real clock), and what `fill` puts in.
 */
function closedArchive(dir?: string, fill?: (b: Bench) => void) {
	const b = bench(ZONE, dir);
	const night = addDays(todayIn(ZONE), -2);
	b.night(night, 7.5);
	b.run(new Date(Date.now() - 2 * 3600_000).toISOString(), new Date(Date.now() - 3600_000).toISOString());
	fill?.(b);
	b.db.close();
	return { dir: b.dir, night, file: join(b.dir, "garmin.sqlite"), page: join(b.dir, "dashboard.html") };
}

const withKey = { INTERVALS_API_KEY: ICU_KEY, INTERVALS_ATHLETE_ID: ATHLETE };

describe("bin/archive dashboard through the command line", () => {
	it("--offline writes dashboard.html for the owner only, prints its path, asks nobody and leaves the archive as it was", () => {
		const a = closedArchive();
		writeFileSync(a.page, "an older page", { mode: 0o644 });
		const before = readFileSync(a.file);
		const r = cli(["dashboard", "--offline", "--data", a.dir], { env: withKey });
		assert.equal(r.code, 0, r.all);
		assert.equal(r.err, "");
		assert.equal(r.out, `dashboard: ${a.page}\n  last night ${a.night}, planned workouts not asked\n`);
		assert.equal(statSync(a.page).mode & 0o777, 0o600, "health data: for the owner only, also where an older page was readable by others");
		const html = readFileSync(a.page, "utf8");
		assert.ok(html.startsWith("<!doctype html>") && html.includes(CSP));
		const d = pageData(html);
		assert.equal(d.night?.day, a.night);
		assert.deepEqual(d.plans, { state: "off", note: "планы не запрашивались (--offline)", items: [] });
		assert.equal(d.eeg.state, "off", "no REMIND_DATA_DIR, no Muse section");
		assert.ok(!html.includes('<section class="block" data-block="eeg">'));
		assert.equal(d.volume.excluded, 0, "no dashboard-exclude, nothing left out");
		assert.deepEqual(r.requests, [], "no request at all, with the key at hand");
		assert.ok(readFileSync(a.file).equals(before), "the archive file is byte for byte the same");
		const wal = `${a.file}-wal`;
		assert.ok(!existsSync(wal) || statSync(wal).size === 0, "and nothing waits in its write-ahead log");
		assert.deepEqual(
			readdirSync(a.dir).filter((f) => !/^garmin\.sqlite(-wal|-shm)?$/.test(f)),
			["dashboard.html"],
			"no temporary file is left behind",
		);
		assert.ok(!r.all.includes(ICU_KEY) && !html.includes(ICU_KEY));
	});

	it("without --offline it asks intervals.icu once, for today to today + 6 with the key, and the plan reaches the page; the key appears nowhere", () => {
		const a = closedArchive();
		const day = todayIn(ZONE);
		const events = [
			{ start_date_local: `${addDays(day, 1)}T07:15:00`, category: "WORKOUT", type: "Ride", name: "Endurance", moving_time: 5400 },
			{ start_date_local: `${day}T18:00:00`, category: "WORKOUT", type: "Run", name: "Strides", moving_time: 1800 },
		];
		const r = cli(["dashboard", "--data", a.dir], { env: withKey, events });
		assert.equal(r.code, 0, r.all);
		assert.equal(r.out, `dashboard: ${a.page}\n  last night ${a.night}, planned workouts 2 from intervals.icu\n`);
		assert.equal(r.requests.length, 1, JSON.stringify(r.requests));
		const req = r.requests[0]!;
		const m = /^https:\/\/intervals\.icu\/api\/v1\/athlete\/i42\/events\?oldest=(\d{4}-\d\d-\d\d)&newest=(\d{4}-\d\d-\d\d)$/.exec(req.url);
		assert.ok(m, req.url);
		// The command reads the real clock: midnight in the profile's zone may pass while this runs.
		assert.ok([day, todayIn(ZONE)].includes(m[1]!), `oldest is today: ${m[1]}`);
		assert.equal(m[2], addDays(m[1]!, 6));
		assert.deepEqual({ method: req.method, authorization: req.authorization, timeout: req.timeout }, { method: "GET", authorization: basic(ICU_KEY), timeout: true });
		const html = readFileSync(a.page, "utf8");
		assert.deepEqual(
			pageData(html).plans.items.map((i) => i.name),
			["Strides", "Endurance"],
		);
		assert.ok(html.includes('<span class="plan-name">Strides</span>'));
		assert.ok(!r.all.includes(ICU_KEY) && !html.includes(ICU_KEY) && !html.includes(basic(ICU_KEY).slice(6)));
	});

	it("planned workouts that cannot be had are a note on the page and in the output, and the command still ends with exit code 0", () => {
		const a = closedArchive();
		const r = cli(["dashboard", "--data", a.dir], { env: withKey });
		assert.equal(r.code, 0, r.all);
		assert.equal(r.out, `dashboard: ${a.page}\n  last night ${a.night}, planned workouts not received (не удалось получить планы из intervals.icu: tests do not talk to the network)\n`);
		assert.equal(r.requests.length, 1);
		assert.deepEqual(pageData(readFileSync(a.page, "utf8")).plans, { state: "failed", note: "не удалось получить планы из intervals.icu: tests do not talk to the network", items: [] });

		// No key: nothing is asked, and the page says why.
		const b = closedArchive();
		const none = cli(["dashboard", "--data", b.dir]);
		assert.equal(none.code, 0, none.all);
		assert.equal(none.out, `dashboard: ${b.page}\n  last night ${b.night}, planned workouts not asked\n`);
		assert.deepEqual(none.requests, []);
		assert.deepEqual(pageData(readFileSync(b.page, "utf8")).plans, { state: "off", note: "ключа intervals.icu нет, планы не запрашивались", items: [] });
	});

	it("an option the command does not know, a switch given a value, or a second word is refused, and no page is written", () => {
		const a = closedArchive();
		const before = readFileSync(a.file);
		for (const [args, error] of [
			[["dashboard", "--offline", "--bogus"], /^error: unknown option --bogus$/m],
			[["dashboard", "--offline", "now"], /^error: unexpected argument: now$/m],
			[["dashboard", "--offline=yes"], /^error: --offline is a switch: it takes no value but true or false$/m],
		] as const) {
			const r = cli([...args, "--data", a.dir], { env: withKey });
			assert.equal(r.code, 1, `${args.join(" ")}\n${r.all}`);
			assert.match(r.err, error, args.join(" "));
			assert.equal(r.out, "", args.join(" "));
			assert.deepEqual(r.requests, []);
			assert.ok(!existsSync(a.page), args.join(" "));
		}
		assert.ok(readFileSync(a.file).equals(before));
	});

	it("the fence refuses an archive outside it, and nothing is written there", () => {
		const base = tempDir();
		const a = closedArchive(join(base, "outside"));
		const before = readFileSync(a.file);
		const r = cli(["dashboard", "--offline", "--data", a.dir], { env: { GARMIN_ARCHIVE_ONLY_UNDER: join(base, "inside") } });
		assert.equal(r.code, 1, r.all);
		assert.match(r.err, /^error: refusing to work on an archive outside .*inside: .*outside$/m);
		assert.equal(r.out, "");
		assert.ok(!existsSync(a.page));
		assert.ok(readFileSync(a.file).equals(before));
	});

	it("a folder without an archive gives the usual message, and is not created", () => {
		const dir = join(tempDir(), "no-archive-here");
		const r = cli(["dashboard", "--offline", "--data", dir]);
		assert.equal(r.code, 1, r.all);
		assert.equal(r.err, `error: There is no archive at ${join(dir, "garmin.sqlite")} yet. Run the sync first.\n`);
		assert.equal(r.out, "");
		assert.ok(!existsSync(dir));
	});

	it("the rows listed in dashboard-exclude in the data folder are left out of the page's volume and week, and the note says how many", () => {
		const day = todayIn(ZONE);
		const a = closedArchive(undefined, (b) => {
			b.types();
			b.activity(501, `${addDays(day, -1)} 08:00:00`, { type: "running", minutes: 30, km: 5 });
			b.activity(502, `${addDays(day, -2)} 08:00:00`, { type: "running", minutes: 40, km: 6 });
		});
		writeFileSync(join(a.dir, "dashboard-exclude"), "# not a workout\ngarmin:501\n");
		const r = cli(["dashboard", "--offline", "--data", a.dir]);
		assert.equal(r.code, 0, r.all);
		const html = readFileSync(a.page, "utf8");
		const d = pageData(html);
		assert.equal(d.volume.excluded, 1);
		assert.deepEqual(d.week, { workouts: 1, minutes: 40, breathing: 0 });
		assert.ok(html.includes(" Не учтены записи из списка data/dashboard-exclude: 1.</p>"));
	});

	it("the goals in wake-goals in the data folder reach the sleep block, and its bad lines are counted in the note", () => {
		const day = todayIn(ZONE);
		const yesterday = addDays(day, -1);
		const a = closedArchive(undefined, (b) => {
			b.night(yesterday, 8, { start: `${yesterday}T02:00:00`, end: `${yesterday}T10:00:00` });
		});
		writeFileSync(join(a.dir, "wake-goals"), `# up by noon\n${addDays(day, -3)} 12:00\nnoon\n`);
		const r = cli(["dashboard", "--offline", "--data", a.dir]);
		assert.equal(r.code, 0, r.all);
		const html = readFileSync(a.page, "utf8");
		const d = pageData(html);
		assert.deepEqual(d.sleepRegime.goals, [{ from: addDays(day, -3), time: "12:00" }]);
		assert.equal(d.sleepRegime.days.find((x) => x.day === yesterday)?.counted, true);
		assert.ok(html.includes(" Строк в data/wake-goals, которые не удалось прочитать: 1.</p>"));
	});

	it("after writing the page it clears dashboard.html.<pid>.tmp files of runs that are gone, and keeps those of live processes and every other file", () => {
		const a = closedArchive();
		// A process that has ended, this test's own (alive), and launchd's (alive, though no signal may be sent to it).
		const gone = spawnSync(process.execPath, ["-e", ""]).pid;
		const stale = [`dashboard.html.${gone}.tmp`, "dashboard.html.99999999.tmp"];
		const kept = [`dashboard.html.${process.pid}.tmp`, "dashboard.html.1.tmp", "dashboard.html.tmp", "dashboard.html.12x.tmp", `dashboard.html.${gone}.tmp.old`, `old-dashboard.html.${gone}.tmp`, `garmin.sqlite.${gone}.tmp`];
		for (const name of [...stale, ...kept]) writeFileSync(join(a.dir, name), "half a page");
		const r = cli(["dashboard", "--offline", "--data", a.dir]);
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(readdirSync(a.dir).filter((f) => !/^garmin\.sqlite(-wal|-shm)?$/.test(f)).sort(), ["dashboard.html", ...kept].sort());
		assert.ok(readFileSync(a.page, "utf8").startsWith("<!doctype html>"));
	});

	it("with REMIND_DATA_DIR the page has the Muse section read from that folder; empty, it has none", () => {
		const a = closedArchive();
		const day = addDays(todayIn(ZONE), -2);
		const folder = remind([
			{ kind: "session", name: "20260101_100000", summary: summary(`${day}T10:00:00+05:00`, 1800) },
			{ kind: "session", name: "20260101_110000_calibration", summary: summary(`${day}T11:00:00+05:00`, 600) },
		]);
		// On a computer in Los Angeles: the starts are on the profile's clock all the same.
		const r = cli(["dashboard", "--offline", "--data", a.dir], { env: { REMIND_DATA_DIR: folder, TZ: "America/Los_Angeles" } });
		assert.equal(r.code, 0, r.all);
		const html = readFileSync(a.page, "utf8");
		const e = pageData(html).eeg;
		assert.deepEqual({ state: e.state, recordings: e.recordings, tests: e.tests }, { state: "ok", recordings: [{ start: `${day} 10:00`, kind: "session", minutes: 30 }], tests: 1 });
		assert.ok(html.includes('<span class="plan-name">сессия</span> <span class="muted">30 мин</span>'));
		assert.ok(!html.includes("Muse-FAKE") && !r.all.includes("Muse-FAKE"));

		const none = cli(["dashboard", "--offline", "--data", a.dir], { env: { REMIND_DATA_DIR: "" } });
		assert.equal(none.code, 0, none.all);
		assert.equal(pageData(readFileSync(a.page, "utf8")).eeg.state, "off");

		// A folder that cannot be read is a note on the page, and the command still ends with exit code 0.
		const missing = cli(["dashboard", "--offline", "--data", a.dir], { env: { REMIND_DATA_DIR: join(folder, "no-such-folder") } });
		assert.equal(missing.code, 0, missing.all);
		assert.ok(readFileSync(a.page, "utf8").includes('<p class="muted">папку записей REMind не удалось прочитать: ENOENT</p>'));
	});

	it("a profile zone this Node does not know, or none: the page is made all the same, today, its two times and the Muse starts on the computer's clock", () => {
		// Noon UTC two days back is early morning in Los Angeles, 12:00 in UTC and 17:00 in Tashkent: three different starts.
		const start = Date.parse(`${addDays(todayIn("America/Los_Angeles"), -2)}T12:00:00Z`);
		const folder = remind([{ kind: "session", name: "20260101_120000", summary: summary(new Date(start).toISOString(), 1800) }]);
		const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(start);
		const p = (type: string) => parts.find((x) => x.type === type)!.value;
		const laStart = `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")}`;
		for (const zone of ["Mars/Olympus_Mons", null]) {
			const b = bench(zone);
			b.run(new Date(Date.now() - 2 * 3600_000).toISOString(), new Date(Date.now() - 3600_000).toISOString());
			b.db.close();
			const before = todayIn("America/Los_Angeles");
			const r = cli(["dashboard", "--offline", "--data", b.dir], { env: { TZ: "America/Los_Angeles", REMIND_DATA_DIR: folder } });
			assert.equal(r.code, 0, r.all);
			const html = readFileSync(join(b.dir, "dashboard.html"), "utf8");
			const d = pageData(html);
			assert.equal(d.timeZone, zone);
			assert.ok([before, todayIn("America/Los_Angeles")].includes(d.today), d.today);
			const clock = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "America/Los_Angeles" });
			assert.ok(html.includes(`<div class="muted">Собрано ${clock.format(new Date(d.generatedAt))}, последняя удачная синхронизация ${clock.format(new Date(d.lastGoodSync!))}.</div>`), String(zone));
			assert.deepEqual(d.eeg.recordings, [{ start: laStart, kind: "session", minutes: 30 }], String(zone));
			assert.ok(html.includes(` ${laStart.slice(11)}</span> <span class="plan-name">сессия</span>`), String(zone));
		}
	});

	it("while a sync holds the lock, its unfinished run is not on the page as one that did not finish", () => {
		const b = bench(ZONE);
		const hour = 3600_000;
		b.run(new Date(Date.now() - 2 * hour).toISOString(), new Date(Date.now() - hour).toISOString());
		b.run(new Date(Date.now() - 60_000).toISOString(), null);
		b.db.close();
		const page = join(b.dir, "dashboard.html");
		const idle = cli(["dashboard", "--offline", "--data", b.dir]);
		assert.equal(idle.code, 0, idle.all);
		assert.match(idle.out, /; WARNING: .*the newest run: did not finish/);
		assert.match(pageData(readFileSync(page, "utf8")).warning ?? "", /did not finish/);
		// This test's own process stands in for the sync that holds the lock.
		writeFileSync(join(b.dir, "sync.lock"), `${process.pid} ?`);
		const busy = cli(["dashboard", "--offline", "--data", b.dir]);
		assert.equal(busy.code, 0, busy.all);
		assert.doesNotMatch(busy.out, /WARNING/);
		assert.equal(pageData(readFileSync(page, "utf8")).warning, null);
	});
});

// ---- bin/archive in a project of its own --------------------------------------------------------

/**
 * A throwaway project: bin/archive and find-node.sh, the program's sources, an archive in the
 * project's own data folder (where bin/archive looks when no --data is given), and, with `env`,
 * a .env beside the project. find-node.sh finds the Node that runs this test in a home of its own.
 */
function project(o: { env?: string } = {}) {
	const tmp = tempDir("garmin-archive-dashboard-bin-");
	const root = join(tmp, "proj", "archive");
	const home = join(tmp, "home");
	const nodeDir = join(home, ".nvm", "versions", "node", "v24.0.0", "bin");
	mkdirSync(join(root, "bin"), { recursive: true });
	mkdirSync(nodeDir, { recursive: true });
	symlinkSync(process.execPath, join(nodeDir, "node"));
	for (const file of ["archive", "find-node.sh"]) cpSync(join(BIN, file), join(root, "bin", file));
	cpSync(SRC, join(root, "src"), { recursive: true });
	if (o.env !== undefined) writeFileSync(join(tmp, "proj", ".env"), o.env);
	const a = closedArchive(join(root, "data"));
	const page = join(realpathSync(root), "data", "dashboard.html");
	const run = (args: string[], extra: Record<string, string> = {}) => {
		const log = join(tmp, "fetch.log");
		rmSync(log, { force: true });
		const r = spawnSync("/bin/sh", [join(root, "bin", "archive"), ...args], {
			encoding: "utf8",
			cwd: tmp,
			timeout: 60_000,
			env: {
				PATH: "/usr/bin:/bin",
				HOME: home,
				GARMIN_ARCHIVE_ONLY_UNDER: tmp,
				// The program is started by the script: the preloads come through NODE_OPTIONS.
				NODE_OPTIONS: `--import=${JSON.stringify(NO_NETWORK)} --import=${JSON.stringify(RECORDER)}`,
				DASHBOARD_FETCH_LOG: log,
				...extra,
			},
		});
		return { code: r.status, out: r.stdout, all: `${r.error ? `${r.error.message}\n` : ""}${r.stdout}${r.stderr}`, requests: requestsIn(log) };
	};
	return { root, night: a.night, page, run };
}

describe("bin/archive dashboard, the script", () => {
	it("runs without a .env and writes the page into the project's data folder", () => {
		const p = project();
		const offline = p.run(["dashboard", "--offline"]);
		assert.equal(offline.code, 0, offline.all);
		assert.equal(offline.out, `dashboard: ${p.page}\n  last night ${p.night}, planned workouts not asked\n`);
		assert.equal(statSync(p.page).mode & 0o777, 0o600);
		assert.equal(pageData(readFileSync(p.page, "utf8")).night?.day, p.night);
		rmSync(p.page);

		// Not offline either: without the file there is no key, so nothing is asked.
		const online = p.run(["dashboard"]);
		assert.equal(online.code, 0, online.all);
		assert.equal(online.out, `dashboard: ${p.page}\n  last night ${p.night}, planned workouts not asked\n`);
		assert.deepEqual(online.requests, []);
		assert.ok(existsSync(p.page));
	});

	it("takes the intervals.icu key and REMind's data folder from the .env beside the project when there is one", () => {
		const folder = remind([{ kind: "night", name: "20260101_230000", summary: summary(`${addDays(todayIn(ZONE), -3)}T23:00:00+05:00`, 25200) }]);
		const p = project({ env: `INTERVALS_API_KEY=${ICU_KEY}\nINTERVALS_ATHLETE_ID=${ATHLETE}\nREMIND_DATA_DIR=${folder}\n` });
		const r = p.run(["dashboard"], { DASHBOARD_EVENTS: "[]" });
		assert.equal(r.code, 0, r.all);
		assert.equal(r.out, `dashboard: ${p.page}\n  last night ${p.night}, planned workouts 0 from intervals.icu\n`);
		assert.deepEqual(
			r.requests.map((q) => q.authorization),
			[basic(ICU_KEY)],
		);
		assert.ok(!r.all.includes(ICU_KEY));
		const e = pageData(readFileSync(p.page, "utf8")).eeg;
		assert.deepEqual([e.state, e.recordings.map((x) => [x.kind, x.minutes])], ["ok", [["night", 420]]]);
	});
});

// Garmin does not always send the answer that was asked for: a maintenance page
// comes with HTTP 200, a field gets another name, a path that moved answers 404,
// and "nothing for these days" looks different on every endpoint. These tests pin,
// dataset by dataset, what the archive takes for data, what it takes for
// "nothing" and what it refuses, and that what it keeps is the text Garmin sent.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { DAY_DATASETS, RANGE_DATASETS } from "../src/datasets.ts";
import { openArchive } from "../src/db.ts";
import type { GarminLike } from "../src/pacer.ts";
import { runSync, type SyncOptions } from "../src/sync.ts";
import { addDays } from "../src/util.ts";
import { _resetCachesForTests, GarminClient } from "../src/vendor/garmin.ts";
import { MemoryKV } from "../src/vendor/memory-kv.ts";
import { apiError, asFetch, type Call, FakeGarmin } from "./fake-garmin.ts";

// Nothing here may reach Garmin, even if the real client, which one test drives, stopped using the fetch it is given.
globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A temp archive, a fake Garmin and a clock that only moves when the code sleeps. */
function setup(at = "2026-11-25T20:00:00Z") {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-shapes-"));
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
	// Rows as plain objects, so whole rows can be compared.
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	return { dir, db, clock, fake, logs, run, rows, one };
}
type T = ReturnType<typeof setup>;
type Obj = Record<string, unknown>;

/** Local today in the fake's zone (Asia/Tashkent, UTC+5) at the default clock. */
const TODAY = "2026-11-26";
const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Ten days of data ending today and three activities; history starts 30 days before the first of them. */
function smallAccount(fake: FakeGarmin) {
	for (let i = 0; i < 10; i++) fake.addDay(addDays(TODAY, -i));
	fake.addActivity(101, `${addDays(TODAY, -9)} 18:15:00`);
	fake.addActivity(102, `${addDays(TODAY, -4)} 07:00:00`, { type: "road_biking", name: "Ride", distance: 40_000 });
	fake.addActivity(103, `${addDays(TODAY, -1)} 19:00:00`, { type: "breathwork", name: "Когерентность", distance: 0 });
}
/** Days from the start of history to today with smallAccount. */
const HISTORY_DAYS = 40;

/**
 * smallAccount with a history of 431 days: one more activity 400 days back, and a day of data
 * every 20 days all the way, so that every range dataset has at least five windows to ask for
 * and each of them holds something.
 */
function longAccount(fake: FakeGarmin) {
	smallAccount(fake);
	fake.addActivity(100, `${addDays(TODAY, -400)} 09:00:00`);
	for (let back = 20; back <= 420; back += 20) fake.addDay(addDays(TODAY, -back));
}
const LONG_HISTORY_DAYS = 431;
const LONG_DATA_DAYS = 31;

// The datasets, the request each one makes and the fake's store behind it are written out
// here on purpose: these tests must not take the list or the paths from the code they check.
const RANGE = ["daily_summary", "sleep", "hrv_summary", "vo2max", "body_battery"];
const ONE_DAY = ["daily_extra", "heart_rate", "hrv_readings", "spo2"];
/** A one-day dataset is asked only for the days its range dataset has data for. */
const NEEDS: Record<string, string> = { daily_extra: "daily_summary", heart_rate: "daily_summary", hrv_readings: "hrv_summary", spo2: "daily_summary" };

const asksFor: Record<string, (c: Call) => boolean> = {
	daily_summary: (c) => c.path === "/usersummary-service/v2/dailysummaries",
	sleep: (c) => c.path === "/sleep-service/sleep/dailySleepSummariesByDate",
	hrv_summary: (c) => c.path.startsWith("/hrv-service/hrv/daily/"),
	vo2max: (c) => c.path.startsWith("/metrics-service/metrics/maxmet/daily/"),
	body_battery: (c) => c.path === "/wellness-service/wellness/bodyBattery/reports/daily",
	daily_extra: (c) => c.path === "/usersummary-service/usersummary/daily",
	heart_rate: (c) => c.path === "/wellness-service/wellness/dailyHeartRate",
	hrv_readings: (c) => /^\/hrv-service\/hrv\/\d{4}-\d\d-\d\d$/.test(c.path),
	spo2: (c) => c.path.startsWith("/wellness-service/wellness/daily/spo2acclimation/"),
};
const isDetail = (c: Call) => /^\/activity-service\/activity\/\d+$/.test(c.path);
const isList = (c: Call) => c.path === "/activitylist-service/activities/search/activities";
const SNAPSHOTS: Record<string, (path: string) => boolean> = {
	settings: (p) => p === "/userprofile-service/userprofile/settings",
	hr_zones: (p) => p === "/biometric-service/heartRateZones/v2",
	activity_types: (p) => p === "/activity-service/activity/activityTypes/simple",
	fitness_age: (p) => p.startsWith("/fitnessage-service/fitnessage/v2/"),
};

const storesOf = (f: FakeGarmin): Record<string, Map<string, Obj>> => ({
	daily_summary: f.daily,
	sleep: f.sleep,
	hrv_summary: f.hrv,
	vo2max: f.vo2,
	body_battery: f.battery,
	daily_extra: f.extra,
	heart_rate: f.heart,
	hrv_readings: f.hrvReadings,
	spo2: f.spo2,
});

/** The day a one-day request asks for, and the activity a detail request asks for. */
const dayAsked = (c: Call) => String(c.params?.calendarDate ?? c.params?.date ?? c.path.slice(-10));
const idAsked = (c: Call) => Number(c.path.split("/").at(-1));
/** The days a range request asks for: its first and last day, as parameters or as the end of the path. */
type DayRange = { start: string; end: string };
const windowAsked = (c: Call): DayRange => {
	const [start, end] = c.params?.startDate === undefined ? c.path.split("/").slice(-2) : [c.params.startDate, c.params.endDate];
	return { start: String(start), end: String(end) };
};
const daysOf = (w: DayRange) => {
	const out: string[] = [];
	for (let d = w.start; d <= w.end; d = addDays(d, 1)) out.push(d);
	return out;
};
const written = (w: DayRange) => `${w.start}..${w.end}`;

const count = (t: T, sql: string, ...args: (string | number)[]) => Number(t.one(sql, ...args).n);
const rowsOf = (t: T, dataset: string) => count(t, "SELECT count(*) n FROM day_data WHERE dataset = ?", dataset);
const daysWithData = (t: T, dataset: string) => count(t, "SELECT count(*) n FROM day_data WHERE dataset = ? AND payload IS NOT NULL", dataset);
const logged = (t: T, ...parts: string[]) => t.logs.some((l) => parts.every((p) => l.includes(p)));

/** Everything but `broken`, and the one-day datasets asked by its days, is archived as on a good run. */
function restIsWhole(t: T, broken: string, when: string) {
	for (const name of [...RANGE, ...ONE_DAY]) {
		if (name === broken || NEEDS[name] === broken) continue;
		assert.equal(daysWithData(t, name), 10, `${when}: ${name} carries on`);
	}
	assert.equal(count(t, "SELECT count(*) n FROM activity WHERE file_status IS NOT 200 OR detail_status IS NOT 200"), 0, `${when}: files and details carry on`);
}

/** What Garmin sends in place of an answer while it is under maintenance: HTTP 200 and this. No endpoint's answer looks like it. */
const MAINTENANCE = { error: "maintenance" };

/**
 * From here on Garmin answers some of a dataset's requests with the maintenance object: those
 * for which `which` says so, by their place among the dataset's requests of the run (1 is the
 * first one, the newest window or day). Returns the requests refused so far.
 */
function refuse(t: T, name: string, which: (nth: number) => boolean): Call[] {
	let nth = 0;
	const refused: Call[] = [];
	t.fake.override = (c) => {
		if (!asksFor[name]!(c) || !which(++nth)) return undefined;
		refused.push(c);
		return { value: MAINTENANCE };
	};
	return refused;
}
const answerAll = (t: T) => {
	t.fake.override = () => undefined;
};

/**
 * Bodies that can come with HTTP 200 and are no endpoint's answer. The falsy ones are here
 * because only an empty body, which the client hands over as null, may ever mean "nothing".
 */
const NOT_AN_ANSWER: [string, unknown][] = [
	["an error object", { error: "maintenance" }],
	["an empty object", {}],
	["a string", "Service temporarily unavailable"],
	["an empty string", ""],
	["a number", 503],
	["zero", 0],
	["false", false],
];

/**
 * Per range dataset: answers close to its own that still are not it, and the forms in which
 * "nothing in this range" comes. On the real API an empty range of daily summaries is
 * {"data": []} and an empty HRV range is an empty body.
 */
const RANGE_SHAPES: Record<string, { wrong: [string, unknown][]; nothing: [string, unknown][] }> = {
	daily_summary: {
		wrong: [["its object with data: null", { data: null }], ["its object with the list under another name", { summaries: [] }], ["a bare list", []]],
		nothing: [["its object with an empty list", { data: [] }], ["an empty body", null]],
	},
	sleep: {
		wrong: [["the list inside an object", { data: [] }]],
		nothing: [["an empty list", []], ["an empty body", null]],
	},
	hrv_summary: {
		wrong: [["its object with hrvSummaries: null", { hrvSummaries: null }], ["its object with the list under another name", { summaries: [] }], ["a bare list", []]],
		nothing: [["an empty body", null], ["its object with an empty list", { hrvSummaries: [] }]],
	},
	vo2max: {
		wrong: [["the list inside an object", { data: [] }]],
		nothing: [["an empty list", []], ["an empty body", null]],
	},
	body_battery: {
		wrong: [["the list inside an object", { data: [] }]],
		nothing: [["an empty list", []], ["an empty body", null]],
	},
};

/** Where each range answer keeps its list of days, and the same answer around another list. */
const LIST_OF: Record<string, [(answer: any) => unknown[], (items: unknown[]) => unknown]> = {
	daily_summary: [(a) => a.data, (items) => ({ data: items })],
	sleep: [(a) => a, (items) => items],
	hrv_summary: [(a) => a?.hrvSummaries ?? [], (items) => ({ hrvSummaries: items })], // no HRV in the range is an empty body
	vo2max: [(a) => a, (items) => items],
	body_battery: [(a) => a, (items) => items],
};
/** What could stand in a list of days where an object for one day belongs. */
const STRAY_ITEMS: [string, unknown][] = [["null", null], ["a date as text", TODAY], ["a number", 7], ["a list", [1, 2]], ["a truth value", true]];

/** Midnight UTC of a day, as the fake stamps its readings. */
const ms = (day: string) => Date.parse(`${day}T00:00:00Z`);

/**
 * Per one-day dataset: the field every answer of the endpoint carries and a name it could be
 * renamed to; the forms of "nothing for this day"; and answers that hold one measurement only.
 * On the real API the daily summary, heart rate and SpO2 endpoints answer a day without data
 * with their whole object, its measurements null and calendarDate set, and the HRV endpoint
 * answers it with an empty body.
 */
const ONE_DAY_SHAPES: Record<string, { field: string; renamedTo: string; nothing: [string, (day: string) => unknown][]; barely: [string, (day: string) => Obj][] }> = {
	daily_extra: {
		field: "totalSteps",
		renamedTo: "stepCount",
		nothing: [
			["its object with every measurement null", (day) => ({ userProfileId: 7, totalKilocalories: null, activeKilocalories: null, totalSteps: null, calendarDate: day, includesWellnessData: false, minHeartRate: null, maxHeartRate: null, restingHeartRate: null, bodyBatteryHighestValue: null, bodyBatteryLowestValue: null })],
			["its object with only the date and an empty step count", (day) => ({ calendarDate: day, totalSteps: null })],
			["an empty body", () => null],
		],
		barely: [
			["a step count of zero and nothing else", (day) => ({ calendarDate: day, totalSteps: 0, totalKilocalories: null, minHeartRate: null, bodyBatteryHighestValue: null })],
			["only calories", (day) => ({ calendarDate: day, totalSteps: null, totalKilocalories: 1800 })],
			["only a lowest heart rate", (day) => ({ calendarDate: day, totalSteps: null, minHeartRate: 41 })],
			["only a highest Body Battery", (day) => ({ calendarDate: day, totalSteps: null, bodyBatteryHighestValue: 5 })],
		],
	},
	heart_rate: {
		field: "heartRateValues",
		renamedTo: "heartRateSamples",
		nothing: [
			["its object with heartRateValues null", (day) => ({ userProfilePK: 7, calendarDate: day, startTimestampGMT: `${day}T00:00:00.0`, maxHeartRate: null, minHeartRate: null, restingHeartRate: null, heartRateValues: null, heartRateValueDescriptors: null })],
			["its object with an empty list of readings", (day) => ({ calendarDate: day, heartRateValueDescriptors: [{ key: "timestamp", index: 0 }, { key: "heartrate", index: 1 }], heartRateValues: [] })],
			["an empty body", () => null],
		],
		barely: [["a single reading", (day) => ({ calendarDate: day, restingHeartRate: null, heartRateValues: [[ms(day), 61]] })]],
	},
	hrv_readings: {
		field: "hrvReadings",
		renamedTo: "hrvSamples",
		nothing: [
			["its object with an empty list of readings", (day) => ({ userProfilePk: 7, hrvSummary: { calendarDate: day, status: "NONE" }, hrvReadings: [] })],
			["its object with both parts null", () => ({ hrvSummary: null, hrvReadings: null })],
			["an empty body", () => null],
		],
		barely: [["a single reading", (day) => ({ hrvSummary: { calendarDate: day }, hrvReadings: [{ hrvValue: 30, readingTimeGMT: `${day}T00:05:00.0` }] })]],
	},
	spo2: {
		field: "averageSpO2",
		renamedTo: "meanSpO2",
		nothing: [
			["its object with every reading null", (day) => ({ userProfilePK: 7, calendarDate: day, averageSpO2: null, lowestSpO2: null, latestSpO2: null, spO2SingleValues: null, spO2HourlyAverages: null })],
			["its object with empty lists of readings", (day) => ({ calendarDate: day, averageSpO2: null, latestSpO2: null, spO2HourlyAveragesDescriptorList: [{ spo2ValueDescIndex: 0, spo2ValueDescKey: "timestamp" }], spO2SingleValues: [], spO2HourlyAverages: [] })],
			["an empty body", () => null],
		],
		barely: [
			["only an average", (day) => ({ calendarDate: day, averageSpO2: 95, latestSpO2: null })],
			["only the latest reading", (day) => ({ calendarDate: day, averageSpO2: null, latestSpO2: 94 })],
			["only single readings", (day) => ({ calendarDate: day, averageSpO2: null, latestSpO2: null, spO2SingleValues: [[ms(day), 93]] })],
			["only hourly averages", (day) => ({ calendarDate: day, averageSpO2: null, latestSpO2: null, spO2HourlyAverages: [[ms(day), 96]] })],
		],
	},
};

describe("these tests", () => {
	it("cover every dataset the archive files by day", () => {
		assert.deepEqual(RANGE_DATASETS.map((d) => d.name).sort(), [...RANGE].sort(), "a range dataset was added or dropped: give it its shapes here");
		assert.deepEqual(DAY_DATASETS.map((d) => d.name).sort(), [...ONE_DAY].sort(), "a one-day dataset was added or dropped: give it its shapes here");
		assert.deepEqual(Object.fromEntries(DAY_DATASETS.map((d) => [d.name, d.onlyDaysWith])), NEEDS);
	});
});

describe("a range answer that is not the endpoint's own", () => {
	for (const name of RANGE) {
		it(`${name}: fails that step only and writes no row for any day; every window of the history is asked for and refused`, async () => {
			for (const [what, bad] of [...NOT_AN_ANSWER, ...RANGE_SHAPES[name]!.wrong]) {
				const t = setup();
				smallAccount(t.fake);
				t.fake.override = (c) => (asksFor[name]!(c) ? { value: bad } : undefined);
				const s = await t.run();
				assert.deepEqual(s.failedSteps, [name], what);
				assert.equal(s.stoppedReason, undefined, what);
				// The 40 days of history are one window or two, depending on the dataset.
				const asked = t.fake.calls.filter(asksFor[name]!).map(windowAsked);
				assert.ok(asked.length <= 2, `${what}: ${asked.length} windows`);
				assert.deepEqual(asked.flatMap(daysOf).sort(), daysOf({ start: addDays(TODAY, -(HISTORY_DAYS - 1)), end: TODAY }), `${what}: every day of history was asked for, each once`);
				assert.equal(s.steps[name]!.requests, asked.length, what);
				assert.equal(s.steps[name]!.errors, asked.length, `${what}: every refused answer is counted`);
				const note = s.steps[name]!.note ?? "";
				assert.ok(note.startsWith(`unexpected answer shape, nothing stored: ${written(asked[0]!)}: `), `${what}: the note names the first window refused: ${note}`);
				assert.equal(/ \(and \d+ more\)$/.exec(note)?.[0], asked.length > 1 ? ` (and ${asked.length - 1} more)` : undefined, `${what}: and counts the others: ${note}`);
				for (const w of asked) assert.ok(logged(t, `${name} ${written(w)}: unexpected answer shape (`, "), nothing stored"), `${what}: ${written(w)} is in the log`);
				assert.equal(rowsOf(t, name), 0, `${what}: no row at all, neither data nor an empty day`);
				assert.equal(s.pending[name], HISTORY_DAYS, `${what}: every day of history is still to fetch`);
				assert.equal(s.errors, asked.length, `${what}: no other step had an error`);
				restIsWhole(t, name, what);

				t.fake.override = () => undefined;
				t.clock.t += HOUR;
				const again = await t.run();
				assert.deepEqual(again.failedSteps, [], what);
				assert.deepEqual(t.one("SELECT count(*) days, sum(payload IS NOT NULL) with_data FROM day_data WHERE dataset = ?", name), { days: HISTORY_DAYS, with_data: 10 }, `${what}: an hour later, with the answer right again, the whole history is fetched`);
			}
		});
	}
});

describe("a range answer with an item that is not an object", () => {
	for (const name of RANGE) {
		it(`${name}: is refused whole: the step fails and no row is written, not even for the real days beside the item`, async () => {
			const [listOf, around] = LIST_OF[name]!;
			for (const [what, stray] of STRAY_ITEMS) {
				const t = setup();
				smallAccount(t.fake);
				// Garmin's own answer, with the stray item behind the first of its days.
				const client: GarminLike = {
					get: async (path, params) => {
						const answer = await t.fake.get(path, params);
						if (!asksFor[name]!({ path, params })) return answer;
						const items = listOf(answer);
						return around([...items.slice(0, 1), stray, ...items.slice(1)]);
					},
					getBytes: (path) => t.fake.getBytes(path),
				};
				const s = await t.run({ client });
				assert.deepEqual(s.failedSteps, [name], what);
				assert.match(s.steps[name]!.note ?? "", /^unexpected answer shape, nothing stored: /, what);
				assert.equal(s.steps[name]!.errors, s.steps[name]!.requests, `${what}: every answer was refused and counted`);
				assert.equal(rowsOf(t, name), 0, `${what}: no row at all`);
				assert.equal(s.pending[name], HISTORY_DAYS, `${what}: every day of history is still to fetch`);
				restIsWhole(t, name, what);

				t.clock.t += HOUR;
				const again = await t.run();
				assert.deepEqual(again.failedSteps, [], what);
				assert.equal(daysWithData(t, name), 10, `${what}: an hour later, without the stray item, the ten days are stored`);
			}
		});
	}
});

describe("a range Garmin has nothing for", () => {
	for (const name of RANGE) {
		it(`${name}: comes as an empty body or its own empty list, and makes every day asked an empty day, counted and logged`, async () => {
			for (const [what, nothing] of RANGE_SHAPES[name]!.nothing) {
				const t = setup();
				smallAccount(t.fake);
				t.fake.override = (c) => (asksFor[name]!(c) ? { value: nothing } : undefined);
				const s = await t.run();
				assert.deepEqual(s.failedSteps, [], `${what} is an answer, not a failure`);
				assert.equal(s.errors, 0, what);
				const asked = t.fake.calls.filter(asksFor[name]!).length;
				assert.ok(asked >= 1, what);
				assert.equal(s.steps[name]!.emptyAnswers, asked, `${what}: every empty answer is counted`);
				assert.equal(t.logs.filter((l) => l.startsWith(`${name} `) && l.includes("nothing for these days")).length, asked, `${what}: and logged`);
				assert.deepEqual(
					t.one("SELECT count(*) days, sum(payload IS NULL) empty, sum(asked_count) looks FROM day_data WHERE dataset = ?", name),
					{ days: HISTORY_DAYS, empty: HISTORY_DAYS, looks: HISTORY_DAYS },
					`${what}: every day of history is an empty day, looked at once`,
				);
				assert.equal(s.pending[name], 0, `${what}: an empty day is an answer, so nothing is waiting`);
			}
		});
	}
});

describe("a one-day answer that is not the endpoint's own", () => {
	for (const name of ONE_DAY) {
		const { field, renamedTo } = ONE_DAY_SHAPES[name]!;
		it(`${name}: fails the step and marks no day empty, and three of them in a row end the step`, async () => {
			const cases: [string, (day: string, fake: FakeGarmin) => unknown][] = [
				...NOT_AN_ANSWER.map(([what, bad]): [string, () => unknown] => [what, () => bad]),
				["a list", () => []],
				[
					`the day's own object with ${field} renamed to ${renamedTo}`,
					(day, fake) => {
						const { [field]: data, ...rest } = storesOf(fake)[name]!.get(day)!;
						return { ...rest, [renamedTo]: data };
					},
				],
			];
			for (const [what, bad] of cases) {
				const t = setup();
				smallAccount(t.fake);
				t.fake.override = (c) => (asksFor[name]!(c) ? { value: bad(dayAsked(c), t.fake) } : undefined);
				const s = await t.run();
				assert.deepEqual(s.failedSteps, [name], what);
				assert.equal(s.stoppedReason, undefined, what);
				assert.deepEqual(t.fake.calls.filter(asksFor[name]!).map(dayAsked), [0, 1, 2].map((n) => addDays(TODAY, -n)), `${what}: the three newest days are asked, then the step ends`);
				assert.equal(s.steps[name]!.requests, 3, what);
				assert.equal(s.steps[name]!.errors, 3, `${what}: every refused answer is counted`);
				const note = s.steps[name]!.note ?? "";
				assert.ok(note.startsWith(`unexpected answer shape, nothing stored: asked for ${TODAY}, `), `${what}: the note names the first day refused: ${note}`);
				assert.ok(note.endsWith(" (and 2 more); stopped asking after 3 in a row"), `${what}: counts the others and says why the step ended: ${note}`);
				for (const n of [0, 1, 2]) assert.ok(logged(t, `${name} ${addDays(TODAY, -n)}: unexpected answer shape (`, "), nothing stored"), `${what}: day ${n} back is in the log`);
				assert.equal(rowsOf(t, name), 0, `${what}: no row, neither data nor an empty day`);
				assert.equal(s.pending[name], 10, `${what}: all ten days are still to fetch`);
				assert.equal(s.errors, 3, `${what}: no other step had an error`);
				restIsWhole(t, name, what);

				// Had the bad answers been taken for "nothing", the days old enough to be settled
				// would now be empty days that wait 20 hours for their second look.
				t.fake.override = () => undefined;
				t.clock.t += HOUR;
				const mark = t.fake.calls.length;
				const again = await t.run();
				assert.deepEqual(again.failedSteps, [], what);
				assert.equal(t.fake.calls.slice(mark).filter(asksFor[name]!).length, 10, `${what}: an hour later every day is asked for, none had been marked empty`);
				assert.equal(daysWithData(t, name), 10, what);
				assert.equal(again.pending[name], 0, what);
			}
		});
	}

	it("readings that are neither a list nor null are refused, not taken for an empty day", async () => {
		const cases: [string, string, (day: string) => unknown][] = [
			["heart_rate", "readings as an object keyed by time", (day) => ({ calendarDate: day, heartRateValues: { [`${day}T00:00:00.0`]: 55, [`${day}T00:02:00.0`]: 57 } })],
			["heart_rate", "a word where the readings belong", (day) => ({ calendarDate: day, heartRateValues: "unavailable" })],
			["hrv_readings", "readings as an object keyed by time", (day) => ({ hrvSummary: { calendarDate: day }, hrvReadings: { [`${day}T00:05:00.0`]: 38 } })],
			["spo2", "hourly averages as an object keyed by hour", (day) => ({ calendarDate: day, averageSpO2: null, latestSpO2: null, spO2SingleValues: null, spO2HourlyAverages: { "00": 96, "01": 95 } })],
			["spo2", "single readings as a word", (day) => ({ calendarDate: day, averageSpO2: null, latestSpO2: null, spO2SingleValues: "unavailable", spO2HourlyAverages: null })],
		];
		for (const [name, what, bad] of cases) {
			const t = setup();
			smallAccount(t.fake);
			t.fake.override = (c) => (asksFor[name]!(c) ? { value: bad(dayAsked(c)) } : undefined);
			const s = await t.run();
			assert.equal(rowsOf(t, name), 0, `${name}, ${what}: no row, least of all an empty day`);
			assert.deepEqual(s.failedSteps, [name], `${name}, ${what}`);
		}
	});
});

describe("one refused answer among good ones", () => {
	for (const name of RANGE) {
		it(`${name}: writes nothing for its window, counts one error and fails the step, and the windows behind it are asked and stored in the same run`, async () => {
			const t = setup();
			longAccount(t.fake);
			const store = storesOf(t.fake)[name]!;
			const refused = refuse(t, name, (nth) => nth === 2);
			const s = await t.run();
			assert.equal(refused.length, 1);
			const w = windowAsked(refused[0]!);
			const asked = t.fake.calls.filter(asksFor[name]!).map(windowAsked);
			assert.ok(asked.length >= 5, "the history is long enough for five windows");
			assert.deepEqual(asked.flatMap(daysOf).sort(), daysOf({ start: addDays(TODAY, -(LONG_HISTORY_DAYS - 1)), end: TODAY }), "every window behind the refused one was asked for");
			assert.deepEqual(s.failedSteps, [name]);
			assert.equal(s.stoppedReason, undefined);
			assert.equal(s.steps[name]!.requests, asked.length);
			assert.equal(s.steps[name]!.errors, 1, "one refused answer is one error");
			assert.equal(s.errors, 1, "and the only one of the run");
			const note = s.steps[name]!.note ?? "";
			assert.match(note, /^unexpected answer shape, nothing stored: \d{4}-\d\d-\d\d\.\.\d{4}-\d\d-\d\d: [^;()]+$/, "the note names the window and what was wrong with the answer, and nothing else");
			assert.ok(note.startsWith(`unexpected answer shape, nothing stored: ${written(w)}: `), note);
			assert.ok(logged(t, `${name} ${written(w)}: unexpected answer shape (`, "), nothing stored"), "the refused window is in the log");
			assert.ok(logged(t, `${name}: ${note}`), "and so is the note");

			const inWindow = [...store.keys()].filter((day) => day >= w.start && day <= w.end);
			assert.ok(inWindow.length >= 1, "Garmin has data in the window it refused");
			assert.equal(count(t, "SELECT count(*) n FROM day_data WHERE dataset = ? AND day BETWEEN ? AND ?", name, w.start, w.end), 0, "no row for any day of the refused window, neither data nor an empty day");
			assert.equal(rowsOf(t, name), LONG_HISTORY_DAYS - daysOf(w).length, "every other day of history has its row");
			assert.equal(daysWithData(t, name), LONG_DATA_DAYS - inWindow.length, "and its data, back to the oldest window");
			const oldest = addDays(TODAY, -420);
			assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, oldest).payload, JSON.stringify(store.get(oldest)));
			assert.equal(s.pending[name], daysOf(w).length, "the days of the refused window are still to fetch");
			for (const other of RANGE) if (other !== name) assert.equal(daysWithData(t, other), LONG_DATA_DAYS, `${other} carries on`);
			assert.equal(count(t, "SELECT count(*) n FROM activity WHERE file_status IS NOT 200 OR detail_status IS NOT 200"), 0, "files and details carry on");

			// An hour later the window is asked again, next to the newest one, whose days are still young. Refused once more, it stays open.
			t.fake.override = (c) => (asksFor[name]!(c) && written(windowAsked(c)) === written(w) ? { value: MAINTENANCE } : undefined);
			t.clock.t += HOUR;
			let mark = t.fake.calls.length;
			const still = await t.run();
			assert.deepEqual(t.fake.calls.slice(mark).filter(asksFor[name]!).map(windowAsked), [asked[0], w], "the refused window is asked again on the next run");
			assert.deepEqual(still.failedSteps, [name], "refused again, the step fails again");
			assert.equal(still.steps[name]!.note, note);
			assert.equal(still.pending[name], daysOf(w).length, "and still nothing is written for it");

			// Another hour later Garmin answers properly.
			answerAll(t);
			t.clock.t += HOUR;
			mark = t.fake.calls.length;
			const again = await t.run();
			assert.deepEqual(again.failedSteps, []);
			assert.equal(again.errors, 0);
			assert.deepEqual(t.fake.calls.slice(mark).filter(asksFor[name]!).map(windowAsked), [asked[0], w], "and again on the run after");
			for (const day of inWindow) assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, day).payload, JSON.stringify(store.get(day)), `${day} is stored`);
			assert.deepEqual(t.one("SELECT count(*) days, sum(payload IS NOT NULL) with_data FROM day_data WHERE dataset = ?", name), { days: LONG_HISTORY_DAYS, with_data: LONG_DATA_DAYS });
			assert.equal(again.pending[name], 0);
		});
	}

	for (const name of ONE_DAY) {
		it(`${name}: writes nothing for its day, counts one error and fails the step, and the days behind it are asked and stored in the same run`, async () => {
			const t = setup();
			smallAccount(t.fake);
			const store = storesOf(t.fake)[name]!;
			// The sixth day asked: old enough to be final once stored, so only the missing row can bring it back.
			const day = addDays(TODAY, -5);
			const refused = refuse(t, name, (nth) => nth === 6);
			const s = await t.run();
			assert.deepEqual(refused.map(dayAsked), [day]);
			assert.deepEqual(t.fake.calls.filter(asksFor[name]!).map(dayAsked), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => addDays(TODAY, -n)), "the four days behind the refused one are asked for");
			assert.deepEqual(s.failedSteps, [name]);
			assert.equal(s.stoppedReason, undefined);
			assert.equal(s.steps[name]!.requests, 10);
			assert.equal(s.steps[name]!.errors, 1, "one refused answer is one error");
			assert.equal(s.errors, 1, "and the only one of the run");
			const note = s.steps[name]!.note ?? "";
			assert.match(note, /^unexpected answer shape, nothing stored: [^;()]+$/, "the note says what was wrong with the answer, and nothing else");
			assert.ok(note.includes(`asked for ${day}`) && note.includes(ONE_DAY_SHAPES[name]!.field), `the note names the day and the field that was missing: ${note}`);
			assert.ok(logged(t, `${name} ${day}: unexpected answer shape (`, "), nothing stored"), "the refused day is in the log");
			assert.ok(logged(t, `${name}: ${note}`), "and so is the note");

			assert.equal(count(t, "SELECT count(*) n FROM day_data WHERE dataset = ? AND day = ?", name, day), 0, "no row for the refused day, neither data nor an empty day");
			for (const [other, object] of store) {
				if (other !== day) assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, other).payload, JSON.stringify(object), `${other} is stored`);
			}
			assert.equal(rowsOf(t, name), 9);
			assert.equal(s.pending[name], 1, "the refused day is still to fetch");
			restIsWhole(t, name, "with one refused answer");

			// An hour later the day is asked again, next to the four that are still young. Refused once more, it stays open.
			const dueNow = [0, 1, 2, 3, 5].map((n) => addDays(TODAY, -n));
			t.fake.override = (c) => (asksFor[name]!(c) && dayAsked(c) === day ? { value: MAINTENANCE } : undefined);
			t.clock.t += HOUR;
			let mark = t.fake.calls.length;
			const still = await t.run();
			assert.deepEqual(t.fake.calls.slice(mark).filter(asksFor[name]!).map(dayAsked), dueNow, "the refused day is asked again on the next run");
			assert.deepEqual(still.failedSteps, [name], "refused again, the step fails again");
			assert.equal(still.steps[name]!.note, note);
			assert.equal(rowsOf(t, name), 9, "and still nothing is written for it");

			// Another hour later Garmin answers properly.
			answerAll(t);
			t.clock.t += HOUR;
			mark = t.fake.calls.length;
			const again = await t.run();
			assert.deepEqual(again.failedSteps, []);
			assert.equal(again.errors, 0);
			assert.deepEqual(t.fake.calls.slice(mark).filter(asksFor[name]!).map(dayAsked), dueNow, "and again on the run after");
			assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, day).payload, JSON.stringify(store.get(day)));
			assert.equal(daysWithData(t, name), 10);
			assert.equal(again.pending[name], 0);
		});
	}
});

describe("a refused answer in a step that then ends for another reason", () => {
	for (const name of [...RANGE, ...ONE_DAY]) {
		it(`${name}: is still said in the step's note, before the reason the step ended`, async () => {
			const t = setup();
			longAccount(t.fake);
			// The second request of the step is refused, and every request behind it fails.
			const refused = refuse(t, name, (nth) => nth === 2);
			t.fake.fail = (c) => (asksFor[name]!(c) && refused.length > 0 ? apiError(400, c.path) : undefined);
			const s = await t.run();
			assert.equal(t.fake.calls.filter(asksFor[name]!).length, 5, "one good answer, one refused, three failed requests");
			assert.ok(s.failedSteps.includes(name));
			assert.equal(s.stoppedReason, undefined);
			const note = s.steps[name]!.note ?? "";
			const where = RANGE.includes(name) ? `${written(windowAsked(refused[0]!))}: ` : `asked for ${dayAsked(refused[0]!)}, `;
			assert.ok(note.startsWith(`unexpected answer shape, nothing stored: ${where}`), `the refused answer comes first: ${note}`);
			assert.match(note, /[^;()]; step ended early: 3 requests in a row failed, /, "then the failed requests, and no word of refused answers in a row");
			assert.equal(s.steps[name]!.errors, 4, "one refused answer and three failed requests");
		});
	}
});

describe("three refused answers in a row", () => {
	for (const name of RANGE) {
		it(`${name}: end the step, the window behind them is not asked for, and the note says so`, async () => {
			const t = setup();
			longAccount(t.fake);
			// Everything but the newest window is refused, however many windows there are.
			const refused = refuse(t, name, (nth) => nth >= 2);
			const s = await t.run();
			const asked = t.fake.calls.filter(asksFor[name]!).map(windowAsked);
			assert.equal(asked.length, 4, "one good window, three refused ones, and the fifth is not asked for");
			assert.equal(refused.length, 3);
			assert.deepEqual(s.failedSteps, [name]);
			assert.equal(s.stoppedReason, undefined, "the step ends, the run goes on");
			assert.equal(s.steps[name]!.requests, 4);
			assert.equal(s.steps[name]!.errors, 3, "each refused answer is counted");
			assert.equal(s.errors, 3);
			const note = s.steps[name]!.note ?? "";
			assert.ok(note.startsWith(`unexpected answer shape, nothing stored: ${written(asked[1]!)}: `), `the note names the first window refused: ${note}`);
			assert.ok(note.endsWith(" (and 2 more); stopped asking after 3 in a row"), `counts the others and says why the step ended: ${note}`);
			for (const w of asked.slice(1)) assert.ok(logged(t, `${name} ${written(w)}: unexpected answer shape (`, "), nothing stored"), `${written(w)} is in the log`);
			assert.deepEqual(
				t.one("SELECT count(*) days, min(day) first FROM day_data WHERE dataset = ?", name),
				{ days: daysOf(asked[0]!).length, first: asked[0]!.start },
				"only the days of the good window have rows",
			);
			assert.equal(s.pending[name], LONG_HISTORY_DAYS - daysOf(asked[0]!).length);
			for (const other of RANGE) if (other !== name) assert.equal(daysWithData(t, other), LONG_DATA_DAYS, `${other} carries on`);
			assert.equal(count(t, "SELECT count(*) n FROM activity WHERE file_status IS NOT 200 OR detail_status IS NOT 200"), 0, "files and details carry on");

			answerAll(t);
			t.clock.t += HOUR;
			const again = await t.run();
			assert.deepEqual(again.failedSteps, []);
			assert.deepEqual(t.one("SELECT count(*) days, sum(payload IS NOT NULL) with_data FROM day_data WHERE dataset = ?", name), { days: LONG_HISTORY_DAYS, with_data: LONG_DATA_DAYS }, "an hour later, with the answers right again, the whole history is fetched");
		});

		it(`${name}: a good answer between refused ones starts the count again, so two and two do not end the step`, async () => {
			const t = setup();
			longAccount(t.fake);
			const refusedCalls = refuse(t, name, (nth) => [1, 2, 4, 5].includes(nth));
			const s = await t.run();
			const refused = refusedCalls.map(windowAsked);
			const asked = t.fake.calls.filter(asksFor[name]!).map(windowAsked);
			assert.deepEqual(asked.flatMap(daysOf).sort(), daysOf({ start: addDays(TODAY, -(LONG_HISTORY_DAYS - 1)), end: TODAY }), "every window was asked for");
			assert.equal(refused.length, 4);
			assert.deepEqual(s.failedSteps, [name]);
			assert.equal(s.steps[name]!.errors, 4);
			assert.equal(s.steps[name]!.requests, asked.length);
			const note = s.steps[name]!.note ?? "";
			assert.ok(note.startsWith(`unexpected answer shape, nothing stored: ${written(refused[0]!)}: `), note);
			assert.ok(note.endsWith(" (and 3 more)"), `four refused answers and no word of stopping: ${note}`);
			const refusedDays = refused.flatMap(daysOf);
			assert.equal(rowsOf(t, name), LONG_HISTORY_DAYS - refusedDays.length, "every day outside the four refused windows has its row");
			assert.equal(count(t, "SELECT count(*) n FROM day_data WHERE dataset = ? AND day BETWEEN ? AND ?", name, asked[2]!.start, asked[2]!.end), daysOf(asked[2]!).length, "the window between them is stored");
			assert.equal(count(t, `SELECT count(*) n FROM day_data WHERE dataset = ? AND day IN (${refusedDays.map(() => "?").join(", ")})`, name, ...refusedDays), 0, "and no day of a refused one");
		});
	}

	for (const name of ONE_DAY) {
		it(`${name}: end the step, the day behind them is not asked for, and the note says so`, async () => {
			const t = setup();
			smallAccount(t.fake);
			// Everything from the sixth day on is refused.
			const refused = refuse(t, name, (nth) => nth >= 6);
			const s = await t.run();
			assert.deepEqual(t.fake.calls.filter(asksFor[name]!).map(dayAsked), [0, 1, 2, 3, 4, 5, 6, 7].map((n) => addDays(TODAY, -n)), "five good days, three refused ones, and the ninth is not asked for");
			assert.equal(refused.length, 3);
			assert.deepEqual(s.failedSteps, [name]);
			assert.equal(s.stoppedReason, undefined, "the step ends, the run goes on");
			assert.equal(s.steps[name]!.requests, 8);
			assert.equal(s.steps[name]!.errors, 3, "each refused answer is counted");
			assert.equal(s.errors, 3);
			const note = s.steps[name]!.note ?? "";
			assert.ok(note.startsWith(`unexpected answer shape, nothing stored: asked for ${addDays(TODAY, -5)}, `), `the note names the first day refused: ${note}`);
			assert.ok(note.endsWith(" (and 2 more); stopped asking after 3 in a row"), `counts the others and says why the step ended: ${note}`);
			for (const n of [5, 6, 7]) assert.ok(logged(t, `${name} ${addDays(TODAY, -n)}: unexpected answer shape (`, "), nothing stored"), `day ${n} back is in the log`);
			assert.deepEqual(t.rows("SELECT day FROM day_data WHERE dataset = ? ORDER BY day DESC", name).map((r) => r.day), [0, 1, 2, 3, 4].map((n) => addDays(TODAY, -n)), "only the five good days have rows");
			assert.equal(s.pending[name], 5);
			restIsWhole(t, name, "with three refused answers in a row");

			answerAll(t);
			t.clock.t += HOUR;
			const again = await t.run();
			assert.deepEqual(again.failedSteps, []);
			assert.equal(daysWithData(t, name), 10, "an hour later, with the answers right again, every day is fetched");
		});

		it(`${name}: a good answer between refused ones starts the count again, so two and two do not end the step`, async () => {
			const t = setup();
			smallAccount(t.fake);
			const refused = refuse(t, name, (nth) => [4, 5, 7, 8].includes(nth));
			const s = await t.run();
			assert.equal(t.fake.calls.filter(asksFor[name]!).length, 10, "all ten days were asked for");
			assert.deepEqual(refused.map(dayAsked), [3, 4, 6, 7].map((n) => addDays(TODAY, -n)));
			assert.deepEqual(s.failedSteps, [name]);
			assert.equal(s.steps[name]!.errors, 4);
			const note = s.steps[name]!.note ?? "";
			assert.ok(note.startsWith(`unexpected answer shape, nothing stored: asked for ${addDays(TODAY, -3)}, `), note);
			assert.ok(note.endsWith(" (and 3 more)"), `four refused answers and no word of stopping: ${note}`);
			assert.deepEqual(t.rows("SELECT day FROM day_data WHERE dataset = ? AND payload IS NOT NULL ORDER BY day DESC", name).map((r) => r.day), [0, 1, 2, 5, 8, 9].map((n) => addDays(TODAY, -n)), "the day between them and the days behind them are stored");
			assert.equal(rowsOf(t, name), 6, "and no refused day has a row");
		});
	}
});

describe("a day Garmin has nothing for", () => {
	for (const name of ONE_DAY) {
		it(`${name}: comes as an empty body or the endpoint's own object without measurements, and is counted in emptyAnswers`, async () => {
			for (const [what, nothing] of ONE_DAY_SHAPES[name]!.nothing) {
				const t = setup();
				smallAccount(t.fake);
				t.fake.override = (c) => (asksFor[name]!(c) ? { value: nothing(dayAsked(c)) } : undefined);
				const s = await t.run();
				assert.deepEqual(s.failedSteps, [], `${what} is an answer, not a failure`);
				assert.equal(s.errors, 0, what);
				assert.equal(s.steps[name]!.requests, 10, what);
				assert.equal(s.steps[name]!.emptyAnswers, 10, `${what}: each of the ten answers is counted as empty`);
				assert.deepEqual(
					t.one("SELECT count(*) days, sum(payload IS NULL) empty, sum(asked_count) looks FROM day_data WHERE dataset = ?", name),
					{ days: 10, empty: 10, looks: 10 },
					`${what}: ten empty days, each looked at once`,
				);
				assert.equal(s.pending[name], 0, `${what}: an empty day is an answer, so nothing is waiting`);
				restIsWhole(t, name, what);
			}
		});
	}
});

describe("a day with a single measurement", () => {
	for (const name of ONE_DAY) {
		it(`${name}: is data, whichever measurement it is`, async () => {
			for (const [what, barely] of ONE_DAY_SHAPES[name]!.barely) {
				const t = setup();
				smallAccount(t.fake);
				t.fake.override = (c) => (asksFor[name]!(c) ? { value: barely(dayAsked(c)) } : undefined);
				const s = await t.run();
				assert.deepEqual(s.failedSteps, [], what);
				assert.equal(s.steps[name]!.emptyAnswers, undefined, `${what}: not one answer was taken for an empty day`);
				for (const day of [TODAY, addDays(TODAY, -9)]) {
					assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, day).payload, JSON.stringify(barely(day)), `${what}: ${day} is stored as sent`);
				}
				assert.equal(daysWithData(t, name), 10, what);
			}
		});
	}
});

describe("HTTP 404 from an endpoint where Garmin documents none", () => {
	for (const name of ONE_DAY) {
		it(`${name}: is a failed request, not an empty day: nothing written, nothing touched, three in a row end the step`, async () => {
			const t = setup();
			smallAccount(t.fake);
			const store = storesOf(t.fake)[name]!;
			const notFound = (c: Call) => (asksFor[name]!(c) ? apiError(404, c.path) : undefined);
			const askedSince = (mark: number) => t.fake.calls.slice(mark).filter(asksFor[name]!).map(dayAsked);
			const newestThree = [0, 1, 2].map((n) => addDays(TODAY, -n));

			// An archive that has nothing yet for this dataset.
			t.fake.fail = notFound;
			const first = await t.run();
			assert.deepEqual(first.failedSteps, [name]);
			assert.equal(first.stoppedReason, undefined);
			assert.deepEqual(askedSince(0), newestThree, "three requests, none of them tried twice, then the step ends");
			assert.equal(first.steps[name]!.errors, 3, "every failed request is counted");
			assert.match(first.steps[name]!.note ?? "", /3 requests in a row failed/);
			assert.ok(logged(t, name, TODAY, "HTTP 404") && logged(t, name, addDays(TODAY, -1), "HTTP 404"), "each failed request is logged with the day and the status");
			assert.equal(rowsOf(t, name), 0, "no row: a 404 is not an empty day");
			assert.equal(first.pending[name], 10, "all ten days are still to fetch");
			restIsWhole(t, name, "while the endpoint answers 404");

			t.fake.fail = () => undefined;
			t.clock.t += HOUR;
			const second = await t.run();
			assert.deepEqual(second.failedSteps, []);
			assert.equal(daysWithData(t, name), 10, "everything is fetched once the endpoint is back");

			// Ten days on, the four days last fetched while young are due again. A 404 taken for
			// "nothing" would be the late look they are waiting for, and settle them unseen.
			const stored = () => JSON.stringify(t.rows("SELECT day, payload, sha256, asked_count, first_fetched_at, fetched_at, changed_at FROM day_data WHERE dataset = ? ORDER BY day", name));
			const before = stored();
			t.clock.t += 10 * DAY;
			t.fake.fail = notFound;
			let mark = t.fake.calls.length;
			const third = await t.run();
			assert.deepEqual(third.failedSteps, [name]);
			assert.deepEqual(askedSince(mark), newestThree);
			assert.equal(third.steps[name]!.errors, 3);
			assert.equal(stored(), before, "no stored day moved: not its payload, not its fetched_at");

			// Back again, with data that reached Garmin late for the newest of those days.
			const late = { ...store.get(TODAY)!, arrivedLate: true };
			store.set(TODAY, late);
			t.fake.fail = () => undefined;
			t.clock.t += HOUR;
			mark = t.fake.calls.length;
			const fourth = await t.run();
			assert.deepEqual(fourth.failedSteps, []);
			assert.deepEqual(askedSince(mark), [0, 1, 2, 3].map((n) => addDays(TODAY, -n)), "every day that was waiting for its late look gets it");
			assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, TODAY).payload, JSON.stringify(late), "and the late data is in the archive");
		});
	}

	for (const name of RANGE) {
		it(`${name}: is a failed request, not an empty range: nothing written, nothing touched, three in a row end the step`, async () => {
			const t = setup();
			smallAccount(t.fake);
			// An activity 200 days back makes history long enough for three windows of the widest range dataset.
			t.fake.addActivity(100, `${addDays(TODAY, -200)} 09:00:00`);
			const historyDays = 231;
			const store = storesOf(t.fake)[name]!;
			const notFound = (c: Call) => (asksFor[name]!(c) ? apiError(404, c.path) : undefined);
			const askedSince = (mark: number) => t.fake.calls.slice(mark).filter(asksFor[name]!).length;

			// An archive that has nothing yet for this dataset.
			t.fake.fail = notFound;
			const first = await t.run();
			assert.deepEqual(first.failedSteps, [name]);
			assert.equal(first.stoppedReason, undefined);
			assert.equal(askedSince(0), 3, "three windows, none of them tried twice, then the step ends");
			assert.equal(first.steps[name]!.errors, 3, "every failed request is counted");
			assert.match(first.steps[name]!.note ?? "", /3 requests in a row failed/);
			assert.ok(logged(t, `${name} `, `..${TODAY}: `, "HTTP 404"), "the failed request is logged with the days asked and the status");
			assert.equal(rowsOf(t, name), 0, "no row: a 404 is not an empty range");
			assert.equal(first.pending[name], historyDays, "every day of history is still to fetch");
			restIsWhole(t, name, "while the endpoint answers 404");

			t.fake.fail = () => undefined;
			t.clock.t += HOUR;
			const second = await t.run();
			assert.deepEqual(second.failedSteps, []);
			assert.deepEqual(t.one("SELECT count(*) days, sum(payload IS NOT NULL) with_data FROM day_data WHERE dataset = ?", name), { days: historyDays, with_data: 10 }, "everything is fetched once the endpoint is back");

			// Ten days on every window is due again: the young days for their late look, the empty
			// ones for their second. A 404 taken for "nothing" would be both.
			const stored = () => JSON.stringify(t.rows("SELECT day, payload, sha256, asked_count, first_fetched_at, fetched_at, changed_at FROM day_data WHERE dataset = ? ORDER BY day", name));
			const before = stored();
			t.clock.t += 10 * DAY;
			t.fake.fail = notFound;
			const mark = t.fake.calls.length;
			const third = await t.run();
			assert.deepEqual(third.failedSteps, [name]);
			assert.equal(askedSince(mark), 3);
			assert.equal(third.steps[name]!.errors, 3);
			assert.equal(stored(), before, "no row was added and none moved: not its payload, not its fetched_at, not its count of looks");

			// Back again, with data that reached Garmin late for yesterday.
			const day = addDays(TODAY, -1);
			const late = { ...store.get(day)!, arrivedLate: true };
			store.set(day, late);
			t.fake.fail = () => undefined;
			t.clock.t += HOUR;
			const fourth = await t.run();
			assert.deepEqual(fourth.failedSteps, []);
			assert.equal(fourth.pending[name], 0, "every day of history, the ten new ones included, has its row");
			assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, day).payload, JSON.stringify(late), "and the late data is in the archive");
		});
	}

	it("through the real client: its 404 is a failed request whatever its message says, and its empty body (HTTP 204) is an empty day, or a detail Garmin did not give", async () => {
		_resetCachesForTests();
		const t = setup();
		smallAccount(t.fake);
		const client = new GarminClient({ apiKey: "GCDC_shapes-test-key", kv: new MemoryKV(), fetch: asFetch(t.fake).fetch }) as GarminLike;
		// The fake has no HRV readings for one night and no detail for one activity: both go out as HTTP 204 without a body.
		const quiet = addDays(TODAY, -2);
		t.fake.hrvReadings.delete(quiet);
		t.fake.override = (c) => (isDetail(c) && idAsked(c) === 102 ? { value: null } : undefined);
		// The client's own text for a 404 says "there is simply no data for it". For these two endpoints that is not so.
		t.fake.fail = (c) => (asksFor.sleep!(c) || asksFor.heart_rate!(c) ? apiError(404, c.path) : undefined);
		const s = await t.run({ client });
		assert.equal(s.stoppedReason, undefined);
		assert.deepEqual(s.failedSteps, ["sleep", "activity_details", "heart_rate"]);
		assert.equal(rowsOf(t, "sleep") + rowsOf(t, "heart_rate"), 0, "a 404 writes no row, neither data nor an empty day");
		assert.equal(t.fake.calls.filter(asksFor.heart_rate!).length, 3, "three in a row end the step");
		assert.equal(s.steps.sleep!.errors + s.steps.heart_rate!.errors, 5, "the two windows of sleep and the three days of heart rate");
		assert.ok(logged(t, "sleep ", "HTTP 404") && logged(t, "heart_rate ", "HTTP 404"), "logged with the status");

		assert.deepEqual(t.one("SELECT payload, asked_count FROM day_data WHERE dataset = 'hrv_readings' AND day = ?", quiet), { payload: null, asked_count: 1 }, "the empty body is an empty day");
		assert.equal(s.steps.hrv_readings!.emptyAnswers, 1);
		assert.equal(daysWithData(t, "hrv_readings"), 9);
		assert.equal(s.steps.hrv_readings!.errors, 0, "and no error");
		assert.deepEqual(t.one("SELECT detail_status, detail_json, detail_attempts FROM activity WHERE activity_id = 102"), { detail_status: 204, detail_json: null, detail_attempts: 1 }, "the empty body is a detail Garmin did not give: status 204, one look");
		assert.equal(s.steps.activity_details!.errors, 1, "which is an error");
		assert.equal(s.steps.activity_details!.note, "Garmin did not give the detail of activity 102; asked again later", "and fails the step");
		assert.equal(count(t, "SELECT count(*) n FROM activity WHERE detail_status = 200"), 2, "the other two details are stored");
		assert.equal(s.errors, 6);
	});
});

describe("an activity detail", () => {
	it("that is not the activity asked for is not stored: it is status 422 and one look, an error that fails the step, and the other details are asked for all the same", async () => {
		const cases: [string, (id: number) => unknown][] = [
			...NOT_AN_ANSWER.map(([what, bad]): [string, () => unknown] => [what, () => bad]),
			["a list holding the detail", (id) => [{ activityId: id, summaryDTO: { distance: 8126.4 } }]],
			["the detail of another activity", (id) => ({ activityId: id + 1, summaryDTO: { distance: 8126.4 } })],
			["a detail that does not name its activity", () => ({ summaryDTO: { distance: 8126.4 } })],
			["a detail that names its activity as text", (id) => ({ activityId: String(id), summaryDTO: { distance: 8126.4 } })],
		];
		for (const [what, bad] of cases) {
			const t = setup();
			smallAccount(t.fake);
			t.fake.override = (c) => (isDetail(c) ? { value: bad(idAsked(c)) } : undefined);
			const s = await t.run();
			const askedAt = t.one("SELECT detail_fetched_at FROM activity WHERE activity_id = 103").detail_fetched_at;
			assert.deepEqual(s.failedSteps, ["activity_details"], what);
			assert.equal(s.stoppedReason, undefined, what);
			assert.deepEqual(t.fake.calls.filter(isDetail).map(idAsked), [103, 102, 101], `${what}: one bad answer does not end the step, every detail is asked for, newest first`);
			assert.equal(s.steps.activity_details!.requests, 3, what);
			assert.equal(s.steps.activity_details!.errors, 3, `${what}: each is an error`);
			assert.equal(s.steps.activity_details!.written, 0, what);
			assert.equal(s.steps.activity_details!.note, "Garmin did not give the detail of 3 activities: 103, 102, 101; asked again later", what);
			assert.deepEqual(
				t.rows("SELECT detail_status, detail_json, detail_attempts FROM activity"),
				Array(3).fill({ detail_status: 422, detail_json: null, detail_attempts: 1 }),
				`${what}: nothing is stored, and each is noted as one look that did not bring the detail`,
			);
			assert.ok(typeof askedAt === "string" && askedAt >= s.startedAt, `${what}: with the time of the look`);
			for (const id of [101, 102, 103]) {
				assert.ok(logged(t, `activity detail ${id}: unexpected answer shape (`, "not stored; answer 1 without the detail, asked again on a later day"), `${what}: ${id} is in the log`);
			}
			assert.equal(s.pending.activity_details, 0, `${what}: Garmin did answer, so they are not counted as never asked`);
			assert.equal(s.errors, 3, `${what}: no other step had an error`);
			assert.equal(count(t, "SELECT count(*) n FROM activity WHERE file_status = 200"), 3, `${what}: the files, an earlier step, are there`);
			for (const name of ONE_DAY) assert.equal(daysWithData(t, name), 10, `${what}: ${name}, a later step, still ran`);

			// The same day nothing is asked a second time; a day later, with the answer right again, all three come in.
			t.fake.override = () => undefined;
			t.clock.t += HOUR;
			const sameDay = await t.run();
			assert.equal(t.fake.calls.filter(isDetail).length, 3, `${what}: not asked again an hour later`);
			assert.deepEqual(sameDay.failedSteps, [], `${what}: and a run that did not ask does not fail for it`);
			t.clock.t += DAY;
			const again = await t.run();
			assert.deepEqual(again.failedSteps, [], what);
			for (const [id, sent] of t.fake.details) {
				assert.deepEqual(t.one("SELECT detail_status, detail_json, detail_attempts FROM activity WHERE activity_id = ?", id), { detail_status: 200, detail_json: JSON.stringify(sent), detail_attempts: 1 }, `${what}: a day later the detail of ${id} is fetched`);
			}
		}
	});

	it("one that is not the activity's, between two that are, costs only itself", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.override = (c) => (isDetail(c) && idAsked(c) === 102 ? { value: t.fake.details.get(101) } : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["activity_details"]);
		assert.equal(s.steps.activity_details!.errors, 1);
		assert.equal(s.steps.activity_details!.note, "Garmin did not give the detail of activity 102; asked again later");
		assert.ok(logged(t, "activity detail 102: unexpected answer shape (", "for another activity), not stored"), "the log says whose detail it was not");
		assert.deepEqual(
			t.rows("SELECT activity_id, detail_status, detail_json, detail_attempts FROM activity ORDER BY activity_id"),
			[
				{ activity_id: 101, detail_status: 200, detail_json: JSON.stringify(t.fake.details.get(101)), detail_attempts: 0 },
				{ activity_id: 102, detail_status: 422, detail_json: null, detail_attempts: 1 },
				{ activity_id: 103, detail_status: 200, detail_json: JSON.stringify(t.fake.details.get(103)), detail_attempts: 0 },
			],
			"the detail of 101 is stored for 101 only, and the one asked for behind the bad answer is stored too",
		);
	});

	it("an empty body is status 204, one look and one error that fails the step: asked again on a later day, three times loudly, then once a week without failing the step", async () => {
		const t = setup();
		smallAccount(t.fake);
		const silent = new Set([101, 102]);
		t.fake.override = (c) => (isDetail(c) && silent.has(idAsked(c)) ? { value: null } : undefined);
		const asked = (id: number) => t.fake.calls.filter((c) => isDetail(c) && idAsked(c) === id).length;
		const noted = (id: number) => t.one("SELECT detail_status, detail_json, detail_attempts FROM activity WHERE activity_id = ?", id);

		const first = await t.run();
		assert.deepEqual(first.failedSteps, ["activity_details"], "a detail Garmin did not give fails the step");
		assert.equal(first.steps.activity_details!.errors, 2, "one error for each");
		assert.equal(first.steps.activity_details!.note, "Garmin did not give the detail of 2 activities: 102, 101; asked again later");
		for (const id of silent) assert.deepEqual(noted(id), { detail_status: 204, detail_json: null, detail_attempts: 1 }, `activity ${id}`);
		assert.equal(noted(103).detail_status, 200, "the detail that did come is stored");
		assert.equal(first.pending.activity_details, 0, "they were answered, so they are not counted as never asked");
		assert.ok(logged(t, "activity detail 102: empty answer; answer 1 without the detail, asked again on a later day"), "said in the log");

		t.clock.t += HOUR;
		const sameDay = await t.run();
		assert.equal(asked(102), 1, "not asked again the same day");
		assert.equal(noted(102).detail_attempts, 1);
		assert.deepEqual(sameDay.failedSteps, [], "a run that did not ask does not fail for it");

		// The next day Garmin has the detail of one of the two.
		silent.delete(102);
		t.clock.t += DAY;
		const second = await t.run();
		assert.deepEqual(noted(102), { detail_status: 200, detail_json: JSON.stringify(t.fake.details.get(102)), detail_attempts: 1 }, "the second look found it");
		assert.deepEqual(noted(101), { detail_status: 204, detail_json: null, detail_attempts: 2 });
		assert.deepEqual(second.failedSteps, ["activity_details"], "the second look without the detail fails the step again");
		assert.equal(second.steps.activity_details!.note, "Garmin did not give the detail of activity 101; asked again later");

		t.clock.t += DAY;
		const third = await t.run();
		assert.deepEqual(noted(101), { detail_status: 204, detail_json: null, detail_attempts: 3 });
		assert.deepEqual(third.failedSteps, ["activity_details"], "and so does the third");
		assert.ok(logged(t, "activity detail 101: empty answer; answer 3 without the detail, asked again once a week"));

		// From here on it is asked once a week, and the answer is only logged.
		for (let i = 0; i < 6; i++) {
			t.clock.t += DAY;
			assert.deepEqual((await t.run()).failedSteps, [], `${i + 1} days after the third look`);
		}
		assert.equal(asked(101), 3, "not asked for six days after the third look");
		t.clock.t += DAY + HOUR;
		const fourth = await t.run();
		assert.equal(asked(101), 4, "asked again a week after the third look");
		assert.deepEqual(noted(101), { detail_status: 204, detail_json: null, detail_attempts: 4 });
		assert.deepEqual(fourth.failedSteps, [], "the fourth look without the detail does not fail the step");
		assert.equal(fourth.steps.activity_details!.errors, 1, "it is still counted as an error");
		assert.ok(logged(t, "activity detail 101: empty answer; answer 4 without the detail, asked again once a week"), "and said in the log");

		// Nothing is given up: when Garmin has the detail after all, the next weekly look stores it.
		silent.delete(101);
		t.clock.t += 7 * DAY + HOUR;
		const fifth = await t.run();
		assert.deepEqual(noted(101), { detail_status: 200, detail_json: JSON.stringify(t.fake.details.get(101)), detail_attempts: 4 });
		assert.deepEqual(fifth.failedSteps, []);
	});
});

describe("an activity file", () => {
	it("answered with an empty body is status 204, one look and one error that fails the step, not a download that is not a file", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.addActivity(104, `${TODAY} 06:30:00`, { file: new Uint8Array() });
		const s = await t.run();
		assert.deepEqual(t.one("SELECT file_status, file_attempts, file_path, file_bytes, file_sha256 FROM activity WHERE activity_id = 104"), { file_status: 204, file_attempts: 1, file_path: null, file_bytes: null, file_sha256: null });
		assert.deepEqual(s.failedSteps, ["activity_files"]);
		assert.equal(s.steps.activity_files!.errors, 1);
		assert.equal(s.errors, 1);
		assert.equal(s.steps.activity_files!.note, "Garmin did not give the file of activity 104; asked again later");
		assert.ok(logged(t, "activity file 104: empty answer; answer 1 without the file, asked again on a later day"), "said in the log as an empty answer");
		assert.ok(!existsSync(join(t.dir, "files", "activities", "104.zip")) && !existsSync(join(t.dir, "files", "activities", "104.fit")), "no file is written for it");
		assert.equal(count(t, "SELECT count(*) n FROM activity WHERE file_status = 200"), 3, "the files of the other three are stored");
		assert.equal(s.pending.activity_files, 0, "Garmin did answer, so it is not counted as never asked");

		// A day later Garmin has the file.
		t.fake.files.set(104, FIT);
		t.clock.t += DAY;
		const again = await t.run();
		assert.deepEqual(again.failedSteps, []);
		assert.deepEqual(t.one("SELECT file_status, file_attempts, file_path, file_bytes FROM activity WHERE activity_id = 104"), { file_status: 200, file_attempts: 1, file_path: join("files", "activities", "104.fit"), file_bytes: FIT.length });
	});
});

describe("the activity list", () => {
	const marks = (t: T) => t.rows("SELECT activity_id, missing_since FROM activity ORDER BY activity_id");
	const noneGone = (ids: number[]) => ids.map((activity_id) => ({ activity_id, missing_since: null }));

	it("a page that is not a list fails the step, and the activities not listed yet are not taken for gone", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const newest = t.fake.activities.find((a) => a.activityId === 103)!;
		const pages: [string, unknown][] = [...NOT_AN_ANSWER, ["an empty body", null], ["the rows inside an object", { activities: t.fake.activities }]];
		for (const [what, bad] of pages) {
			// The first page lists only the newest activity, then the listing breaks.
			t.fake.override = (c) => (isList(c) ? { value: c.params?.start === "0" ? [newest] : bad } : undefined);
			t.clock.t += HOUR;
			const s = await t.run();
			assert.deepEqual(s.failedSteps, ["activity_list"], what);
			assert.equal(s.steps.activity_list!.errors, 1, what);
			assert.equal(s.steps.activity_list!.requests, 2, `${what}: the listing stopped at the bad page`);
			assert.match(s.steps.activity_list!.note ?? "", /unexpected answer shape/, what);
			assert.deepEqual(marks(t), noneGone([101, 102, 103]), `${what}: no activity is marked as gone`);
		}
		t.fake.override = () => undefined;
		t.clock.t += HOUR;
		assert.deepEqual((await t.run()).failedSteps, [], "a whole listing is a good run again");
		assert.deepEqual(marks(t), noneGone([101, 102, 103]));
	});

	it("a row without an activityId fails the step: its page stores nothing and no activity is marked as gone", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		t.fake.addActivity(104, `${TODAY} 06:30:00`);
		const fresh = t.fake.activities.find((a) => a.activityId === 104)!;
		const rows: [string, unknown][] = [
			["a row without activityId", Object.fromEntries(Object.entries(fresh).filter(([k]) => k !== "activityId"))],
			["a row whose activityId is null", { ...fresh, activityId: null }],
			["a row that is null", null],
			["a row that is a string", "104"],
		];
		for (const [what, bad] of rows) {
			// One page, the whole listing: a new activity and the bad row. The three older activities are not on it.
			t.fake.override = (c) => (isList(c) ? { value: c.params?.start === "0" ? [fresh, bad] : [] } : undefined);
			t.clock.t += HOUR;
			const s = await t.run();
			assert.deepEqual(s.failedSteps, ["activity_list"], what);
			assert.equal(s.steps.activity_list!.errors, 1, what);
			assert.match(s.steps.activity_list!.note ?? "", /unexpected answer shape/, what);
			assert.deepEqual(marks(t), noneGone([101, 102, 103]), `${what}: the page stores nothing, not even its good row, and no activity is marked as gone`);
		}
		t.fake.override = () => undefined;
		t.clock.t += HOUR;
		assert.deepEqual((await t.run()).failedSteps, [], "a whole listing is a good run again");
		assert.deepEqual(marks(t), noneGone([101, 102, 103, 104]));
	});
});

describe("what a refused answer leaves in the log and the run row", () => {
	it("names the fields of the answer and none of its values", async () => {
		const t = setup();
		smallAccount(t.fake);
		// A good run first, without the files and details, so that every step has something to ask for in the next one.
		await t.run({ only: ["snapshots", "activity_list", ...RANGE, ...ONE_DAY] });
		// Then every step gets an answer that is not its own and carries something recognisable.
		const newest = t.fake.activities.find((a) => a.activityId === 103)!;
		const bad: [(c: Call) => boolean, (c: Call) => unknown][] = [
			[(c) => SNAPSHOTS.settings!(c.path), () => ({ errorMessage: "profile-locked-91123", timeZone: "" })],
			[(c) => SNAPSHOTS.fitness_age!(c.path), () => ["age-withheld-92123"]],
			// The list: a first page of one row, then a page that is no list.
			[isList, (c) => (c.params?.start === "0" ? [newest] : { message: "page-broken-55123" })],
			[asksFor.daily_summary!, () => ({ error: "maintenance-until-0300", restingHeartRate: 49123 })],
			[asksFor.sleep!, () => "Service unavailable, ticket 77123"],
			[asksFor.hrv_summary!, () => ({ hrvSummaries: [{ calendarDate: "soon-33123", lastNightAvg: 34123 }] })],
			[asksFor.vo2max!, () => [{ generic: { vo2MaxPreciseValue: 45123 } }]],
			[asksFor.body_battery!, () => [{ date: TODAY, charged: 41123, bodyBatteryValuesArray: "levels-withheld-97123" }]],
			[isDetail, () => ({ summaryDTO: { averageHR: 141123 } })],
			[asksFor.daily_extra!, () => 12123],
			[asksFor.heart_rate!, (c) => ({ calendarDate: dayAsked(c), heartRateSamples: [[1, 61123]] })],
			[asksFor.hrv_readings!, (c) => ({ hrvSummary: { calendarDate: dayAsked(c) }, hrvReadings: "readings-withheld-38123" })],
			[asksFor.spo2!, () => [{ averageSpO2: 96123 }]],
		];
		t.fake.override = (c) => {
			const hit = bad.find(([is]) => is(c));
			return hit ? { value: hit[1](c) } : undefined;
		};
		// And the download of each file is a page of text.
		for (const id of t.fake.files.keys()) t.fake.files.set(id, new TextEncoder().encode("<html>Down for maintenance, ticket 73123</html>"));
		t.clock.t += HOUR;
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["snapshots", "activity_list", ...RANGE, "activity_files", "activity_details", ...ONE_DAY], "every step refused what it got");
		assert.equal(count(t, "SELECT count(*) n FROM activity WHERE file_status = 200 OR detail_status = 200"), 0, "nothing of it was stored as a file or a detail");
		const left = [...t.logs, JSON.stringify(s), JSON.stringify(t.rows("SELECT * FROM run"))].join("\n");
		const values = ["91123", "92123", "55123", "maintenance-until-0300", "49123", "77123", "33123", "34123", "45123", "41123", "97123", "141123", "12123", "61123", "38123", "96123", "73123"];
		for (const value of values) assert.ok(!left.includes(value), `${value}, a value out of a refused answer, is in what the run left behind`);
		for (const name of ["errorMessage", "message", "summaryDTO", "heartRateSamples"]) assert.ok(left.includes(name), `the field name ${name} says what the answer looked like`);
	});
});

/** What a store that rebuilds the JSON instead of keeping it gets wrong: the order of keys, empty containers, nulls, escapes, numbers. */
const QUIRKS = {
	zulu: 1,
	alpha: { yankee: null, bravo: [], charlie: {} },
	text: 'quotes " and \\ and / and a line\nbreak, кириллица, 😀',
	numbers: [0, -1.5, 1e-7, 1e21, 9007199254740991, 0.1],
	"": "a key that is empty",
	no: false,
	nothing: null,
	pairs: [[2, null], [1, 3]],
};

/** A zip by its first four bytes, then every byte value there is: handling it as text anywhere on the way would change some. */
const ZIP_OF_EVERY_BYTE = Uint8Array.from([0x50, 0x4b, 3, 4, ...Array.from({ length: 256 }, (_, i) => i)]);
/** A bare FIT file: ".FIT" at offset 8. */
const FIT = Uint8Array.from([14, 16, 0, 0, 0xff, 0xfe, 0x80, 0, 0x2e, 0x46, 0x49, 0x54, 0xc3, 0x28]);
/** "PK\3\4garmin" with its SHA-256 as shasum and openssl give it, so the stored hash is checked against something that is not Node. */
const SMALL_ZIP = Uint8Array.from([0x50, 0x4b, 3, 4, 0x67, 0x61, 0x72, 0x6d, 0x69, 0x6e]);
const SMALL_ZIP_SHA256 = "a87336dfda150054d3c74ab7043678d7ddad6511d757c777e2ad16e1c1fe12d3";

/** The same JSON value with the keys of every object, at every depth, in the opposite order. Lists keep theirs: their order is data. */
const reorder = (v: unknown): unknown =>
	Array.isArray(v) ? v.map(reorder) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)])) : v;

describe("what is stored", () => {
	it("is the text of what Garmin sent, for every day, list row, detail and snapshot, and the bytes of every file", async () => {
		const t = setup();
		smallAccount(t.fake);
		const stores = storesOf(t.fake);
		const odd = addDays(TODAY, -1);
		for (const store of Object.values(stores)) store.set(odd, { ...store.get(odd)!, quirks: QUIRKS });
		t.fake.addActivity(104, `${TODAY} 06:30:00`, { name: 'Бег "по кругу" \\ 5 км', file: FIT });
		Object.assign(t.fake.activities.at(-1)!, { quirks: QUIRKS });
		Object.assign(t.fake.details.get(104)!, { quirks: QUIRKS });
		t.fake.files.set(101, SMALL_ZIP);
		t.fake.files.set(102, ZIP_OF_EVERY_BYTE);
		// Every JSON answer exactly as it is handed to the archive.
		const sent: { path: string; value: unknown }[] = [];
		const client: GarminLike = {
			get: async (path, params) => {
				const value = await t.fake.get(path, params);
				sent.push({ path, value });
				return value;
			},
			getBytes: (path) => t.fake.getBytes(path),
		};
		const s = await t.run({ client });
		assert.equal(s.errors, 0);
		assert.deepEqual(s.failedSteps, []);

		for (const [name, store] of Object.entries(stores)) {
			assert.equal(store.size, 10, name);
			for (const [day, object] of store) assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, day).payload, JSON.stringify(object), `${name} ${day}`);
			assert.equal(daysWithData(t, name), store.size, `${name}: and nothing else is stored as data`);
		}
		assert.equal(t.fake.activities.length, 4);
		for (const a of t.fake.activities) {
			const id = a.activityId as number;
			const row = t.one("SELECT list_json, detail_json FROM activity WHERE activity_id = ?", id);
			assert.equal(row.list_json, JSON.stringify(a), `the list row of ${id}`);
			assert.equal(row.detail_json, JSON.stringify(t.fake.details.get(id)), `the detail of ${id}`);
		}
		for (const [name, isIt] of Object.entries(SNAPSHOTS)) {
			const answers = sent.filter((a) => isIt(a.path));
			assert.equal(answers.length, 1, `${name} is asked once a run`);
			assert.deepEqual(t.rows("SELECT payload FROM snapshot WHERE dataset = ?", name), [{ payload: JSON.stringify(answers[0]!.value) }], `the ${name} snapshot`);
		}
		assert.equal(t.fake.files.size, 4);
		for (const [id, bytes] of t.fake.files) {
			const row = t.one("SELECT file_path, file_bytes, file_sha256 FROM activity WHERE activity_id = ?", id);
			assert.equal(readFileSync(join(t.dir, row.file_path)).toString("hex"), Buffer.from(bytes).toString("hex"), `the file of ${id} on disk is the bytes sent`);
			assert.equal(row.file_bytes, bytes.length, `file_bytes of ${id}`);
			assert.equal(row.file_sha256, createHash("sha256").update(bytes).digest("hex"), `file_sha256 of ${id}`);
		}
		assert.equal(t.one("SELECT file_sha256 FROM activity WHERE activity_id = 101").file_sha256, SMALL_ZIP_SHA256, "the real SHA-256, as other tools compute it");
	});

	it("is not changed by the same answers with their keys in another order, and is changed by any one value", async () => {
		const t = setup();
		smallAccount(t.fake);
		const stores = storesOf(t.fake);
		await t.run();
		const dayHashes = (except = "") => JSON.stringify(t.rows("SELECT dataset, day, sha256 FROM day_data WHERE day <> ? ORDER BY dataset, day", except));
		const listHashes = () => JSON.stringify(t.rows("SELECT activity_id, list_sha256 FROM activity ORDER BY activity_id"));
		const before = { days: dayHashes(), list: listHashes() };
		for (const [name, store] of Object.entries(stores)) {
			assert.notEqual(JSON.stringify(reorder(store.get(TODAY))), JSON.stringify(store.get(TODAY)), `${name}: the reordered object is a different text`);
		}

		// Garmin sends everything again, each object's keys in the opposite order.
		const reordering: GarminLike = { get: async (path, params) => reorder(await t.fake.get(path, params)), getBytes: (path) => t.fake.getBytes(path) };
		t.clock.t += HOUR;
		const same = await t.run({ client: reordering });
		assert.equal(same.errors, 0);
		for (const [step, r] of Object.entries(same.steps)) assert.equal(r.changed, 0, `${step} took another order of keys for a change`);
		assert.equal(dayHashes(), before.days, "no day's hash moved");
		assert.equal(listHashes(), before.list, "no list row's hash moved");
		assert.equal(count(t, "SELECT count(*) n FROM snapshot"), Object.keys(SNAPSHOTS).length, "no snapshot was stored a second time");
		assert.equal(count(t, "SELECT count(*) n FROM day_data WHERE changed_at IS NOT NULL"), 0);

		// Then one value changes in today's object of each dataset, a different kind of change in each.
		const edits: Record<string, [string, (o: any) => void]> = {
			daily_summary: ["a number two levels down", (o) => void (o.calories.burnedActive += 1)],
			sleep: ["a number that became text", (o) => void (o.avgHeartRate = String(o.avgHeartRate))],
			hrv_summary: ["a value that became null", (o) => void (o.weeklyAvg = null)],
			vo2max: ["a null that became an empty object", (o) => void (o.cycling = {})],
			body_battery: ["two readings that changed places", (o) => void o.bodyBatteryValuesArray.reverse()],
			daily_extra: ["half a step more", (o) => void (o.totalSteps += 0.5)],
			heart_rate: ["a missing reading that became zero", (o) => void (o.heartRateValues[1][1] = 0)],
			hrv_readings: ["a field that appeared, empty", (o) => void (o.hrvReadings[0].status = null)],
			spo2: ["a field that disappeared", (o) => void delete o.latestSpO2],
		};
		const was = Object.fromEntries(t.rows("SELECT dataset, sha256 FROM day_data WHERE day = ?", TODAY).map((r) => [r.dataset, r.sha256]));
		const others = dayHashes(TODAY);
		for (const [name, [, edit]] of Object.entries(edits)) {
			const next = structuredClone(stores[name]!.get(TODAY)!);
			edit(next);
			stores[name]!.set(TODAY, next);
		}
		t.clock.t += HOUR;
		const changed = await t.run();
		assert.equal(changed.errors, 0);
		for (const [name, [what]] of Object.entries(edits)) {
			const row = t.one("SELECT payload, sha256, changed_at, fetched_at FROM day_data WHERE dataset = ? AND day = ?", name, TODAY);
			assert.equal(changed.steps[name]!.changed, 1, `${name}: ${what} is a change`);
			assert.notEqual(row.sha256, was[name], `${name}: ${what} gives another hash`);
			assert.equal(row.payload, JSON.stringify(stores[name]!.get(TODAY)), `${name}: and the new answer is what is stored`);
			assert.equal(row.changed_at, row.fetched_at, `${name}: marked as changed at that moment`);
		}
		assert.equal(dayHashes(TODAY), others, "no other day changed");
		assert.equal(changed.steps.activity_list!.changed + changed.steps.snapshots!.changed, 0);
	});
});

describe("stored data is never replaced by nothing", () => {
	it("a one-day answer without measurements, in any of its forms, leaves the stored day byte for byte as it was", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		// Three days young enough to be asked again on the next run, one for each form of "nothing".
		const days = [1, 2, 3].map((n) => addDays(TODAY, -n));
		const kept = () => t.rows(`SELECT dataset, day, payload, sha256, changed_at FROM day_data WHERE dataset IN (${ONE_DAY.map(() => "?").join(", ")}) ORDER BY dataset, day`, ...ONE_DAY);
		const before = kept();
		assert.equal(before.filter((r) => r.payload).length, 40, "ten days of data in each of the four");
		t.fake.override = (c) => {
			const name = ONE_DAY.find((n) => asksFor[n]!(c));
			const form = name === undefined ? undefined : ONE_DAY_SHAPES[name]!.nothing[days.indexOf(dayAsked(c))];
			return form ? { value: form[1](dayAsked(c)) } : undefined;
		};
		t.clock.t += HOUR;
		const s = await t.run();
		assert.equal(s.errors, 0);
		assert.deepEqual(s.failedSteps, []);
		const after = kept();
		for (const name of ONE_DAY) {
			assert.equal(s.steps[name]!.emptyAnswers, 3, `${name}: the three answers were taken as empty`);
			assert.equal(s.steps[name]!.changed, 0, name);
			for (const [i, day] of days.entries()) {
				const [was, is] = [before, after].map((all) => all.find((r) => r.dataset === name && r.day === day)!.payload);
				assert.equal(is, was, `${name} ${day}: ${ONE_DAY_SHAPES[name]!.nothing[i]![0]} replaced the stored day`);
				const row = t.one("SELECT first_fetched_at, fetched_at FROM day_data WHERE dataset = ? AND day = ?", name, day);
				assert.notEqual(row.fetched_at, row.first_fetched_at, `${name} ${day}: the look is noted, so the day can settle`);
			}
		}
		assert.deepEqual(after, before, "nothing else about the stored days moved either: not the hash, not changed_at");
	});

	it("an answer of unexpected shape for days that are stored leaves every row as it was, the time of its last look included", async () => {
		for (const name of [...RANGE, ...ONE_DAY]) {
			const t = setup();
			smallAccount(t.fake);
			await t.run();
			const kept = () => t.rows("SELECT day, payload, sha256, asked_count, first_fetched_at, fetched_at, changed_at FROM day_data WHERE dataset = ? ORDER BY day", name);
			const before = kept();
			assert.equal(before.filter((r) => r.payload).length, 10, name);
			// An hour later the days that are still young are asked for again, and every answer is refused.
			const refused = refuse(t, name, () => true);
			t.clock.t += HOUR;
			const s = await t.run();
			assert.ok(refused.length >= 1, `${name}: something was asked for again`);
			assert.deepEqual(s.failedSteps, [name]);
			assert.deepEqual(kept(), before, `${name}: no row moved, so no day can settle on an answer that was refused`);

			// And they are asked for again once the answers are right, with what reached Garmin late.
			const store = storesOf(t.fake)[name]!;
			const late = { ...store.get(TODAY)!, arrivedLate: true };
			store.set(TODAY, late);
			answerAll(t);
			t.clock.t += HOUR;
			assert.deepEqual((await t.run()).failedSteps, [], name);
			assert.equal(t.one("SELECT payload FROM day_data WHERE dataset = ? AND day = ?", name, TODAY).payload, JSON.stringify(late), `${name}: the late data is in the archive`);
		}
	});

	it("a range answer that no longer has a stored day, or has nothing at all, leaves every stored day byte for byte as it was", async () => {
		const t = setup();
		smallAccount(t.fake);
		await t.run();
		const stores = storesOf(t.fake);
		const kept = () => t.rows(`SELECT dataset, day, payload, sha256, changed_at FROM day_data WHERE payload IS NOT NULL AND dataset IN (${RANGE.map(() => "?").join(", ")}) ORDER BY dataset, day`, ...RANGE);
		const before = kept();
		assert.equal(before.length, 50, "ten days of data in each of the five");
		const same = (when: string) => {
			const after = kept();
			for (const [i, was] of before.entries()) assert.equal(after[i]?.payload, was.payload, `${was.dataset} ${was.day}: ${when}`);
			assert.deepEqual(after, before, `${when}: the hash and changed_at did not move either`);
		};

		// Yesterday is gone from three answers; in the other two it is the placeholder Garmin sends for a day without data.
		const day = addDays(TODAY, -1);
		for (const name of ["daily_summary", "hrv_summary", "vo2max"]) stores[name]!.delete(day);
		stores.sleep!.set(day, { calendarDate: null, deviceRemCapable: true, retro: false });
		stores.body_battery!.set(day, { date: day, charged: null, drained: null, bodyBatteryValuesArray: [[ms(day), null]], bodyBatteryValueDescriptorDTOList: null });
		t.clock.t += HOUR;
		const first = await t.run();
		assert.equal(first.errors, 0);
		assert.deepEqual(first.failedSteps, []);
		same("the answer no longer has the day");
		for (const name of RANGE) {
			const row = t.one("SELECT first_fetched_at, fetched_at FROM day_data WHERE dataset = ? AND day = ?", name, day);
			assert.notEqual(row.fetched_at, row.first_fetched_at, `${name}: the look is noted, so the day can settle`);
		}

		// Then every range answer comes back empty: what a quiet failure on Garmin's side would look like.
		for (const name of RANGE) stores[name]!.clear();
		t.clock.t += HOUR;
		const second = await t.run();
		assert.equal(second.errors, 0);
		assert.deepEqual(second.failedSteps, []);
		for (const name of RANGE) assert.ok((second.steps[name]!.emptyAnswers ?? 0) >= 1, `${name}: the empty answer is counted`);
		same("the answer has no day at all");
	});
});

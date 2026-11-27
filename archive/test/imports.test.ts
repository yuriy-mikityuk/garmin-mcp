// Importing account exports: Garmin's own and Strava's. The exports here are built by
// test/export-kit.ts in the layout of the real ones; the API side is the fake Garmin.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { openArchive } from "../src/db.ts";
import { fitFileId, garminKind, garminRecords, ImportRefused, parseCsv, parseStravaDate, runImport, stravaSport } from "../src/imports.ts";
import { runSync } from "../src/sync.ts";
import { sha256 } from "../src/util.ts";
import { readZip, ZipError } from "../src/zip.ts";
import { GPX, gz, makeFit, makeGarminExport, makeStravaExport, makeZip, STRAVA_HEADER_RU, type StravaRow, stravaDateRu } from "./export-kit.ts";
import { FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const NOW = "2026-11-26T08:00:00Z";

/** An archive in a temp folder, with a fake Garmin account behind it and a way to import a zip. */
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-imports-"));
	const db = openArchive(dir);
	const clock = { t: Date.parse(NOW) };
	const fake = new FakeGarmin();
	cleanups.push(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	/** What the syncs said, line by line. */
	const logs: string[] = [];
	const sync = () => runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000, log: (line) => logs.push(line) });
	let n = 0;
	const importZip = (zip: Buffer, name = `export-${++n}.zip`) => {
		const file = join(dir, name);
		writeFileSync(file, zip);
		return runImport({ db, dataDir: dir, file, now: () => new Date(clock.t) });
	};
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	/** Everything the sync stores, to show an import leaves it alone. */
	const apiSide = () => sha256(JSON.stringify(["day_data", "activity", "snapshot", "run", "meta"].map((t) => rows(`SELECT * FROM ${t} ORDER BY 1, 2`))));
	/** Every row an import stores, table by table, to show what a sync does to them and what it does not. */
	const importSide = () => Object.fromEntries(["import_run", "export_record", "export_file", "strava_activity"].map((table) => [table, rows(`SELECT * FROM ${table} ORDER BY 1, 2`)]));
	return { dir, db, clock, fake, logs, sync, importZip, rows, one, apiSide, importSide };
}

describe("reading a zip", () => {
	it("gives every file with its content, stored or deflated, and leaves folders out", () => {
		for (const store of [false, true]) {
			const entries = readZip(makeZip({ "a/": "", "a/one.txt": "one", "two.bin": new Uint8Array([0, 1, 2, 255]), "пути/три.txt": "три" }, { store }));
			assert.deepEqual(entries.map((e) => [e.name, e.size]), [["a/one.txt", 3], ["two.bin", 4], ["пути/три.txt", 6]]);
			assert.equal(entries[0]!.read().toString(), "one");
			assert.deepEqual([...entries[1]!.read()], [0, 1, 2, 255]);
			assert.equal(entries[2]!.read().toString(), "три");
		}
	});

	it("refuses what is not a zip, and content that does not match its checksum", () => {
		assert.throws(() => readZip(Buffer.from("just some text, long enough to hold an end record")), ZipError);
		assert.throws(() => readZip(Buffer.alloc(0)), ZipError);
		const zip = makeZip({ "one.txt": "the content of one" }, { store: true });
		zip[zip.indexOf("the content")] ^= 1;
		assert.throws(() => readZip(zip)[0]!.read(), /does not match its checksum/);
	});
});

describe("small readers", () => {
	it("CSV: quoted cells, doubled quotes, commas and line breaks inside quotes, either line ending", () => {
		assert.deepEqual(parseCsv('a,b,c\r\n1,"two, with a comma","say ""hi"""\n"line one\nline two",,x\n'), [
			["a", "b", "c"],
			["1", "two, with a comma", 'say "hi"'],
			["line one\nline two", "", "x"],
		]);
		assert.deepEqual(parseCsv("﻿a,b\n1,2"), [["a", "b"], ["1", "2"]], "a byte order mark and a missing last line break change nothing");
	});

	it("Strava's dates are UTC, in Russian or in English", () => {
		const at = Date.UTC(2021, 3, 24, 8, 25, 0);
		assert.equal(parseStravaDate("24 апр. 2021 г., 08:25:00"), at);
		assert.equal(parseStravaDate("24 апр. 2021 г., 08:25:00"), at, "an ordinary space works too");
		assert.equal(parseStravaDate("Apr 24, 2021, 8:25:00 AM"), at);
		assert.equal(parseStravaDate("Apr 24, 2021, 8:25:00 PM"), at + 12 * 3600_000);
		assert.equal(parseStravaDate("Apr 24, 2021, 12:05:00 AM"), Date.UTC(2021, 3, 24, 0, 5, 0), "12 AM is midnight");
		assert.equal(parseStravaDate("Apr 24, 2021, 12:05:00 PM"), Date.UTC(2021, 3, 24, 12, 5, 0), "12 PM is noon");
		for (const [word, month] of Object.entries({ "янв.": 0, "февр.": 1, "мар.": 2, "мая": 4, "июн.": 5, "июл.": 6, "авг.": 7, "сент.": 8, "окт.": 9, "нояб.": 10, "дек.": 11 })) {
			assert.equal(parseStravaDate(`5 ${word} 2022 г., 23:59:59`), Date.UTC(2022, month, 5, 23, 59, 59), word);
		}
		assert.equal(parseStravaDate("24.04.2021 08:25"), undefined, "another wording is not guessed at");
		assert.equal(parseStravaDate("24 abr. 2021, 08:25:00"), undefined);
	});

	it("a date in Strava's wording that names a day or a time of day that does not exist is no date, in either language", () => {
		// Each beside the nearest one that does exist, so that it is the day or the hour that is refused, not the wording.
		const pairs: [exists: string, doesNot: string][] = [
			["28 февр. 2022 г., 08:25:00", "30 февр. 2022 г., 08:25:00"],
			["29 февр. 2024 г., 08:25:00", "29 февр. 2022 г., 08:25:00"],
			["30 апр. 2021 г., 08:25:00", "31 апр. 2021 г., 08:25:00"],
			["24 апр. 2021 г., 23:59:59", "24 апр. 2021 г., 24:00:00"],
			["24 апр. 2021 г., 08:59:59", "24 апр. 2021 г., 08:60:00"],
			["24 апр. 2021 г., 08:25:59", "24 апр. 2021 г., 08:25:60"],
			["Feb 28, 2022, 8:25:00 AM", "Feb 30, 2022, 8:25:00 AM"],
			["Apr 24, 2021, 12:05:00 PM", "Apr 24, 2021, 13:05:00 PM"],
			["Apr 24, 2021, 12:05:00 AM", "Apr 24, 2021, 0:05:00 AM"],
			["Apr 24, 2021, 11:59:59 PM", "Apr 24, 2021, 11:60:00 PM"],
			// Without AM or PM the hours run to 23.
			["Apr 24, 2021, 23:05:00", "Apr 24, 2021, 24:05:00"],
		];
		for (const [exists, doesNot] of pairs) {
			assert.equal(typeof parseStravaDate(exists), "number", exists);
			assert.equal(parseStravaDate(doesNot), undefined, `${doesNot} is not read as the next moment that exists`);
		}
		assert.equal(parseStravaDate("29 февр. 2024 г., 08:25:00"), Date.UTC(2024, 1, 29, 8, 25, 0), "a leap day is a day");
	});

	it("Strava's types fold into the same groups as Garmin's, in both languages", () => {
		assert.deepEqual(["Велосипед", "Ride", "Виртуальный заезд", "Бег", "Run", "Ходьба", "Хайкинг", "Hike", "Плавание", "Силовая тренировка", "Weight Training", "Йога", "Тренировка", "Workout", "Kitesurf"].map(stravaSport), [
			"cycling", "cycling", "cycling", "running", "running", "walking_hiking", "walking_hiking", "walking_hiking", "swimming", "gym", "gym", "mind_body", "other", "other", "other",
		]);
	});

	it("a FIT file says its type and when it was made; anything else says nothing", () => {
		const made = Date.parse("2026-05-21T22:10:00Z");
		assert.deepEqual(fitFileId(makeFit(4, made)), { type: 4, createdMs: made });
		assert.deepEqual(fitFileId(makeFit(49, made, 7)), { type: 49, createdMs: made });
		assert.deepEqual(fitFileId(Buffer.from(GPX("2021-04-24T08:25:00Z"))), {});
		assert.deepEqual(fitFileId(Buffer.alloc(3)), {});
		assert.deepEqual(fitFileId(makeFit(4, made).subarray(0, 20)), {}, "a file cut short");
	});

	it("a record's kind is its file's name without dates, ids and the address; a wrapped list is unwrapped", () => {
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Metrics/TrainingHistory_20220413_20220722_123456789.json"), "TrainingHistory");
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Wellness/2025-03-04_2025-06-12_123456789_sleepData.json"), "sleepData");
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Fitness/someone@example.com_601_summarizedActivities.json"), "summarizedActivities");
		// The address goes as a whole, also when the name before the @ has underscores of its own.
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Fitness/some_one_else@example.com_601_summarizedActivities.json"), "summarizedActivities");
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Fitness/some_one_else@example.com_personalRecord.json"), "personalRecord");
		assert.equal(garminKind("DI_CONNECT/DI-Connect-Wellness/123456789_bioMetrics_latest.json"), "bioMetrics_latest");
		assert.equal(garminKind("DI_CONNECT/DI-Connect-User/UserGoal_2022-02-07_2022-05-18.json"), "UserGoal");
		assert.deepEqual(garminRecords([{ a: 1 }, { a: 2 }]), [{ a: 1 }, { a: 2 }]);
		assert.deepEqual(garminRecords([{ personalRecords: [{ id: 1 }, { id: 2 }] }]), [{ id: 1 }, { id: 2 }]);
		assert.deepEqual(garminRecords([{ one: [{ id: 1 }], two: [{ id: 2 }] }]), [{ one: [{ id: 1 }], two: [{ id: 2 }] }], "an object with two lists is one record");
		assert.deepEqual(garminRecords({ a: 1 }), [{ a: 1 }]);
		assert.deepEqual(garminRecords([1, 2]), [[1, 2]], "a list of plain values is one record");
	});
});

/** Records of the kinds the views read, three days of them. */
const garminParts = () => ({
	trainingHistory: [
		{ calendarDate: "2026-03-01", timestamp: "2026-03-01T05:00:00.0", deviceId: 1, trainingStatus: "PRODUCTIVE", fitnessLevelTrend: "INCREASING", loadLevelTrend: "NO_CHANGE", weeklyTrainingLoadSum: 410, loadTunnelMin: 300, loadTunnelMax: 600 },
		{ calendarDate: "2026-03-01", timestamp: "2026-03-01T18:00:00.0", deviceId: 1, trainingStatus: "MAINTAINING", fitnessLevelTrend: "NO_CHANGE", loadLevelTrend: "NO_CHANGE", weeklyTrainingLoadSum: 380, loadTunnelMin: 300, loadTunnelMax: 600 },
		{ calendarDate: "2026-03-02", timestamp: "2026-03-02T05:00:00.0", deviceId: 1, trainingStatus: "RECOVERY", fitnessLevelTrend: "NO_CHANGE" },
		{ calendarDate: "2026-03-02", timestamp: "2026-03-02T19:00:00.0", deviceId: 2, trainingStatus: "NO_STATUS", fitnessLevelTrend: "NO_RESULT" },
	],
	readiness: [
		{ calendarDate: "2026-03-02", timestamp: "2026-03-02T02:00:00.0", timestampLocal: "2026-03-02T07:00:00.0", inputContext: "AFTER_WAKEUP_RESET", score: 81, level: "HIGH", sleepScore: 84, recoveryTime: 90, acuteLoad: 210, hrvWeeklyAverage: 44, feedbackShort: "WELL_RECOVERED" },
		{ calendarDate: "2026-03-02", timestamp: "2026-03-02T12:00:00.0", timestampLocal: "2026-03-02T17:00:00.0", inputContext: "AFTER_POST_EXERCISE_RESET", score: 42, level: "LOW", recoveryTime: 1440, acuteLoad: 320, hrvWeeklyAverage: 44, feedbackShort: "RECOVERING" },
	],
	// Garmin writes these calendar dates as milliseconds at midnight UTC.
	acuteLoad: [
		{ calendarDate: Date.UTC(2026, 2, 1), timestamp: Date.UTC(2026, 2, 1, 6), dailyTrainingLoadAcute: 210, dailyTrainingLoadChronic: 300, dailyAcuteChronicWorkloadRatio: 0.7, acwrStatus: "LOW" },
		{ calendarDate: Date.UTC(2026, 2, 1), timestamp: Date.UTC(2026, 2, 1, 20), dailyTrainingLoadAcute: 320, dailyTrainingLoadChronic: 305, dailyAcuteChronicWorkloadRatio: 1.0, acwrStatus: "OPTIMAL" },
	],
	racePredictions: [{ calendarDate: "2026-03-01", timestamp: "2026-03-01T05:00:00.0", raceTime5K: 1500, raceTime10K: 3150, raceTimeHalf: 7000, raceTimeMarathon: 15000 }],
	fitnessAge: [{ asOfDateGmt: "2026-03-01T00:00:00.0", createTimestamp: "2026-03-01T05:00:00.0", chronologicalAge: 41, currentBioAge: 37.62, healthyAllBioAge: 34.18, bmi: 22.07, rhr: 58, totalVigorousDays: 4, totalVigorousIMs: 150, numOfWeeksForIM: 6, biometricVo2Max: 45.37 }],
	healthStatus: [{ calendarDate: "2026-03-01", updateTimestampUTC: "2026-03-01T04:00:00.0", metrics: [{ type: "HRV", value: 41, baselineLowerLimit: 28, baselineUpperLimit: 45, status: "IN_RANGE" }, { type: "HR", value: 66, baselineLowerLimit: 49, baselineUpperLimit: 61, status: "HIGH" }] }],
	// Garmin files a change under a sport (1 running, 2 cycling). For a threshold power that says whose it is.
	bioMetrics: [{ metaData: { calendarDate: "2026-02-10T00:00:00.0", sequence: 1 }, sportId: 1, weight: { weight: 81200, sourceType: "MANUAL" }, vo2MaxRunning: 49 }, { metaData: { calendarDate: "2026-02-20T00:00:00.0", sequence: 2 }, sportId: 2, functionalThresholdPower: 240 }],
	hydration: [{ calendarDate: "2026-03-01", activityId: 101, hydrationSource: "GARMIN_ACTIVITY", valueInML: 0, estimatedSweatLossInML: 640, duration: 3600 }],
});

describe("Garmin's account export", () => {
	it("stores every record of the training and health folders verbatim, with its day, and leaves account data in the zip", () => {
		const t = setup();
		const parts = garminParts();
		// One activity as the export lists it, as text: the two halves of its uuid are whole numbers of 19
		// and 17 digits, more than a JavaScript number holds.
		const activity = '{"activityId":101,"uuidMsb":1311768467463790320,"uuidLsb":-81985529216486896,"startTimeLocal":"2026-03-01T07:00:00.0"}';
		const s = t.importZip(makeGarminExport({ ...parts, extra: { "DI_CONNECT/DI-Connect-Fitness/someone@example.com_0_summarizedActivities.json": `[{"summarizedActivitiesExport":[${activity}]}]` } }));
		assert.equal(s.source, "garmin_export");
		assert.deepEqual(s.records, {
			TrainingHistory: { seen: 4, added: 4 }, TrainingReadinessDTO: { seen: 2, added: 2 }, MetricsAcuteTrainingLoad: { seen: 2, added: 2 }, RunRacePredictions: { seen: 1, added: 1 },
			fitnessAgeData: { seen: 1, added: 1 }, healthStatusData: { seen: 1, added: 1 }, userBioMetrics: { seen: 2, added: 2 }, HydrationLogFile: { seen: 1, added: 1 },
			summarizedActivities: { seen: 1, added: 1 },
		});
		const stored = t.rows("SELECT kind, day, payload FROM export_record WHERE kind = 'TrainingHistory' ORDER BY json_extract(payload, '$.timestamp')");
		assert.deepEqual(stored.map((r) => JSON.parse(r.payload)), parts.trainingHistory, "the records as Garmin wrote them");
		assert.deepEqual(stored.map((r) => r.day), ["2026-03-01", "2026-03-01", "2026-03-02", "2026-03-02"]);
		assert.deepEqual(t.rows("SELECT day, payload FROM export_record WHERE kind = 'summarizedActivities'"), [{ day: "2026-03-01", payload: activity }], "digit for digit, also the numbers too large to calculate with");
		assert.deepEqual(t.rows("SELECT DISTINCT day FROM export_record WHERE kind = 'MetricsAcuteTrainingLoad'"), [{ day: "2026-03-01" }], "a date written as milliseconds");
		assert.deepEqual(t.rows("SELECT day FROM export_record WHERE kind IN ('fitnessAgeData', 'userBioMetrics') ORDER BY day"), [{ day: "2026-02-10" }, { day: "2026-02-20" }, { day: "2026-03-01" }], "a date kept under another name");
		// Contacts, the profile, consents and backups are not training data: they stay where they are.
		assert.deepEqual(s.leftInZip, { "customer_data/": 1, "IT_CONSENT_HISTORY/": 1, "DI_CONNECT/DI-Connect-User/": 2, "DI_CONNECT/DI-Connect-Fitness/": 1 });
		assert.equal(t.one("SELECT count(*) AS n FROM export_record WHERE payload LIKE '%example.com%' OR payload LIKE '%Friend%'").n, 0);
	});

	it("the views give one row per day: the last record of the day, whatever it says", () => {
		const t = setup();
		t.importZip(makeGarminExport(garminParts()));
		assert.deepEqual(t.rows("SELECT day, status, fitness_trend, weekly_load, load_optimal_min, load_optimal_max FROM v_training_status ORDER BY day"), [
			{ day: "2026-03-01", status: "MAINTAINING", fitness_trend: "NO_CHANGE", weekly_load: 380, load_optimal_min: 300, load_optimal_max: 600 },
			// The second watch wrote the day's last record and had no status to give: that is the day's row,
			// not the first watch's status of the morning.
			{ day: "2026-03-02", status: "NO_STATUS", fitness_trend: "NO_RESULT", weekly_load: null, load_optimal_min: null, load_optimal_max: null },
		]);
		assert.deepEqual(t.rows("SELECT day, acute_load, chronic_load, load_ratio, load_ratio_status FROM v_training_load"), [{ day: "2026-03-01", acute_load: 320, chronic_load: 305, load_ratio: 1, load_ratio_status: "OPTIMAL" }]);
		assert.deepEqual(t.rows("SELECT at_local, context, score, level, sleep_score, recovery_time_h FROM v_training_readiness ORDER BY at_local"), [
			{ at_local: "2026-03-02 07:00:00.0", context: "AFTER_WAKEUP_RESET", score: 81, level: "HIGH", sleep_score: 84, recovery_time_h: 1.5 },
			{ at_local: "2026-03-02 17:00:00.0", context: "AFTER_POST_EXERCISE_RESET", score: 42, level: "LOW", sleep_score: null, recovery_time_h: 24 },
		]);
		assert.deepEqual(t.rows("SELECT * FROM v_race_predictions"), [{ day: "2026-03-01", race_5k_s: 1500, race_10k_s: 3150, race_half_s: 7000, race_marathon_s: 15000 }]);
		// The vigorous days and minutes are totals over a number of weeks, which stands beside them.
		assert.deepEqual(t.rows("SELECT * FROM v_fitness_age"), [
			{ day: "2026-03-01", chronological_age: 41, fitness_age: 37.6, achievable_fitness_age: 34.2, bmi: 22.1, resting_hr: 58, vigorous_days: 4, vigorous_minutes: 150, vigorous_weeks: 6, vo2max: 45.4 },
		]);
		assert.deepEqual(t.rows("SELECT * FROM v_health_status ORDER BY metric"), [
			{ day: "2026-03-01", metric: "HR", value: 66, baseline_low: 49, baseline_high: 61, status: "HIGH" },
			{ day: "2026-03-01", metric: "HRV", value: 41, baseline_low: 28, baseline_high: 45, status: "IN_RANGE" },
		]);
		// A threshold power is one sport's; a change without one names no sport, whatever sport it is filed under.
		assert.deepEqual(t.rows("SELECT day, weight_kg, ftp_w, ftp_sport, vo2max_running FROM v_biometrics ORDER BY day"), [
			{ day: "2026-02-10", weight_kg: 81.2, ftp_w: null, ftp_sport: null, vo2max_running: 49 },
			{ day: "2026-02-20", weight_kg: null, ftp_w: 240, ftp_sport: "cycling", vo2max_running: null },
		]);
		assert.deepEqual(t.rows("SELECT * FROM v_sweat_loss"), [{ activity_id: 101, day: "2026-03-01", sweat_loss_ml: 640, duration_min: 60 }]);
	});

	it("importing the same export again adds nothing; a newer export adds what is new and keeps what it no longer has", () => {
		const t = setup();
		const parts = garminParts();
		const zip = makeGarminExport(parts);
		const first = t.importZip(zip, "export.zip");
		const before = t.rows("SELECT kind, sha256, day, payload, first_run FROM export_record ORDER BY kind, sha256");
		const again = t.importZip(zip, "export.zip");
		assert.deepEqual(Object.values(again.records).map((c) => c.added), Array(8).fill(0));
		assert.deepEqual(t.rows("SELECT kind, sha256, day, payload, first_run FROM export_record ORDER BY kind, sha256"), before);
		assert.equal(t.one("SELECT count(*) AS n FROM export_record WHERE last_run = ?", again.runId).n, before.length, "every record is marked as still there");

		// Half a year on: one record gone from the export, one changed, one new.
		const later = garminParts();
		later.racePredictions = [{ ...later.racePredictions[0]!, raceTime5K: 1480 }, { calendarDate: "2026-09-01", timestamp: "2026-09-01T05:00:00.0", raceTime5K: 1450, raceTime10K: 3050, raceTimeHalf: 6800, raceTimeMarathon: 14500 }];
		later.hydration = [];
		// And the morning's readiness is the same calculation with another score: Garmin worked it out again.
		later.readiness = [{ ...later.readiness[0]!, score: 83 }, later.readiness[1]!];
		const third = t.importZip(makeGarminExport(later), "later.zip");
		assert.deepEqual(third.records.RunRacePredictions, { seen: 2, added: 2 });
		assert.equal(t.one("SELECT count(*) AS n FROM export_record WHERE kind = 'HydrationLogFile'").n, 1, "what the newer export lacks stays");
		assert.equal(t.one("SELECT count(*) AS n FROM export_record WHERE kind = 'RunRacePredictions'").n, 3, "the old wording of a changed record stays beside the new one");
		assert.deepEqual(t.rows("SELECT day, race_5k_s FROM v_race_predictions ORDER BY day"), [{ day: "2026-03-01", race_5k_s: 1480 }, { day: "2026-09-01", race_5k_s: 1450 }], "and the view goes by the newest import");
		// A view with a row per record does the same: both wordings are stored, the row is the last import's.
		assert.deepEqual(third.records.TrainingReadinessDTO, { seen: 2, added: 1 });
		assert.equal(t.one("SELECT count(*) AS n FROM export_record WHERE kind = 'TrainingReadinessDTO'").n, 3);
		assert.deepEqual(t.rows("SELECT at_local, context, score FROM v_training_readiness ORDER BY at_local"), [
			{ at_local: "2026-03-02 07:00:00.0", context: "AFTER_WAKEUP_RESET", score: 83 },
			{ at_local: "2026-03-02 17:00:00.0", context: "AFTER_POST_EXERCISE_RESET", score: 42 },
		]);
		assert.equal(first.runId + 2, third.runId);
	});

	it("indexes the files the watch uploaded, and knows an activity's file by its content", async () => {
		const t = setup();
		const made = Date.parse("2026-11-20T10:00:00Z");
		const ride = makeFit(4, made, 1);
		const unknownRide = makeFit(4, made + 86_400_000, 2);
		// The API hands the same original out inside <activityId>.zip.
		t.fake.addActivity(101, "2026-11-20 10:00:00", { type: "road_biking", file: makeZip({ "101_ACTIVITY.fit": ride }) });
		t.fake.addActivity(102, "2026-11-21 10:00:00");
		await t.sync();
		const s = t.importZip(makeGarminExport({ uploaded: { "1.fit": ride, "2.fit": unknownRide, "3.fit": makeFit(32, made), "4.fit": makeFit(49, made), "5.fit": makeFit(32, made), "notes.txt": Buffer.from("x") }, activities: [{ activityId: 101, startTimeLocal: made }, { activityId: 999, startTimeLocal: made }] }));
		assert.deepEqual(s.files, { seen: 4, added: 4, byKind: { "fit type 4": 2, "fit type 32": 1, "fit type 49": 1 } }, "two files with the same content are one");
		// Garmin names every uploaded file with the account's address in front ("someone@example.com_1.fit"
		// here): the path is the zip it lies in and its name without the address.
		assert.deepEqual(t.rows("SELECT fit_type, created_gmt, activity_id, bytes, path FROM export_file ORDER BY fit_type, created_gmt"), [
			{ fit_type: 4, created_gmt: "2026-11-20 10:00:00", activity_id: 101, bytes: ride.length, path: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/1.fit" },
			{ fit_type: 4, created_gmt: "2026-11-21 10:00:00", activity_id: null, bytes: unknownRide.length, path: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/2.fit" },
			{ fit_type: 32, created_gmt: "2026-11-20 10:00:00", activity_id: null, bytes: ride.length, path: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/5.fit" },
			{ fit_type: 49, created_gmt: "2026-11-20 10:00:00", activity_id: null, bytes: ride.length, path: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/4.fit" },
		]);
		assert.ok(s.checks.includes("activities: 2 in the export, 2 from the API, 1 in both, 1 only in the export, 1 only from the API"), s.checks.join("\n"));
		assert.ok(s.checks.includes("activity files: 2 in the export, 1 of them byte for byte the file the API gave"), s.checks.join("\n"));
		assert.equal(s.leftInZip["DI_CONNECT/DI-Connect-Uploaded-Files/"], 1, "what is not a FIT file among the uploads is left alone");
		// The address is in the names of the uploaded files, of the list of activities and of a backup that is
		// left in the zip. None of it is in what the import gives back or stores.
		const kept = JSON.stringify([s, t.importSide()]);
		assert.ok(kept.includes("summarizedActivities") && kept.includes("UploadedFiles_0-_Part1.zip!/1.fit"), "the names are there");
		assert.ok(!kept.includes("@") && !kept.includes("example.com"), "and no part of the address is");
	});
});

/**
 * Four activities in Strava's list: a ride Garmin has too, a ride the phone recorded beside the watch,
 * a run from before the watch, and a walk that merely falls into the time of a run at Garmin.
 */
function stravaCase() {
	const rows: StravaRow[] = [
		{ id: 9001, date: stravaDateRu("2026-11-20T10:00:00Z"), name: "С часов", file: "activities/11.fit.gz", elapsedSeconds: 3690, distanceMeters: 30_000 },
		{ id: 9002, date: stravaDateRu("2026-11-21T10:30:00Z"), name: "С телефона", file: "activities/12.gpx", elapsedSeconds: 3000, movingSeconds: 2800, distanceMeters: 21_500, avgHr: 131, maxHr: 160, elevationGain: 250, avgSpeed: 7.5, calories: 610, gear: "Gravel" },
		// Strava gives no moving time for this one.
		{ id: 9003, date: stravaDateRu("2021-04-24T20:25:00Z"), name: "До часов", type: "Бег", file: "activities/13.gpx.gz", elapsedSeconds: 1800, movingSeconds: 0, distanceMeters: 5000 },
		{ id: 9004, date: stravaDateRu("2026-11-22T07:20:00Z"), name: "Прогулка", type: "Ходьба", elapsedSeconds: 1200, distanceMeters: 1500 },
	];
	const files = { "activities/11.fit.gz": gz(makeFit(4, Date.parse("2026-11-20T10:00:00Z"))), "activities/12.gpx": GPX("2026-11-21T10:30:00Z"), "activities/13.gpx.gz": gz(GPX("2021-04-24T20:25:00Z")) };
	return { rows, files };
}

/**
 * What Garmin lists for the days of stravaCase. Each activity has two lengths, as in Garmin's real list:
 * the timer (duration, pauses left out) and the time from start to end on the clock (elapsedDuration).
 */
function garminCase(fake: FakeGarmin) {
	const add = (id: number, startLocal: string, o: { type: string; distance?: number }, lengths: { duration?: number; movingDuration?: number; elapsedDuration: number }) => {
		fake.addActivity(id, startLocal, o);
		Object.assign(fake.activities.at(-1)!, lengths);
	};
	// The ride Strava got from Garmin: the same start to the second.
	add(101, "2026-11-20 10:00:00", { type: "road_biking", distance: 30_000 }, { elapsedDuration: 3900 });
	// Recorded by the watch without GPS: no distance. It stood paused through a long stop: 25 minutes on its
	// timer, 70 from start to end. The phone was started half an hour in and recorded the rest of the ride.
	add(102, "2026-11-21 10:00:00", { type: "cycling", distance: 0 }, { duration: 1500, movingDuration: 1450, elapsedDuration: 4200 });
	// A run of a little over an hour. The walk in Strava's list lies inside it, and is not a run.
	add(103, "2026-11-22 07:00:00", { type: "running" }, { elapsedDuration: 3900 });
}

describe("Strava's archive", () => {
	it("stores every row of the list, finds the same workout in Garmin's list, and gives all workouts once", async () => {
		const t = setup();
		t.fake.addDay("2026-11-21");
		garminCase(t.fake);
		await t.sync();
		const { rows, files } = stravaCase();
		const s = t.importZip(makeStravaExport(rows, files));
		assert.equal(s.source, "strava_export");
		assert.deepEqual(s.strava, { activities: 4, added: 4, changed: 0, sameAsGarmin: 1, overlapGarmin: 1, onlyInStrava: 2 });
		assert.deepEqual(t.rows("SELECT strava_id, start_gmt, start_local, type, sport, name, garmin_activity_id, garmin_match FROM strava_activity ORDER BY strava_id"), [
			{ strava_id: 9001, start_gmt: "2026-11-20 10:00:00", start_local: "2026-11-20 15:00:00", type: "Велосипед", sport: "cycling", name: "С часов", garmin_activity_id: 101, garmin_match: "same_start" },
			// Started after the watch's 25 minutes of timer were over, and still the same ride: Garmin's activity
			// lasted 70 minutes on the clock, 40 of the phone's 50 fall into them, and both are rides.
			{ strava_id: 9002, start_gmt: "2026-11-21 10:30:00", start_local: "2026-11-21 15:30:00", type: "Велосипед", sport: "cycling", name: "С телефона", garmin_activity_id: 102, garmin_match: "overlap" },
			// The profile's clock (Tashkent, five hours ahead): this run belongs to the next day.
			{ strava_id: 9003, start_gmt: "2021-04-24 20:25:00", start_local: "2021-04-25 01:25:00", type: "Бег", sport: "running", name: "До часов", garmin_activity_id: null, garmin_match: null },
			// All of it lies inside Garmin's run 103, but a walk is not that run recorded twice.
			{ strava_id: 9004, start_gmt: "2026-11-22 07:20:00", start_local: "2026-11-22 12:20:00", type: "Ходьба", sport: "walking_hiking", name: "Прогулка", garmin_activity_id: null, garmin_match: null },
		]);
		// Strava has no timer: duration_min is its moving time, elapsed_min the time from start to end.
		assert.deepEqual(t.rows("SELECT strava_id, day, distance_km, duration_min, elapsed_min, moving_min, avg_hr, max_hr, elevation_gain_m, avg_speed_kmh, calories, gear FROM v_strava_activities WHERE strava_id = 9002"), [
			{ strava_id: 9002, day: "2026-11-21", distance_km: 21.5, duration_min: 46.7, elapsed_min: 50, moving_min: 46.7, avg_hr: 131, max_hr: 160, elevation_gain_m: 250, avg_speed_kmh: 27, calories: 610, gear: "Gravel" },
		]);
		assert.deepEqual(
			t.one("SELECT duration_min, elapsed_min, moving_min, avg_hr, max_hr, calories, gear FROM v_strava_activities WHERE strava_id = 9003"),
			{ duration_min: 30, elapsed_min: 30, moving_min: 0, avg_hr: null, max_hr: null, calories: null, gear: null },
			"without a moving time the duration is the elapsed time; an empty cell is nothing, not zero",
		);
		assert.deepEqual(t.rows("SELECT source, id, day, sport, distance_km, duration_min, elapsed_min, moving_min, strava_id FROM v_all_activities ORDER BY start_gmt"), [
			{ source: "strava", id: 9003, day: "2021-04-25", sport: "running", distance_km: 5, duration_min: 30, elapsed_min: 30, moving_min: 0, strava_id: 9003 },
			{ source: "garmin", id: 101, day: "2026-11-20", sport: "cycling", distance_km: 30, duration_min: 61.5, elapsed_min: 65, moving_min: 61.2, strava_id: 9001 },
			// The watch's row, with its own three lengths and the distance the phone measured.
			{ source: "garmin", id: 102, day: "2026-11-21", sport: "cycling", distance_km: 21.5, duration_min: 25, elapsed_min: 70, moving_min: 24.2, strava_id: 9002 },
			{ source: "garmin", id: 103, day: "2026-11-22", sport: "running", distance_km: 8.126, duration_min: 61.5, elapsed_min: 65, moving_min: 61.2, strava_id: null },
			{ source: "strava", id: 9004, day: "2026-11-22", sport: "walking_hiking", distance_km: 1.5, duration_min: 20, elapsed_min: 20, moving_min: 20, strava_id: 9004 },
		]);
		assert.deepEqual(s.files, { seen: 3, added: 3, byKind: { "fit type 4": 1, gpx: 2 } });
		assert.deepEqual(t.rows("SELECT format, created_gmt FROM export_file WHERE source = 'strava_export' ORDER BY created_gmt"), [
			{ format: "gpx", created_gmt: "2021-04-24 20:25:00" },
			{ format: "fit", created_gmt: "2026-11-20 10:00:00" },
			{ format: "gpx", created_gmt: "2026-11-21 10:30:00" },
		]);
		assert.equal(s.leftInZip["media/"], 1);
		assert.equal(s.leftInZip["followers.csv"], 1, "other people's names are not imported");
		assert.equal(t.one("SELECT count(*) AS n FROM export_record WHERE source = 'strava_export' AND payload LIKE '%A person%'").n, 0);
	});

	it("importing it again changes nothing; a row that changed in a newer archive is updated, one that is gone stays", () => {
		const t = setup();
		const { rows, files } = stravaCase();
		const zip = makeStravaExport(rows, files);
		t.importZip(zip, "strava.zip");
		const before = t.rows("SELECT * FROM strava_activity ORDER BY strava_id").map(({ last_run: _, ...r }) => r);
		const again = t.importZip(zip, "strava.zip");
		assert.deepEqual(again.strava, { activities: 4, added: 0, changed: 0, sameAsGarmin: 0, overlapGarmin: 0, onlyInStrava: 4 });
		assert.deepEqual(t.rows("SELECT * FROM strava_activity ORDER BY strava_id").map(({ last_run: _, ...r }) => r), before);
		const renamed = [{ ...rows[1]!, name: "Переименовал" }, rows[2]!];
		const later = t.importZip(makeStravaExport(renamed, files), "later.zip");
		// What an import says about Strava's activities is about the list it was given: two here, not the four the archive holds.
		assert.deepEqual(later.strava, { activities: 2, added: 0, changed: 1, sameAsGarmin: 0, overlapGarmin: 0, onlyInStrava: 2 });
		assert.deepEqual(t.rows("SELECT strava_id, name, first_run, last_run FROM strava_activity ORDER BY strava_id"), [
			{ strava_id: 9001, name: "С часов", first_run: 1, last_run: 2 },
			{ strava_id: 9002, name: "Переименовал", first_run: 1, last_run: 3 },
			{ strava_id: 9003, name: "До часов", first_run: 1, last_run: 3 },
			{ strava_id: 9004, name: "Прогулка", first_run: 1, last_run: 2 },
		]);
	});

	it("a list that is not laid out as expected is refused as a whole", () => {
		const { rows, files } = stravaCase();
		// The header as Strava writes it, with the elapsed and the moving time in each other's place.
		const swapped = STRAVA_HEADER_RU.map((name, place) => (place === 15 ? STRAVA_HEADER_RU[16]! : place === 16 ? STRAVA_HEADER_RU[15]! : name));
		const cases: [string, Buffer, RegExp][] = [
			["a date in another language", makeStravaExport([{ ...rows[0]!, date: "24 abr. 2021, 08:25:00" }], files), /row 2: the date is written in a way this import does not know/],
			["a file the archive does not have", makeStravaExport(rows, { "activities/11.fit.gz": files["activities/11.fit.gz"]! }), /row 3 names the file activities\/12\.gpx, which is not in the archive/],
			["an activity listed twice", makeStravaExport([rows[0]!, rows[0]!], files), /row 3: activity 9001 is listed twice/],
			["fewer columns than the import knows", makeStravaExport(rows, files, { header: ["a", "b", "c"] }), /activities\.csv has 3 columns/],
			// Under Strava's own header, so that it is the row that is refused.
			["an id that is not a number", makeStravaExport(rows, files, { extra: { "activities.csv": `${STRAVA_HEADER_RU.join(",")}\nabc${",".repeat(103)}\n` } }), /^activities\.csv, row 2: the first cell is not an activity id$/],
			// The cells are read by their place, so a header that names another column at a place that is read is another layout.
			["a header that names another column where one is read", makeStravaExport(rows, files, { header: swapped }), /^activities\.csv is laid out differently from what this import knows: column 16 is "Время в движении", not "Elapsed Time" \(or its Russian name\)$/],
			["a header in neither language, as long as Strava's", makeStravaExport(rows, files, { header: Array.from({ length: 104 }, () => "x") }), /^activities\.csv is laid out differently from what this import knows: column 1 is "x", not "Activity ID" \(or its Russian name\)$/],
			// Named .gz and not packed: the row that names the file is told, with the unpacker's own words.
			["an activity file that cannot be unpacked", makeStravaExport(rows, { ...files, "activities/11.fit.gz": "never packed" }), /^activities\.csv, row 2 names the file activities\/11\.fit\.gz, which cannot be read \(.+\)$/],
		];
		for (const [what, zip, message] of cases) {
			const t = setup();
			assert.throws(() => t.importZip(zip), (err: unknown) => err instanceof ImportRefused && message.test(err.message), what);
			assert.deepEqual([t.one("SELECT count(*) AS n FROM strava_activity").n, t.one("SELECT count(*) AS n FROM import_run").n, t.one("SELECT count(*) AS n FROM export_file").n], [0, 0, 0], `${what}: nothing was written`);
			assert.ok(!existsSync(join(t.dir, "export")) || readdirSync(join(t.dir, "export")).length === 0, `${what}: and no copy was kept`);
		}
	});
});

describe("an import and the rest of the archive", () => {
	it("leaves everything the sync stored exactly as it was; a sync that learns nothing new about Strava's activities leaves every row of the imports as it was", async () => {
		const t = setup();
		for (let i = 0; i < 3; i++) t.fake.addDay(`2026-11-2${4 + i}`);
		garminCase(t.fake);
		await t.sync();
		const before = t.apiSide();
		const { rows, files } = stravaCase();
		t.importZip(makeGarminExport(garminParts()));
		t.importZip(makeStravaExport(rows, files));
		assert.equal(t.apiSide(), before);
		const mine = t.importSide();
		assert.deepEqual(mine.strava_activity!.map((r) => r.garmin_match), ["same_start", "overlap", null, null], "there are twins to keep");
		// The next day's sync: a new day of data, the same list of activities, the same profile.
		t.clock.t += 86_400_000;
		t.fake.addDay("2026-11-27");
		const told = t.logs.length;
		const s = await t.sync();
		assert.ok(s.requests > 0 && s.steps.daily_summary!.written > 0, "the sync did store something of its own");
		assert.deepEqual(t.importSide(), mine);
		assert.deepEqual(t.logs.slice(told).filter((line) => line.includes("Strava")), [], "and it has nothing to say about Strava's list");
	});

	it("a sync says again which Garmin activity each Strava activity is and when it began on the profile's clock: three columns of strava_activity, and nothing else of what was imported", async () => {
		const t = setup();
		// Both exports come first, into an archive that has not synced yet: it has no list of Garmin's
		// activities and does not know the profile's time zone.
		const { rows, files } = stravaCase();
		t.importZip(makeGarminExport({ ...garminParts(), uploaded: { "1.fit": makeFit(4, Date.parse("2026-11-20T10:00:00Z"), 1) } }));
		t.importZip(makeStravaExport(rows, files));
		const before = t.importSide();
		const three = (r: Record<string, any>) => [r.strava_id, r.start_local, r.garmin_activity_id, r.garmin_match];
		const others = ({ start_local: _local, garmin_activity_id: _id, garmin_match: _match, ...rest }: Record<string, any>) => rest;
		assert.deepEqual(before.strava_activity!.map(three), [
			// The clock is UTC's for want of a zone, and nobody has a twin.
			[9001, "2026-11-20 10:00:00", null, null],
			[9002, "2026-11-21 10:30:00", null, null],
			[9003, "2021-04-24 20:25:00", null, null],
			[9004, "2026-11-22 07:20:00", null, null],
		]);
		assert.deepEqual(t.rows("SELECT source, count(*) AS n FROM v_all_activities GROUP BY source"), [{ source: "strava", n: 4 }]);

		// The first sync brings Garmin's list and the profile (Tashkent, five hours ahead of UTC).
		garminCase(t.fake);
		t.fake.addDay("2026-11-25");
		await t.sync();
		const after = t.importSide();
		assert.deepEqual(after.strava_activity!.map(three), [
			[9001, "2026-11-20 15:00:00", 101, "same_start"],
			[9002, "2026-11-21 15:30:00", 102, "overlap"],
			[9003, "2021-04-25 01:25:00", null, null],
			[9004, "2026-11-22 12:20:00", null, null],
		]);
		assert.deepEqual(after.strava_activity!.map(others), before.strava_activity!.map(others), "every other column of every activity is as the import wrote it");
		for (const table of ["import_run", "export_record", "export_file"]) assert.deepEqual(after[table], before[table], `${table} is as the imports left it`);
		assert.ok(before.export_record!.length > 10 && before.export_file!.length === 4 && before.import_run!.length === 2, "and there are rows in each to compare");
		assert.deepEqual(t.logs.filter((line) => line.includes("Strava")), ["Strava's list: 4 activities matched again with Garmin's list as it is now"]);
		// So every workout is there once, without a new import.
		assert.deepEqual(t.rows("SELECT source, id, day, distance_km, strava_id FROM v_all_activities ORDER BY start_gmt"), [
			{ source: "strava", id: 9003, day: "2021-04-25", distance_km: 5, strava_id: 9003 },
			{ source: "garmin", id: 101, day: "2026-11-20", distance_km: 30, strava_id: 9001 },
			{ source: "garmin", id: 102, day: "2026-11-21", distance_km: 21.5, strava_id: 9002 },
			{ source: "garmin", id: 103, day: "2026-11-22", distance_km: 8.126, strava_id: null },
			{ source: "strava", id: 9004, day: "2026-11-22", distance_km: 1.5, strava_id: 9004 },
		]);

		// Later the profile is moved to another time zone. The next sync says the starts again on that clock,
		// for every activity of Strava's list, and again touches nothing else.
		t.fake.timeZone = "Europe/Berlin";
		t.clock.t += 86_400_000;
		await t.sync();
		const later = t.importSide();
		assert.deepEqual(later.strava_activity!.map(three), [
			[9001, "2026-11-20 11:00:00", 101, "same_start"],
			[9002, "2026-11-21 11:30:00", 102, "overlap"],
			// Summer time in Berlin: two hours ahead.
			[9003, "2021-04-24 22:25:00", null, null],
			[9004, "2026-11-22 08:20:00", null, null],
		]);
		assert.deepEqual(later.strava_activity!.map(others), before.strava_activity!.map(others));
		for (const table of ["import_run", "export_record", "export_file"]) assert.deepEqual(later[table], before[table], `${table} is as the imports left it`);
		assert.equal(t.logs.filter((line) => line.includes("Strava")).length, 2, "said once by each of the two syncs that changed something");
	});

	it("keeps the export in the archive's own folder, once, readable by the owner only", () => {
		const t = setup();
		const zip = makeGarminExport(garminParts());
		const s = t.importZip(zip, "downloaded.zip");
		assert.match(s.keptAs, /^export\/garmin-export-2026-11-26-[0-9a-f]{8}\.zip$/);
		const kept = join(t.dir, s.keptAs);
		assert.equal(sha256(new Uint8Array(zip)), s.fileSha256);
		assert.equal(statSync(kept).mode & 0o777, 0o600);
		assert.equal(statSync(join(t.dir, "export")).mode & 0o777, 0o700);
		rmSync(join(t.dir, "downloaded.zip"));
		// Importing the kept copy itself, or the same file under another name, makes no second copy.
		assert.equal(runImport({ db: t.db, dataDir: t.dir, file: kept, now: () => new Date(t.clock.t) }).keptAs, s.keptAs);
		assert.equal(t.importZip(zip, "again.zip").keptAs, s.keptAs);
		assert.equal(readdirSync(join(t.dir, "export")).length, 1);
		// A copy and a folder that others can read by now are the owner's alone again after the next import.
		chmodSync(kept, 0o644);
		chmodSync(join(t.dir, "export"), 0o755);
		assert.equal(t.importZip(zip, "once-more.zip").keptAs, s.keptAs);
		assert.deepEqual([statSync(kept).mode & 0o777, statSync(join(t.dir, "export")).mode & 0o777], [0o600, 0o700]);
		assert.equal(readdirSync(join(t.dir, "export")).length, 1);
		assert.deepEqual(t.rows("SELECT DISTINCT file_name, file_sha256, file_bytes FROM import_run"), [{ file_name: s.keptAs.slice(7), file_sha256: s.fileSha256, file_bytes: zip.length }]);
	});

	it("refuses a file that is no export, an export with a damaged part, and writes nothing then", () => {
		// A zip of watch files in which one file no longer is what the zip recorded of it. Garmin names
		// the file with the account's address in front.
		const damagedInside = makeZip({ "someone@example.com_1.fit": makeFit(4, Date.parse("2026-11-20T10:00:00Z")) }, { store: true });
		damagedInside[damagedInside.indexOf(".FIT")] ^= 1;
		const cases: [string, Buffer, RegExp][] = [
			["not a zip", Buffer.from("this is a text file, not an archive of any kind"), /cannot be read as a zip file/],
			["a zip of something else", makeZip({ "holiday.jpg": "x" }), /neither a Garmin account export .* nor a Strava archive/],
			// The file is named and nothing of its text is repeated: that text would be the owner's data.
			["a record file that is not JSON", makeGarminExport({ ...garminParts(), extra: { "DI_CONNECT/DI-Connect-Metrics/HillScore_20260101_20260410_1.json": "<html>maintenance</html>" } }), /^DI_CONNECT\/DI-Connect-Metrics\/HillScore_20260101_20260410_1\.json in the export is not readable JSON$/],
			["a damaged zip of watch files", makeGarminExport({ ...garminParts(), extra: { "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip": "PK not really" } }), /UploadedFiles_0-_Part1\.zip in the export cannot be read as a zip file/],
			// The part is named by the zip it lies in and its own name, both times without the address.
			[
				"a damaged file inside the zip of watch files",
				makeGarminExport({ ...garminParts(), extra: { "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip": damagedInside } }),
				/^DI_CONNECT\/DI-Connect-Uploaded-Files\/UploadedFiles_0-_Part1\.zip!\/1\.fit in the export cannot be read \(damaged zip: 1\.fit does not match its checksum\)$/,
			],
		];
		for (const [what, zip, message] of cases) {
			const t = setup();
			assert.throws(() => t.importZip(zip), (err: unknown) => err instanceof ImportRefused && message.test(err.message) && !err.message.includes("@"), what);
			assert.deepEqual([t.one("SELECT count(*) AS n FROM export_record").n, t.one("SELECT count(*) AS n FROM import_run").n, t.one("SELECT count(*) AS n FROM export_file").n], [0, 0, 0], `${what}: nothing was written`);
			assert.ok(!existsSync(join(t.dir, "export")) || readdirSync(join(t.dir, "export")).length === 0, `${what}: and no copy was kept`);
		}
		const t = setup();
		assert.throws(() => runImport({ db: t.db, dataDir: t.dir, file: join(t.dir, "no-such.zip") }), /there is no file at/);
	});
});

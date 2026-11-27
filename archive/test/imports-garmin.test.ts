// Garmin's account export from end to end through runImport, and every view over it: what is
// taken and what is left, the day of a record, records that repeat, importing again, the views,
// the watch's files, the sentences that compare the export with the API side, and refusals;
// and what the import keeps out or keeps as written: the account's address, numbers too large
// for a JavaScript number, names out of the zip that every object has.
// The exports are built in memory with test/export-kit.ts; the API side is the fake Garmin.
// test/imports.test.ts has the basic cases; nothing it asserts is asserted again here.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { openArchive } from "../src/db.ts";
import { ImportRefused, runImport } from "../src/imports.ts";
import { IMPORT_VIEWS } from "../src/imports-schema.ts";
import { runSync } from "../src/sync.ts";
import { sha256 } from "../src/util.ts";
import { readZip } from "../src/zip.ts";
import { makeFit, makeGarminExport, makeStravaExport, makeZip, stravaDateRu } from "./export-kit.ts";
import { FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const NOW = "2026-11-26T08:00:00Z";
/** The address the kit puts into file names, the way the real export does. */
const ADDRESS = "someone@example.com";
const UPLOADS = "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip";
/** What the kit's export always holds beside the records: account data, contacts, the profile, a backup. */
const ALWAYS_LEFT = { "customer_data/": 1, "IT_CONSENT_HISTORY/": 1, "DI_CONNECT/DI-Connect-User/": 2, "DI_CONNECT/DI-Connect-Fitness/": 1 };
const EVERY_TABLE = ["import_run", "export_record", "export_file", "strava_activity", "day_data", "activity", "snapshot", "run", "meta"];
/** The tables an import writes to. */
const IMPORT_TABLES = ["import_run", "export_record", "export_file", "strava_activity"];

/** An archive in a temp folder, a fake Garmin account behind it, and a way to import a zip. */
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-imports-garmin-"));
	// The zips to import lie outside the archive, as a download does.
	const inbox = mkdtempSync(join(tmpdir(), "garmin-archive-inbox-"));
	const db = openArchive(dir);
	const clock = { t: Date.parse(NOW) };
	const fake = new FakeGarmin();
	cleanups.push(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
		rmSync(inbox, { recursive: true, force: true });
	});
	const sync = () => runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000 });
	let n = 0;
	/** Every line an import of this archive logged. */
	const logged: string[] = [];
	const importZip = (zip: Buffer, name = `export-${++n}.zip`) => {
		const file = join(inbox, name);
		writeFileSync(file, zip);
		return runImport({ db, dataDir: dir, file, now: () => new Date(clock.t), log: (line) => logged.push(line) });
	};
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	/** Every row of every table and every file the archive keeps: what a refused import must leave as it was. */
	const everything = () => {
		const files = (folder: string): string[] => {
			const at = join(dir, folder);
			if (!existsSync(at)) return [];
			return (readdirSync(at, { recursive: true }) as string[]).sort().map((name) => {
				const stat = statSync(join(at, name));
				return `${folder}/${name} ${stat.isFile() ? stat.size : "folder"}`;
			});
		};
		return JSON.stringify([EVERY_TABLE.map((table) => rows(`SELECT * FROM ${table}`).map((r) => JSON.stringify(r)).sort()), readdirSync(dir).sort(), files("export"), files("files")]);
	};
	/** Every cell of the tables an import writes, each as text with the place it stands in. */
	const importedCells = (): { where: string; text: string }[] => IMPORT_TABLES.flatMap((table) => rows(`SELECT * FROM ${table}`).flatMap((row) => Object.entries(row).map(([column, value]) => ({ where: `${table}.${column}`, text: String(value) }))));
	return { dir, db, clock, fake, sync, importZip, logged, rows, one, everything, importedCells };
}

/** Entries of an export by their path under DI_CONNECT, each holding this JSON. */
const entries = (o: Record<string, unknown>): Record<string, string> => Object.fromEntries(Object.entries(o).map(([path, value]) => [`DI_CONNECT/${path}`, JSON.stringify(value)]));
/** An export with these JSON files (paths under DI_CONNECT) beside what the kit always puts in. */
const exportOf = (o: Record<string, unknown>) => makeGarminExport({ extra: entries(o) });

/** A zip whose one file no longer matches the checksum the zip recorded for it. */
const damagedInside = (name: string, content: Buffer) => {
	const zip = makeZip({ [name]: content }, { store: true });
	zip[zip.indexOf(content) + content.length - 3] ^= 1;
	return zip;
};

/** A record as a newer export might write it: the same fields, the other way round. */
const reversed = <T extends object>(record: T): T => Object.fromEntries(Object.entries(record).reverse()) as T;

/** A moment as Garmin writes it in text: "2026-03-01T05:00:00.0". */
const text = (day: string, hour: number, minute = 0) => `${day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.0`;
/** The same moment in milliseconds, the other way Garmin writes it. */
const ms = (day: string, hour = 0, minute = 0) => Date.parse(`${day}T00:00:00Z`) + hour * 3_600_000 + minute * 60_000;

const METRICS = (kind: string) => `DI-Connect-Metrics/${kind}_20260101_20260410_123456789.json`;
const HISTORY = METRICS("TrainingHistory");
const READINESS = METRICS("TrainingReadinessDTO");
const HEALTH_STATUS = "DI-Connect-Wellness/2026-01-01_2026-04-10_123456789_healthStatusData.json";
const BIOMETRICS = "DI-Connect-Wellness/123456789_userBioMetrics.json";
const HYDRATION = "DI-Connect-Aggregator/HydrationLogFile_2026-01-01_2026-04-10.json";

describe("what is taken from Garmin's export and what is left in the zip", () => {
	it("every folder with training or health data gives its records, word for word", () => {
		const t = setup();
		const files = {
			"DI-ATP/Garmin_Coach_Pause_History.json": [{ pauseStartDate: ms("2023-09-05"), pauseEndDate: null, pauseReason: null }],
			"DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json": [{ calendarDate: "2026-03-01", totalSteps: 9000 }],
			[`DI-Connect-Fitness/${ADDRESS}_gear.json`]: [{ gearPk: 7, displayName: "Gravel" }],
			"DI-Connect-Health-ECG/Health_Uploaded_ECG_Details_2026041418.json": [{ summary: { detailId: "d1", startTimeLocal: "2026-04-14T09:27:18.0" }, rhythmClassification: "SINUS" }],
			[METRICS("CyclingAbility")]: [{ calendarDate: "2026-03-01", profileType: "ALL_ROUNDER" }],
			[`DI-Connect-Routing/${ADDRESS}_courses_20261124153669.json`]: [{ courseId: 7, courseName: "loop" }],
			"DI-Connect-Wellness/123456789_heartRateZones.json": [{ trainingMethod: "HR_RESERVE", zone1Floor: 103 }],
		};
		const s = t.importZip(exportOf(files));
		const once = { seen: 1, added: 1 };
		assert.deepEqual(s.records, { Garmin_Coach_Pause_History: once, UDSFile: once, gear: once, Health_Uploaded_ECG_Details: once, CyclingAbility: once, courses: once, heartRateZones: once });
		assert.deepEqual(
			t.rows("SELECT kind, payload FROM export_record ORDER BY kind").map((r) => [r.kind, JSON.parse(r.payload)]),
			[
				["CyclingAbility", files[METRICS("CyclingAbility")]![0]],
				["Garmin_Coach_Pause_History", files["DI-ATP/Garmin_Coach_Pause_History.json"]![0]],
				["Health_Uploaded_ECG_Details", files["DI-Connect-Health-ECG/Health_Uploaded_ECG_Details_2026041418.json"]![0]],
				["UDSFile", files["DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json"]![0]],
				["courses", files[`DI-Connect-Routing/${ADDRESS}_courses_20261124153669.json`]![0]],
				["gear", files[`DI-Connect-Fitness/${ADDRESS}_gear.json`]![0]],
				["heartRateZones", files["DI-Connect-Wellness/123456789_heartRateZones.json"]![0]],
			],
		);
		assert.deepEqual(s.leftInZip, ALWAYS_LEFT, "nothing of those folders is counted as left");
	});

	it("of the user folder only the goals and the calendar are taken; settings, reminders, contacts and the profile are left", () => {
		const t = setup();
		const s = t.importZip(
			makeGarminExport({
				extra: {
					...entries({
						"DI-Connect-User/UserGoal_2022-02-07_2022-05-18.json": [{ userGoalType: "STEPS", goalValue: "7000" }],
						"DI-Connect-User/UserGoal_2022-05-18_2022-08-26.json": [{ userGoalType: "STEPS", goalValue: "8000" }],
						"DI-Connect-User/CalendarItems.json": [{ userProfilePk: 1, calendarEvents: [{ eventId: 1, name: "race" }] }],
						"DI-Connect-User/user_settings.json": { handedness: "LEFT-ALONE" },
						"DI-Connect-User/user_reminders.json": [{ reminder: "LEFT-ALONE" }],
						"DI-Connect-User/user_profile_suica.json": { card: "LEFT-ALONE" },
					}),
					// The real export also has files named by the address alone, without an extension.
					[`DI_CONNECT/DI-Connect-User/${ADDRESS}`]: JSON.stringify({ note: "LEFT-ALONE" }),
				},
			}),
		);
		assert.deepEqual(s.records, { UserGoal: { seen: 2, added: 2 }, CalendarItems: { seen: 1, added: 1 } });
		assert.deepEqual(t.rows("SELECT kind, count(*) AS n FROM export_record GROUP BY kind ORDER BY kind"), [{ kind: "CalendarItems", n: 1 }, { kind: "UserGoal", n: 2 }]);
		assert.deepEqual(s.leftInZip, { ...ALWAYS_LEFT, "DI_CONNECT/DI-Connect-User/": 6 });
		assert.equal(t.one("SELECT count(*) AS n FROM export_record WHERE payload LIKE '%LEFT-ALONE%' OR payload LIKE '%example.com%' OR payload LIKE '%Friend%'").n, 0);
	});

	it("device backups, golf, the social folder and the folders of other products are left and counted by folder", () => {
		const t = setup();
		const s = t.importZip(
			makeGarminExport({
				extra: {
					...entries({
						"DI-Connect-Device/123456789_DeviceBackups.json": [{ deviceBackupId: 1, note: "LEFT-ALONE" }],
						"DI-GOLF/Golf-CLUB.json": { clubs: ["LEFT-ALONE"] },
						"DI-GOLF/Golf-CLUB_TYPES.json": { types: ["LEFT-ALONE"] },
					}),
					[`DI_CONNECT/DI-Connect-Social/${ADDRESS}`]: JSON.stringify({ friends: ["LEFT-ALONE"] }),
					"DI_CONNECT_IQ/DI-CONNECT_IQ/user.json": JSON.stringify({ apps: ["LEFT-ALONE"] }),
					"IT_GLOBAL_EVENT/events.json": JSON.stringify([{ event: "LEFT-ALONE" }]),
					"customer_data/addresses.json": JSON.stringify([{ street: "LEFT-ALONE" }]),
				},
			}),
		);
		assert.deepEqual(s.records, {});
		assert.deepEqual(s.leftInZip, {
			...ALWAYS_LEFT,
			"customer_data/": 2,
			"DI_CONNECT/DI-Connect-Device/": 1,
			"DI_CONNECT/DI-GOLF/": 2,
			"DI_CONNECT/DI-Connect-Social/": 1,
			"DI_CONNECT_IQ/": 1,
			"IT_GLOBAL_EVENT/": 1,
		});
		assert.equal(t.one("SELECT count(*) AS n FROM export_record").n, 0);
	});

	it("a zip that is not one of the uploaded-files zips is left unopened, whatever folder it is in", () => {
		const t = setup();
		const made = ms("2026-11-20", 10);
		const s = t.importZip(
			makeGarminExport({
				uploaded: { "1.fit": makeFit(4, made, 1) },
				extra: {
					// Each of these holds a FIT file and a JSON file: neither may show up anywhere.
					"DI_CONNECT/DI-Connect-Device/device-backups-files_Part1.zip": makeZip({ "backup.fit": makeFit(4, made, 2), "TrainingHistory_1.json": "[{}]" }),
					[`DI_CONNECT/DI-Connect-Metrics/${ADDRESS}_LhaBackup_Part1.zip`]: makeZip({ "lha.fit": makeFit(4, made, 3) }),
					"DI_CONNECT/DI-Connect-Wellness/UploadedFiles_0-_Part1.zip": makeZip({ "wellness.fit": makeFit(32, made, 4) }),
					"DI_CONNECT_IQ/UploadedFiles_0-_Part1.zip": makeZip({ "iq.fit": makeFit(32, made, 5) }),
				},
			}),
		);
		assert.deepEqual(s.files, { seen: 1, added: 1, byKind: { "fit type 4": 1 } });
		assert.deepEqual(t.rows("SELECT path FROM export_file"), [{ path: `${UPLOADS}!/1.fit` }]);
		assert.deepEqual(s.records, {});
		assert.deepEqual(s.leftInZip, { ...ALWAYS_LEFT, "DI_CONNECT/DI-Connect-Device/": 1, "DI_CONNECT/DI-Connect-Metrics/": 1, "DI_CONNECT/DI-Connect-Wellness/": 1, "DI_CONNECT_IQ/": 1 });
	});

	it("a file that lies directly under DI_CONNECT, or at the top of the zip, is left and counted under its own name", () => {
		const t = setup();
		const s = t.importZip(
			makeGarminExport({
				extra: {
					"DI_CONNECT/readme.txt": "LEFT-ALONE",
					// A JSON file there is in no taken folder.
					"DI_CONNECT/TrainingHistory_20260101_20260410_123456789.json": JSON.stringify([{ calendarDate: "2026-03-01", trainingStatus: "LEFT-ALONE" }]),
					"DI_CONNECT/UploadedFiles_0-_Part1.zip": makeZip({ "1.fit": makeFit(4, ms("2026-11-20", 10), 1) }),
					"readme.txt": "LEFT-ALONE",
					// Folders beside them are counted by folder, as ever.
					"DI_CONNECT/DI-GOLF/Golf-CLUB.json": "{}",
					"DI_CONNECT/DI-GOLF/deeper/Golf-CLUB.json": "{}",
				},
			}),
		);
		assert.deepEqual(s.leftInZip, {
			...ALWAYS_LEFT,
			"DI_CONNECT/readme.txt": 1,
			"DI_CONNECT/TrainingHistory_20260101_20260410_123456789.json": 1,
			"DI_CONNECT/UploadedFiles_0-_Part1.zip": 1,
			"readme.txt": 1,
			"DI_CONNECT/DI-GOLF/": 2,
		});
		assert.deepEqual([s.records, s.files.seen], [{}, 0]);
		assert.deepEqual(JSON.parse(t.one("SELECT summary_json FROM import_run").summary_json).leftInZip, s.leftInZip, "and the run's row says the same");
	});

	it("a file of a taken folder that is not a .json file is left", () => {
		const t = setup();
		const s = t.importZip(
			makeGarminExport({
				extra: {
					...entries({ [HISTORY]: [{ calendarDate: "2026-03-01", trainingStatus: "PRODUCTIVE" }] }),
					"DI_CONNECT/DI-Connect-Metrics/TrainingHistory_20260101_20260410_123456789.csv": "calendarDate,trainingStatus\n2026-03-02,LEFT-ALONE\n",
					"DI_CONNECT/DI-Connect-Wellness/123456789_notes.txt": JSON.stringify([{ calendarDate: "2026-03-03", note: "LEFT-ALONE" }]),
					"DI_CONNECT/DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json.bak": JSON.stringify([{ calendarDate: "2026-03-04", note: "LEFT-ALONE" }]),
					"DI_CONNECT/DI-ATP/plan.pdf": "%PDF LEFT-ALONE",
				},
			}),
		);
		assert.deepEqual(s.records, { TrainingHistory: { seen: 1, added: 1 } });
		assert.deepEqual(s.leftInZip, { ...ALWAYS_LEFT, "DI_CONNECT/DI-Connect-Metrics/": 1, "DI_CONNECT/DI-Connect-Wellness/": 1, "DI_CONNECT/DI-Connect-Aggregator/": 1, "DI_CONNECT/DI-ATP/": 1 });
		assert.equal(t.one("SELECT count(*) AS n FROM export_record WHERE payload LIKE '%LEFT-ALONE%'").n, 0);
	});
});

describe("the day of a record of Garmin's export", () => {
	it("calendarDate written as a day, as a day with a time and as milliseconds gives the same kind of day", () => {
		const t = setup();
		t.importZip(
			exportOf({
				[HISTORY]: [
					{ calendarDate: "2026-03-01", n: 1 },
					{ calendarDate: "2026-03-02T00:00:00.0", n: 2 },
					{ calendarDate: "2026-03-03T23:59:59.999", n: 3 },
					{ calendarDate: ms("2026-03-04"), n: 4 },
					// Milliseconds are a moment in UTC: the last second of a day and the first of the next.
					{ calendarDate: ms("2026-03-05", 23, 59), n: 5 },
					{ calendarDate: ms("2026-03-06", 0, 1), n: 6 },
				],
			}),
		);
		assert.deepEqual(
			t.rows("SELECT json_extract(payload, '$.n') AS n, day FROM export_record ORDER BY 1").map((r) => r.day),
			["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06"],
		);
	});

	it("an activity, a fitness age, a change of body numbers and an ECG keep their date in a place of their own", () => {
		const t = setup();
		t.importZip(
			makeGarminExport({
				// The start on the wearer's clock, in milliseconds; in GMT this ride began the evening before.
				activities: [{ activityId: 101, startTimeLocal: ms("2026-03-02", 1, 30), startTimeGmt: ms("2026-03-01", 20, 30), beginTimestamp: ms("2026-03-01", 20, 30) }],
				// The date it stands for, not the moment it was worked out.
				fitnessAge: [{ asOfDateGmt: "2026-03-05T00:00:00.0", createTimestamp: "2026-03-04T22:10:00.0", currentBioAge: 38 }],
				bioMetrics: [{ metaData: { calendarDate: "2026-02-10T13:29:12.217", sequence: 1 }, weight: { weight: 81200, timestampGMT: "2026-02-09T08:00:00.0" } }],
				extra: entries({
					"DI-Connect-Health-ECG/Health_Uploaded_ECG_Details_2026041418.json": [{ summary: { detailId: "d1", startTime: ms("2026-04-13", 21, 10), startTimeLocal: "2026-04-14T02:10:00.0" } }],
				}),
			}),
		);
		assert.deepEqual(t.rows("SELECT kind, day FROM export_record ORDER BY kind"), [
			{ kind: "Health_Uploaded_ECG_Details", day: "2026-04-14" },
			{ kind: "fitnessAgeData", day: "2026-03-05" },
			{ kind: "summarizedActivities", day: "2026-03-02" },
			{ kind: "userBioMetrics", day: "2026-02-10" },
		]);
	});

	it("a personal record's day is the day its activity started", () => {
		const t = setup();
		t.importZip(makeGarminExport({ personalRecords: [{ personalRecordId: 1, activityId: 101, value: 1500.5, prStartTimeGMT: "2026-05-07T07:48:21.0", createdDate: "2026-05-08" }] }));
		assert.deepEqual(t.rows("SELECT kind, day FROM export_record"), [{ kind: "personalRecord", day: "2026-05-07" }]);
	});

	/** Personal records with these start times, imported; gives the day of each, in the order given. */
	const daysOfRecords = (starts: unknown[]) => {
		const t = setup();
		t.importZip(makeGarminExport({ personalRecords: starts.map((prStartTimeGMT, i) => ({ personalRecordId: i + 1, activityId: 101 + i, value: 1500.5, prStartTimeGMT, createdDate: "2020-01-01" })) }));
		const stored = t.rows("SELECT json_extract(payload, '$.personalRecordId') AS id, json_extract(payload, '$.prStartTimeGMT') AS start, day FROM export_record WHERE kind = 'personalRecord' ORDER BY 1");
		assert.deepEqual(stored.map((r) => r.start), starts, "every record is stored, with its start as the export wrote it");
		return stored.map((r) => r.day);
	};

	it("a personal record's day is read from the wording the real export uses for it, 'Thu May 07 07:48:21 GMT 2026'", () => {
		assert.deepEqual(daysOfRecords(["Thu May 07 07:48:21 GMT 2026", "Sun Feb 16 21:00:00 GMT 2025"]), ["2026-05-07", "2025-02-16"]);
	});

	it("that wording gives the GMT day as it stands: every month, a day of one digit written 7 or 07, the first and the last second of a day, a leap day", () => {
		const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
		const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
		/** The way Java prints the moment: "Thu May 07 07:48:21 GMT 2026"; `short` writes a day below ten with one digit. */
		const java = (day: string, time: string, short = false) => {
			const d = new Date(`${day}T00:00:00Z`);
			return `${weekdays[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${short ? d.getUTCDate() : day.slice(8)} ${time} GMT ${day.slice(0, 4)}`;
		};
		assert.equal(java("2026-05-07", "07:48:21"), "Thu May 07 07:48:21 GMT 2026");
		assert.equal(java("2026-05-07", "07:48:21", true), "Thu May 7 07:48:21 GMT 2026");
		const cases: [start: string, day: string][] = [
			...months.map((_, i): [string, string] => [java(`2026-${String(i + 1).padStart(2, "0")}-07`, "07:48:21"), `2026-${String(i + 1).padStart(2, "0")}-07`]),
			...months.map((_, i): [string, string] => [java(`2025-${String(i + 1).padStart(2, "0")}-09`, "12:00:00", true), `2025-${String(i + 1).padStart(2, "0")}-09`]),
			// Late in the GMT day it is already the next day east of Greenwich, early in it still the day before to the west.
			[java("2026-10-31", "23:59:59"), "2026-10-31"],
			[java("2026-11-01", "00:00:00"), "2026-11-01"],
			[java("2026-12-31", "23:59:59"), "2026-12-31"],
			[java("2024-02-29", "06:30:00"), "2024-02-29"],
			[java("2023-07-08", "04:07:00"), "2023-07-08"],
		];
		assert.deepEqual(daysOfRecords(cases.map(([start]) => start)), cases.map(([, day]) => day));
	});

	it("a start that is only nearly in that wording gives no day: another time zone, a month or a day that does not exist, the parts in another order", () => {
		const nearly = [
			// The day of a moment told in another zone's clock is not known to be the GMT day.
			"Thu May 07 07:48:21 MSK 2026",
			"Thu May 07 07:48:21 GMT+05:00 2026",
			"Thu May 07 07:48:21 +0500 2026",
			"Thu May 07 07:48:21 2026",
			// No such month, no such day.
			"Thu Mai 07 07:48:21 GMT 2026",
			"Thu May 00 07:48:21 GMT 2026",
			"Thu May 32 07:48:21 GMT 2026",
			"Mon Feb 30 07:48:21 GMT 2026",
			"Sun Feb 29 07:48:21 GMT 2026",
			"Thu May 007 07:48:21 GMT 2026",
			// A year cut short, a time cut short, no time at all.
			"Thu May 07 07:48:21 GMT 26",
			"Thu May 07 07:48 GMT 2026",
			"Thu May 07 GMT 2026",
			// The same parts the way other programs write them.
			"Thu, 07 May 2026 07:48:21 GMT",
			"07 May 2026 07:48:21 GMT",
			"May 07 07:48:21 GMT 2026",
			"05/07/2026 07:48:21 GMT",
		];
		assert.deepEqual(daysOfRecords(nearly), nearly.map(() => null));
	});

	/** A night of sleep as the export has it, and the two things it has for a day without one. */
	const nightOf = (day: string, more: object = {}) => ({ calendarDate: day, sleepStartTimestampGMT: `${day}T19:00:00.0`, sleepEndTimestampGMT: `${day}T23:00:00.0`, deepSleepSeconds: 3600, retro: false, ...more });
	const nap = (day: string, hour: number) => ({ napTimeSec: 1200, napStartTimestampGMT: text(day, hour), napEndTimestampGMT: text(day, hour, 20), calendarDate: day });
	const SHELL = { retro: false };

	it("a sleep record that holds naps and no night takes the date of its first nap; a record with neither has no day", () => {
		const t = setup();
		const s = t.importZip(
			makeGarminExport({
				sleep: [
					{ napList: [nap("2026-11-23", 9)], retro: false, n: 1 },
					// Naps of two days in one record: the first one's date.
					{ napList: [nap("2026-11-24", 8), nap("2026-11-25", 1), nap("2026-11-25", 9)], retro: false, n: 2 },
					// The date in the other two ways Garmin writes one.
					{ napList: [{ ...nap("2026-11-20", 9), calendarDate: "2026-11-20T00:00:00.0" }], retro: false, n: 3 },
					{ napList: [{ ...nap("2026-11-21", 9), calendarDate: ms("2026-11-21") }], retro: false, n: 4 },
					// A record that says its own date keeps it, whatever its naps say.
					nightOf("2026-11-22", { napList: [nap("2026-11-19", 9)], n: 5 }),
					{ calendarDate: "2026-11-18", napList: [nap("2026-11-17", 9)], retro: false, n: 6 },
					{ ...SHELL, n: 7 },
					{ napList: [], retro: false, n: 8 },
					{ napList: null, retro: false, n: 9 },
					// What is no list of naps says nothing: a text, a nap that is no object, a nap without a date.
					{ napList: "2026-11-23", retro: false, n: 10 },
					{ napList: ["2026-11-23"], retro: false, n: 11 },
					{ napList: [{ napTimeSec: 600 }], retro: false, n: 12 },
				],
			}),
		);
		assert.deepEqual(s.records, { sleepData: { seen: 12, added: 12 } });
		assert.deepEqual(
			t.rows("SELECT json_extract(payload, '$.n') AS n, day FROM export_record ORDER BY 1").map((r) => r.day),
			["2026-11-23", "2026-11-24", "2026-11-20", "2026-11-21", "2026-11-22", "2026-11-18", null, null, null, null, null, null],
		);
		assert.deepEqual(t.rows("SELECT records, first_day, last_day FROM v_export_coverage"), [{ records: 12, first_day: "2026-11-18", last_day: "2026-11-24" }]);
	});

	it("a sleep record that has its day from a nap is still no night: not counted in the export's nights, also on a day the API has a night for", async () => {
		const t = setup();
		t.fake.addDay("2026-11-23");
		await t.sync();
		assert.equal(t.one("SELECT count(*) AS n FROM day_data WHERE dataset = 'sleep' AND day = '2026-11-23' AND payload IS NOT NULL").n, 1, "the API side has the night of the 23rd");
		const s = t.importZip(makeGarminExport({ sleep: [nightOf("2026-11-22"), { napList: [nap("2026-11-23", 9)], retro: false }, { napList: [nap("2026-11-24", 9)], retro: false }, SHELL] }));
		assert.deepEqual(t.rows("SELECT day, count(*) AS n FROM export_record GROUP BY day ORDER BY day IS NULL, day"), [{ day: "2026-11-22", n: 1 }, { day: "2026-11-23", n: 1 }, { day: "2026-11-24", n: 1 }, { day: null, n: 1 }]);
		assert.ok(s.checks.includes("nights of sleep: 1 in the export, 1 from the API, 0 in both"), s.checks.join("\n"));
	});

	it("a record without a date gets no day, is stored all the same, and is in no view that goes by day", () => {
		const t = setup();
		const s = t.importZip(
			exportOf({
				[HISTORY]: [
					{ trainingStatus: "PRODUCTIVE", timestamp: text("2026-03-01", 5) },
					{ calendarDate: null, trainingStatus: "MAINTAINING", timestamp: text("2026-03-01", 6) },
					{ calendarDate: "not known", trainingStatus: "RECOVERY", timestamp: text("2026-03-01", 7) },
				],
				// A date further inside the record is that part's date, not the record's.
				"DI-Connect-User/UserGoal_2022-02-07_2022-05-18.json": [{ userGoalType: "STEPS", startDate: { date: "2022-02-07" } }],
				[READINESS]: [{ timestamp: text("2026-03-02", 2), timestampLocal: text("2026-03-02", 7), score: 81 }],
			}),
		);
		assert.deepEqual(s.records, { TrainingHistory: { seen: 3, added: 3 }, UserGoal: { seen: 1, added: 1 }, TrainingReadinessDTO: { seen: 1, added: 1 } });
		assert.deepEqual(t.one("SELECT count(*) AS records, count(day) AS with_a_day FROM export_record"), { records: 5, with_a_day: 0 });
		assert.deepEqual(t.rows("SELECT * FROM v_training_status"), []);
		assert.deepEqual(t.rows("SELECT * FROM v_training_readiness"), []);
		assert.deepEqual(t.rows("SELECT kind, records, first_day, last_day FROM v_export_coverage ORDER BY kind"), [
			{ kind: "TrainingHistory", records: 3, first_day: null, last_day: null },
			{ kind: "TrainingReadinessDTO", records: 1, first_day: null, last_day: null },
			{ kind: "UserGoal", records: 1, first_day: null, last_day: null },
		]);
	});

	it("a file that is one object is one record, stored once as it stands", () => {
		const t = setup();
		const profile = { height: 180, weight: 81600, zones: [{ zone: 1, floor: 103 }, { zone: 2, floor: 122 }] };
		const plan = { calendarDate: "2026-03-01", trainingPlans: [{ id: 1 }, { id: 2 }] };
		// The real export wraps this one in a list; the object holds two lists, so it is one record too.
		const logging = [{ dailyLogList: [{ behaviourName: "a" }, { behaviourName: "b" }], trackedBehaviourList: [{ behaviourName: "a" }] }];
		const s = t.importZip(
			exportOf({
				"DI-Connect-Wellness/123456789_userBioMetricProfileData.json": profile,
				[`DI-Connect-Fitness/${ADDRESS}_trainingPlan.json`]: plan,
				"DI-Connect-Wellness/123456789_LifestyleLogging.json": logging,
			}),
		);
		const once = { seen: 1, added: 1 };
		assert.deepEqual(s.records, { userBioMetricProfileData: once, trainingPlan: once, LifestyleLogging: once });
		assert.deepEqual(
			t.rows("SELECT kind, day, payload FROM export_record ORDER BY kind").map((r) => [r.kind, r.day, JSON.parse(r.payload)]),
			[
				["LifestyleLogging", null, logging[0]],
				["trainingPlan", "2026-03-01", plan],
				["userBioMetricProfileData", null, profile],
			],
		);
	});
});

describe("records that are in one export more than once", () => {
	it("are stored once, and the summary says how many were read and how many of them were new", () => {
		const t = setup();
		const a = { calendarDate: "2026-03-01", activityId: 101, estimatedSweatLossInML: 640, duration: 3600 };
		const b = { calendarDate: "2026-03-02", activityId: 102, estimatedSweatLossInML: 300, duration: 1800 };
		// Garmin cuts the history into files whose ends overlap: the last record of one is the first of the next.
		const s = t.importZip(
			exportOf({
				"DI-Connect-Aggregator/HydrationLogFile_2026-01-01_2026-03-01.json": [a, a],
				"DI-Connect-Aggregator/HydrationLogFile_2026-03-01_2026-06-09.json": [a, b],
				// The same content under another kind is a record of that kind.
				"DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json": [a],
			}),
		);
		assert.deepEqual(s.records, { HydrationLogFile: { seen: 4, added: 2 }, UDSFile: { seen: 1, added: 1 } });
		assert.deepEqual(t.rows("SELECT kind, json_extract(payload, '$.activityId') AS id, first_run, last_run FROM export_record ORDER BY kind, id"), [
			{ kind: "HydrationLogFile", id: 101, first_run: 1, last_run: 1 },
			{ kind: "HydrationLogFile", id: 102, first_run: 1, last_run: 1 },
			{ kind: "UDSFile", id: 101, first_run: 1, last_run: 1 },
		]);
		assert.deepEqual(t.rows("SELECT activity_id FROM v_sweat_loss ORDER BY 1"), [{ activity_id: 101 }, { activity_id: 102 }], "and a view gives it once");
		const again = t.importZip(
			exportOf({
				"DI-Connect-Aggregator/HydrationLogFile_2026-01-01_2026-03-01.json": [a, a, b],
				"DI-Connect-Aggregator/HydrationLogFile_2026-03-01_2026-06-09.json": [b, { ...b, activityId: 103 }, { ...b, activityId: 103 }],
			}),
		);
		assert.deepEqual(again.records, { HydrationLogFile: { seen: 6, added: 1 } }, "against what the archive already holds, too");
	});

	it("the same record with its fields in another order is the same record; a list in another order is not", () => {
		const t = setup();
		const s = t.importZip(
			exportOf({
				[HEALTH_STATUS]: [
					{ calendarDate: "2026-03-01", updateTimestampUTC: text("2026-03-01", 4), metrics: [{ type: "HRV", value: 41 }, { type: "HR", value: 66 }] },
					{ metrics: [{ value: 41, type: "HRV" }, { value: 66, type: "HR" }], updateTimestampUTC: text("2026-03-01", 4), calendarDate: "2026-03-01" },
					{ calendarDate: "2026-03-01", updateTimestampUTC: text("2026-03-01", 4), metrics: [{ type: "HR", value: 66 }, { type: "HRV", value: 41 }] },
				],
			}),
		);
		assert.deepEqual(s.records, { healthStatusData: { seen: 3, added: 2 } });
		assert.equal(t.one("SELECT count(*) AS n FROM export_record").n, 2);
	});
});

describe("importing Garmin's export again", () => {
	/** An export with records of three kinds and two files of the watch. */
	const sample = () => ({
		trainingHistory: [{ calendarDate: "2026-03-01", timestamp: text("2026-03-01", 5), trainingStatus: "PRODUCTIVE" }, { calendarDate: ms("2026-03-02"), timestamp: text("2026-03-02", 5), trainingStatus: "RECOVERY" }],
		fitnessAge: [{ asOfDateGmt: "2026-03-01T00:00:00.0", createTimestamp: text("2026-03-01", 5), currentBioAge: 37.6 }],
		personalRecords: [{ personalRecordId: 1, value: 1500.5 }],
		uploaded: { "1.fit": makeFit(4, ms("2026-11-20", 10), 1), "2.fit": makeFit(32, ms("2026-11-21", 0), 2) },
	});

	it("leaves every file of the watch as it was but for the import that saw it last, and counts none as new", () => {
		const t = setup();
		const zip = makeGarminExport(sample());
		const first = t.importZip(zip, "export.zip");
		const before = t.rows("SELECT * FROM export_file ORDER BY sha256");
		const again = t.importZip(zip, "export.zip");
		assert.deepEqual(again.files, { seen: 2, added: 0, byKind: { "fit type 4": 1, "fit type 32": 1 } });
		assert.deepEqual(t.rows("SELECT * FROM export_file ORDER BY sha256"), before.map((r) => ({ ...r, last_run: again.runId })));
		assert.deepEqual(before.map((r) => [r.first_run, r.last_run]), [[first.runId, first.runId], [first.runId, first.runId]]);
		// Each import is a run of its own, of the same file.
		assert.deepEqual(t.rows("SELECT id, source, file_sha256, started_at FROM import_run ORDER BY id"), [
			{ id: first.runId, source: "garmin_export", file_sha256: first.fileSha256, started_at: "2026-11-26T08:00:00.000Z" },
			{ id: again.runId, source: "garmin_export", file_sha256: first.fileSha256, started_at: "2026-11-26T08:00:00.000Z" },
		]);
	});

	it("works the day of every record out again: a day set to something else by hand is right again", () => {
		const t = setup();
		const zip = makeGarminExport(sample());
		t.importZip(zip);
		const before = t.rows("SELECT kind, sha256, day, payload, first_run FROM export_record ORDER BY kind, sha256");
		assert.deepEqual(t.rows("SELECT kind, day FROM export_record ORDER BY kind, day"), [{ kind: "TrainingHistory", day: "2026-03-01" }, { kind: "TrainingHistory", day: "2026-03-02" }, { kind: "fitnessAgeData", day: "2026-03-01" }, { kind: "personalRecord", day: null }]);
		t.db.exec("UPDATE export_record SET day = '1999-12-31' WHERE kind = 'TrainingHistory'");
		t.db.exec("UPDATE export_record SET day = NULL WHERE kind = 'fitnessAgeData'");
		// A record that has no date had one put on it.
		t.db.exec("UPDATE export_record SET day = '1999-12-31' WHERE kind = 'personalRecord'");
		const again = t.importZip(zip);
		assert.deepEqual(Object.values(again.records).map((c) => c.added), [0, 0, 0]);
		assert.deepEqual(t.rows("SELECT kind, sha256, day, payload, first_run FROM export_record ORDER BY kind, sha256"), before);
	});

	it("works the type, the time and the activity of every file out again", async () => {
		const t = setup();
		const parts = sample();
		t.fake.addActivity(101, "2026-11-20 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": parts.uploaded["1.fit"] }) });
		await t.sync();
		const zip = makeGarminExport(parts);
		t.importZip(zip);
		const right = [
			{ format: "fit", fit_type: 4, created_gmt: "2026-11-20 10:00:00", activity_id: 101 },
			{ format: "fit", fit_type: 32, created_gmt: "2026-11-21 00:00:00", activity_id: null },
		];
		const now = () => t.rows("SELECT format, fit_type, created_gmt, activity_id FROM export_file ORDER BY fit_type");
		assert.deepEqual(now(), right);
		t.db.exec("UPDATE export_file SET format = 'gpx', fit_type = 99, created_gmt = '1999-12-31 00:00:00', activity_id = NULL");
		t.importZip(zip);
		assert.deepEqual(now(), right);
		// An activity id that is wrong is put right where the import finds the right one.
		t.db.exec("UPDATE export_file SET fit_type = NULL, created_gmt = NULL, activity_id = 999 WHERE activity_id = 101");
		t.importZip(zip);
		assert.deepEqual(now(), right);
	});

	it("keeps the activity a file was matched to when a later import works out none: the API's file is no longer on disk", async () => {
		const t = setup();
		const parts = sample();
		t.fake.addActivity(101, "2026-11-20 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": parts.uploaded["1.fit"] }) });
		await t.sync();
		const zip = makeGarminExport(parts);
		const first = t.importZip(zip);
		const matched = [{ fit_type: 4, activity_id: 101 }, { fit_type: 32, activity_id: null }];
		assert.deepEqual(t.rows("SELECT fit_type, activity_id FROM export_file ORDER BY fit_type"), matched);
		// The match is by content, which does not change: it stays true without the file to compare with.
		rmSync(join(t.dir, "files", "activities", "101.zip"));
		const later = t.importZip(zip);
		assert.deepEqual(t.rows("SELECT fit_type, activity_id FROM export_file ORDER BY fit_type"), matched);
		assert.deepEqual(t.rows("SELECT DISTINCT first_run, last_run FROM export_file"), [{ first_run: first.runId, last_run: later.runId }], "the later import did see both files");
	});

	it("an activity id that is on a file stays when an import works out none for it, whatever put it there", () => {
		const t = setup();
		const zip = makeGarminExport(sample());
		t.importZip(zip);
		assert.deepEqual(t.rows("SELECT fit_type, activity_id FROM export_file ORDER BY fit_type"), [{ fit_type: 4, activity_id: null }, { fit_type: 32, activity_id: null }]);
		t.db.exec("UPDATE export_file SET activity_id = 999");
		t.importZip(zip);
		assert.deepEqual(t.rows("SELECT fit_type, activity_id FROM export_file ORDER BY fit_type"), [{ fit_type: 4, activity_id: 999 }, { fit_type: 32, activity_id: 999 }]);
	});

	it("replaces the activity of a file when a later import works out another one: the sync has listed the multisport parent since", async () => {
		const t = setup();
		const recording = makeFit(4, ms("2026-11-20", 10), 1);
		const zip = makeGarminExport({ uploaded: { "1.fit": recording } });
		// Only a leg is in Garmin's list so far, and it has the recording.
		t.fake.addActivity(502, "2026-11-20 10:40:00", { type: "cycling", file: makeZip({ "502_ACTIVITY.fit": recording }) });
		await t.sync();
		t.importZip(zip);
		assert.deepEqual(t.rows("SELECT activity_id FROM export_file"), [{ activity_id: 502 }]);
		// The parent, with the same recording, comes with a later sync: the first id by number keeps a shared file.
		t.fake.addActivity(500, "2026-11-20 10:00:00", { type: "multi_sport", file: makeZip({ "500_ACTIVITY.fit": recording }) });
		t.clock.t += 86_400_000;
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, file_status FROM activity ORDER BY 1"), [{ activity_id: 500, file_status: 200 }, { activity_id: 502, file_status: 200 }]);
		const later = t.importZip(zip);
		assert.deepEqual(t.rows("SELECT activity_id FROM export_file"), [{ activity_id: 500 }]);
		assert.equal(later.files.added, 0);
	});

	it("gives a file its activity once the API side has that file: an import before the sync and one after", async () => {
		const t = setup();
		const parts = sample();
		const zip = makeGarminExport(parts);
		const early = t.importZip(zip);
		assert.deepEqual(t.rows("SELECT activity_id FROM export_file WHERE fit_type = 4"), [{ activity_id: null }]);
		assert.ok(early.checks.includes("activity files: 1 in the export, 0 of them byte for byte the file the API gave"), early.checks.join("\n"));
		t.fake.addActivity(101, "2026-11-20 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": parts.uploaded["1.fit"] }) });
		await t.sync();
		const late = t.importZip(zip);
		assert.deepEqual(t.rows("SELECT activity_id FROM export_file WHERE fit_type = 4"), [{ activity_id: 101 }]);
		assert.ok(late.checks.includes("activity files: 1 in the export, 1 of them byte for byte the file the API gave"), late.checks.join("\n"));
		assert.equal(late.files.added, 0);
	});

	it("never changes the payload of a stored record, also when a newer export writes the same record with its fields in another order", () => {
		const t = setup();
		const first = t.importZip(exportOf({ [HISTORY]: [{ calendarDate: "2026-03-01", timestamp: text("2026-03-01", 5), trainingStatus: "PRODUCTIVE", sport: { key: "running", id: 1 } }] }));
		const stored = t.rows("SELECT sha256, payload, first_run FROM export_record");
		assert.equal(stored[0]!.payload, '{"calendarDate":"2026-03-01","timestamp":"2026-03-01T05:00:00.0","trainingStatus":"PRODUCTIVE","sport":{"key":"running","id":1}}');
		const later = t.importZip(exportOf({ [HISTORY]: [{ sport: { id: 1, key: "running" }, trainingStatus: "PRODUCTIVE", timestamp: text("2026-03-01", 5), calendarDate: "2026-03-01" }] }));
		assert.deepEqual(later.records, { TrainingHistory: { seen: 1, added: 0 } });
		assert.deepEqual(t.rows("SELECT sha256, payload, first_run FROM export_record"), stored);
		assert.deepEqual(t.rows("SELECT first_run, last_run FROM export_record"), [{ first_run: first.runId, last_run: later.runId }]);
	});

	it("a file of the watch that a newer export holds in another place is the same file, found where the newer export has it", () => {
		const t = setup();
		const ride = makeFit(4, ms("2026-11-20", 10), 1);
		const first = t.importZip(makeGarminExport({ uploaded: { "1.fit": ride } }));
		const later = t.importZip(makeGarminExport({ extra: { "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip": makeZip({ "renamed.fit": ride }) } }));
		assert.deepEqual(later.files, { seen: 1, added: 0, byKind: { "fit type 4": 1 } });
		assert.deepEqual(t.rows("SELECT path, first_run, last_run FROM export_file"), [{ path: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip!/renamed.fit", first_run: first.runId, last_run: later.runId }]);
		// The run names the zip that path is in.
		assert.equal(t.one("SELECT file_name FROM import_run WHERE id = ?", later.runId).file_name, later.keptAs.slice("export/".length));
	});
});

/**
 * The views that give one row per day. `file` is where the export keeps the kind, `record` builds a
 * record of a day, written at an hour of it (UTC) and carrying a number, `select` reads the day and
 * that number back from the view.
 */
const PER_DAY: { view: string; file: string; record: (day: string, hour: number, mark: number) => object; select: string }[] = [
	{ view: "v_training_status", file: HISTORY, record: (day, hour, mark) => ({ calendarDate: day, timestamp: text(day, hour), trainingStatus: "PRODUCTIVE", weeklyTrainingLoadSum: mark }), select: "SELECT day, weekly_load AS mark FROM v_training_status" },
	// The newer metrics write both the day and the moment as milliseconds.
	{ view: "v_training_load", file: METRICS("MetricsAcuteTrainingLoad"), record: (day, hour, mark) => ({ calendarDate: ms(day), timestamp: ms(day, hour), dailyTrainingLoadAcute: mark }), select: "SELECT day, acute_load AS mark FROM v_training_load" },
	{ view: "v_race_predictions", file: METRICS("RunRacePredictions"), record: (day, hour, mark) => ({ calendarDate: day, timestamp: text(day, hour), raceTime5K: mark }), select: "SELECT day, race_5k_s AS mark FROM v_race_predictions" },
	{ view: "v_endurance_score", file: METRICS("EnduranceScore"), record: (day, hour, mark) => ({ calendarDate: ms(day), timestamp: ms(day, hour), overallScore: mark }), select: "SELECT day, endurance_score AS mark FROM v_endurance_score" },
	{ view: "v_hill_score", file: METRICS("HillScore"), record: (day, hour, mark) => ({ calendarDate: ms(day), timestamp: ms(day, hour), overallScore: mark }), select: "SELECT day, hill_score AS mark FROM v_hill_score" },
	{ view: "v_acclimation", file: METRICS("MetricsHeatAltitudeAcclimation"), record: (day, hour, mark) => ({ calendarDate: day, timestamp: text(day, hour), altitudeAcclimation: mark }), select: "SELECT day, altitude_acclimation_m AS mark FROM v_acclimation" },
	{ view: "v_fitness_age", file: "DI-Connect-Wellness/123456789_fitnessAgeData.json", record: (day, hour, mark) => ({ asOfDateGmt: text(day, 0), createTimestamp: text(day, hour), rhr: mark }), select: "SELECT day, resting_hr AS mark FROM v_fitness_age" },
	{ view: "v_health_status", file: HEALTH_STATUS, record: (day, hour, mark) => ({ calendarDate: day, updateTimestampUTC: text(day, hour), metrics: [{ type: "HRV", value: mark }] }), select: "SELECT day, value AS mark FROM v_health_status" },
	{ view: "v_vo2max_history", file: METRICS("MetricsMaxMetData"), record: (day, hour, mark) => ({ calendarDate: day, updateTimestamp: text(day, hour), vo2MaxValue: mark }), select: "SELECT day, vo2max AS mark FROM v_vo2max_history" },
];
/** The views over Garmin's export that do not go by day: three with one row per thing a record is about (PER_KEY below), and the coverage. */
const PER_RECORD = ["v_training_readiness", "v_biometrics", "v_sweat_loss", "v_export_coverage"];

describe("the views that give one row per day", () => {
	it("this file knows every view over Garmin's export", () => {
		const known = [...PER_DAY.map((v) => v.view), ...PER_RECORD, "v_strava_activities", "v_all_activities"];
		assert.deepEqual(Object.keys(IMPORT_VIEWS).sort(), known.sort(), "a view was added or removed: give it its tests here");
	});

	for (const v of PER_DAY) {
		it(`${v.view}: the record written last that day is the day's row, wherever it stands in the file`, () => {
			const t = setup();
			t.importZip(exportOf({ [v.file]: [v.record("2026-03-01", 12, 2), v.record("2026-03-01", 20, 3), v.record("2026-03-01", 4, 1), v.record("2026-03-02", 6, 5), v.record("2026-03-02", 3, 4)] }));
			assert.deepEqual(t.rows(`${v.select} ORDER BY day`), [{ day: "2026-03-01", mark: 3 }, { day: "2026-03-02", mark: 5 }]);
		});

		it(`${v.view}: of two records written at the same moment the one from the newest import wins`, () => {
			// In both orders, so that nothing but the import decides.
			for (const [older, newer] of [[1, 2], [2, 1]]) {
				const t = setup();
				const a = exportOf({ [v.file]: [v.record("2026-03-01", 12, older!)] });
				const b = exportOf({ [v.file]: [v.record("2026-03-01", 12, newer!)] });
				t.importZip(a);
				t.importZip(b);
				assert.deepEqual(t.rows(v.select), [{ day: "2026-03-01", mark: newer }], `${older} imported first, then ${newer}`);
				// The older export once more: now it is the newest import that has the record.
				t.importZip(a);
				assert.deepEqual(t.rows(v.select), [{ day: "2026-03-01", mark: older }], `${older} imported again`);
			}
		});

		it(`${v.view}: a record written later in the day wins over an earlier one, whichever import brought it`, () => {
			const t = setup();
			t.importZip(exportOf({ [v.file]: [v.record("2026-03-01", 20, 1)] }));
			t.importZip(exportOf({ [v.file]: [v.record("2026-03-01", 12, 2)] }));
			assert.deepEqual(t.rows(v.select), [{ day: "2026-03-01", mark: 1 }]);
		});
	}

	it("a view over a kind the archive has nothing of is empty, not an error: before any import and after one without that kind", () => {
		const t = setup();
		const views = [...PER_DAY.map((v) => v.view), "v_training_readiness", "v_biometrics", "v_sweat_loss"];
		for (const view of views) assert.deepEqual(t.rows(`SELECT * FROM ${view}`), [], `${view} before any import`);
		assert.deepEqual(t.rows("SELECT * FROM v_export_coverage"), []);
		// Kinds no view reads, and records of the right kinds without a day.
		t.importZip(exportOf({ [METRICS("CyclingAbility")]: [{ calendarDate: "2026-03-01", profileType: "ALL_ROUNDER" }], [`DI-Connect-Fitness/${ADDRESS}_gear.json`]: [{ gearPk: 7 }] }));
		for (const view of views) assert.deepEqual(t.rows(`SELECT * FROM ${view}`), [], `${view} after an import without its kind`);
		assert.equal(t.one("SELECT count(*) AS n FROM v_export_coverage").n, 2);
	});

	it("a reader gets every one of these views from the program itself, whatever views the file holds", () => {
		const t = setup();
		t.importZip(exportOf(Object.fromEntries(PER_DAY.map((v) => [v.file, [v.record("2026-03-01", 12, 7)]]))));
		// The file as an older program left it: the import tables are there, these views are not.
		const views = [...PER_DAY.map((v) => v.view), ...PER_RECORD];
		for (const view of views) t.db.exec(`DROP VIEW ${view}`);
		const reader = openArchive(t.dir, { readOnly: true });
		try {
			for (const v of PER_DAY) assert.deepEqual(reader.prepare(v.select).all().map((r) => ({ ...r })), [{ day: "2026-03-01", mark: 7 }], v.view);
			for (const view of ["v_training_readiness", "v_biometrics", "v_sweat_loss"]) assert.deepEqual(reader.prepare(`SELECT * FROM ${view}`).all(), [], view);
			assert.equal(reader.prepare("SELECT count(*) AS n FROM v_export_coverage").get()!.n, PER_DAY.length);
		} finally {
			reader.close();
		}
		assert.equal(t.one("SELECT count(*) AS n FROM sqlite_master WHERE type = 'view' AND name IN ('v_hill_score', 'v_sweat_loss')").n, 0, "and the file was not written for it");
	});
});

describe("v_training_status", () => {
	it("gives the status, both trends, the weekly load with its optimal range and the moment of the record", () => {
		const t = setup();
		t.importZip(exportOf({ [HISTORY]: [{ userProfilePK: 1, calendarDate: "2026-03-01", deviceId: 1, timestamp: text("2026-03-01", 18), weeklyTrainingLoadSum: 380, loadTunnelMin: 300, loadTunnelMax: 600, trainingStatus: "MAINTAINING", fitnessLevelTrend: "NO_CHANGE", loadLevelTrend: "INCREASING" }] }));
		assert.deepEqual(t.rows("SELECT * FROM v_training_status"), [{ day: "2026-03-01", status: "MAINTAINING", fitness_trend: "NO_CHANGE", load_trend: "INCREASING", weekly_load: 380, load_optimal_min: 300, load_optimal_max: 600, updated_gmt: "2026-03-01T18:00:00.0" }]);
	});

	it("is the day's last record whatever it says: NO_STATUS after a status hides the status, whichever watch and whichever import it came from", () => {
		const t = setup();
		const record = (day: string, hour: number, status: string, deviceId: number, load?: number) => ({ calendarDate: day, timestamp: text(day, hour), deviceId, trainingStatus: status, ...(load === undefined ? {} : { weeklyTrainingLoadSum: load }) });
		t.importZip(
			exportOf({
				[HISTORY]: [
					// NO_STATUS before, between and after two records with a status: the last of the day is NO_STATUS.
					record("2026-03-01", 1, "NO_STATUS", 2),
					record("2026-03-01", 5, "PRODUCTIVE", 1),
					record("2026-03-01", 9, "NO_STATUS", 2),
					record("2026-03-01", 12, "MAINTAINING", 1),
					record("2026-03-01", 19, "NO_STATUS", 2),
					// A status after NO_STATUS: the last of the day has a status.
					record("2026-03-02", 8, "NO_STATUS", 2),
					record("2026-03-02", 19, "PEAKING", 1),
					record("2026-03-03", 5, "RECOVERY", 1),
					// The shape the real export has on seven days: at midnight a status with a load of 0, the day's last record NO_STATUS with the load.
					record("2026-03-04", 0, "DETRAINING", 1, 0),
					record("2026-03-04", 18, "NO_STATUS", 1, 150),
				],
			}),
		);
		// A newer export brings a later NO_STATUS for a day that has a status from the older one.
		t.importZip(exportOf({ [HISTORY]: [record("2026-03-03", 21, "NO_STATUS", 2)] }));
		assert.deepEqual(t.rows("SELECT day, status, weekly_load, updated_gmt FROM v_training_status ORDER BY day"), [
			{ day: "2026-03-01", status: "NO_STATUS", weekly_load: null, updated_gmt: "2026-03-01T19:00:00.0" },
			{ day: "2026-03-02", status: "PEAKING", weekly_load: null, updated_gmt: "2026-03-02T19:00:00.0" },
			{ day: "2026-03-03", status: "NO_STATUS", weekly_load: null, updated_gmt: "2026-03-03T21:00:00.0" },
			{ day: "2026-03-04", status: "NO_STATUS", weekly_load: 150, updated_gmt: "2026-03-04T18:00:00.0" },
		]);
	});

	it("a record without the status field is a record like any other: the day's row when it is the last, passed over when it is not", () => {
		const t = setup();
		t.importZip(
			exportOf({
				[HISTORY]: [
					// The last of its day: the row has no status, and the rest of that record.
					{ calendarDate: "2026-03-01", timestamp: text("2026-03-01", 5), trainingStatus: "PRODUCTIVE", weeklyTrainingLoadSum: 300 },
					{ calendarDate: "2026-03-01", timestamp: text("2026-03-01", 20), weeklyTrainingLoadSum: 310, fitnessLevelTrend: "NO_CHANGE" },
					// Earlier than a record with a status: that one is the day's.
					{ calendarDate: "2026-03-02", timestamp: text("2026-03-02", 4), weeklyTrainingLoadSum: 10 },
					{ calendarDate: "2026-03-02", timestamp: text("2026-03-02", 5), trainingStatus: "MAINTAINING", weeklyTrainingLoadSum: 320 },
					// The same with the field there and empty.
					{ calendarDate: "2026-03-03", timestamp: text("2026-03-03", 4), trainingStatus: null, weeklyTrainingLoadSum: 20 },
					{ calendarDate: "2026-03-03", timestamp: text("2026-03-03", 5), trainingStatus: "RECOVERY", weeklyTrainingLoadSum: 330 },
					// Alone on its day.
					{ calendarDate: "2026-03-04", timestamp: text("2026-03-04", 5), weeklyTrainingLoadSum: 340 },
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT day, status, fitness_trend, weekly_load, updated_gmt FROM v_training_status ORDER BY day"), [
			{ day: "2026-03-01", status: null, fitness_trend: "NO_CHANGE", weekly_load: 310, updated_gmt: "2026-03-01T20:00:00.0" },
			{ day: "2026-03-02", status: "MAINTAINING", fitness_trend: null, weekly_load: 320, updated_gmt: "2026-03-02T05:00:00.0" },
			{ day: "2026-03-03", status: "RECOVERY", fitness_trend: null, weekly_load: 330, updated_gmt: "2026-03-03T05:00:00.0" },
			{ day: "2026-03-04", status: null, fitness_trend: null, weekly_load: 340, updated_gmt: "2026-03-04T05:00:00.0" },
		]);
	});
});

describe("v_training_readiness", () => {
	const morning = {
		userProfilePK: 1, calendarDate: "2026-03-02", timestamp: text("2026-03-02", 2), timestampLocal: text("2026-03-02", 7), deviceId: 1, level: "HIGH", feedbackLong: "LONG", feedbackShort: "WELL_RECOVERED",
		sleepScoreFactorPercent: 81, recoveryTime: 95, recoveryTimeFactorPercent: 97, acwrFactorPercent: 72, stressHistoryFactorPercent: 88, hrvFactorPercent: 93, sleepHistoryFactorPercent: 64,
		validSleep: true, inputContext: "AFTER_WAKEUP_RESET", hrvWeeklyAverage: 44, acuteLoad: 210, sleepScore: 84, score: 81,
	};

	it("gives every number of a calculation under its own name", () => {
		const t = setup();
		t.importZip(exportOf({ [READINESS]: [morning] }));
		assert.deepEqual(t.rows("SELECT * FROM v_training_readiness"), [
			{
				day: "2026-03-02", at_local: "2026-03-02 07:00:00.0", context: "AFTER_WAKEUP_RESET", score: 81, level: "HIGH", sleep_score: 84,
				// 95 minutes.
				recovery_time_h: 1.6,
				acute_load: 210, hrv_weekly_avg_ms: 44, sleep_factor_pct: 81, recovery_factor_pct: 97, load_factor_pct: 72, hrv_factor_pct: 93, stress_factor_pct: 88, sleep_history_factor_pct: 64, feedback: "WELL_RECOVERED",
			},
		]);
	});

	it("has one row per calculation: every one of a day, and one that the export holds twice only once", () => {
		const t = setup();
		const calc = (hour: number, context: string, score: number) => ({ calendarDate: "2026-03-02", timestamp: text("2026-03-02", hour), timestampLocal: text("2026-03-02", hour + 5), inputContext: context, score });
		t.importZip(
			exportOf({
				[METRICS("TrainingReadinessDTO").replace("20260410", "20260302")]: [calc(2, "AFTER_WAKEUP_RESET", 81), calc(7, "UPDATE_REALTIME_VARIABLES", 74)],
				[READINESS]: [calc(7, "UPDATE_REALTIME_VARIABLES", 74), calc(12, "AFTER_POST_EXERCISE_RESET", 42), { ...calc(1, "UPDATE_REALTIME_VARIABLES", 60), calendarDate: "2026-03-03" }],
			}),
		);
		assert.deepEqual(t.rows("SELECT day, at_local, context, score FROM v_training_readiness ORDER BY day, at_local"), [
			{ day: "2026-03-02", at_local: "2026-03-02 07:00:00.0", context: "AFTER_WAKEUP_RESET", score: 81 },
			{ day: "2026-03-02", at_local: "2026-03-02 12:00:00.0", context: "UPDATE_REALTIME_VARIABLES", score: 74 },
			{ day: "2026-03-02", at_local: "2026-03-02 17:00:00.0", context: "AFTER_POST_EXERCISE_RESET", score: 42 },
			{ day: "2026-03-03", at_local: "2026-03-02 06:00:00.0", context: "UPDATE_REALTIME_VARIABLES", score: 60 },
		]);
	});

	it("still has one row for a calculation that a newer export writes with one more field", () => {
		const t = setup();
		t.importZip(exportOf({ [READINESS]: [morning] }));
		const later = t.importZip(exportOf({ [READINESS]: [{ ...morning, primaryTrainingDevice: true }] }));
		assert.deepEqual(later.records, { TrainingReadinessDTO: { seen: 1, added: 1 } }, "the other wording is stored beside the first");
		assert.deepEqual(t.rows("SELECT day, at_local, score FROM v_training_readiness"), [{ day: "2026-03-02", at_local: "2026-03-02 07:00:00.0", score: 81 }]);
	});

	const calc = (day: string, local: string | undefined, context: string | null | undefined, score: number) => ({ calendarDate: day, ...(local === undefined ? {} : { timestampLocal: local }), ...(context === undefined ? {} : { inputContext: context }), score });

	it("two calculations at the same local time are two rows when their contexts differ, and so are two of one time and context filed under two days", () => {
		const t = setup();
		const at = text("2026-03-02", 7);
		t.importZip(
			exportOf({
				[READINESS]: [
					calc("2026-03-02", at, "AFTER_WAKEUP_RESET", 81),
					calc("2026-03-02", at, "UPDATE_REALTIME_VARIABLES", 74),
					calc("2026-03-03", at, "UPDATE_REALTIME_VARIABLES", 60),
					// And the same context at another time of the same day.
					calc("2026-03-02", text("2026-03-02", 9), "UPDATE_REALTIME_VARIABLES", 55),
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT day, at_local, context, score FROM v_training_readiness ORDER BY day, at_local, context"), [
			{ day: "2026-03-02", at_local: "2026-03-02 07:00:00.0", context: "AFTER_WAKEUP_RESET", score: 81 },
			{ day: "2026-03-02", at_local: "2026-03-02 07:00:00.0", context: "UPDATE_REALTIME_VARIABLES", score: 74 },
			{ day: "2026-03-02", at_local: "2026-03-02 09:00:00.0", context: "UPDATE_REALTIME_VARIABLES", score: 55 },
			{ day: "2026-03-03", at_local: "2026-03-02 07:00:00.0", context: "UPDATE_REALTIME_VARIABLES", score: 60 },
		]);
	});

	it("calculations that lack the local time or the context are never merged: not with each other, not with complete ones, not by a later import", () => {
		const t = setup();
		const at = text("2026-03-02", 7);
		const incomplete = [
			// Without a context, twice at one time.
			calc("2026-03-02", at, undefined, 70),
			calc("2026-03-02", at, undefined, 71),
			calc("2026-03-02", at, null, 72),
			// Without a time, twice in one context.
			calc("2026-03-02", undefined, "AFTER_WAKEUP_RESET", 73),
			calc("2026-03-02", undefined, "AFTER_WAKEUP_RESET", 74),
			// With neither.
			calc("2026-03-02", undefined, undefined, 75),
			calc("2026-03-02", undefined, undefined, 76),
		];
		t.importZip(exportOf({ [READINESS]: [...incomplete, calc("2026-03-02", at, "AFTER_WAKEUP_RESET", 77)] }));
		const scores = () => t.rows("SELECT score FROM v_training_readiness ORDER BY score").map((r) => r.score);
		assert.deepEqual(scores(), [70, 71, 72, 73, 74, 75, 76, 77]);
		// The same records once more are the same rows.
		t.importZip(exportOf({ [READINESS]: incomplete.map(reversed) }));
		assert.deepEqual(scores(), [70, 71, 72, 73, 74, 75, 76, 77]);
		// One of them written differently by a later export has nothing to say which record it replaces: it stands beside it.
		t.importZip(exportOf({ [READINESS]: [{ ...calc("2026-03-02", at, undefined, 70), level: "LOW" }, { ...calc("2026-03-02", at, "AFTER_WAKEUP_RESET", 77), level: "HIGH" }] }));
		assert.deepEqual(scores(), [70, 70, 71, 72, 73, 74, 75, 76, 77], "the complete one is still one row");
	});
});

describe("v_health_status", () => {
	it("takes the day's last update and gives one row per metric of that update alone", () => {
		const t = setup();
		t.importZip(
			exportOf({
				[HEALTH_STATUS]: [
					{
						calendarDate: "2026-03-01", createTimestampUTC: text("2026-03-01", 2), updateTimestampUTC: text("2026-03-01", 9), outliersCount: 1,
						metrics: [
							{ type: "HRV", value: 41, baselineUpperLimit: 45, baselineLowerLimit: 28, status: "IN_RANGE", percentage: 40, feedbackKey: "a" },
							{ type: "HR", value: 66, baselineUpperLimit: 61, baselineLowerLimit: 49, status: "HIGH", percentage: 110, feedbackKey: "b" },
							// No reading that night: the baseline is there, the value is not.
							{ type: "SPO2", baselineUpperLimit: 99, baselineLowerLimit: 93, status: "NO_DATA", percentage: 0, feedbackKey: "c" },
						],
					},
					// An earlier state of the same day, with a metric the last update no longer has.
					{ calendarDate: "2026-03-01", updateTimestampUTC: text("2026-03-01", 4), metrics: [{ type: "HRV", value: 39, baselineUpperLimit: 45, baselineLowerLimit: 28, status: "IN_RANGE" }, { type: "SKIN_TEMP_C", value: 0.3, baselineUpperLimit: 1, baselineLowerLimit: -1, status: "IN_RANGE" }] },
					{ calendarDate: "2026-03-02", updateTimestampUTC: text("2026-03-02", 4), metrics: [{ type: "RESPIRATION", value: 14.5, baselineUpperLimit: 16, baselineLowerLimit: 12, status: "IN_RANGE" }] },
					// A day whose record holds no metrics has no row.
					{ calendarDate: "2026-03-03", updateTimestampUTC: text("2026-03-03", 4), metrics: [] },
					{ calendarDate: "2026-03-04", updateTimestampUTC: text("2026-03-04", 4) },
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT * FROM v_health_status ORDER BY day, metric"), [
			{ day: "2026-03-01", metric: "HR", value: 66, baseline_low: 49, baseline_high: 61, status: "HIGH" },
			{ day: "2026-03-01", metric: "HRV", value: 41, baseline_low: 28, baseline_high: 45, status: "IN_RANGE" },
			{ day: "2026-03-01", metric: "SPO2", value: null, baseline_low: 93, baseline_high: 99, status: "NO_DATA" },
			{ day: "2026-03-02", metric: "RESPIRATION", value: 14.5, baseline_low: 12, baseline_high: 16, status: "IN_RANGE" },
		]);
	});
});

describe("v_vo2max_history", () => {
	it("has one row per day and sport, GENERIC for a record that names no sport, and the day's last record of each", () => {
		const t = setup();
		const record = (day: string, hour: number, vo2: number, met: number, sport?: string | null) => ({ userProfilePK: 1, calendarDate: day, deviceId: 1, updateTimestamp: text(day, hour), vo2MaxValue: vo2, maxMet: met, ...(sport === undefined ? {} : { sport, subSport: "GENERIC" }) });
		t.importZip(
			exportOf({
				[METRICS("MetricsMaxMetData")]: [
					record("2026-03-01", 6, 48, 13.714285),
					record("2026-03-01", 18, 49, 14.006),
					record("2026-03-01", 20, 51, 14.5749, "RUNNING"),
					record("2026-03-01", 7, 50, 14.2857, "RUNNING"),
					record("2026-03-01", 9, 44, 12.571428, "WALKING"),
					record("2026-03-02", 6, 47, 13.428571, null),
					record("2026-03-03", 6, 52, 14.857142, "RUNNING"),
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT * FROM v_vo2max_history ORDER BY day, sport"), [
			{ day: "2026-03-01", sport: "GENERIC", vo2max: 49, max_met: 14.01 },
			{ day: "2026-03-01", sport: "RUNNING", vo2max: 51, max_met: 14.57 },
			{ day: "2026-03-01", sport: "WALKING", vo2max: 44, max_met: 12.57 },
			{ day: "2026-03-02", sport: "GENERIC", vo2max: 47, max_met: 13.43 },
			{ day: "2026-03-03", sport: "RUNNING", vo2max: 52, max_met: 14.86 },
		]);
	});
});

describe("v_biometrics", () => {
	it("has one row per change, the weight in kilograms, and nothing where the change does not touch a number", () => {
		const t = setup();
		const change = (day: string, sequence: number, more: object) => ({ version: 1, metaData: { userProfilePK: 1, calendarDate: `${day}T13:29:12.217`, sequence }, userSetNullForHeight: false, ...more });
		t.importZip(
			exportOf({
				[BIOMETRICS]: [
					change("2026-02-10", 1, { weight: { weight: 81160, sourceType: "MANUAL", timestampGMT: "2026-02-10T08:00:00.0" }, height: 180.5, vo2MaxRunning: 49 }),
					// Two changes on one day are two rows.
					change("2026-02-10", 2, { weight: { weight: 81149, sourceType: "INDEX_SCALE" } }),
					change("2026-02-20", 3, { functionalThresholdPower: 240, sportId: 2, ftpAutoDetected: true }),
					// Garmin's own spelling of the field: "HearRate".
					change("2026-02-25", 4, { lactateThresholdSpeed: 0.336, lactateThresholdHearRate: 168, vo2MaxRunning: 50 }),
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT * FROM v_biometrics ORDER BY day, weight_kg DESC"), [
			{ day: "2026-02-10", vo2max_running: 49, weight_kg: 81.2, height_cm: 180.5, ftp_w: null, ftp_sport: null, lactate_threshold_hr: null, lactate_threshold_speed: null },
			{ day: "2026-02-10", vo2max_running: null, weight_kg: 81.1, height_cm: null, ftp_w: null, ftp_sport: null, lactate_threshold_hr: null, lactate_threshold_speed: null },
			{ day: "2026-02-20", vo2max_running: null, weight_kg: null, height_cm: null, ftp_w: 240, ftp_sport: "cycling", lactate_threshold_hr: null, lactate_threshold_speed: null },
			{ day: "2026-02-25", vo2max_running: 50, weight_kg: null, height_cm: null, ftp_w: null, ftp_sport: null, lactate_threshold_hr: 168, lactate_threshold_speed: 0.336 },
		]);
	});

	it("names the sport a threshold power belongs to: running, cycling, cross-country skiing, the number of any other, and nothing where there is no threshold power", () => {
		const t = setup();
		const change = (sequence: number, more: object) => ({ version: sequence, metaData: { userProfilePK: 1, calendarDate: `2026-02-${String(sequence).padStart(2, "0")}T13:29:12.217`, sequence }, ...more });
		t.importZip(
			exportOf({
				[BIOMETRICS]: [
					change(1, { functionalThresholdPower: 380, sportId: 1 }),
					change(2, { functionalThresholdPower: 240, sportId: 2 }),
					change(3, { functionalThresholdPower: 140, sportId: 12 }),
					change(4, { functionalThresholdPower: 180, sportId: 5 }),
					change(5, { functionalThresholdPower: 181, sportId: 0 }),
					change(6, { functionalThresholdPower: 182, sportId: 21 }),
					// A power that names no sport: there is no saying whose it is.
					change(7, { functionalThresholdPower: 200 }),
					change(8, { functionalThresholdPower: 201, sportId: null }),
					// A sport without a power: the real export has two such changes, each with a VO2 max.
					change(9, { sportId: 1, vo2MaxRunning: 50 }),
					change(10, { sportId: 2 }),
					change(11, { lactateThresholdSpeed: 0.3, lactateThresholdHearRate: 168, ftpAutoDetected: false }),
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT day, ftp_w, ftp_sport FROM v_biometrics ORDER BY day"), [
			{ day: "2026-02-01", ftp_w: 380, ftp_sport: "running" },
			{ day: "2026-02-02", ftp_w: 240, ftp_sport: "cycling" },
			{ day: "2026-02-03", ftp_w: 140, ftp_sport: "cross_country_skiing" },
			{ day: "2026-02-04", ftp_w: 180, ftp_sport: "sport 5" },
			{ day: "2026-02-05", ftp_w: 181, ftp_sport: "sport 0" },
			{ day: "2026-02-06", ftp_w: 182, ftp_sport: "sport 21" },
			{ day: "2026-02-07", ftp_w: 200, ftp_sport: null },
			{ day: "2026-02-08", ftp_w: 201, ftp_sport: null },
			{ day: "2026-02-09", ftp_w: null, ftp_sport: null },
			{ day: "2026-02-10", ftp_w: null, ftp_sport: null },
			{ day: "2026-02-11", ftp_w: null, ftp_sport: null },
		]);
	});

	it("still has one row for a change that a newer export writes with one more field", () => {
		const t = setup();
		const change = { version: 1, metaData: { calendarDate: "2026-02-10T13:29:12.217", sequence: 1 }, weight: { weight: 81160 } };
		t.importZip(exportOf({ [BIOMETRICS]: [change] }));
		const later = t.importZip(exportOf({ [BIOMETRICS]: [{ ...change, version: 2 }] }));
		assert.deepEqual(later.records, { userBioMetrics: { seen: 1, added: 1 } }, "the other wording is stored beside the first");
		assert.deepEqual(t.rows("SELECT day, weight_kg FROM v_biometrics"), [{ day: "2026-02-10", weight_kg: 81.2 }]);
	});

	it("a change is known by its date and its sequence together: the same sequence under two dates is two changes, and so are two sequences under one date", () => {
		const t = setup();
		const change = (date: string, sequence: number, vo2: number) => ({ metaData: { userProfilePK: 1, calendarDate: date, sequence }, vo2MaxRunning: vo2 });
		t.importZip(
			exportOf({
				[BIOMETRICS]: [
					change("2026-02-10T13:29:12.217", 7, 49),
					change("2026-02-11T13:29:12.217", 7, 50),
					change("2026-02-11T13:29:12.217", 8, 51),
					// Later the same day: the date is the moment as the export wrote it, not the day alone.
					change("2026-02-11T18:00:00.0", 8, 52),
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT day, vo2max_running FROM v_biometrics ORDER BY 2"), [
			{ day: "2026-02-10", vo2max_running: 49 },
			{ day: "2026-02-11", vo2max_running: 50 },
			{ day: "2026-02-11", vo2max_running: 51 },
			{ day: "2026-02-11", vo2max_running: 52 },
		]);
	});

	it("changes that lack the sequence are never merged: not with each other, not with complete ones, not by a later import", () => {
		const t = setup();
		const date = "2026-02-10T13:29:12.217";
		const incomplete = [
			{ metaData: { calendarDate: date }, vo2MaxRunning: 49 },
			{ metaData: { calendarDate: date }, vo2MaxRunning: 50 },
			{ metaData: { calendarDate: date, sequence: null }, vo2MaxRunning: 51 },
		];
		t.importZip(exportOf({ [BIOMETRICS]: [...incomplete, { metaData: { calendarDate: date, sequence: 1 }, vo2MaxRunning: 52 }] }));
		const values = () => t.rows("SELECT vo2max_running AS v FROM v_biometrics ORDER BY 1").map((r) => r.v);
		assert.deepEqual(values(), [49, 50, 51, 52]);
		t.importZip(exportOf({ [BIOMETRICS]: incomplete.map(reversed) }));
		assert.deepEqual(values(), [49, 50, 51, 52], "the same records once more are the same rows");
		// Written differently by a later export, the one without a sequence stands beside its older wording; the complete one is replaced.
		t.importZip(exportOf({ [BIOMETRICS]: [{ metaData: { calendarDate: date }, vo2MaxRunning: 49, height: 180 }, { metaData: { calendarDate: date, sequence: 1 }, vo2MaxRunning: 52, height: 180 }] }));
		assert.deepEqual(values(), [49, 49, 50, 51, 52]);
	});
});

describe("v_fitness_age", () => {
	it("rounds the ages, the body mass index and the VO2 max to one decimal and gives the counts as they are", () => {
		const t = setup();
		t.importZip(
			makeGarminExport({
				fitnessAge: [
					{ createTimestamp: text("2026-03-01", 15), asOfDateGmt: text("2026-03-01", 0), chronologicalAge: 44, bmi: 22.1389, rhr: 57, totalVigorousDays: 3, totalVigorousIMs: 120, numOfWeeksForIM: 4, biometricVo2Max: 45.2634, currentBioAge: 38.5412, healthyAllBioAge: 35.2601 },
					{ createTimestamp: text("2026-03-02", 15), asOfDateGmt: text("2026-03-02", 0), chronologicalAge: 44, bmi: 22.1612, rhr: 56, totalVigorousDays: 4, totalVigorousIMs: 155, numOfWeeksForIM: 6, biometricVo2Max: 45.0399, currentBioAge: 38.4698, healthyAllBioAge: 35.4499 },
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT * FROM v_fitness_age ORDER BY day"), [
			{ day: "2026-03-01", chronological_age: 44, fitness_age: 38.5, achievable_fitness_age: 35.3, bmi: 22.1, resting_hr: 57, vigorous_days: 3, vigorous_minutes: 120, vigorous_weeks: 4, vo2max: 45.3 },
			{ day: "2026-03-02", chronological_age: 44, fitness_age: 38.5, achievable_fitness_age: 35.4, bmi: 22.2, resting_hr: 56, vigorous_days: 4, vigorous_minutes: 155, vigorous_weeks: 6, vo2max: 45 },
		]);
	});

	it("says over how many weeks the vigorous days and minutes are counted, four or six, with the totals of the same record; nothing for a record that does not say", () => {
		const t = setup();
		const record = (day: string, hour: number, more: object) => ({ createTimestamp: text(day, hour), asOfDateGmt: text(day, 0), chronologicalAge: 44, ...more });
		t.importZip(
			makeGarminExport({
				fitnessAge: [
					record("2026-03-01", 15, { totalVigorousDays: 9, totalVigorousIMs: 300, numOfWeeksForIM: 4 }),
					record("2026-03-02", 15, { totalVigorousDays: 13, totalVigorousIMs: 450, numOfWeeksForIM: 6 }),
					// The day was worked out twice, over one window and then over the other: the last record's window with the last record's totals.
					record("2026-03-03", 6, { totalVigorousDays: 9, totalVigorousIMs: 300, numOfWeeksForIM: 4 }),
					record("2026-03-03", 15, { totalVigorousDays: 14, totalVigorousIMs: 470, numOfWeeksForIM: 6 }),
					record("2026-03-04", 15, { totalVigorousDays: 2, totalVigorousIMs: 40 }),
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT day, vigorous_days, vigorous_minutes, vigorous_weeks FROM v_fitness_age ORDER BY day"), [
			{ day: "2026-03-01", vigorous_days: 9, vigorous_minutes: 300, vigorous_weeks: 4 },
			{ day: "2026-03-02", vigorous_days: 13, vigorous_minutes: 450, vigorous_weeks: 6 },
			{ day: "2026-03-03", vigorous_days: 14, vigorous_minutes: 470, vigorous_weeks: 6 },
			{ day: "2026-03-04", vigorous_days: 2, vigorous_minutes: 40, vigorous_weeks: null },
		]);
	});
});

describe("v_sweat_loss", () => {
	it("has a row only for a record that names an activity, with the minutes the activity took", () => {
		const t = setup();
		t.importZip(
			exportOf({
				[HYDRATION]: [
					{ userProfilePK: 1, calendarDate: "2026-03-01", hydrationSource: "GARMIN_ACTIVITY", valueInML: 0, activityId: 101, capped: false, estimatedSweatLossInML: 640, duration: 3690.5 },
					// Water logged by hand: no activity, no sweat.
					{ userProfilePK: 1, calendarDate: "2026-03-01", hydrationSource: "MANUAL", valueInML: 500 },
					{ userProfilePK: 1, calendarDate: "2026-03-02", hydrationSource: "MANUAL", valueInML: 250, activityId: null, estimatedSweatLossInML: null },
					{ userProfilePK: 1, calendarDate: "2026-03-02", hydrationSource: "GARMIN_ACTIVITY", valueInML: 0, activityId: 102, capped: false, estimatedSweatLossInML: 95, duration: 600 },
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT * FROM v_sweat_loss ORDER BY activity_id"), [
			{ activity_id: 101, day: "2026-03-01", sweat_loss_ml: 640, duration_min: 61.5 },
			{ activity_id: 102, day: "2026-03-02", sweat_loss_ml: 95, duration_min: 10 },
		]);
	});

	it("still has one row for an activity whose record a newer export writes with one more field", () => {
		const t = setup();
		const record = { calendarDate: "2026-03-01", activityId: 101, estimatedSweatLossInML: 640, duration: 3600 };
		t.importZip(exportOf({ [HYDRATION]: [record] }));
		const later = t.importZip(exportOf({ [HYDRATION]: [{ ...record, persistedTimestampGMT: "2026-06-01T00:00:00.0" }] }));
		assert.deepEqual(later.records, { HydrationLogFile: { seen: 1, added: 1 } }, "the other wording is stored beside the first");
		assert.deepEqual(t.rows("SELECT activity_id, sum(sweat_loss_ml) AS ml FROM v_sweat_loss GROUP BY activity_id"), [{ activity_id: 101, ml: 640 }]);
	});

	it("an activity moved to another day by a later export is one row on the later export's day", () => {
		const t = setup();
		const record = { calendarDate: "2026-03-01", activityId: 101, estimatedSweatLossInML: 640, duration: 3600 };
		t.importZip(exportOf({ [HYDRATION]: [record, { ...record, activityId: 102 }] }));
		t.importZip(exportOf({ [HYDRATION]: [{ ...record, calendarDate: "2026-03-02" }] }));
		assert.deepEqual(t.rows("SELECT activity_id, day FROM v_sweat_loss ORDER BY 1"), [{ activity_id: 101, day: "2026-03-02" }, { activity_id: 102, day: "2026-03-01" }]);
	});
});

/**
 * The three views that give one row for each thing a record is about: a calculation, a change,
 * an activity. `first` is a record as an export writes it. `field` is a field of it a record can
 * do without, shown by the view as `column` (`shown` is what the view makes of this record's);
 * `number` is a number of it the view gives as it stands, under the name `as`.
 */
const PER_KEY: { view: string; kind: string; file: string; first: Record<string, unknown>; field: string; column: string; shown: number; number: string; as: string }[] = [
	{
		view: "v_training_readiness",
		kind: "TrainingReadinessDTO",
		file: READINESS,
		first: { userProfilePK: 1, calendarDate: "2026-03-02", timestamp: text("2026-03-02", 2), timestampLocal: text("2026-03-02", 7), deviceId: 1, level: "HIGH", inputContext: "AFTER_WAKEUP_RESET", acuteLoad: 210, sleepScore: 84, score: 81 },
		field: "sleepScore",
		column: "sleep_score",
		shown: 84,
		number: "score",
		as: "score",
	},
	{
		view: "v_biometrics",
		kind: "userBioMetrics",
		file: BIOMETRICS,
		first: { version: 1770730152217, metaData: { userProfilePK: 1, calendarDate: "2026-02-10T13:29:12.217", sequence: 1770730152217 }, vo2MaxRunning: 49, height: 180.5, userSetNullForHeight: false },
		field: "height",
		column: "height_cm",
		shown: 180.5,
		number: "vo2MaxRunning",
		as: "vo2max_running",
	},
	{
		view: "v_sweat_loss",
		kind: "HydrationLogFile",
		file: HYDRATION,
		first: { userProfilePK: 1, calendarDate: "2026-03-01", hydrationSource: "GARMIN_ACTIVITY", valueInML: 0, activityId: 101, capped: false, estimatedSweatLossInML: 640, duration: 3600 },
		field: "duration",
		column: "duration_min",
		shown: 60,
		number: "estimatedSweatLossInML",
		as: "sweat_loss_ml",
	},
];

describe("the views that give one row for each calculation, change or activity", () => {
	for (const v of PER_KEY) {
		const without = Object.fromEntries(Object.entries(v.first).filter(([name]) => name !== v.field));
		const recalculated = { ...v.first, [v.number]: (v.first[v.number] as number) + 7 };
		const read = (t: ReturnType<typeof setup>) => t.rows(`SELECT ${v.as} AS number, ${v.column} AS field FROM ${v.view}`);
		const row = (record: Record<string, unknown>) => ({ number: record[v.number], field: v.field in record ? v.shown : null });
		/** An older export's wording of the record, a later export's, and what the later one is. */
		const versions: [what: string, older: Record<string, unknown>, later: Record<string, unknown>][] = [
			["one more field", without, v.first],
			["one field less", v.first, without],
			["a recalculated number", v.first, recalculated],
		];

		it(`${v.view}: a record that a later export writes with one more field, with one field less or with a recalculated number is one row, as the later export has it`, () => {
			for (const [what, older, later] of versions) {
				const t = setup();
				t.importZip(exportOf({ [v.file]: [older] }));
				assert.deepEqual(read(t), [row(older)], `${what}: before the later export`);
				// The later export writes its fields in another order, too.
				const s = t.importZip(exportOf({ [v.file]: [reversed(later)] }));
				assert.deepEqual(s.records, { [v.kind]: { seen: 1, added: 1 } }, `${what}: it is another record to store`);
				assert.equal(t.one("SELECT count(*) AS n FROM export_record").n, 2, `${what}: both wordings are kept`);
				assert.deepEqual(read(t), [row(later)], what);
			}
		});

		it(`${v.view}: importing the older export again afterwards makes its wording the one shown: the last import wins`, () => {
			for (const [what, older, later] of versions) {
				const t = setup();
				const first = exportOf({ [v.file]: [older] });
				t.importZip(first);
				t.importZip(exportOf({ [v.file]: [later] }));
				assert.deepEqual(read(t), [row(later)], `${what}: after the later export`);
				const again = t.importZip(first);
				assert.deepEqual(again.records, { [v.kind]: { seen: 1, added: 0 } }, what);
				assert.deepEqual(read(t), [row(older)], `${what}: after the older export once more`);
				// And the later one once more.
				t.importZip(exportOf({ [v.file]: [later] }));
				assert.deepEqual(read(t), [row(later)], `${what}: after the later export once more`);
			}
		});

		it(`${v.view}: two wordings of a record in one export are one row too`, () => {
			const t = setup();
			const s = t.importZip(exportOf({ [v.file]: [v.first, recalculated, without] }));
			assert.deepEqual(s.records, { [v.kind]: { seen: 3, added: 3 } });
			const shown = read(t);
			assert.equal(shown.length, 1);
			assert.ok([v.first, recalculated, without].some((record) => JSON.stringify(row(record)) === JSON.stringify(shown[0])), `the row is one of the three as a whole: ${JSON.stringify(shown[0])}`);
		});
	}
});

describe("the views of the newer metrics", () => {
	it("v_acclimation gives heat and altitude with their trends and the altitude the watch was at", () => {
		const t = setup();
		t.importZip(
			exportOf({
				[METRICS("MetricsHeatAltitudeAcclimation")]: [
					{ userProfilePK: 1, deviceId: 1, calendarDate: "2026-07-01", timestamp: text("2026-06-30", 21), altitudeAcclimation: 1240, previousAltitudeAcclimation: 1100, heatAcclimationPercentage: 65, previousHeatAcclimationPercentage: 60, altitudeTrend: "ACCLIMATIZING", heatTrend: "MAINTAINING", currentAltitude: 2310, prevAltitude: 800 },
					// Most days carry no trend and no altitude.
					{ userProfilePK: 1, deviceId: 1, calendarDate: "2026-07-02", timestamp: text("2026-07-01", 21), altitudeAcclimation: 0, heatAcclimationPercentage: 0 },
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT * FROM v_acclimation ORDER BY day"), [
			{ day: "2026-07-01", heat_acclimation_pct: 65, heat_trend: "MAINTAINING", altitude_acclimation_m: 1240, altitude_trend: "ACCLIMATIZING", current_altitude_m: 2310 },
			{ day: "2026-07-02", heat_acclimation_pct: 0, heat_trend: null, altitude_acclimation_m: 0, altitude_trend: null, current_altitude_m: null },
		]);
	});

	it("v_endurance_score gives the score with its class, v_hill_score the score with its two parts", () => {
		const t = setup();
		t.importZip(
			exportOf({
				[METRICS("EnduranceScore")]: [{ userProfilePK: 1, deviceId: 1, calendarDate: ms("2026-07-01"), timestamp: ms("2026-07-01", 3), overallScore: 5731, classification: 2, feedbackPhrase: 38, primaryTrainingDevice: true, enduranceScoreContributor: [{ group: 0, contribution: 80.5 }] }],
				[METRICS("HillScore")]: [
					{ userProfilePk: 1, deviceId: 1, calendarDate: ms("2026-07-01"), timestamp: ms("2026-07-01", 3), hillScoreClassificationId: 1, hillScoreFeedbackPhraseId: 3, primaryTrainingDevice: true, strengthScore: 12, enduranceScore: 27, overallScore: 31 },
					// Half of the days carry no score at all.
					{ userProfilePk: 1, deviceId: 1, calendarDate: ms("2026-07-02"), timestamp: ms("2026-07-02", 3), hillScoreClassificationId: 0, hillScoreFeedbackPhraseId: 0, primaryTrainingDevice: true },
				],
			}),
		);
		assert.deepEqual(t.rows("SELECT * FROM v_endurance_score"), [{ day: "2026-07-01", endurance_score: 5731, classification: 2 }]);
		assert.deepEqual(t.rows("SELECT * FROM v_hill_score ORDER BY day"), [
			{ day: "2026-07-01", hill_score: 31, strength_score: 12, endurance_score: 27 },
			{ day: "2026-07-02", hill_score: null, strength_score: null, endurance_score: null },
		]);
	});

	it("v_training_load reads a load written with its day in milliseconds", () => {
		const t = setup();
		t.importZip(exportOf({ [METRICS("MetricsAcuteTrainingLoad")]: [{ userProfilePK: 1, calendarDate: ms("2026-07-01"), deviceId: 1, timestamp: ms("2026-07-01", 20, 30), acwrPercent: 47, acwrStatus: "OPTIMAL", acwrStatusFeedback: "FEEDBACK_2", dailyTrainingLoadAcute: 320, dailyTrainingLoadChronic: 305, dailyAcuteChronicWorkloadRatio: 1.049 }] }));
		assert.deepEqual(t.rows("SELECT * FROM v_training_load"), [{ day: "2026-07-01", acute_load: 320, chronic_load: 305, load_ratio: 1.049, load_ratio_status: "OPTIMAL" }]);
	});
});

describe("v_export_coverage", () => {
	it("counts the stored records of each kind and names the first and the last day they have", () => {
		const t = setup();
		t.importZip(
			exportOf({
				[HISTORY]: [
					{ calendarDate: "2026-03-05", trainingStatus: "PRODUCTIVE" },
					{ calendarDate: "2025-12-31", trainingStatus: "RECOVERY" },
					{ calendarDate: ms("2026-04-10"), trainingStatus: "MAINTAINING" },
					// Twice in the export, once in the archive.
					{ calendarDate: "2026-03-05", trainingStatus: "PRODUCTIVE" },
					// Without a date it counts, and moves neither end.
					{ trainingStatus: "NO_STATUS" },
				],
				[HYDRATION]: [{ calendarDate: "2026-03-01", activityId: 101 }],
				[`DI-Connect-Fitness/${ADDRESS}_gear.json`]: [{ gearPk: 7 }, { gearPk: 8 }],
			}),
		);
		// Half a year on: a new last day for one kind, a new kind.
		t.importZip(exportOf({ [HISTORY]: [{ calendarDate: "2026-09-01", trainingStatus: "PRODUCTIVE" }], [METRICS("HillScore")]: [{ calendarDate: ms("2026-09-01"), overallScore: 31 }] }));
		assert.deepEqual(t.rows("SELECT * FROM v_export_coverage ORDER BY kind"), [
			{ source: "garmin_export", kind: "HillScore", records: 1, first_day: "2026-09-01", last_day: "2026-09-01" },
			{ source: "garmin_export", kind: "HydrationLogFile", records: 1, first_day: "2026-03-01", last_day: "2026-03-01" },
			{ source: "garmin_export", kind: "TrainingHistory", records: 5, first_day: "2025-12-31", last_day: "2026-09-01" },
			{ source: "garmin_export", kind: "gear", records: 2, first_day: null, last_day: null },
		]);
	});
});

describe("the files the watch uploaded", () => {
	const made = ms("2026-11-20", 10);

	it("are read from every uploaded-files zip, the one of the health folder too; what is not a FIT file in them is left", () => {
		const t = setup();
		const first = makeFit(4, made, 1);
		const ecg = makeFit(61, made + 3_600_000, 3);
		const second = makeFit(32, made + 60_000, 2);
		const s = t.importZip(
			makeGarminExport({
				uploaded: { "1.fit": first, "readme.txt": Buffer.from("not a watch file") },
				extra: {
					"DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip": makeZip({ [`${ADDRESS}_2.FIT`]: second, "thumbs.db": "x", "notes.json": "[]" }),
					"DI_CONNECT/DI-Connect-Health-Uploaded-Files/Health_UploadedFiles_ECG_2026041409.zip": makeZip({ "ecg_1.fit": ecg, "ecg_1.pdf": "%PDF" }),
				},
			}),
		);
		assert.deepEqual(s.files, { seen: 3, added: 3, byKind: { "fit type 4": 1, "fit type 32": 1, "fit type 61": 1 } });
		// The place of each: the zip of the export it is in, and its name there without the account's address in front.
		assert.deepEqual(t.rows("SELECT path, bytes, format, fit_type, created_gmt, activity_id FROM export_file ORDER BY created_gmt"), [
			{ path: `${UPLOADS}!/1.fit`, bytes: first.length, format: "fit", fit_type: 4, created_gmt: "2026-11-20 10:00:00", activity_id: null },
			{ path: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip!/2.FIT", bytes: second.length, format: "fit", fit_type: 32, created_gmt: "2026-11-20 10:01:00", activity_id: null },
			{ path: "DI_CONNECT/DI-Connect-Health-Uploaded-Files/Health_UploadedFiles_ECG_2026041409.zip!/ecg_1.fit", bytes: ecg.length, format: "fit", fit_type: 61, created_gmt: "2026-11-20 11:00:00", activity_id: null },
		]);
		assert.deepEqual(s.leftInZip, { ...ALWAYS_LEFT, "DI_CONNECT/DI-Connect-Uploaded-Files/": 3, "DI_CONNECT/DI-Connect-Health-Uploaded-Files/": 1 });
	});

	it("a file that is in two of the zips is indexed once; one without a time of creation has none", () => {
		const t = setup();
		const twice = makeFit(4, made, 1);
		// The watch's settings file carries no time: FIT writes that as all bits set.
		const timeless = makeFit(41, (0xffffffff + 631065600) * 1000, 2);
		const s = t.importZip(
			makeGarminExport({
				uploaded: { "1.fit": twice, "2.fit": timeless },
				extra: { "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip": makeZip({ [`${ADDRESS}_9.fit`]: twice }) },
			}),
		);
		assert.deepEqual(s.files, { seen: 2, added: 2, byKind: { "fit type 4": 1, "fit type 41": 1 } });
		assert.deepEqual(t.rows("SELECT sha256, bytes, fit_type, created_gmt FROM export_file ORDER BY fit_type"), [
			{ sha256: sha256(twice), bytes: twice.length, fit_type: 4, created_gmt: "2026-11-20 10:00:00" },
			{ sha256: sha256(timeless), bytes: timeless.length, fit_type: 41, created_gmt: null },
		]);
	});

	it("an activity's file gets its activity when the API gave the same file bare, not inside a zip", async () => {
		const t = setup();
		const ride = makeFit(4, made, 1);
		const run = makeFit(4, made + 86_400_000, 2);
		t.fake.addActivity(101, "2026-11-20 10:00:00", { file: ride });
		t.fake.addActivity(102, "2026-11-21 10:00:00", { file: makeZip({ "102_ACTIVITY.fit": run }) });
		await t.sync();
		assert.deepEqual(t.rows("SELECT file_path FROM activity ORDER BY activity_id"), [{ file_path: join("files", "activities", "101.fit") }, { file_path: join("files", "activities", "102.zip") }]);
		const s = t.importZip(makeGarminExport({ uploaded: { "a.fit": ride, "b.fit": run, "c.fit": makeFit(4, made, 3) } }));
		assert.deepEqual(t.rows("SELECT created_gmt, activity_id FROM export_file ORDER BY created_gmt, activity_id"), [
			{ created_gmt: "2026-11-20 10:00:00", activity_id: null },
			{ created_gmt: "2026-11-20 10:00:00", activity_id: 101 },
			{ created_gmt: "2026-11-21 10:00:00", activity_id: 102 },
		]);
		assert.ok(s.checks.includes("activity files: 3 in the export, 2 of them byte for byte the file the API gave"), s.checks.join("\n"));
	});

	/** A triathlon as Garmin lists it: one parent and its legs, and the API hands every one of them the same recording. */
	function triathlon(t: ReturnType<typeof setup>, file: (id: number) => Uint8Array) {
		// The legs first, so that the order of listing is not the order of the ids.
		for (const [id, start, type] of [[502, "2026-11-20 10:40:00", "cycling"], [501, "2026-11-20 10:00:01", "open_water_swimming"], [500, "2026-11-20 10:00:00", "multi_sport"]] as const) {
			t.fake.addActivity(id, start, { type, file: file(id) });
			Object.assign(t.fake.activities.at(-1)!, id === 500 ? { isParent: true } : { parentId: 500 });
		}
	}

	it("a multisport activity and its legs share one file, and the parent keeps it", async () => {
		const t = setup();
		const recording = makeFit(4, made, 1);
		triathlon(t, (id) => makeZip({ [`${id}_ACTIVITY.fit`]: recording }));
		await t.sync();
		const s = t.importZip(makeGarminExport({ uploaded: { "1.fit": recording }, activities: [{ activityId: 500, startTimeLocal: made }] }));
		assert.deepEqual(t.rows("SELECT activity_id FROM export_file"), [{ activity_id: 500 }]);
		assert.deepEqual(t.rows("SELECT activity_id, is_parent, parent_id FROM v_activities ORDER BY 1"), [{ activity_id: 500, is_parent: 1, parent_id: null }, { activity_id: 501, is_parent: 0, parent_id: 500 }, { activity_id: 502, is_parent: 0, parent_id: 500 }]);
		assert.ok(s.checks.includes("activity files: 1 in the export, 1 of them byte for byte the file the API gave"), s.checks.join("\n"));
	});

	it("the parent keeps the shared file also when the API gave it bare", async () => {
		const t = setup();
		const recording = makeFit(4, made, 1);
		triathlon(t, () => recording);
		await t.sync();
		assert.deepEqual(t.rows("SELECT file_path FROM activity ORDER BY activity_id").map((r) => r.file_path), [500, 501, 502].map((id) => join("files", "activities", `${id}.fit`)));
		const s = t.importZip(makeGarminExport({ uploaded: { "1.fit": recording } }));
		assert.deepEqual(t.rows("SELECT activity_id FROM export_file"), [{ activity_id: 500 }]);
		assert.ok(s.checks.includes("activity files: 1 in the export, 1 of them byte for byte the file the API gave"), s.checks.join("\n"));
	});

	it("the parent keeps the shared file when the API gave it bare to some of the three and zipped to the others, whichever", async () => {
		const recording = makeFit(4, made, 1);
		// Which of parent, first leg and second leg got it inside a zip: every mix of the two forms.
		for (const zipped of [[500], [501], [502], [500, 501], [500, 502], [501, 502]]) {
			const t = setup();
			triathlon(t, (id) => (zipped.includes(id) ? makeZip({ [`${id}_ACTIVITY.fit`]: recording }) : recording));
			await t.sync();
			t.importZip(makeGarminExport({ uploaded: { "1.fit": recording } }));
			assert.deepEqual(t.rows("SELECT activity_id FROM export_file"), [{ activity_id: 500 }], `zipped for ${zipped.join(" and ")}`);
		}
	});

	it("a file of another type never gets an activity, even when the API's zip of an activity holds the very same file", async () => {
		const t = setup();
		const ride = makeFit(4, made, 1);
		const monitoring = makeFit(32, made, 2);
		const settings = makeFit(2, made, 3);
		t.fake.addActivity(101, "2026-11-20 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": ride, "101_MONITORING.fit": monitoring }) });
		t.fake.addActivity(102, "2026-11-21 10:00:00", { file: settings });
		await t.sync();
		const s = t.importZip(makeGarminExport({ uploaded: { "1.fit": ride, "2.fit": monitoring, "3.fit": settings } }));
		assert.deepEqual(t.rows("SELECT fit_type, activity_id FROM export_file ORDER BY fit_type"), [{ fit_type: 2, activity_id: null }, { fit_type: 4, activity_id: 101 }, { fit_type: 32, activity_id: null }]);
		assert.ok(s.checks.includes("activity files: 1 in the export, 1 of them byte for byte the file the API gave"), s.checks.join("\n"));
	});

	it("when a file the API gave is gone from disk or cannot be read, the import works and the other files still find their activities", async () => {
		const t = setup();
		const files = [1, 2, 3, 4].map((salt) => makeFit(4, made + salt * 86_400_000, salt));
		t.fake.addActivity(101, "2026-11-21 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": files[0]! }) });
		t.fake.addActivity(102, "2026-11-22 10:00:00", { file: makeZip({ "102_ACTIVITY.fit": files[1]! }) });
		t.fake.addActivity(103, "2026-11-23 10:00:00", { file: makeZip({ "103_ACTIVITY.fit": files[2]! }) });
		t.fake.addActivity(104, "2026-11-24 10:00:00", { file: makeZip({ "104_ACTIVITY.fit": files[3]! }) });
		await t.sync();
		const at = (id: number) => join(t.dir, "files", "activities", `${id}.zip`);
		rmSync(at(101));
		// Something else under the name of the file: a zip cut short, and a folder.
		writeFileSync(at(102), makeZip({ "102_ACTIVITY.fit": files[1]! }).subarray(0, 30));
		rmSync(at(103));
		mkdirSync(at(103));
		const s = t.importZip(makeGarminExport({ uploaded: { "1.fit": files[0]!, "2.fit": files[1]!, "3.fit": files[2]!, "4.fit": files[3]! } }));
		assert.deepEqual(s.files, { seen: 4, added: 4, byKind: { "fit type 4": 4 } });
		assert.deepEqual(t.rows("SELECT activity_id FROM export_file ORDER BY created_gmt"), [{ activity_id: null }, { activity_id: null }, { activity_id: null }, { activity_id: 104 }]);
		assert.ok(s.checks.includes("activity files: 4 in the export, 1 of them byte for byte the file the API gave"), s.checks.join("\n"));
		assert.equal(t.one("SELECT count(*) AS n FROM import_run WHERE finished_at IS NOT NULL").n, 1);
	});
});

describe("the sentences that compare the export with what the API gave", () => {
	const made = ms("2026-11-20", 10);
	const line = (checks: string[], about: string) => checks.find((c) => c.startsWith(`${about}:`));
	const activity = (id: number) => ({ activityId: id, startTimeLocal: made + id * 60_000 });

	it("activities: the numbers are right when the export has more, fewer, the same and none", async () => {
		const cases: [what: string, inExport: number[], sentence: string][] = [
			["more", [101, 102, 103, 104], "activities: 4 in the export, 2 from the API, 2 in both, 2 only in the export, 0 only from the API"],
			["fewer", [102], "activities: 1 in the export, 2 from the API, 1 in both, 0 only in the export, 1 only from the API"],
			["the same", [101, 102], "activities: 2 in the export, 2 from the API, 2 in both, 0 only in the export, 0 only from the API"],
			["others", [103, 104, 105], "activities: 3 in the export, 2 from the API, 0 in both, 3 only in the export, 2 only from the API"],
			["none", [], "activities: 0 in the export, 2 from the API, 0 in both, 0 only in the export, 2 only from the API"],
		];
		for (const [what, inExport, sentence] of cases) {
			const t = setup();
			t.fake.addActivity(101, "2026-11-20 10:00:00");
			t.fake.addActivity(102, "2026-11-21 10:00:00");
			await t.sync();
			const s = t.importZip(makeGarminExport({ activities: inExport.map(activity) }));
			assert.equal(line(s.checks, "activities"), sentence, what);
		}
	});

	it("activities: an activity the export lists twice is one, and with no activity on either side nothing is said", () => {
		const t = setup();
		const s = t.importZip(
			makeGarminExport({
				// The export cuts its list into files; an activity edited in between is in two of them, worded differently.
				activities: [activity(101), activity(102)],
				extra: entries({ [`DI-Connect-Fitness/${ADDRESS}_301_summarizedActivities.json`]: [{ summarizedActivitiesExport: [{ ...activity(102), name: "renamed" }, activity(103)] }] }),
			}),
		);
		assert.deepEqual(s.records.summarizedActivities, { seen: 4, added: 4 });
		assert.equal(line(s.checks, "activities"), "activities: 3 in the export, 0 from the API, 0 in both, 3 only in the export, 0 only from the API");
		const empty = setup().importZip(makeGarminExport({ uds: [{ calendarDate: "2026-11-24", totalSteps: 1 }] }));
		assert.equal(line(empty.checks, "activities"), undefined);
	});

	it("activity files: how many the export has and how many of them the API gave too, for all, some and none of them", async () => {
		const files = [1, 2, 3].map((salt) => makeFit(4, made + salt * 86_400_000, salt));
		const uploaded = { "1.fit": files[0]!, "2.fit": files[1]!, "3.fit": files[2]!, "monitoring.fit": makeFit(32, made, 9) };
		for (const fromApi of [3, 1, 0]) {
			const t = setup();
			for (let i = 0; i < fromApi; i++) t.fake.addActivity(101 + i, `2026-11-2${1 + i} 10:00:00`, { file: makeZip({ [`${101 + i}_ACTIVITY.fit`]: files[i]! }) });
			// An activity whose file the export does not have changes nothing.
			t.fake.addActivity(200, "2026-11-25 10:00:00", { file: makeZip({ "200_ACTIVITY.fit": makeFit(4, made, 200) }) });
			await t.sync();
			const s = t.importZip(makeGarminExport({ uploaded }));
			assert.equal(line(s.checks, "activity files"), `activity files: 3 in the export, ${fromApi} of them byte for byte the file the API gave`);
		}
		// An export without any activity file claims none.
		const t = setup();
		t.fake.addActivity(101, "2026-11-21 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": files[0]! }) });
		await t.sync();
		const s = t.importZip(makeGarminExport({ uploaded: { "monitoring.fit": makeFit(32, made, 9) } }));
		assert.ok([undefined, "activity files: 0 in the export, 0 of them byte for byte the file the API gave"].includes(line(s.checks, "activity files")), s.checks.join("\n"));
	});

	it("activity files: a file the export holds under two names is one file", async () => {
		const t = setup();
		const ride = makeFit(4, made, 1);
		t.fake.addActivity(101, "2026-11-20 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": ride }) });
		await t.sync();
		const s = t.importZip(makeGarminExport({ uploaded: { "1.fit": ride, "1 (copy).fit": ride } }));
		assert.equal(s.files.seen, 1);
		assert.equal(line(s.checks, "activity files"), "activity files: 1 in the export, 1 of them byte for byte the file the API gave");
	});

	it("activity files: files are counted by what is in them, across the zips of the export, those the API gave and those it did not", async () => {
		const t = setup();
		const [ride, run, hike] = [1, 2, 3].map((salt) => makeFit(4, made + salt * 86_400_000, salt));
		t.fake.addActivity(101, "2026-11-21 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": ride! }) });
		t.fake.addActivity(103, "2026-11-23 10:00:00", { file: makeZip({ "103_ACTIVITY.fit": hike! }) });
		await t.sync();
		const s = t.importZip(
			makeGarminExport({
				// The ride three times, twice here and once in the second zip; the run, which the API did not give, twice; the hike once.
				uploaded: { "1.fit": ride!, "1 again.fit": ride!, "2.fit": run!, "3.fit": hike!, "monitoring.fit": makeFit(32, made, 9), "monitoring again.fit": makeFit(32, made, 9) },
				extra: { "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip": makeZip({ "1 once more.fit": ride!, "2 again.fit": run! }) },
			}),
		);
		assert.deepEqual(s.files, { seen: 4, added: 4, byKind: { "fit type 4": 3, "fit type 32": 1 } });
		assert.equal(line(s.checks, "activity files"), "activity files: 3 in the export, 2 of them byte for byte the file the API gave");
		assert.deepEqual(t.rows("SELECT activity_id FROM export_file WHERE fit_type = 4 ORDER BY created_gmt"), [{ activity_id: 101 }, { activity_id: null }, { activity_id: 103 }]);
	});

	/** The API side with a daily summary and a night for each of these days. */
	async function apiDays(t: ReturnType<typeof setup>, days: string[]) {
		for (const day of days) t.fake.addDay(day);
		await t.sync();
	}
	const uds = (day: string) => ({ calendarDate: day, totalSteps: 8000 });
	const night = (day: string) => ({ calendarDate: day, sleepStartTimestampGMT: `${day}T19:00:00.0`, sleepEndTimestampGMT: `${day}T23:00:00.0`, deepSleepSeconds: 3600 });

	it("days with a daily summary and nights of sleep: the numbers are right when the export has more, fewer, the same and none", async () => {
		const api = ["2026-11-23", "2026-11-24"];
		const cases: [what: string, inExport: string[], numbers: string][] = [
			["more", ["2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25"], "4 in the export, 2 from the API, 2 in both"],
			["fewer", ["2026-11-24"], "1 in the export, 2 from the API, 1 in both"],
			["the same", ["2026-11-23", "2026-11-24"], "2 in the export, 2 from the API, 2 in both"],
			["others", ["2026-11-20", "2026-11-21", "2026-11-22"], "3 in the export, 2 from the API, 0 in both"],
			["none", [], "0 in the export, 2 from the API, 0 in both"],
		];
		for (const [what, inExport, numbers] of cases) {
			const t = setup();
			await apiDays(t, api);
			// Days and nights apart, so that neither sentence can borrow the other's numbers.
			const days = t.importZip(makeGarminExport({ uds: inExport.map(uds) }));
			assert.equal(line(days.checks, "days with a daily summary"), `days with a daily summary: ${numbers}`, what);
			assert.equal(line(days.checks, "nights of sleep"), "nights of sleep: 0 in the export, 2 from the API, 0 in both", what);
			const nights = t.importZip(makeGarminExport({ sleep: inExport.map(night) }));
			assert.equal(line(nights.checks, "nights of sleep"), `nights of sleep: ${numbers}`, what);
			assert.equal(line(nights.checks, "days with a daily summary"), "days with a daily summary: 0 in the export, 2 from the API, 0 in both", what);
		}
	});

	it("a day is counted once however often the export has it, a day Garmin had nothing for is no day, and a sleep record without a night is no night", async () => {
		const t = setup();
		for (const day of ["2026-11-23", "2026-11-24", "2026-11-25"]) t.fake.addDay(day);
		// The API side: a summary on three days, no sleep data at all on the 23rd,
		t.fake.sleep.delete("2026-11-23");
		await t.sync();
		// and on the 25th only a nap is on record, no night.
		t.db.prepare("UPDATE day_data SET payload = ? WHERE dataset = 'sleep' AND day = '2026-11-25'").run(JSON.stringify({ calendarDate: "2026-11-25", dailyNapDTOS: [{ napTimeSec: 1200 }] }));
		assert.ok(t.one("SELECT count(*) AS n FROM day_data WHERE dataset = 'daily_summary' AND payload IS NULL").n > 300, "the sync noted the empty days of the year before");
		const s = t.importZip(
			makeGarminExport({
				uds: [uds("2026-11-24"), { ...uds("2026-11-24"), totalSteps: 8100 }, uds("2026-11-25"), { totalSteps: 1 }],
				sleep: [
					night("2026-11-24"),
					{ ...night("2026-11-24"), deepSleepSeconds: 3700 },
					// A day with naps only, and the empty shell Garmin writes for a day without sleep data.
					{ calendarDate: "2026-11-25", napTimeSeconds: 1200 },
					{ calendarDate: "2026-11-23", sleepStartTimestampGMT: null },
					{ sleepWindowConfirmationType: "UNCONFIRMED" },
				],
			}),
		);
		assert.deepEqual([s.records.UDSFile, s.records.sleepData], [{ seen: 4, added: 4 }, { seen: 5, added: 5 }]);
		assert.equal(line(s.checks, "days with a daily summary"), "days with a daily summary: 2 in the export, 3 from the API, 2 in both");
		assert.equal(line(s.checks, "nights of sleep"), "nights of sleep: 1 in the export, 1 from the API, 1 in both");
	});

	it("nothing is said about days or nights when neither side has any", async () => {
		const fresh = setup();
		const s = fresh.importZip(makeGarminExport({ activities: [activity(101)], trainingHistory: [{ calendarDate: "2026-11-24", trainingStatus: "PRODUCTIVE" }] }));
		assert.deepEqual(s.checks, ["activities: 1 in the export, 0 from the API, 0 in both, 1 only in the export, 0 only from the API"]);
		// An archive that has synced, for an account without a single day of data.
		const synced = setup();
		synced.fake.addActivity(101, "2026-11-20 10:00:00");
		await synced.sync();
		assert.ok(synced.one("SELECT count(*) AS n FROM day_data").n > 0);
		assert.equal(synced.one("SELECT count(*) AS n FROM day_data WHERE dataset IN ('daily_summary', 'sleep') AND payload IS NOT NULL").n, 0);
		const none = synced.importZip(makeGarminExport({ activities: [activity(101)] }));
		assert.deepEqual(none.checks, ["activities: 1 in the export, 1 from the API, 1 in both, 0 only in the export, 0 only from the API"]);
	});

	it("nights of the export are told also when it has no daily summaries and the archive no day data", () => {
		const t = setup();
		const s = t.importZip(makeGarminExport({ sleep: [night("2026-11-24"), night("2026-11-25")] }));
		assert.deepEqual(s.checks, ["nights of sleep: 2 in the export, 0 from the API, 0 in both"]);
	});

	it("days and nights are each told exactly when the export or the archive has any: all sixteen ways the two sides can have or lack daily summaries and nights", async () => {
		const either = [false, true];
		for (const exportDays of either) {
			for (const exportNights of either) {
				for (const apiHasDays of either) {
					for (const apiHasNights of either) {
						const t = setup();
						if (apiHasDays || apiHasNights) {
							for (const day of ["2026-11-24", "2026-11-25"]) t.fake.addDay(day);
							if (!apiHasDays) t.fake.daily.clear();
							if (!apiHasNights) t.fake.sleep.clear();
							await t.sync();
						}
						const s = t.importZip(
							makeGarminExport({
								// Three days and two nights, one of each on a day the API side has too.
								...(exportDays ? { uds: ["2026-11-22", "2026-11-23", "2026-11-24"].map(uds) } : {}),
								...(exportNights ? { sleep: ["2026-11-25", "2026-11-26"].map(night) } : {}),
							}),
						);
						const expected: string[] = [];
						if (exportDays || apiHasDays) expected.push(`days with a daily summary: ${exportDays ? 3 : 0} in the export, ${apiHasDays ? 2 : 0} from the API, ${exportDays && apiHasDays ? 1 : 0} in both`);
						if (exportNights || apiHasNights) expected.push(`nights of sleep: ${exportNights ? 2 : 0} in the export, ${apiHasNights ? 2 : 0} from the API, ${exportNights && apiHasNights ? 1 : 0} in both`);
						assert.deepEqual(s.checks, expected, `the export ${exportDays ? "has" : "lacks"} days and ${exportNights ? "has" : "lacks"} nights, the archive ${apiHasDays ? "has" : "lacks"} days and ${apiHasNights ? "has" : "lacks"} nights`);
					}
				}
			}
		}
	});
});


/** When the watch made the files of the exports below. */
const MADE = ms("2026-11-20", 10);
/** What a good export of half a year later would add: records of two kinds and a file. */
const good = () => ({
	trainingHistory: [{ calendarDate: "2026-09-01", timestamp: text("2026-09-01", 5), trainingStatus: "PRODUCTIVE" }],
	activities: [{ activityId: 103, startTimeLocal: MADE }],
	uploaded: { "9.fit": makeFit(4, MADE, 9) },
});

/** An archive that has synced and imported once; then `zip` is tried. Gives the error, and whether anything changed. */
async function tryOn(zip: Buffer) {
	const t = setup();
	t.fake.addDay("2026-11-24");
	t.fake.addActivity(101, "2026-11-20 10:00:00", { file: makeZip({ "101_ACTIVITY.fit": makeFit(4, MADE, 1) }) });
	await t.sync();
	t.importZip(makeGarminExport({ trainingHistory: [{ calendarDate: "2026-03-01", timestamp: text("2026-03-01", 5), trainingStatus: "RECOVERY" }], uploaded: { "1.fit": makeFit(4, MADE, 1) } }));
	const before = t.everything();
	const logged = t.logged.length;
	let error: unknown;
	try {
		t.importZip(zip);
	} catch (err) {
		error = err;
	}
	return { error, unchanged: t.everything() === before, said: t.logged.slice(logged), t };
}

/** Sets the first packed byte of an entry of a zip the kit made to a kind of deflate block that does not exist: the entry cannot be unpacked. */
const unpackable = (zip: Buffer, name: string) => {
	const at = zip.indexOf(Buffer.from(name, "utf8")) + Buffer.byteLength(name, "utf8");
	zip[at] |= 0x06;
	return zip;
};
/** Makes the directory of a zip with one entry say that the entry unpacks to `size` bytes. */
const declaring = (zip: Buffer, size: number) => {
	zip.writeUInt32LE(size, zip.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 24);
	return zip;
};
const PART2 = "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip";

describe("an export of Garmin's that is refused", () => {
	it("a JSON file of a taken folder that cannot be parsed: nothing of the export is written, not its good records, not its files, not a copy of it", async () => {
		const cases: [what: string, path: string, content: string][] = [
			["cut short", METRICS("EnduranceScore"), '[{"calendarDate": 17'],
			["empty", "DI-ATP/Garmin_Coach_Pause_History.json", ""],
			["a goal of the user folder", "DI-Connect-User/UserGoal_2022-02-07_2022-05-18.json", "{'userGoalType': 'STEPS'}"],
			// The last entry of the zip: everything before it was read and found good.
			["the last file", "DI-Connect-Wellness/zz_last.json", "[1, 2"],
			// The parser's own words would quote the text around the place it stumbled on: the refusal does not.
			["with the owner's words around the broken place", HISTORY, '[{"calendarDate": "2026-09-01", "note": "QZX",, "pulse": 48}]'],
		];
		for (const [what, path, content] of cases) {
			const r = await tryOn(makeGarminExport({ ...good(), extra: { [`DI_CONNECT/${path}`]: content } }));
			assert.ok(r.error instanceof ImportRefused, `${what}: ${r.error}`);
			assert.equal(r.error.message, `DI_CONNECT/${path} in the export is not readable JSON`, what);
			assert.ok(r.unchanged, `${what}: nothing was written`);
			assert.equal(r.t.one("SELECT count(*) AS n FROM import_run").n, 1, what);
		}
	});

	it("a damaged uploaded-files zip: nothing of the export is written", async () => {
		const health = "DI_CONNECT/DI-Connect-Health-Uploaded-Files/Health_UploadedFiles_ECG_2026041409.zip";
		const cases: [what: string, extra: Record<string, Uint8Array | string>, message: string][] = [
			["the health folder's zip is no zip", { [health]: "PK not really" }, `${health} in the export cannot be read as a zip file (not a zip file)`],
			["a second part cut short", { [PART2]: makeZip({ "2.fit": makeFit(4, MADE, 2) }).subarray(0, 60) }, `${PART2} in the export cannot be read as a zip file (not a zip file)`],
			// Whole but for its last bytes: the end of the zip is there, its directory is not where that says.
			["a second part with a hole in it", { [PART2]: Buffer.concat([makeZip({ "2.fit": makeFit(4, MADE, 2) }).subarray(0, 20), makeZip({ "2.fit": makeFit(4, MADE, 2) }).subarray(-22)]) }, `${PART2} in the export cannot be read as a zip file (damaged zip: its directory cannot be read)`],
		];
		for (const [what, extra, message] of cases) {
			const r = await tryOn(makeGarminExport({ ...good(), extra }));
			assert.ok(r.error instanceof ImportRefused, `${what}: ${r.error}`);
			assert.equal(r.error.message, message, what);
			assert.ok(r.unchanged, `${what}: nothing was written`);
		}
		// The zip of watch files itself does not match the checksum the export recorded for it: the part
		// that cannot be read is named, with the zip reader's reason.
		const inner = makeZip({ "2.fit": makeFit(4, MADE, 2) });
		const outer = makeZip({ [UPLOADS]: inner, ...entries({ [HISTORY]: good().trainingHistory }) }, { store: true });
		outer[outer.indexOf(inner) + 40] ^= 1;
		const r = await tryOn(outer);
		assert.ok(r.error instanceof ImportRefused, String(r.error));
		assert.equal(r.error.message, `${UPLOADS} in the export cannot be read (damaged zip: ${UPLOADS} does not match its checksum)`);
		assert.ok(r.unchanged, "a zip that does not match its checksum: nothing was written");
	});

	it("a watch file inside an uploaded-files zip that does not match its checksum is a refusal that names the zip it is in and the file, and nothing is written", async () => {
		const r = await tryOn(makeGarminExport({ ...good(), extra: { [PART2]: damagedInside("2.fit", makeFit(4, MADE, 2)) } }));
		assert.ok(r.error instanceof ImportRefused, String(r.error));
		assert.equal(r.error.message, `${PART2}!/2.fit in the export cannot be read (damaged zip: 2.fit does not match its checksum)`);
		assert.ok(r.unchanged, "nothing was written");
	});

	it("a part of the export whose packed bytes are damaged is a refusal that names the part and gives the zip reader's reason: a JSON file, a watch file", async () => {
		const json = `DI_CONNECT/${METRICS("EnduranceScore")}`;
		const content = JSON.stringify([{ calendarDate: ms("2026-09-01"), overallScore: 5731 }]);
		const stored = makeZip({ [json]: content, ...entries({ [HISTORY]: good().trainingHistory }) }, { store: true });
		stored[stored.indexOf(content) + 5] ^= 1;
		const cases: [what: string, zip: Buffer, message: string | RegExp][] = [
			["a JSON file that does not match its checksum", stored, `${json} in the export cannot be read (damaged zip: ${json} does not match its checksum)`],
			["a JSON file that cannot be unpacked", unpackable(makeGarminExport({ ...good(), extra: { [json]: content } }), json), new RegExp(`^${json.replaceAll(".", "\\.")} in the export cannot be read \\(damaged zip: ${json.replaceAll(".", "\\.")} cannot be unpacked \\(.+\\)\\)$`)],
			["a watch file that cannot be unpacked", makeGarminExport({ ...good(), extra: { [PART2]: unpackable(makeZip({ "2.fit": makeFit(4, MADE, 2) }), "2.fit") } }), /^DI_CONNECT\/DI-Connect-Uploaded-Files\/UploadedFiles_0-_Part2\.zip!\/2\.fit in the export cannot be read \(damaged zip: 2\.fit cannot be unpacked \(.+\)\)$/],
			// The zip says 10 bytes, the file unpacks to more: it is not unpacked beyond what was said.
			["a watch file larger than its zip says", makeGarminExport({ ...good(), extra: { [PART2]: declaring(makeZip({ "2.fit": makeFit(4, MADE, 2) }), 10) } }), `${PART2}!/2.fit in the export cannot be read (damaged zip: 2.fit unpacks to more than the 10 bytes its directory declares)`],
		];
		for (const [what, zip, message] of cases) {
			const r = await tryOn(zip);
			assert.ok(r.error instanceof ImportRefused, `${what}: ${r.error}`);
			if (typeof message === "string") assert.equal(r.error.message, message, what);
			else assert.match(r.error.message, message, what);
			assert.ok(r.unchanged, `${what}: nothing was written`);
		}
	});

	const DEEP = `DI_CONNECT/${METRICS("EnduranceScore")}`;
	const nested = {
		lists: (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`,
		objects: (depth: number) => `[${'{"a":'.repeat(depth)}1${"}".repeat(depth)}]`,
	};

	it("a record nested thousands of levels deep is refused as a whole, by the name of its file: nothing is written", async () => {
		for (const [what, make] of Object.entries(nested)) {
			for (const depth of [5000, 100_000]) {
				const r = await tryOn(makeGarminExport({ ...good(), extra: { [DEEP]: make(depth) } }));
				assert.ok(r.error instanceof ImportRefused, `${what}, ${depth} deep: ${r.error}`);
				assert.ok(r.error.message.startsWith(`${DEEP} in the export `), `${what}, ${depth} deep: ${r.error.message}`);
				assert.ok(r.unchanged, `${what}, ${depth} deep: nothing was written`);
			}
		}
	});

	it("a record nested too deep is told as that, not as JSON that cannot be read", async () => {
		for (const [what, make] of Object.entries(nested)) {
			const r = await tryOn(makeGarminExport({ ...good(), extra: { [DEEP]: make(5000) } }));
			assert.ok(r.error instanceof ImportRefused, `${what}: ${r.error}`);
			assert.equal(r.error.message, `${DEEP} in the export is nested deeper than this import can store`, what);
		}
	});

	it("a record nested a few hundred levels deep is a record like any other: stored as written, and its kind's view reads it", () => {
		const t = setup();
		const record = `{"calendarDate":"2026-03-02","timestamp":"2026-03-02T05:00:00.0","trainingStatus":"RECOVERY","deep":${nested.lists(300)}}`;
		const s = t.importZip(makeGarminExport({ extra: { [`DI_CONNECT/${HISTORY}`]: `[${record}]` } }));
		assert.deepEqual(s.records, { TrainingHistory: { seen: 1, added: 1 } });
		assert.equal(t.one("SELECT payload FROM export_record").payload, record);
		assert.deepEqual(t.rows("SELECT day, status FROM v_training_status"), [{ day: "2026-03-02", status: "RECOVERY" }]);
	});

	it("a record nested deeper than SQLite reads JSON does not get in where it would make every query on its kind fail", async () => {
		for (const depth of [1000, 1500, 2000]) {
			const deep = `{"calendarDate":"2026-09-02","timestamp":"2026-09-02T05:00:00.0","trainingStatus":"RECOVERY","deep":${nested.lists(depth)}}`;
			const r = await tryOn(makeGarminExport({ ...good(), extra: { [`DI_CONNECT/${HISTORY}`]: `[${JSON.stringify(good().trainingHistory[0])},${deep}]` } }));
			if (r.error !== undefined) {
				assert.ok(r.error instanceof ImportRefused, `${depth} deep: ${r.error}`);
				assert.ok(r.unchanged, `${depth} deep: refused, and nothing was written`);
			}
			// Refused or taken in: the day the archive had before is still to be read.
			let days: unknown;
			try {
				days = r.t.rows("SELECT day FROM v_training_status ORDER BY day").map((row) => row.day);
			} catch (err) {
				assert.fail(`${depth} deep: v_training_status can no longer be read (${(err as Error).message})`);
			}
			assert.ok((days as string[]).includes("2026-03-01"), `${depth} deep: ${JSON.stringify(days)}`);
		}
	});

	it("what is left in the zip is never read: broken JSON and a broken zip among the things left do not get the export refused", async () => {
		const r = await tryOn(
			makeGarminExport({
				...good(),
				extra: {
					"DI_CONNECT/DI-Connect-User/user_settings.json": "{ not json",
					"customer_data/customer.json": "<html>",
					"DI_CONNECT/DI-GOLF/Golf-CLUB.json": "",
					"DI_CONNECT/DI-Connect-Device/device-backups-files_Part1.zip": "PK not really",
					[`DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_PrimaryTrainingBackup_Part1.zip`]: damagedInside("backup.fit", makeFit(4, MADE, 5)),
					// Nor is a file of theirs that is nested without end.
					"DI_CONNECT/DI-Connect-Device/123456789_DeviceBackups.json": nested.lists(100_000),
				},
			}),
		);
		assert.equal(r.error, undefined);
		assert.deepEqual(r.t.rows("SELECT id, source FROM import_run ORDER BY id"), [{ id: 1, source: "garmin_export" }, { id: 2, source: "garmin_export" }]);
		assert.equal(r.t.one("SELECT count(*) AS n FROM export_record WHERE first_run = 2").n, 2);
		assert.equal(r.t.one("SELECT count(*) AS n FROM export_file WHERE first_run = 2").n, 1);
	});
});

describe("the account's address, which Garmin puts in front of many names", () => {
	/** The kit's own, one with an underscore before the @, one with a plus sign, one with several of each. */
	const ADDRESSES = [ADDRESS, "quux_zorp@mail.invalid", "quux+zorp@mail.invalid", "quux_zorp_blip+vork@mail-host.invalid"];

	/** What must not be found anywhere: the address, what stands before the @, each word of that, and the host. */
	const traces = (address: string) => {
		const [name, host] = address.split("@") as [string, string];
		return [...new Set([address, name, ...name.split(/[^A-Za-z0-9]+/), host])].filter((part) => part.length >= 4);
	};
	const traceIn = (text: string, address: string) => traces(address).find((part) => text.toLowerCase().includes(part.toLowerCase()));

	/**
	 * An export of the account with this address: every sort of name that carries the address in the
	 * real export, in the folders where the real export has them.
	 */
	const exportFor = (address: string, more: Record<string, string | Uint8Array> = {}, o: { store?: boolean } = {}) =>
		makeZip(
			{
				// Left in the zip: account data that holds the address, and names that begin with it and a hyphen.
				"customer_data/customer.json": JSON.stringify({ emailAddress: address }),
				"DI_CONNECT/DI-Connect-User/user_profile.json": JSON.stringify({ userName: address }),
				[`DI_CONNECT/DI-Connect-User/${address}-social-profile.json`]: JSON.stringify({ userName: address }),
				[`DI_CONNECT/DI-Connect-User/${address}-profile-image-large.png`]: "not a picture",
				[`DI_CONNECT/DI-Connect-Social/${address}-likes.json`]: "[]",
				[`DI_CONNECT/DI-Connect-Fitness/${address}_PrimaryTrainingBackup_Part1.zip`]: makeZip({ "backup.bin": "x" }),
				[`DI_CONNECT/DI-Connect-Metrics/${address}_LhaBackup_Part1.zip`]: makeZip({ "backup.bin": "x" }),
				// Taken: the kinds whose files are named with the address.
				[`DI_CONNECT/DI-Connect-Fitness/${address}_1_summarizedActivities.json`]: JSON.stringify([{ summarizedActivitiesExport: [{ activityId: 101, startTimeLocal: MADE }] }]),
				[`DI_CONNECT/DI-Connect-Fitness/${address}_301_summarizedActivities.json`]: JSON.stringify([{ summarizedActivitiesExport: [{ activityId: 102, startTimeLocal: MADE + 86_400_000 }] }]),
				[`DI_CONNECT/DI-Connect-Fitness/${address}_personalRecord.json`]: JSON.stringify([{ personalRecords: [{ personalRecordId: 1, prStartTimeGMT: "Thu May 07 07:48:21 GMT 2026" }] }]),
				[`DI_CONNECT/DI-Connect-Fitness/${address}_gear.json`]: JSON.stringify([{ gearPk: 7, displayName: "Gravel" }]),
				[`DI_CONNECT/DI-Connect-Fitness/${address}_trainingPlan.json`]: JSON.stringify({ trainingPlans: [{ id: 1 }, { id: 2 }] }),
				[`DI_CONNECT/DI-Connect-Fitness/${address}_weekly_training_report.json`]: JSON.stringify([{ week: 1 }]),
				[`DI_CONNECT/DI-Connect-Fitness/${address}_workout.json`]: JSON.stringify([{ workoutId: 1 }]),
				[`DI_CONNECT/DI-Connect-Routing/${address}_courses_20261124153669.json`]: JSON.stringify([{ courseId: 7 }]),
				[`DI_CONNECT/DI-Connect-Routing/${address}_pacebands_20261124153669.json`]: JSON.stringify([{ pacebandId: 7 }]),
				// The watch's files: each named with the address, some with more behind their number.
				[UPLOADS]: makeZip({ [`${address}_1.fit`]: makeFit(4, MADE, 1), [`${address}_2_zwift-activity-77.fit`]: makeFit(4, MADE, 2), [`${address}_3.fit`]: makeFit(32, MADE, 3), [`${address}_notes.txt`]: "left" }),
				...more,
			},
			o,
		);

	it("the kit's export does carry this file's ADDRESS in its names", () => {
		const names = readZip(makeGarminExport({ activities: [{ activityId: 101 }], personalRecords: [{ personalRecordId: 1 }], uploaded: { "1.fit": makeFit(4, MADE, 1) } })).map((e) => e.name);
		assert.ok(names.includes(`DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_1_summarizedActivities.json`) && names.includes(`DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_personalRecord.json`), names.join("\n"));
		assert.deepEqual(readZip(readZip(makeGarminExport({ uploaded: { "1.fit": makeFit(4, MADE, 1) } })).find((e) => e.name === UPLOADS)!.read()).map((e) => e.name), [`${ADDRESS}_1.fit`]);
	});

	it("the kit's export, healthy: no cell of what the import stores, nothing it returns and nothing it logs holds the address", () => {
		const t = setup();
		const s = t.importZip(
			makeGarminExport({
				activities: [{ activityId: 101, startTimeLocal: MADE }],
				personalRecords: [{ personalRecordId: 1, prStartTimeGMT: "Thu May 07 07:48:21 GMT 2026" }],
				trainingHistory: [{ calendarDate: "2026-03-01", trainingStatus: "PRODUCTIVE" }],
				uploaded: { "1.fit": makeFit(4, MADE, 1), "2.fit": makeFit(32, MADE, 2), "notes.txt": Buffer.from("left") },
				extra: { [`DI_CONNECT/DI-Connect-User/${ADDRESS}-social-profile.json`]: "{}", [`DI_CONNECT/${ADDRESS}_notes.txt`]: "left", [`${ADDRESS}_top.txt`]: "left" },
			}),
		);
		assert.deepEqual(s.records, { summarizedActivities: { seen: 1, added: 1 }, personalRecord: { seen: 1, added: 1 }, TrainingHistory: { seen: 1, added: 1 } });
		assert.deepEqual(t.rows("SELECT path FROM export_file ORDER BY path"), [{ path: `${UPLOADS}!/1.fit` }, { path: `${UPLOADS}!/2.fit` }]);
		assert.deepEqual(s.leftInZip, { ...ALWAYS_LEFT, "DI_CONNECT/DI-Connect-User/": 3, "DI_CONNECT/DI-Connect-Uploaded-Files/": 1, "DI_CONNECT/notes.txt": 1, "top.txt": 1 });
		const cells = t.importedCells();
		assert.ok(cells.length > 40, "the cells of the run, three records and two files");
		for (const cell of cells) assert.equal(traceIn(cell.text, ADDRESS), undefined, `${cell.where} holds a part of the address`);
		assert.equal(traceIn(JSON.stringify(s), ADDRESS), undefined, "what the import returns");
		assert.deepEqual(t.logged, ["2 files from the watch indexed"]);
	});

	for (const address of ADDRESSES) {
		it(`${address}: every kind, every day and every count is as for any other account, and no cell, nothing returned and nothing logged holds a part of the address`, () => {
			const t = setup();
			const s = t.importZip(exportFor(address, { [`DI_CONNECT/${address}_notes.txt`]: "left", [`${address}_top.txt`]: "left" }));
			const once = { seen: 1, added: 1 };
			assert.deepEqual(s.records, { summarizedActivities: { seen: 2, added: 2 }, personalRecord: once, gear: once, trainingPlan: once, weekly_training_report: once, workout: once, courses: once, pacebands: once });
			// The two kinds the import knows by name are known: an activity has its day and is counted, a personal record has its day.
			assert.deepEqual(t.rows("SELECT kind, day FROM export_record WHERE day IS NOT NULL ORDER BY kind, day"), [
				{ kind: "personalRecord", day: "2026-05-07" },
				{ kind: "summarizedActivities", day: "2026-11-20" },
				{ kind: "summarizedActivities", day: "2026-11-21" },
			]);
			assert.deepEqual(s.checks, ["activities: 2 in the export, 0 from the API, 0 in both, 2 only in the export, 0 only from the API", "activity files: 2 in the export, 0 of them byte for byte the file the API gave"]);
			assert.deepEqual(s.files, { seen: 3, added: 3, byKind: { "fit type 4": 2, "fit type 32": 1 } });
			assert.deepEqual(t.rows("SELECT path FROM export_file ORDER BY path"), [{ path: `${UPLOADS}!/1.fit` }, { path: `${UPLOADS}!/2_zwift-activity-77.fit` }, { path: `${UPLOADS}!/3.fit` }]);
			assert.deepEqual(s.leftInZip, {
				"customer_data/": 1,
				"DI_CONNECT/DI-Connect-User/": 3,
				"DI_CONNECT/DI-Connect-Social/": 1,
				"DI_CONNECT/DI-Connect-Fitness/": 1,
				"DI_CONNECT/DI-Connect-Metrics/": 1,
				"DI_CONNECT/DI-Connect-Uploaded-Files/": 1,
				"DI_CONNECT/notes.txt": 1,
				"top.txt": 1,
			});
			for (const cell of t.importedCells()) assert.equal(traceIn(cell.text, address), undefined, `${cell.where} holds a part of the address`);
			assert.equal(traceIn(JSON.stringify(s), address), undefined, "what the import returns");
			assert.deepEqual(t.logged, ["3 files from the watch indexed"]);
			// Imported again it is the same export: the address in a name made no record and no file another one.
			const again = t.importZip(exportFor(address));
			assert.deepEqual([Object.values(again.records).map((c) => c.added), again.files.added], [[0, 0, 0, 0, 0, 0, 0, 0], 0]);
		});

		it(`${address}: no refusal says the address or a part of it: a file that is not JSON, a damaged file, a damaged uploaded-files zip, a record nested too deep`, async () => {
			const fitness = "DI_CONNECT/DI-Connect-Fitness";
			const part2 = `DI_CONNECT/DI-Connect-Uploaded-Files/${address}_UploadedFiles_0-_Part2.zip`;
			const gear = JSON.stringify([{ gearPk: 8, displayName: "Road" }]);
			const inner = makeZip({ [`${address}_9.fit`]: makeFit(4, MADE, 9) });
			/** A stored export in which the bytes of one part no longer match the checksum recorded for it. */
			const withDamaged = (more: Record<string, string | Uint8Array>, content: string | Uint8Array) => {
				const zip = exportFor(address, more, { store: true });
				zip[zip.indexOf(content) + content.length - 3] ^= 1;
				return zip;
			};
			const cases: [what: string, zip: Buffer, message: string | RegExp][] = [
				["a list of activities that is not JSON", exportFor(address, { [`${fitness}/${address}_1_summarizedActivities.json`]: `[{"summarizedActivitiesExport": [{"activityId": 101, "name": "${address}",}]}]` }), `${fitness}/1_summarizedActivities.json in the export is not readable JSON`],
				["a JSON file that does not match its checksum", withDamaged({ [`${fitness}/${address}_gear.json`]: gear }, gear), `${fitness}/gear.json in the export cannot be read (damaged zip: ${fitness}/gear.json does not match its checksum)`],
				["a watch file that does not match its checksum", exportFor(address, { [PART2]: damagedInside(`${address}_9.fit`, makeFit(4, MADE, 9)) }), `${PART2}!/9.fit in the export cannot be read (damaged zip: 9.fit does not match its checksum)`],
				["a watch file that cannot be unpacked", exportFor(address, { [PART2]: unpackable(makeZip({ [`${address}_9.fit`]: makeFit(4, MADE, 9) }), `${address}_9.fit`) }), /^DI_CONNECT\/DI-Connect-Uploaded-Files\/UploadedFiles_0-_Part2\.zip!\/9\.fit in the export cannot be read \(damaged zip: 9\.fit cannot be unpacked \(.+\)\)$/],
				// Zips of watch files named with the address, which the real export does not do.
				["an uploaded-files zip that is no zip", exportFor(address, { [part2]: "PK not really" }), `${PART2} in the export cannot be read as a zip file (not a zip file)`],
				["an uploaded-files zip that does not match its checksum", withDamaged({ [part2]: inner }, inner), `${PART2} in the export cannot be read (damaged zip: ${PART2} does not match its checksum)`],
				["a record nested too deep", exportFor(address, { [`${fitness}/${address}_gear.json`]: `${"[".repeat(5000)}${"]".repeat(5000)}` }), new RegExp(`^${fitness}/gear\\.json in the export `)],
			];
			for (const [what, zip, message] of cases) {
				const r = await tryOn(zip);
				assert.ok(r.error instanceof ImportRefused, `${what}: ${r.error}`);
				if (typeof message === "string") assert.equal(r.error.message, message, what);
				else assert.match(r.error.message, message, what);
				assert.equal(traceIn(String(r.error), address), undefined, `${what}: ${r.error.message}`);
				assert.ok(r.unchanged, `${what}: nothing was written`);
				assert.equal(traceIn(r.said.join("\n"), address), undefined, `${what}: what was logged`);
			}
		});
	}
});

describe("whole numbers of Garmin's export that a JavaScript number cannot hold", () => {
	const LIST = `DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_1_summarizedActivities.json`;
	const listOf = (records: string[]) => `[{"summarizedActivitiesExport":[${records.join(",")}]}]`;
	/** An activity of the list as the export writes it, with the two halves of its uuid as digits. */
	const activity = (id: number, msb: string, lsb: string) => `{"activityId":${id},"uuidMsb":${msb},"uuidLsb":${lsb},"startTimeLocal":${MADE}}`;
	/** Halves of a uuid: whole numbers of 64 bits with a sign, 17 to 19 digits in the real export. */
	const HALVES: [msb: string, lsb: string][] = [
		["-6140073370240465221", "-8029498410062381234"],
		["4921675437212452873", "-5012330164822147001"],
		["-77665544332211009", "310293847566574839"],
		// The ends of what 64 bits hold, and the first whole numbers past what a JavaScript number holds.
		["9223372036854775807", "-9223372036854775808"],
		["9007199254740993", "-9007199254740993"],
	];

	it("the two halves of an activity's uuid are stored with the digits the export wrote, positive and negative, and SQLite reads the same whole numbers from them", () => {
		for (const [msb, lsb] of HALVES) assert.ok(!Number.isSafeInteger(Number(msb)) && !Number.isSafeInteger(Number(lsb)), `${msb} and ${lsb} are beyond what a JavaScript number holds`);
		const t = setup();
		const records = HALVES.map(([msb, lsb], i) => activity(101 + i, msb, lsb));
		const s = t.importZip(makeGarminExport({ extra: { [LIST]: listOf(records) } }));
		assert.deepEqual(s.records, { summarizedActivities: { seen: 5, added: 5 } });
		assert.deepEqual(t.rows("SELECT payload FROM export_record ORDER BY json_extract(payload, '$.activityId')").map((r) => r.payload), records);
		for (const [i, [msb, lsb]] of HALVES.entries()) {
			const read = t.one(
				`SELECT typeof(json_extract(payload, '$.uuidMsb')) AS msb_is, typeof(json_extract(payload, '$.uuidLsb')) AS lsb_is,
					CAST(json_extract(payload, '$.uuidMsb') AS TEXT) AS msb, CAST(json_extract(payload, '$.uuidLsb') AS TEXT) AS lsb,
					json_extract(payload, '$.uuidMsb') = CAST(? AS INTEGER) AS msb_same, json_extract(payload, '$.uuidLsb') = CAST(? AS INTEGER) AS lsb_same
				 FROM export_record WHERE json_extract(payload, '$.activityId') = ?`,
				msb,
				lsb,
				101 + i,
			);
			assert.deepEqual(read, { msb_is: "integer", lsb_is: "integer", msb, lsb, msb_same: 1, lsb_same: 1 });
		}
		// The rest of such a record is read as ever: its day, and that it is an activity.
		assert.deepEqual(t.rows("SELECT DISTINCT day FROM export_record"), [{ day: "2026-11-20" }]);
		assert.deepEqual(s.checks, ["activities: 5 in the export, 0 from the API, 0 in both, 5 only in the export, 0 only from the API"]);
		assert.equal(JSON.parse(t.one("SELECT summary_json FROM import_run").summary_json).records.summarizedActivities.seen, 5);
	});

	it("the same record imported again is the same row, nothing new: from the same export, and from one that writes its fields in another order", () => {
		const t = setup();
		const records = HALVES.map(([msb, lsb], i) => activity(101 + i, msb, lsb));
		const zip = makeGarminExport({ extra: { [LIST]: listOf(records) } });
		t.importZip(zip);
		const stored = t.rows("SELECT sha256, payload, first_run FROM export_record ORDER BY sha256");
		assert.deepEqual(t.importZip(zip).records, { summarizedActivities: { seen: 5, added: 0 } });
		const reordered = HALVES.map(([msb, lsb], i) => `{"uuidLsb":${lsb},"startTimeLocal":${MADE},"uuidMsb":${msb},"activityId":${101 + i}}`);
		assert.deepEqual(t.importZip(makeGarminExport({ extra: { [LIST]: listOf(reordered) } })).records, { summarizedActivities: { seen: 5, added: 0 } });
		assert.deepEqual(t.rows("SELECT sha256, payload, first_run FROM export_record ORDER BY sha256"), stored);
		assert.deepEqual(t.rows("SELECT DISTINCT last_run FROM export_record"), [{ last_run: 3 }]);
	});

	it("a record that differs from another only in the last digit of such a number is another record", () => {
		const [msb, lsb, lsbNext] = ["-6140073370240465221", "-8029498410062381234", "-8029498410062381235"];
		assert.equal(Number(lsb), Number(lsbNext), "as JavaScript numbers the two are one");
		const t = setup();
		const [one, other] = [activity(101, msb, lsb), activity(101, msb, lsbNext)];
		const s = t.importZip(makeGarminExport({ extra: { [LIST]: listOf([one, other, one]) } }));
		assert.deepEqual(s.records, { summarizedActivities: { seen: 3, added: 2 } });
		assert.deepEqual(t.rows("SELECT payload FROM export_record ORDER BY payload").map((r) => r.payload), [one, other]);
		// And against what the archive holds: a later export with one more that differs in the other half.
		const third = activity(101, "-6140073370240465222", lsb);
		assert.deepEqual(t.importZip(makeGarminExport({ extra: { [LIST]: listOf([one, third]) } })).records, { summarizedActivities: { seen: 2, added: 1 } });
		assert.deepEqual(t.rows("SELECT payload FROM export_record ORDER BY payload").map((r) => r.payload), [third, one, other].sort());
	});

	it("such a number is kept as written wherever it stands, also past what SQLite holds as a whole number; a file that is one, or a list of them, is one record as it stands", () => {
		const t = setup();
		const inside = '{"calendarDate":"2026-03-01","values":[18446744073709551616,1.5,9007199254740991,-9007199254740991,0],"deep":{"n":-123456789012345678901}}';
		const s = t.importZip(
			makeGarminExport({
				extra: {
					"DI_CONNECT/DI-Connect-Wellness/123456789_inside.json": `[${inside}]`,
					"DI_CONNECT/DI-Connect-Wellness/123456789_listOfNumbers.json": "[12345678901234567890, -98765432109876543210]",
					"DI_CONNECT/DI-Connect-Wellness/123456789_oneNumber.json": "123456789012345678901234567890",
				},
			}),
		);
		const once = { seen: 1, added: 1 };
		assert.deepEqual(s.records, { inside: once, listOfNumbers: once, oneNumber: once });
		assert.deepEqual(t.rows("SELECT kind, day, payload FROM export_record ORDER BY kind"), [
			{ kind: "inside", day: "2026-03-01", payload: inside },
			{ kind: "listOfNumbers", day: null, payload: "[12345678901234567890,-98765432109876543210]" },
			{ kind: "oneNumber", day: null, payload: "123456789012345678901234567890" },
		]);
	});
});

describe("names out of the zip that every object has", () => {
	const NAMES = ["constructor", "valueOf", "toString", "hasOwnProperty", "isPrototypeOf", "toLocaleString"];

	it("a file of a taken folder called valueOf.json, constructor.json, toString.json or hasOwnProperty.json is a kind like any other: stored, counted, with its day", () => {
		const t = setup();
		const zip = exportOf(Object.fromEntries(NAMES.map((name, i) => [`DI-Connect-Metrics/${name}.json`, [{ calendarDate: `2026-03-0${i + 1}`, n: i }, { calendarDate: ms(`2026-03-0${i + 1}`), n: i + 10 }]])));
		const s = t.importZip(zip);
		assert.deepEqual(Object.keys(s.records).sort(), [...NAMES].sort());
		for (const name of NAMES) assert.deepEqual(s.records[name], { seen: 2, added: 2 }, name);
		assert.deepEqual(
			t.rows("SELECT kind, day, count(*) AS n FROM export_record GROUP BY kind, day ORDER BY day"),
			NAMES.map((kind, i) => ({ kind, day: `2026-03-0${i + 1}`, n: 2 })),
		);
		assert.deepEqual(t.rows("SELECT kind, records, first_day FROM v_export_coverage ORDER BY first_day"), NAMES.map((kind, i) => ({ kind, records: 2, first_day: `2026-03-0${i + 1}` })));
		// The run's row has the same counts under the same names.
		const stored = JSON.parse(t.one("SELECT summary_json FROM import_run").summary_json).records;
		assert.deepEqual(Object.entries(stored).sort(), NAMES.map((name) => [name, { seen: 2, added: 2 }]).sort());
		// And against the archive: the same export again adds none of them.
		const again = t.importZip(zip);
		for (const name of NAMES) assert.deepEqual(again.records[name], { seen: 2, added: 0 }, name);
	});

	it("an entry at the top of the zip called constructor, valueOf, toString or hasOwnProperty is left and counted under its name like any other", () => {
		const t = setup();
		const s = t.importZip(makeGarminExport({ extra: Object.fromEntries(NAMES.map((name) => [name, "LEFT-ALONE"])) }));
		assert.deepEqual(Object.entries(s.leftInZip).sort(), [...Object.entries(ALWAYS_LEFT), ...NAMES.map((name): [string, number] => [name, 1])].sort());
		assert.deepEqual(Object.entries(JSON.parse(t.one("SELECT summary_json FROM import_run").summary_json).leftInZip).sort(), Object.entries(s.leftInZip).sort());
		// The same names one folder down are counted by folder, as ever.
		const below = setup().importZip(makeGarminExport({ extra: Object.fromEntries(NAMES.map((name) => [`constructor/${name}`, "LEFT-ALONE"])) }));
		assert.deepEqual(below.leftInZip, { ...ALWAYS_LEFT, "constructor/": NAMES.length });
	});

	it("files are counted by kind under a word like that too: the activity files of a Strava archive that end in .constructor", () => {
		const t = setup();
		const rows = [9001, 9002].map((id) => ({ id, date: stravaDateRu("2021-04-24T08:25:00Z"), file: `activities/${id}.constructor` }));
		const s = t.importZip(makeStravaExport(rows, { "activities/9001.constructor": "one", "activities/9002.constructor": "two" }, { extra: { constructor: "LEFT-ALONE", valueOf: "LEFT-ALONE" } }));
		assert.equal(s.source, "strava_export");
		assert.deepEqual([s.files.seen, s.files.added, Object.entries(s.files.byKind)], [2, 2, [["constructor", 2]]]);
		assert.deepEqual(t.rows("SELECT path, format FROM export_file ORDER BY path"), [{ path: "activities/9001.constructor", format: "constructor" }, { path: "activities/9002.constructor", format: "constructor" }]);
		assert.deepEqual(Object.entries(s.leftInZip).sort(), [["constructor", 1], ["followers.csv", 1], ["media/", 1], ["profile.csv", 1], ["valueOf", 1]]);
	});

	it("an entry at the top of the zip called __proto__ is left and counted like any other", () => {
		const t = setup();
		const s = t.importZip(makeGarminExport({ extra: Object.fromEntries([["__proto__", "LEFT-ALONE"], ["DI_CONNECT/__proto__", "LEFT-ALONE"]]) }));
		assert.deepEqual(Object.entries(s.leftInZip).sort(), [...Object.entries(ALWAYS_LEFT), ["DI_CONNECT/__proto__", 1], ["__proto__", 1]].sort());
		assert.ok(t.one("SELECT summary_json FROM import_run").summary_json.includes('"__proto__":1'), "and the run's row counts it");
	});

	it("files are counted under the kind __proto__ too: an activity file of a Strava archive that ends in .__proto__", () => {
		const t = setup();
		const s = t.importZip(makeStravaExport([{ id: 9001, date: stravaDateRu("2021-04-24T08:25:00Z"), file: "activities/9001.__proto__" }], { "activities/9001.__proto__": "one" }));
		assert.deepEqual(t.rows("SELECT format FROM export_file"), [{ format: "__proto__" }]);
		assert.deepEqual([s.files.seen, Object.entries(s.files.byKind)], [1, [["__proto__", 1]]]);
	});
});

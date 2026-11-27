// Round 6 on the command line, and the copy of an export that an import keeps, from end to end:
// the program runs as a separate process, the way a person runs it, fenced into the test's own
// folder and without a network.
//
// query and whole numbers:
//   - a whole number beyond 2^53 (the two halves of an activity's uuid read with json_extract from
//     an imported summarizedActivities record, 9223372036854775807, -9223372036854775808, one
//     computed past 2^53) is printed with all its digits, and the command ends with exit code 0;
//   - every other value prints as before round 6: line for line what JSON.stringify made of the row
//     read with plain numbers, wherever that could be read at all. Checked for a varied set of
//     values and for every table and view of an archive with a sync and both kinds of import.
// One line:
//   - a refusal whose name comes out of the export with a line feed, a carriage return, an escape
//     sequence (ESC [31m), U+0085 or U+009B in it is one line "error: ..." without a control
//     character, and so is the line about a file given on the command line with such a name;
//   - the summary of an import whose record kinds, files and left-over entries carry such names
//     has one line per line and no control character, and the names stay readable.
// The kept copy:
//   - a copy marked unchangeable (and readable by others) is still the copy: the same export imports
//     again; a data/export marked so lets the export whose copy lies there in, and refuses a new one
//     with "the export cannot be kept in ..." without writing anything;
//   - this program's half-written copies of another day and another export are removed by the next
//     import that keeps a copy, files and links alike; whatever only looks like one is left alone;
//   - a link at the very ".partial" name an import will use is not written through, nor is one that
//     turns up there after the old ones were cleared;
//   - what lay under the final name before an import whose database writes fail is replaced by a
//     whole copy, and that copy stays;
//   - a folder under the final name or under the ".partial" name, or a file where data/export should
//     be, ends the import in one line, exit code 1, with nothing written, no lock left and what was in
//     the way as it was.
// The fence:
//   - import and sync refuse a data folder whose garmin.sqlite or export is a link out of the fence
//     to a place where nothing is yet, and make nothing there or beside the link.
//
// The plain cases are pinned in test/imports-cli.test.ts and test/round5.test.ts and not again here.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DB_FILE, openArchive, VIEW_NAMES } from "../src/db.ts";
import { runImport } from "../src/imports.ts";
import { runSync } from "../src/sync.ts";
import { sha256 } from "../src/util.ts";
import { GPX, gz, makeFit, makeGarminExport, makeStravaExport, makeZip, STRAVA_HEADER_RU, type StravaRow, stravaDateRu } from "./export-kit.ts";
import { FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, "src", "cli.ts");
const NO_NETWORK = join(ROOT, "test", "no-network.mjs");
const FAKE_NETWORK = join(ROOT, "test", "fake-network.ts");
const KEY = "GCDC_a-key-for-the-fake-only";
/** The moment the commands take for "now" where a test has to know the name of the kept copy beforehand. */
const NOW = "2026-11-26T08:00:00Z";
const DAY = NOW.slice(0, 10);

const cleanups: (() => void)[] = [];
afterEach(() => {
	// Every one of them runs, also when one before it fails: a flag left on a file would keep its folder.
	let first: unknown;
	while (cleanups.length) {
		try {
			cleanups.pop()!();
		} catch (err) {
			first ??= err;
		}
	}
	if (first) throw first;
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round6-cli-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

interface Result {
	code: number | null;
	out: string;
	err: string;
	/** Everything the process said, for the message of a failed assertion. */
	all: string;
}

interface StartOptions {
	/** What GARMIN_ARCHIVE_ONLY_UNDER names: the program refuses any archive outside it. */
	fence: string;
	/** Laid over PATH, HOME and the fence. */
	env?: Record<string, string>;
	/** Modules loaded after the one that blocks the network. */
	preload?: string[];
	cwd?: string;
}

/** Runs the command line to its end: PATH, HOME and the fence, no key, no time zone, no network. */
function cli(args: string[], o: StartOptions): Result {
	const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: o.fence, ...o.env };
	const preload = [NO_NETWORK, ...(o.preload ?? [])].flatMap((file) => ["--import", file]);
	const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", ...preload, CLI, ...args], { encoding: "utf8", env, cwd: o.cwd, timeout: 120_000 });
	const out = r.stdout ?? "";
	const err = r.stderr ?? "";
	return { code: r.status, out, err, all: `${r.error ? `${r.error.message}\n` : ""}${out}${err}` };
}

/**
 * A module that stops the clock of the process it is loaded into at NOW. The name of a kept copy
 * carries the day of its import, and some tests put something at that very name beforehand.
 */
function fixedClock(dir: string): string {
	const file = join(dir, "fixed-clock.mjs");
	writeFileSync(
		file,
		`const at = ${Date.parse(NOW)};
const Real = Date;
globalThis.Date = class extends Real {
	constructor(...args) {
		if (args.length) super(...args);
		else super(at);
	}
	static now() {
		return at;
	}
};
`,
	);
	return file;
}

/** The lines of what a command printed. */
const lines = (text: string) => text.split("\n").filter(Boolean);
const mode = (path: string) => statSync(path).mode & 0o777;
/** The text as a pattern that matches just that text. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** Control characters as the rule names them: C0, DEL and C1. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** A name as a line shows it, as a pattern: each run of control characters is a space (or more), the rest is as it was. */
const shown = (name: string) =>
	name
		.split(/[\u0000-\u001f\u007f-\u009f]+/)
		.map(literal)
		.join(" +");

/** The first line of an import's summary: its number, the kind of export, the name it was given by, where it is kept. */
const HEAD = /^import (\d+): (garmin|strava) export from (.+), kept as (export\/(?:garmin|strava)-export-\d{4}-\d\d-\d\d-[0-9a-f]{8}\.zip)$/m;
const keptAs = (r: Result) => r.out.match(HEAD)?.[4] ?? assert.fail(`the summary does not say where the export is kept\n${r.all}`);
/** The name an import on NOW gives the copy of this zip, and the name it writes the copy under first. */
const namesOf = (source: "garmin" | "strava", zip: Uint8Array) => {
	const final = `${source}-export-${DAY}-${sha256(Buffer.from(zip)).slice(0, 8)}.zip`;
	return { final, partial: `${final}.partial` };
};

/** Everything below a folder: each path with the hash of its content, or what else it is. */
const holds = (dir: string) =>
	(readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
		const stat = lstatSync(join(dir, name));
		return [name, stat.isSymbolicLink() ? `link to ${readlinkSync(join(dir, name))}` : stat.isFile() ? sha256(readFileSync(join(dir, name))) : "folder"];
	});

// ---- the account and its exports ---------------------------------------------

const RIDE_START = Date.parse("2026-11-20T10:00:00Z");
const RIDE = makeFit(4, RIDE_START, 1);

/** A small account: two days of data and three activities, the first with the watch's own file. */
function account(fake: FakeGarmin): void {
	fake.addDay("2026-11-20");
	fake.addDay("2026-11-21");
	// A nap on the second day, so that every view has rows.
	Object.assign(fake.sleep.get("2026-11-21")!, { napTimeSeconds: 1800, dailyNapDTOS: [{ napTimeSec: 1800 }] });
	fake.addActivity(101, "2026-11-20 10:00:00", { type: "road_biking", distance: 30_000, file: makeZip({ "101_ACTIVITY.fit": RIDE }) });
	fake.addActivity(102, "2026-11-21 10:00:00", { type: "cycling", distance: 0 });
	fake.addActivity(103, "2026-11-22 07:00:00", { type: "running" });
}

/** The two halves of each activity's uuid as Garmin's export writes them: whole numbers, most of them beyond 2^53. */
const HALVES: [id: number, msb: string, lsb: string][] = [
	[101, "-3755215069958568236", "8655012331116617340"],
	[102, "9223372036854775807", "-9223372036854775808"],
	[103, "9007199254740993", "-9007199254740993"],
	[104, "4503599627370496", "-12345"],
];

/**
 * Garmin's export of that account with a record of every kind a view reads. The activities, the
 * VO2 max and the acclimation are written as text, as Garmin writes them: the uuid halves with all
 * their digits, reals with a point and a zero after it, a negative altitude.
 */
function fullGarminExport(): Buffer {
	const activities = HALVES.map(([id, msb, lsb], i) => `{"activityId":${id},"uuidMsb":${msb},"uuidLsb":${lsb},"startTimeLocal":${RIDE_START + i * 86_400_000},"activityName":"Ride \\"${id}\\"","distance":30000.0,"avgSpeed":0.1}`);
	return makeGarminExport({
		trainingHistory: [{ calendarDate: "2026-11-20", timestamp: "2026-11-20T05:00:00.0", trainingStatus: "PRODUCTIVE", fitnessLevelTrend: "INCREASING", loadLevelTrend: "NO_CHANGE", weeklyTrainingLoadSum: 410, loadTunnelMin: 300, loadTunnelMax: 600 }],
		readiness: [{ calendarDate: "2026-11-21", timestamp: "2026-11-21T02:00:00.0", timestampLocal: "2026-11-21T07:00:00.0", inputContext: "AFTER_WAKEUP_RESET", score: 81, level: "HIGH", sleepScore: 84, recoveryTime: 90, acuteLoad: 210, hrvWeeklyAverage: 44, feedbackShort: "WELL_RECOVERED" }],
		acuteLoad: [{ calendarDate: Date.UTC(2026, 10, 20), timestamp: Date.UTC(2026, 10, 20, 6), dailyTrainingLoadAcute: 210, dailyTrainingLoadChronic: 300, dailyAcuteChronicWorkloadRatio: 0.7, acwrStatus: "LOW" }],
		racePredictions: [{ calendarDate: "2026-11-20", timestamp: "2026-11-20T05:00:00.0", raceTime5K: 1500, raceTime10K: 3150, raceTimeHalf: 7000, raceTimeMarathon: 15000 }],
		fitnessAge: [{ asOfDateGmt: "2026-11-18T00:00:00.0", createTimestamp: "2026-11-18T05:00:00.0", chronologicalAge: 41, currentBioAge: 37.62, healthyAllBioAge: 34.18, bmi: 22.07, rhr: 58, totalVigorousDays: 4, totalVigorousIMs: 150, numOfWeeksForIM: 6, biometricVo2Max: 45.37 }],
		healthStatus: [{ calendarDate: "2026-11-20", updateTimestampUTC: "2026-11-20T04:00:00.0", metrics: [{ type: "HRV", value: 41, baselineLowerLimit: 28, baselineUpperLimit: 45, status: "IN_RANGE" }, { type: "SKIN_TEMP_C", value: -0.4, baselineLowerLimit: -1.5, baselineUpperLimit: 1, status: "IN_RANGE" }] }],
		bioMetrics: [{ metaData: { calendarDate: "2026-11-10T00:00:00.0", sequence: 1 }, sportId: 1, weight: { weight: 81200, sourceType: "MANUAL" }, vo2MaxRunning: 49 }, { metaData: { calendarDate: "2026-11-15T00:00:00.0", sequence: 2 }, sportId: 2, functionalThresholdPower: 240 }],
		hydration: [{ calendarDate: "2026-11-20", activityId: 101, hydrationSource: "GARMIN_ACTIVITY", valueInML: 0, estimatedSweatLossInML: 640, duration: 3690.5 }],
		uds: ["2026-11-19", "2026-11-20", "2026-11-21"].map((calendarDate, i) => ({ calendarDate, totalSteps: 8000 + i, totalDistanceMeters: 6000.5 })),
		sleep: [{ calendarDate: "2026-11-20", sleepStartTimestampGMT: "2026-11-19T19:00:00.0", deepSleepSeconds: 3600 }],
		personalRecords: [{ personalRecordId: 1, activityId: 101, prStartTimeGMT: "Fri Nov 20 10:00:00 GMT 2026", value: 1500.123 }],
		uploaded: { "1.fit": RIDE, "2.fit": makeFit(32, RIDE_START) },
		extra: {
			"DI_CONNECT/DI-Connect-Fitness/someone@example.com_1_summarizedActivities.json": `[{"summarizedActivitiesExport":[${activities.join(",")}]}]`,
			"DI_CONNECT/DI-Connect-Metrics/MetricsMaxMetData_20260101_20260410_1.json": '[{"calendarDate":"2026-11-20","sport":"RUNNING","vo2MaxValue":49.0,"maxMet":13.999999999999998,"updateTimestamp":"2026-11-20T05:00:00.0"}]',
			"DI_CONNECT/DI-Connect-Metrics/MetricsHeatAltitudeAcclimation_20260101_20260410_1.json": '[{"calendarDate":"2026-11-20","timestamp":"2026-11-20T05:00:00.0","heatAcclimationPercentage":0,"heatTrend":"NO_CHANGE","altitudeAcclimation":-28,"altitudeTrend":null,"currentAltitude":-28.5}]',
			"DI_CONNECT/DI-Connect-Metrics/EnduranceScore_20260101_20260410_1.json": JSON.stringify([{ calendarDate: "2026-11-20", timestamp: "2026-11-20T05:00:00.0", overallScore: 6112, classification: 3 }]),
			"DI_CONNECT/DI-Connect-Metrics/HillScore_20260101_20260410_1.json": JSON.stringify([{ calendarDate: "2026-11-20", timestamp: "2026-11-20T05:00:00.0", overallScore: 51, strengthScore: 40, enduranceScore: 62 }]),
		},
	});
}

/** Three activities in Strava's list: one Garmin has too (101), one the phone recorded beside the watch (102), one from before the watch. */
const STRAVA_ROWS: StravaRow[] = [
	{ id: 9001, date: stravaDateRu("2026-11-20T10:00:00Z"), name: 'С "часов"', file: "activities/11.fit.gz", elapsedSeconds: 3690, distanceMeters: 30_000, avgSpeed: 7.7, calories: 642 },
	{ id: 9002, date: stravaDateRu("2026-11-21T10:10:00Z"), name: "С телефона,\nвторая строка", file: "activities/12.gpx", elapsedSeconds: 3000, distanceMeters: 21_500, elevationGain: -0.5 },
	{ id: 9003, date: stravaDateRu("2021-04-24T20:25:00Z"), name: "До часов", type: "Бег", file: "activities/13.gpx.gz", elapsedSeconds: 1800, distanceMeters: 5000, maxHr: 181, avgHr: 150 },
];
const stravaFiles = (): Record<string, string | Uint8Array> => ({
	"activities/11.fit.gz": gz(makeFit(4, RIDE_START)),
	"activities/12.gpx": GPX("2026-11-21T10:10:00Z"),
	"activities/13.gpx.gz": gz(GPX("2021-04-24T20:25:00Z")),
});
const stravaExport = () => makeStravaExport(STRAVA_ROWS, stravaFiles());
/** A small Garmin export of its own: another export than the one above. */
const smallGarminExport = (steps = 8000) => makeGarminExport({ uds: [{ calendarDate: "2026-11-20", totalSteps: steps }] });

// ---- the archive ----------------------------------------------------------------

/**
 * A temp folder with the archive's folder in it (not made yet), a folder for downloads and one for
 * things that lie elsewhere. Every look at the database opens the file and closes it again.
 */
function archive() {
	const base = tempDir();
	const dir = join(base, "data");
	const downloads = join(base, "downloads");
	const elsewhere = join(base, "elsewhere");
	mkdirSync(downloads);
	mkdirSync(elsewhere);
	const clock = fixedClock(base);
	const file = join(dir, DB_FILE);
	const read = <T>(fn: (db: DatabaseSync) => T): T => {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return fn(db);
		} finally {
			db.close();
		}
	};
	const t = {
		base,
		dir,
		downloads,
		elsewhere,
		file,
		lock: join(dir, "sync.lock"),
		exportDir: join(dir, "export"),
		/** Writes a zip the way a browser leaves a download. */
		download(name: string, zip: Uint8Array | string): string {
			const path = join(downloads, name);
			writeFileSync(path, zip);
			chmodSync(path, 0o644);
			return path;
		},
		/** The command line on this archive, fenced into the test's folder. */
		cli: (args: string[], o: Omit<StartOptions, "fence"> = {}) => cli([...args, "--data", dir], { fence: base, ...o }),
		/** The same on a clock that stands at NOW. */
		cliAtNow: (args: string[], o: Omit<StartOptions, "fence"> = {}) => t.cli(args, { ...o, preload: [clock, ...(o.preload ?? [])] }),
		/** Makes the archive with nothing in it, as the first command does. */
		made() {
			openArchive(dir).close();
		},
		/** Syncs the fake account into the archive, in this process and on a clock of its own. */
		async synced() {
			const fake = new FakeGarmin();
			account(fake);
			const clockAt = { t: Date.parse("2026-11-23T08:00:00Z") };
			const db = openArchive(dir);
			try {
				await runSync({ db, client: fake, dataDir: dir, now: () => new Date(clockAt.t), sleep: async (ms) => void (clockAt.t += ms), minIntervalMs: 1, budget: 10_000 });
			} finally {
				db.close();
			}
		},
		/** Imports a zip in this process, at a moment of the test's choosing. */
		importedAt(at: string, zip: Uint8Array, name: string) {
			const path = t.download(name, zip);
			const db = openArchive(dir);
			try {
				return runImport({ db, dataDir: dir, file: path, now: () => new Date(at) });
			} finally {
				db.close();
			}
		},
		count: (sql: string) => read((db) => Number((db.prepare(sql).get() as { n: number }).n)),
		/** The first column of every row of a SELECT, read straight from the file. */
		names: (sql: string) => read((db) => (db.prepare(sql).all() as { name: string }[]).map((r) => r.name)),
		/** Every row of every table, as one hash: what the archive holds, whatever the file's bytes are. */
		contents: () =>
			read((db) => {
				const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
				return sha256(JSON.stringify(tables.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()])));
			}),
		/** What lies in data/export. */
		kept: () => (existsSync(t.exportDir) ? readdirSync(t.exportDir).sort() : []),
	};
	return t;
}
type Archive = ReturnType<typeof archive>;

// ---- query --------------------------------------------------------------------

const MAX_CELL = 2000;
const MAX_OUTPUT = 100_000;

/**
 * What `query` printed before round 6, worked out in this process on the same archive: the rows
 * read with plain numbers (so a whole number beyond 2^53 throws, as it ended the command then),
 * long text cut unless --full, at most `maxRows` rows and, unless --full, about 100 KB, one
 * JSON.stringify(row) a line.
 */
function printedBefore(dir: string, sql: string, o: { full: boolean; maxRows: number }): string {
	const db = openArchive(dir, { readOnly: true });
	try {
		let text = "";
		let n = 0;
		let printed = 0;
		for (const row of db.prepare(sql).iterate() as Iterable<Record<string, unknown>>) {
			if (n >= o.maxRows) break;
			if (!o.full) {
				for (const [k, v] of Object.entries(row)) if (typeof v === "string" && v.length > MAX_CELL) row[k] = `${v.slice(0, MAX_CELL)}… (${v.length} characters, cut; --full shows all)`;
			}
			const line = JSON.stringify(row);
			if (!o.full && printed + line.length > MAX_OUTPUT) break;
			text += `${line}\n`;
			printed += line.length;
			n++;
		}
		return text;
	} finally {
		db.close();
	}
}

/** An archive with a sync and both kinds of import, made in this process on clocks of its own. */
async function fullArchive(): Promise<Archive> {
	const t = archive();
	await t.synced();
	t.importedAt("2026-11-24T08:00:00Z", fullGarminExport(), "garmin.zip");
	t.importedAt("2026-11-25T08:00:00Z", stravaExport(), "strava.zip");
	return t;
}

describe("query prints a whole number beyond 2^53 with all its digits, and every other value as before round 6", () => {
	it("the two halves of an activity's uuid, read with json_extract from an imported summarizedActivities record, come out with the digits the export has, and the command ends with exit code 0", async () => {
		const t = await fullArchive();
		const sql = "SELECT json_extract(payload, '$.activityId') AS id, json_extract(payload, '$.uuidMsb') AS msb, json_extract(payload, '$.uuidLsb') AS lsb FROM export_record WHERE kind = 'summarizedActivities' ORDER BY id";
		assert.throws(() => printedBefore(t.dir, sql, { full: false, maxRows: 200 }), /Value is too large to be represented as a JavaScript number/, "before round 6 this query ended the command");
		const r = t.cli(["query", sql]);
		assert.equal(r.code, 0, r.all);
		// The digits the export wrote; the last activity's halves fit a JavaScript number and print as they always did.
		assert.equal(r.out, HALVES.map(([id, msb, lsb]) => `{"id":${id},"msb":${msb},"lsb":${lsb}}\n`).join(""));
		assert.doesNotMatch(r.err, /^error:/m, r.all);
	});

	it("the largest and the smallest whole number SQLite holds, 2^53 and its neighbours, and whole numbers computed past 2^53 come out with all their digits, beside values that read as before; exit code 0", async () => {
		const t = archive();
		t.made();
		const cases: [sql: string, printed: string[]][] = [
			["SELECT 9223372036854775807 AS max, -9223372036854775808 AS min", ['{"max":9223372036854775807,"min":-9223372036854775808}']],
			[
				"SELECT 9007199254740991 AS largest_safe, 9007199254740992 AS two_to_the_53, 9007199254740993 AS one_more, -9007199254740992 AS minus_two_to_the_53, -9007199254740993 AS one_less",
				['{"largest_safe":9007199254740991,"two_to_the_53":9007199254740992,"one_more":9007199254740993,"minus_two_to_the_53":-9007199254740992,"one_less":-9007199254740993}'],
			],
			["SELECT 1 << 63 AS shifted, CAST('9223372036854775807' AS INTEGER) AS from_text, abs(-9223372036854775807) AS absolute", ['{"shifted":-9223372036854775808,"from_text":9223372036854775807,"absolute":9223372036854775807}']],
			// In the same row as one such number, the others print as they always did.
			[
				"SELECT 1 AS one, -2 AS minus_two, 9223372036854775807 AS max, 1.0 AS one_real, 0.1 AS tenth, -0.0 AS minus_zero, 'it''s' AS text, NULL AS nil, x'01ff' AS blob",
				['{"one":1,"minus_two":-2,"max":9223372036854775807,"one_real":1,"tenth":0.1,"minus_zero":0,"text":"it\'s","nil":null,"blob":{"0":1,"1":255}}'],
			],
			["VALUES (9223372036854775807), (1), (-9223372036854775808)", ['{"column1":9223372036854775807}', '{"column1":1}', '{"column1":-9223372036854775808}']],
			[
				"WITH t(v) AS (VALUES (9007199254740993), (-9223372036854775808), (5)) SELECT max(v) AS high, min(v) AS low, count(*) AS n, sum(v) AS total FROM t",
				[`{"high":9007199254740993,"low":-9223372036854775808,"n":3,"total":${9007199254740993n - 9223372036854775808n + 5n}}`],
			],
		];
		for (const [sql, printed] of cases) {
			assert.throws(() => printedBefore(t.dir, sql, { full: false, maxRows: 200 }), /Value is too large to be represented as a JavaScript number/, `before round 6 this ended the command: ${sql}`);
			const r = t.cli(["query", sql]);
			assert.equal(r.code, 0, `${sql}\n${r.all}`);
			assert.equal(r.out, printed.map((line) => `${line}\n`).join(""), sql);
			assert.doesNotMatch(r.err, /^error:/m, `${sql}\n${r.all}`);
		}
	});

	it("every other value prints line for line as before round 6: whole numbers up to 2^53, reals such as 1.0 and 0.1, negative numbers, NULL, text with quotes, line breaks and control characters, blobs, aggregates, the cut cells and the caps, and every table and view of an archive with a sync and both kinds of import", async () => {
		const t = await fullArchive();
		const varied = [
			"SELECT 0 AS zero, 1 AS one, -1 AS minus_one, 42 AS answer, 9007199254740991 AS largest_safe, -9007199254740991 AS smallest_safe, 2147483648 AS past_int32, -2147483649 AS below_int32, 1 << 52 AS shifted",
			"SELECT 1.0 AS one_real, 0.1 AS tenth, -0.0 AS minus_zero, -2.5 AS minus_two_and_a_half, 1e300 AS huge, 1e-300 AS tiny, 9e999 AS infinite, -9e999 AS minus_infinite, 9007199254740993.0 AS big_real, 0.1 + 0.2 AS sum_of_tenths, 123456789.123456789 AS long_real, (1 << 62) * 2 AS past_int64",
			"SELECT NULL AS nil, '' AS empty, 'it''s \"quoted\"' AS quotes, 'two' || char(10) || 'lines' AS lf, 'cr' || char(13) || 'lf' || char(13, 10) AS crlf, char(9) AS tab, 'a' || char(0) || 'b' AS nul, 'тест ✓ 😀' AS unicode, char(8232) AS line_separator, '\\' AS backslash, char(27) || '[31m' AS esc, char(133) AS nel, char(155) AS csi",
			"SELECT x'00ff10' AS blob, zeroblob(2) AS zeros, x'' AS empty_blob",
			"SELECT count(*) AS n, sum(v) AS total, avg(v) AS mean, total(v) AS float_total, min(v) AS low, max(v) AS high, group_concat(v) AS joined FROM (SELECT 1 AS v UNION ALL SELECT -2 UNION ALL SELECT 4.5)",
			"SELECT count(*) AS n, sum(v) AS total, avg(v) AS mean, total(v) AS float_total FROM (SELECT 1 AS v) WHERE v > 1",
			"SELECT typeof(1) AS t1, typeof(1.0) AS t2, 1 = 1.0 AS eq, 10 / 4 AS idiv, 10 / 4.0 AS fdiv, 7 % 3 AS modulo, -7 / 2 AS negdiv",
			"VALUES (1, 'a', NULL), (2.5, x'01', -3)",
			'SELECT 1 AS "a b", 2 AS "", 3 AS "__proto__", 4 AS dup, 5 AS dup',
			"EXPLAIN QUERY PLAN SELECT * FROM activity WHERE activity_id = 1",
			"SELECT activity_id, sport, distance_km, duration_min, elapsed_min FROM v_activities ORDER BY activity_id",
			"SELECT kind, count(*) AS n, sum(length(payload)) AS bytes, avg(length(payload)) AS mean, min(day) AS first, max(day) AS last FROM export_record GROUP BY kind ORDER BY kind",
		];
		const tableNames = t.names("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
		for (const name of ["activity", "day_data", "export_file", "export_record", "import_run", "meta", "run", "snapshot", "strava_activity"]) assert.ok(tableNames.includes(name), name);
		const everything = [...tableNames, ...VIEW_NAMES].map((name) => `SELECT * FROM ${name}`);
		// Without --full: a cell longer than 2,000 characters is cut, and the rows stop at 200 and at about 100 KB.
		const LONG_CELL = "SELECT group_concat(payload, ',') AS everything FROM day_data";
		const MANY_ROWS = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) SELECT i, -i AS minus, i / 2.0 AS half FROM n";
		const MUCH_TEXT = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) SELECT i, hex(zeroblob(450)) AS filler FROM n";
		const full = { full: true, maxRows: 1_000_000 };
		const capped = { full: false, maxRows: 200 };
		const runs: [sql: string, o: { full: boolean; maxRows: number }][] = [
			...varied.map((sql): [string, typeof full] => [sql, full]),
			...varied.slice(0, 3).map((sql): [string, typeof capped] => [sql, capped]),
			...everything.map((sql): [string, typeof full] => [sql, full]),
			[LONG_CELL, capped],
			["SELECT * FROM export_record ORDER BY kind, sha256", capped],
			[MANY_ROWS, capped],
			[MUCH_TEXT, { full: false, maxRows: 1000 }],
		];
		const printed = new Map<string, string>();
		for (const [sql, o] of runs) {
			const before = printedBefore(t.dir, sql, o);
			const r = t.cli(["query", sql, ...(o.full ? ["--full"] : []), ...(o.maxRows !== 200 ? ["--max-rows", String(o.maxRows)] : [])]);
			assert.equal(r.code, 0, `${sql}\n${r.all}`);
			assert.equal(r.out, before, `${sql}: what it printed before round 6, line for line`);
			printed.set(sql, r.out);
		}
		// Nothing was compared on an empty view, and each cap was reached.
		const empty = VIEW_NAMES.filter((name) => t.count(`SELECT count(*) AS n FROM ${name}`) === 0);
		assert.deepEqual(empty, [], `views without rows: ${empty.join(", ")}`);
		assert.match(printed.get(LONG_CELL)!, /… \(\d+ characters, cut; --full shows all\)"\}\n$/, "a long cell was cut");
		assert.equal(lines(printed.get(MANY_ROWS)!).length, 200, "the rows stopped at 200");
		const filled = lines(printed.get(MUCH_TEXT)!).length;
		assert.ok(filled > 50 && filled < 200, `the output stopped at about 100 KB: ${filled} rows`);
	});
});

// ---- one line ---------------------------------------------------------------------

/** Every kind of control character the rule names, in one piece of a name. */
const CONTROLS = "\n\r\x1b[31m\u0085\u009b";
const SOME = (before: string, after: string) => `${before}${CONTROLS}${after}`;

/** Exit code 1, one line "error: ..." without a control character that says `why`, and the archive as it was. */
function assertOneLineRefusal(t: Archive, before: string, what: string, r: Result, why: string): void {
	const said = JSON.stringify(r.err);
	assert.equal(r.code, 1, `${what}\n${said}`);
	assert.equal(r.out, "", `${what}: nothing but the reason\n${JSON.stringify(r.out)}`);
	assert.ok(r.err.endsWith("\n") && r.err.indexOf("\n") === r.err.length - 1, `${what}: one line\n${said}`);
	assert.doesNotMatch(r.err.slice(0, -1), CONTROL, `${what}: no control character\n${said}`);
	assert.match(r.err.slice(0, -1), new RegExp(`^error: ${why}$`), `${what}\n${said}`);
	assert.equal(t.contents(), before, `${what}: the archive holds what it held`);
	assert.deepEqual(t.kept(), [], `${what}: no copy was kept, nor half of one`);
	assert.ok(!existsSync(t.lock), `${what}: no lock is left`);
}

/** The zip with its directory declaring another unpacked size for an entry. */
function declaring(zip: Buffer, entry: string, size: number): Buffer {
	const copy = Buffer.from(zip);
	// An entry of the directory is 46 bytes that end in the name; the unpacked size is 24 bytes in.
	const name = Buffer.from(entry, "utf8");
	let found = copy.indexOf(name);
	while (found >= 0 && (found < 46 || copy.readUInt32LE(found - 46) !== 0x02014b50)) found = copy.indexOf(name, found + 1);
	assert.ok(found >= 0, `${JSON.stringify(entry)} is in the zip's directory`);
	copy.writeUInt32LE(size, found - 46 + 24);
	return copy;
}

describe("a name out of the export never breaks a line the command prints", () => {
	it("a refusal whose name has a line feed, a carriage return, an escape sequence, U+0085 and U+009B in it is one line 'error: ...' without a control character, the name still readable; nothing is written", async () => {
		const t = archive();
		await t.synced();
		const before = t.contents();
		const metrics = `DI_CONNECT/DI-Connect-Metrics/${SOME("Hill", "Score")}_1.json`;
		const uploads = `DI_CONNECT/DI-Connect-Uploaded-Files/${SOME("Uploaded", "Files")}_Part1.zip`;
		const deep = `DI_CONNECT/DI-Connect-Fitness/${SOME("ge", "ar")}.json`;
		const watchFile = `${SOME("watch", "file")}.fit`;
		const innerZip = declaring(makeZip({ [watchFile]: RIDE }, { store: true }), watchFile, 300_000_000);
		const stravaFile = `activities/${SOME("ride", "")}.gpx`;
		const cases: [what: string, zip: Buffer, why: string][] = [
			["a Garmin record file that is not JSON", makeGarminExport({ uds: [{ calendarDate: "2026-11-20" }], extra: { [metrics]: "<html>maintenance</html>" } }), `${shown(metrics)} in the export is not readable JSON`],
			["a Garmin record nested deeper than the import stores", makeGarminExport({ extra: { [deep]: "[".repeat(1001) + "]".repeat(1001) } }), `${shown(deep)} in the export is nested deeper than this import can store`],
			["a zip of the watch's files that is no zip", makeGarminExport({ extra: { [uploads]: "PK not really" } }), `${shown(uploads)} in the export cannot be read as a zip file \\(not a zip file\\)`],
			[
				"a file of the watch whose zip declares more than one part may unpack to",
				makeGarminExport({ extra: { "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip": innerZip } }),
				`DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1\\.zip!/${shown(watchFile)} in the export unpacks to 300000000 bytes, more than the 268435456 this import takes from one part`,
			],
			["a file that Strava's list names and the archive does not hold", makeStravaExport([{ id: 9001, date: stravaDateRu("2026-11-20T10:00:00Z"), file: stravaFile }]), `activities\\.csv, row 2 names the file ${shown(stravaFile)}, which is not in the archive`],
			[
				"a Strava list whose header says something else in a column that is read",
				makeStravaExport(STRAVA_ROWS, stravaFiles(), { header: STRAVA_HEADER_RU.map((name, i) => (i === 12 ? SOME("Назв", "ание") : name)) }),
				`activities\\.csv is laid out differently from what this import knows: column 13 is "${shown(SOME("Назв", "ание"))}", not "Filename" \\(or its Russian name\\)`,
			],
		];
		for (const [what, zip, why] of cases) assertOneLineRefusal(t, before, what, t.cli(["import", t.download("export.zip", zip)]), why);

		// Names the command line was given, not the export: the download's own name, and a file that is not there.
		const named = SOME("Garmin Export", " (1).zip");
		assertOneLineRefusal(t, before, "a download with such a name that is no zip", t.cli(["import", t.download(named, "not a zip at all")]), `${shown(named)} cannot be read as a zip file \\(not a zip file\\)`);
		const missing = join(t.downloads, SOME("no-such", ".zip"));
		assertOneLineRefusal(t, before, "a file with such a name that is not there", t.cli(["import", missing]), `there is no file at ${shown(missing)}`);
	});

	it("the summary of an import whose record kinds, files and left-over entries have such names, as has the download, is one line per line without a control character, and the names stay readable", () => {
		const t = archive();
		// Garmin's export: four kinds of record named so, with 4, 3, 2 and 1 records, and four entries that stay in the zip.
		const garmin = makeGarminExport({
			extra: {
				[`DI_CONNECT/DI-Connect-Fitness/${SOME("Gear", "List")}.json`]: JSON.stringify([1, 2, 3, 4].map((gearPk) => ({ gearPk }))),
				[`DI_CONNECT/DI-Connect-Aggregator/${SOME("Steps", "Log")}_2026-01-01_2026-04-10.json`]: JSON.stringify(["2026-11-19", "2026-11-20", "2026-11-21"].map((calendarDate) => ({ calendarDate }))),
				[`DI_CONNECT/DI-Connect-Wellness/${SOME("Sleep", "Notes")}.json`]: JSON.stringify([{ calendarDate: "2026-11-20" }, { calendarDate: "2026-11-21" }]),
				[`DI_CONNECT/DI-Connect-Metrics/${SOME("Hill", "Score")}_20260101_20260410_1.json`]: JSON.stringify([{ calendarDate: "2026-11-20", overallScore: 51 }]),
				[SOME("notes", ".txt")]: "left",
				[`${SOME("IT", "BACKUP")}/old.json`]: "left",
				[`DI_CONNECT/${SOME("DI-Connect-", "Extra")}/one.json`]: "left",
				[`DI_CONNECT/${SOME("DI-Connect-", "Extra")}/two.json`]: "left",
			},
		});
		const download = SOME("Garmin", "Export (1).zip");
		const r = t.cli(["import", t.download(download, garmin)]);
		assert.equal(r.code, 0, r.all);
		assert.equal(r.err, "", r.all);
		const said = r.out.split("\n");
		assert.equal(said.pop(), "", "the summary ends with a line break");
		for (const line of said) assert.doesNotMatch(line, CONTROL, `no control character\n${JSON.stringify(line)}`);
		// What the import says while it reads, then the summary.
		assert.equal(said.shift(), "0 files from the watch indexed");
		assert.equal(said.length, 4, `four lines: the import, its records, its files, what was left\n${JSON.stringify(r.out)}`);
		assert.match(said[0]!, new RegExp(`^import 1: garmin export from ${shown(download)}, kept as export/garmin-export-\\d{4}-\\d\\d-\\d\\d-[0-9a-f]{8}\\.zip$`));
		assert.match(said[1]!, new RegExp(`^  records: 10 read, 10 new \\(${shown(SOME("Gear", "List"))} 4, ${shown(SOME("Steps", "Log"))} 3, ${shown(SOME("Sleep", "Notes"))} 2, ${shown(SOME("Hill", "Score"))} 1\\)$`));
		assert.equal(said[2], "  files indexed: 0, 0 new ()");
		const left = said[3]!.match(/^ {2}left in the zip, not imported: (.+)$/)?.[1] ?? assert.fail(said[3]);
		const leftOver = [SOME("notes", ".txt"), `${SOME("IT", "BACKUP")}/`, `DI_CONNECT/${SOME("DI-Connect-", "Extra")}/ (2)`];
		for (const name of leftOver) assert.match(left, new RegExp(`(?:^|, )${shown(name)}(?:, |$)`), `${JSON.stringify(name)} is named, readable\n${said[3]}`);
		assert.equal(left.split(", ").length, 4 + leftOver.length, `the four entries every export leaves and the three named so\n${said[3]}`);

		// Strava's archive: an activity file whose kind (its ending) is named so, and three entries that stay in the zip.
		const strava = makeStravaExport(
			[
				{ id: 9001, date: stravaDateRu("2026-11-20T10:00:00Z"), file: `activities/1.${SOME("g", "px")}` },
				{ id: 9002, date: stravaDateRu("2026-11-21T10:00:00Z"), file: "activities/2.gpx" },
			],
			{ [`activities/1.${SOME("g", "px")}`]: GPX("2026-11-20T10:00:00Z"), "activities/2.gpx": GPX("2026-11-21T10:00:00Z") },
			{ extra: { [SOME("kudos", ".csv")]: "left", [`${SOME("", "clubs")}/c.csv`]: "left", [SOME("", "")]: "left" } },
		);
		const s = t.cli(["import", t.download(SOME("export_", "1.zip"), strava)]);
		assert.equal(s.code, 0, s.all);
		assert.equal(s.err, "", s.all);
		const told = s.out.split("\n");
		assert.equal(told.pop(), "");
		for (const line of told) assert.doesNotMatch(line, CONTROL, `no control character\n${JSON.stringify(line)}`);
		assert.equal(told.length, 6, `six lines: the import, records, files, activities, how they relate to Garmin's, what was left\n${JSON.stringify(s.out)}`);
		assert.match(told[0]!, new RegExp(`^import 2: strava export from ${shown(SOME("export_", "1.zip"))}, kept as export/strava-export-`));
		assert.equal(told[1], "  records: 4 read, 4 new (activities 2, activities.csv header 1, bikes.csv 1)");
		assert.match(told[2]!, new RegExp(`^  files indexed: 2, 2 new \\(${shown(SOME("g", "px"))}: 1, gpx: 1\\)$`));
		assert.equal(told[3], "  activities: 2, 2 new, 0 changed");
		assert.equal(told[4], "  Strava lists 2 activities: 0 are in Garmin's list too (same start), 0 overlap a Garmin activity (recorded twice), 2 are only in Strava");
		const stravaLeft = told[5]!.match(/^ {2}left in the zip, not imported: (.+)$/)?.[1] ?? assert.fail(told[5]);
		const stravaLeftOver = [SOME("kudos", ".csv"), `${SOME("", "clubs")}/`, SOME("", "")];
		for (const name of stravaLeftOver) assert.match(stravaLeft, new RegExp(`(?:^|, )${shown(name)}(?:, |$)`), `${JSON.stringify(name)} is named, readable\n${told[5]}`);
		assert.equal(stravaLeft.split(", ").length, 3 + stravaLeftOver.length, `the three entries every archive leaves and the three named so\n${told[5]}`);
	});
});

// ---- the kept copy ------------------------------------------------------------------

const CHFLAGS = "/usr/bin/chflags";
/** Where a file cannot be marked unchangeable, the tests that need it say so and are skipped. */
const NO_CHFLAGS = existsSync(CHFLAGS) ? false : "chflags is not on this system: it marks a file unchangeable on macOS and the BSDs";
/** Marks a file or folder unchangeable, and makes sure the mark is gone again before the temp folder is removed. */
function markUnchangeable(path: string): void {
	execFileSync(CHFLAGS, ["uchg", path]);
	cleanups.push(() => execFileSync(CHFLAGS, ["nouchg", path]));
}
const unchangeable = (path: string) => execFileSync("/usr/bin/stat", ["-f", "%Sf", path], { encoding: "utf8" }).trim().split(",").includes("uchg");

describe("the copy of the export that an import keeps, through the command line", () => {
	it("a kept copy marked unchangeable and readable by others is still the copy: the same export imports again, exit code 0, kept under that name, and the copy is left as it is", { skip: NO_CHFLAGS }, () => {
		const t = archive();
		const zip = smallGarminExport();
		const first = t.cliAtNow(["import", t.download("export.zip", zip)]);
		assert.equal(first.code, 0, first.all);
		const kept = keptAs(first);
		const copy = join(t.dir, kept);
		chmodSync(copy, 0o644);
		markUnchangeable(copy);
		assert.ok(unchangeable(copy));

		const again = t.cliAtNow(["import", t.download("the same again.zip", zip)]);
		assert.equal(again.code, 0, again.all);
		assert.equal(again.err, "", again.all);
		assert.deepEqual((again.out.match(HEAD) ?? assert.fail(again.all)).slice(1), ["2", "garmin", "the same again.zip", kept]);
		assert.deepEqual(t.kept(), [kept.slice("export/".length)], "no second copy");
		assert.ok(readFileSync(copy).equals(zip), "the copy is the export");
		assert.ok(unchangeable(copy), "still marked so");
		assert.equal(mode(copy), 0o644, "its mode could not be made the owner's alone, and that is no reason to refuse");
		assert.equal(t.count(`SELECT count(*) AS n FROM import_run WHERE finished_at IS NOT NULL AND file_name = '${kept.slice("export/".length)}'`), 2, "both imports name the copy");
		assert.ok(!existsSync(t.lock));
	});

	it("a data/export marked unchangeable: the export whose copy lies there imports, exit code 0; a new export is refused in one line 'the export cannot be kept in ...' and nothing is written", { skip: NO_CHFLAGS }, () => {
		const t = archive();
		const garmin = smallGarminExport();
		const first = t.cliAtNow(["import", t.download("garmin.zip", garmin)]);
		assert.equal(first.code, 0, first.all);
		const kept = keptAs(first);
		// Readable by others as well, so that the import would want to change its mode.
		chmodSync(t.exportDir, 0o755);
		markUnchangeable(t.exportDir);

		const again = t.cliAtNow(["import", t.download("garmin again.zip", garmin)]);
		assert.equal(again.code, 0, again.all);
		assert.equal(keptAs(again), kept);
		assert.equal(mode(t.exportDir), 0o755, "the folder's mode could not be changed, and that is no reason to refuse");

		const before = t.contents();
		const strava = stravaExport();
		const r = t.cliAtNow(["import", t.download("strava.zip", strava)]);
		assert.equal(r.code, 1, r.all);
		assert.equal(r.out, "", r.all);
		assert.equal(r.err, `error: the export cannot be kept in ${t.exportDir} (EPERM: operation not permitted, open '${join(t.exportDir, namesOf("strava", strava).partial)}')\n`);
		assert.equal(t.contents(), before, "no row was written");
		assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 2);
		assert.deepEqual(t.kept(), [kept.slice("export/".length)], "and nothing was put into the folder");
		assert.ok(!existsSync(t.lock), "no lock is left");
	});

	it("half-written copies this program left, of another day and another export, whole or half, files and links, are removed by the next import that keeps a copy; files that only look like them are left as they are", () => {
		const t = archive();
		mkdirSync(t.exportDir, { recursive: true });
		const strava = stravaExport();
		const otherGarmin = smallGarminExport(1);
		const otherStrava = makeStravaExport(STRAVA_ROWS.slice(0, 1), { "activities/11.fit.gz": stravaFiles()["activities/11.fit.gz"]! });
		const precious = join(t.elsewhere, "precious.zip");
		writeFileSync(precious, "a file of the owner's that a link in data/export happens to lead to");
		const preciousBefore = readFileSync(precious);
		// Another Garmin export whole, half of another Strava archive, a link to a file elsewhere, a link that leads nowhere.
		writeFileSync(join(t.exportDir, "garmin-export-2020-02-29-0badc0de.zip.partial"), otherGarmin);
		writeFileSync(join(t.exportDir, "strava-export-2021-06-15-12345678.zip.partial"), otherStrava.subarray(0, otherStrava.length >> 1));
		symlinkSync(precious, join(t.exportDir, "garmin-export-2019-12-31-feedf00d.zip.partial"));
		symlinkSync(join(t.elsewhere, "gone.zip"), join(t.exportDir, "strava-export-2022-01-01-abcdef01.zip.partial"));
		const lookAlikes = [
			"notes.zip.partial",
			"garmin-export-2020-02-29-0badc0d.zip.partial",
			"garmin-export-2020-02-29-0badc0de9.zip.partial",
			"polar-export-2020-02-29-0badc0de.zip.partial",
			// Names that differ from another one here only in case would be that one on a file system that ignores case.
			"garmin-export-2020-02-29-0BADF00D.zip.partial",
			"Strava-export-2020-02-29-0badc0de.zip.partial",
			"my-garmin-export-2020-02-29-0badc0de.zip.partial",
			"garmin-export-20-02-29-0badc0de.zip.partial",
			"garmin-export-2020-02-29-0badc0de.zip.partial.old",
			// The name of a kept export, not of half of one.
			"garmin-export-2020-02-29-0badc0de.zip",
		];
		for (const [i, name] of lookAlikes.entries()) writeFileSync(join(t.exportDir, name), `not a copy of this program's, number ${i}`);
		const lookAlikesBefore = holds(t.exportDir).filter(([name]) => lookAlikes.includes(name!));
		assert.equal(lookAlikesBefore.length, lookAlikes.length);

		// A Strava archive: what is left of both kinds goes.
		const r = t.cliAtNow(["import", t.download("strava.zip", strava)]);
		assert.equal(r.code, 0, r.all);
		assert.equal(r.err, "", r.all);
		const stravaKept = keptAs(r).slice("export/".length);
		assert.equal(stravaKept, namesOf("strava", strava).final);
		assert.deepEqual(t.kept(), [...lookAlikes, stravaKept].sort(), "the four half-written copies are gone, the copy is there, and everything else is as it was");
		assert.deepEqual(holds(t.exportDir).filter(([name]) => lookAlikes.includes(name!)), lookAlikesBefore, "byte for byte");
		assert.ok(readFileSync(join(t.exportDir, stravaKept)).equals(strava));
		assert.ok(readFileSync(precious).equals(preciousBefore), "the link went, and not what it led to");
		assert.deepEqual(readdirSync(t.elsewhere), ["precious.zip"], "nothing was made where the other link led");

		// The other way round: a Garmin export takes away what is left of a Strava archive.
		writeFileSync(join(t.exportDir, "strava-export-2020-03-01-00000000.zip.partial"), strava.subarray(0, 100));
		const garmin = smallGarminExport();
		const g = t.cliAtNow(["import", t.download("garmin.zip", garmin)]);
		assert.equal(g.code, 0, g.all);
		assert.deepEqual(t.kept(), [...lookAlikes, stravaKept, namesOf("garmin", garmin).final].sort());
		assert.deepEqual(holds(t.exportDir).filter(([name]) => lookAlikes.includes(name!)), lookAlikesBefore);
	});

	it("a link at the very .partial name the import will use, to a file elsewhere or to a place where nothing is yet: nothing is written through it, and the kept copy is a file of its own with the export's bytes", () => {
		for (const leadsTo of ["a file", "nothing yet"] as const) {
			const t = archive();
			const zip = smallGarminExport();
			const { final, partial } = namesOf("garmin", zip);
			mkdirSync(t.exportDir, { recursive: true });
			const target = join(t.elsewhere, leadsTo === "a file" ? "precious.bin" : "not-yet.bin");
			if (leadsTo === "a file") {
				writeFileSync(target, "the owner's own file, not to be written over");
				chmodSync(target, 0o644);
			}
			const targetBefore = leadsTo === "a file" ? readFileSync(target) : undefined;
			symlinkSync(target, join(t.exportDir, partial));

			const r = t.cliAtNow(["import", t.download("export.zip", zip)]);
			assert.equal(r.code, 0, `${leadsTo}\n${r.all}`);
			assert.equal(keptAs(r), `export/${final}`, `${leadsTo}: the name it was given is the one the link was put at, without the ending`);
			const copy = join(t.exportDir, final);
			assert.ok(lstatSync(copy).isFile(), `${leadsTo}: the kept copy is a file of its own, not a link`);
			assert.ok(readFileSync(copy).equals(zip), `${leadsTo}: with the export's bytes`);
			assert.equal(mode(copy), 0o600, leadsTo);
			assert.deepEqual(t.kept(), [final], `${leadsTo}: nothing else is left in data/export`);
			if (targetBefore) {
				assert.ok(readFileSync(target).equals(targetBefore), "the file the link led to was not written to");
				assert.equal(mode(target), 0o644, "nor was its mode changed");
			} else {
				assert.ok(!existsSync(target), "nothing was made where the link led");
			}
			assert.deepEqual(readdirSync(t.elsewhere).sort(), targetBefore ? ["precious.bin"] : [], leadsTo);
		}
	});

	it("a link that turns up at the .partial name after the old ones were cleared, as another process could put it there, is not written through either: the import is refused in one line, the file it leads to keeps its bytes, and the next import goes through", () => {
		const t = archive();
		t.made();
		const zip = smallGarminExport();
		const { final, partial } = namesOf("garmin", zip);
		const target = join(t.elsewhere, "precious.bin");
		writeFileSync(target, "the owner's own file, not to be written over");
		const targetBefore = readFileSync(target);
		// Puts the link there right before the import writes its copy, once.
		const planting = join(t.base, "plant-link.mjs");
		writeFileSync(
			planting,
			`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
const { PLANT_IN, PLANT_TO } = process.env;
const real = fs.writeFileSync;
let planted = false;
fs.writeFileSync = (path, ...rest) => {
	if (!planted && typeof path === "string" && dirname(path) === PLANT_IN && path.endsWith(".partial")) {
		planted = true;
		fs.symlinkSync(PLANT_TO, path);
	}
	return real(path, ...rest);
};
syncBuiltinESMExports();
`,
		);
		const before = t.contents();
		const r = t.cliAtNow(["import", t.download("export.zip", zip)], { preload: [planting], env: { PLANT_IN: t.exportDir, PLANT_TO: target } });
		assert.equal(r.code, 1, r.all);
		assert.equal(r.err, `error: the export cannot be kept in ${t.exportDir} (EEXIST: file already exists, open '${join(t.exportDir, partial)}')\n`);
		assert.ok(readFileSync(target).equals(targetBefore), "the file the link leads to was not written to");
		assert.equal(t.contents(), before, "no row was written");
		assert.ok(!existsSync(join(t.exportDir, final)), "no copy carries the final name");
		assert.ok(!existsSync(t.lock), "no lock is left");

		// The link is a half-written copy by its name: the next import clears it and keeps a copy of its own.
		const next = t.cliAtNow(["import", join(t.downloads, "export.zip")]);
		assert.equal(next.code, 0, next.all);
		assert.equal(keptAs(next), `export/${final}`);
		assert.deepEqual(t.kept(), [final]);
		assert.ok(lstatSync(join(t.exportDir, final)).isFile() && readFileSync(join(t.exportDir, final)).equals(zip));
		assert.ok(readFileSync(target).equals(targetBefore), "and the file it led to is still as it was");
	});

	it("when the database writes fail, what lay under the final name before the import has been replaced by a whole copy, and that copy stays: a file of mode 000 with other bytes, a link to a copy of the export, a link that leads nowhere", () => {
		const zip = smallGarminExport();
		const { final } = namesOf("garmin", zip);
		const cases: Record<string, (t: Archive) => () => void> = {
			"a file of mode 000 with other bytes": (t) => {
				const path = join(t.exportDir, final);
				writeFileSync(path, Buffer.alloc(zip.length, 7));
				chmodSync(path, 0o000);
				return () => {};
			},
			"a link to a copy of the export": (t) => {
				const copy = join(t.elsewhere, "copy.zip");
				writeFileSync(copy, zip);
				symlinkSync(copy, join(t.exportDir, final));
				return () => assert.ok(readFileSync(copy).equals(zip), "the copy the link led to is as it was");
			},
			"a link that leads nowhere": (t) => {
				symlinkSync(join(t.elsewhere, "gone.zip"), join(t.exportDir, final));
				return () => assert.ok(!existsSync(join(t.elsewhere, "gone.zip")), "nothing was made where the link led");
			},
		};
		for (const [what, put] of Object.entries(cases)) {
			const t = archive();
			t.made();
			mkdirSync(t.exportDir, { recursive: true });
			const check = put(t);
			// The last write of the import fails, as on a full disk.
			const db = new DatabaseSync(t.file);
			db.exec("CREATE TRIGGER the_test_fails_the_import BEFORE UPDATE ON import_run BEGIN SELECT RAISE(ABORT, 'the disk is full, says the test'); END");
			db.close();
			const before = t.contents();

			const r = t.cliAtNow(["import", t.download("export.zip", zip)]);
			assert.equal(r.code, 1, `${what}\n${r.all}`);
			assert.equal(r.err, "error: the disk is full, says the test\n", what);
			assert.doesNotMatch(r.out, /^import \d+:/m, what);
			const copy = join(t.exportDir, final);
			assert.ok(lstatSync(copy).isFile(), `${what}: a file lies under the final name`);
			assert.ok(readFileSync(copy).equals(zip), `${what}: the whole copy, which was not taken away`);
			assert.deepEqual(t.kept(), [final], `${what}: no .partial is left`);
			check();
			assert.equal(t.contents(), before, `${what}: no row was written`);
			assert.ok(!existsSync(t.lock), `${what}: no lock is left`);

			// With the disk in order again, the copy that stayed is the one that is kept.
			const fixed = new DatabaseSync(t.file);
			fixed.exec("DROP TRIGGER the_test_fails_the_import");
			fixed.close();
			const again = t.cliAtNow(["import", t.download("export.zip", zip)]);
			assert.equal(again.code, 0, `${what}\n${again.all}`);
			assert.equal(keptAs(again), `export/${final}`, what);
			assert.deepEqual(t.kept(), [final], what);
		}
	});

	it("a folder under the final name or under the .partial name ends the import with one line 'error: the export cannot be kept in ...', exit code 1: nothing written, no lock left, the folder as it was", () => {
		const zip = smallGarminExport();
		const names = namesOf("garmin", zip);
		for (const at of ["final", "partial"] as const) {
			for (const holding of [["inside.txt"], []]) {
				const what = `a folder under the ${at} name${holding.length ? " with a file in it" : ", empty"}`;
				const t = archive();
				t.made();
				const folder = join(t.exportDir, names[at]);
				mkdirSync(folder, { recursive: true });
				for (const name of holding) writeFileSync(join(folder, name), "the owner's");
				const folderBefore = holds(t.exportDir);
				const before = t.contents();

				const r = t.cliAtNow(["import", t.download("export.zip", zip)]);
				assert.equal(r.code, 1, `${what}\n${r.all}`);
				assert.doesNotMatch(r.out, /^import \d+:/m, what);
				assert.ok(r.err.indexOf("\n") === r.err.length - 1, `${what}: one line\n${r.err}`);
				assert.match(r.err, new RegExp(`^error: the export cannot be kept in ${literal(t.exportDir)} \\(.+\\)\\n$`), what);
				assert.equal(t.contents(), before, `${what}: no row was written`);
				assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 0, what);
				assert.ok(!existsSync(t.lock), `${what}: no lock is left`);
				assert.deepEqual(holds(t.exportDir), folderBefore, `${what}: the folder is as it was, and nothing lies beside it`);
				assert.ok(lstatSync(folder).isDirectory(), what);
			}
		}
	});

	it("a file where the folder data/export should be: the folder cannot be made, the import ends with that one line and exit code 1, and the file is left as it is", () => {
		const t = archive();
		t.made();
		writeFileSync(t.exportDir, "a note of the owner's, not a folder");
		const before = t.contents();
		const r = t.cliAtNow(["import", t.download("export.zip", smallGarminExport())]);
		assert.equal(r.code, 1, r.all);
		assert.doesNotMatch(r.out, /^import \d+:/m);
		assert.equal(r.err, `error: the export cannot be kept in ${t.exportDir} (EEXIST: file already exists, mkdir '${t.exportDir}')\n`);
		assert.equal(t.contents(), before, "no row was written");
		assert.ok(!existsSync(t.lock), "no lock is left");
		assert.equal(readFileSync(t.exportDir, "utf8"), "a note of the owner's, not a folder");
		assert.deepEqual(readdirSync(t.dir).filter((name) => !/^garmin\.sqlite-(?:wal|shm)$/.test(name)).sort(), ["export", "garmin.sqlite"], "nothing was made beside it");
	});
});

// ---- the fence --------------------------------------------------------------------

describe("the fence and a link that leads where nothing is yet, through the command line", () => {
	it("import and sync on a data folder whose garmin.sqlite or export is a link out of the fence to a place where nothing is yet are refused in one line, and nothing is made there or beside the link", () => {
		const base = tempDir();
		const fence = join(base, "fence");
		const outside = join(base, "outside");
		mkdirSync(fence);
		mkdirSync(outside);
		const zip = join(base, "strava.zip");
		writeFileSync(zip, stravaExport());
		// With a key and a Garmin that answers, only the fence keeps the sync from making its archive where the link leads.
		const commands: Record<string, { args: string[]; o: Omit<StartOptions, "fence"> }> = {
			import: { args: ["import", zip], o: {} },
			sync: { args: ["sync", "--interval-ms", "1"], o: { preload: [FAKE_NETWORK], env: { GARMIN_API_KEY: KEY, FAKE_GARMIN: "healthy" } } },
		};
		let n = 0;
		for (const name of [DB_FILE, "export"]) {
			const forms: Record<string, (dataDir: string, target: string) => void> = {
				"written out in full": (dataDir, target) => symlinkSync(join(outside, target), join(dataDir, name)),
				"written relative to the folder": (dataDir, target) => symlinkSync(join("..", "..", "outside", target), join(dataDir, name)),
				"through a second link inside the fence that leads nowhere yet itself": (dataDir, target) => {
					const hop = join(fence, `hop-${n}`);
					symlinkSync(join(outside, target), hop);
					symlinkSync(hop, join(dataDir, name));
				},
			};
			for (const [form, link] of Object.entries(forms)) {
				for (const [command, { args, o }] of Object.entries(commands)) {
					const what = `${command}, ${name} a link ${form}`;
					const dataDir = join(fence, `below-${n++}`);
					mkdirSync(dataDir);
					const target = `not-yet-${n}${name === DB_FILE ? ".sqlite" : ""}`;
					link(dataDir, target);
					const linkBefore = readlinkSync(join(dataDir, name));
					const r = cli([...args, "--data", dataDir], { fence, ...o });
					assert.deepEqual(
						[r.code, r.out, r.err],
						[1, "", `error: refusing to work on an archive outside ${fence}: ${join(dataDir, name)} (a link to ${join(realpathSync(outside), target)})\n`],
						`${what}\n${r.all}`,
					);
					assert.deepEqual(readdirSync(dataDir), [name], `${what}: no archive, no lock, nothing beside the link`);
					assert.equal(readlinkSync(join(dataDir, name)), linkBefore, `${what}: the link is as it was`);
					assert.deepEqual(holds(outside), [], `${what}: nothing was made outside the fence`);
				}
			}
		}
	});
});

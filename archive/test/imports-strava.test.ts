// Strava's archive from end to end: the list as Strava writes it and what its header has to say,
// the files it names, the same workout in Garmin's list (the rule by itself, through an import and
// through a sync), and the views over both. Archives are built in memory with test/export-kit.ts,
// rows cell by cell where the place of a cell is what is tested; the API side is the fake Garmin.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openArchive, setMeta } from "../src/db.ts";
import { ImportRefused, rematchStrava, runImport, stravaSport, twinOf } from "../src/imports.ts";
import { runSync } from "../src/sync.ts";
import { GPX, gz, makeFit, makeGarminExport, makeStravaExport, makeZip, STRAVA_HEADER_RU, stravaDateRu } from "./export-kit.ts";
import { apiError, FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NO_NETWORK = fileURLToPath(new URL("./no-network.mjs", import.meta.url));

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const NOW = "2026-11-26T08:00:00Z";

/** An archive in a temp folder, with a fake Garmin account behind it and a way to import a zip. */
function setup(o: { timeZone?: string } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-strava-"));
	const db = openArchive(dir);
	const clock = { t: Date.parse(NOW) };
	const fake = new FakeGarmin();
	if (o.timeZone) fake.timeZone = o.timeZone;
	cleanups.push(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	/** What the syncs of this test wrote to their log. */
	const said: string[] = [];
	/** Of that, the lines about Strava's list. */
	const saidOfStrava = () => said.filter((line) => line.startsWith("Strava's list"));
	/**
	 * A sync on the test's clock, as it ends. Without `everything` only the two steps an import
	 * builds on: the profile (its time zone, Garmin's list of types) and the list of activities.
	 */
	const run = (o: { everything?: boolean } = {}) =>
		runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000, log: (line) => said.push(line), ...(o.everything ? {} : { only: ["snapshots", "activity_list"] }) });
	/** The same, and it has to go well. */
	const sync = async (o: { everything?: boolean } = {}) => {
		const s = await run(o);
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason], [0, [], undefined], "the sync behind the test went well");
	};
	let n = 0;
	const importZip = (zip: Buffer, name = `strava-${++n}.zip`) => {
		const file = join(dir, name);
		writeFileSync(file, zip);
		return runImport({ db, dataDir: dir, file, now: () => new Date(clock.t) });
	};
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	/** Every Strava activity with its twin at Garmin: [strava id, Garmin id, how it was found]. */
	const twins = () => rows("SELECT strava_id, garmin_activity_id, garmin_match FROM strava_activity ORDER BY strava_id").map((r) => [r.strava_id, r.garmin_activity_id, r.garmin_match]);
	/** Every row of every table, and the exports kept: what "nothing was written" is judged by. */
	const everything = () => {
		const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name as string);
		const table = (name: string) => rows(`SELECT * FROM ${name}`).map((r) => JSON.stringify(r)).sort();
		return JSON.stringify([tables.map((name) => [name, table(name)]), existsSync(join(dir, "export")) ? readdirSync(join(dir, "export")).sort() : []]);
	};
	return { dir, db, clock, fake, said, saidOfStrava, run, sync, importZip, rows, one, twins, everything };
}

/**
 * What `status` says about Strava's list, asked the way a person asks: the program in a process of
 * its own, fenced into the temp folder, with no key and no network.
 */
function statusOfStrava(dir: string): string {
	const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK, CLI, "status", "--data", dir], {
		encoding: "utf8",
		env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: tmpdir() },
	});
	assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
	const lines = r.stdout.split("\n").filter((line) => line.startsWith("imported strava export:"));
	assert.equal(lines.length, 1, r.stdout);
	return lines[0]!;
}

// ---- Strava's list, cell by cell ------------------------------------------------

/** Where Strava's list keeps what the archive reads. The same places in every language. */
const AT = { id: 0, date: 1, name: 2, type: 3, shortElapsed: 5, shortDistance: 6, shortMaxHr: 7, note: 10, gear: 11, file: 12, elapsed: 15, moving: 16, distance: 17, avgSpeed: 19, gain: 20, maxHr: 30, avgHr: 31, avgPower: 33, calories: 34 } as const;

/** The 16 places the import and the views read, and so the ones whose name in the header counts. */
const READ: number[] = [AT.id, AT.date, AT.name, AT.type, AT.shortMaxHr, AT.gear, AT.file, AT.elapsed, AT.moving, AT.distance, AT.avgSpeed, AT.gain, AT.maxHr, AT.avgHr, AT.avgPower, AT.calories];

/**
 * The header an English account gets: the same 104 places under other names. At the 16 places that
 * are read the names are the ones the import knows; the others could say anything.
 */
const STRAVA_HEADER_EN =
	"Activity ID,Activity Date,Activity Name,Activity Type,Activity Description,Elapsed Time,Distance,Max Heart Rate,Relative Effort,Commute,Activity Private Note,Activity Gear,Filename,Athlete Weight,Bike Weight,Elapsed Time,Moving Time,Distance,Max Speed,Average Speed,Elevation Gain,Elevation Loss,Elevation Low,Elevation High,Max Grade,Average Grade,Average Positive Grade,Average Negative Grade,Max Cadence,Average Cadence,Max Heart Rate,Average Heart Rate,Max Watts,Average Watts,Calories"
		.split(",")
		.concat(Array.from({ length: 69 }, (_, i) => `Column ${36 + i}`));

/** The same places as a German account might name them: a language the import does not read. */
const STRAVA_HEADER_DE =
	"Aktivitäts-ID,Aktivitätsdatum,Name der Aktivität,Aktivitätsart,Aktivitätsbeschreibung,Verstrichene Zeit,Distanz,Max. Herzfrequenz,Relative Anstrengung,Pendeln,Private Notiz,Ausrüstung,Dateiname,Gewicht des Sportlers,Gewicht des Fahrrads,Verstrichene Zeit,Bewegungszeit,Distanz,Max. Geschwindigkeit,Durchschnittsgeschwindigkeit,Höhenunterschied,Höhenverlust,Niedrigste Höhe,Höchste Höhe,Max. Steigung,Durchschnittliche Steigung,Durchschnittliche positive Steigung,Durchschnittliche negative Steigung,Max. Trittfrequenz,Durchschnittliche Trittfrequenz,Max. Herzfrequenz,Durchschnittliche Herzfrequenz,Max. Watt,Durchschnittliche Wattzahl,Kalorien"
		.split(",")
		.concat(Array.from({ length: 69 }, (_, i) => `Spalte ${36 + i}`));

type Cells = Record<number, string | number>;

/** One row of the list: `width` cells, empty but for those given by their place. */
function cells(given: Cells, width = 104): string[] {
	const row = Array.from({ length: width }, () => "");
	for (const [i, v] of Object.entries(given)) row[Number(i)] = String(v);
	return row;
}

/** `seconds` after a moment written "YYYY-MM-DD HH:MM:SS" (UTC), written the same way. */
const plus = (gmt: string, seconds: number) => new Date(Date.parse(`${gmt.replace(" ", "T")}Z`) + seconds * 1000).toISOString().slice(0, 19).replace("T", " ");

/** Strava's Russian wording of a moment written "YYYY-MM-DD HH:MM:SS" (UTC). */
const ru = (gmt: string) => stravaDateRu(`${gmt.replace(" ", "T")}Z`);

/** The same in the wording of an English account: "Apr 24, 2021, 8:25:00 PM". */
function en(gmt: string): string {
	const d = new Date(`${gmt.replace(" ", "T")}Z`);
	const two = (n: number) => String(n).padStart(2, "0");
	const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
	return `${month} ${d.getUTCDate()}, ${d.getUTCFullYear()}, ${d.getUTCHours() % 12 || 12}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} ${d.getUTCHours() < 12 ? "AM" : "PM"}`;
}

/**
 * An activity as Strava lists it, starting at `gmt` ("YYYY-MM-DD HH:MM:SS", UTC): a ride of an hour
 * and 25 km unless said otherwise. `elapsed` is the time from start to end; `elapsed: null` and
 * `meters: null` leave those cells empty, the short ones too. The moving time is left empty
 * unless `more` gives it.
 */
function listed(id: number, gmt: string, o: { elapsed?: number | null; meters?: number | null; file?: string; name?: string; type?: string; more?: Cells; width?: number } = {}): string[] {
	const given: Cells = { [AT.id]: id, [AT.date]: ru(gmt), [AT.name]: o.name ?? `Тренировка ${id}`, [AT.type]: o.type ?? "Велосипед" };
	if (o.elapsed !== null) {
		given[AT.shortElapsed] = Math.round(o.elapsed ?? 3600);
		given[AT.elapsed] = (o.elapsed ?? 3600).toFixed(1);
	}
	if (o.meters !== null) {
		// The short distance column is in kilometres with a decimal comma; the long one in metres.
		given[AT.shortDistance] = ((o.meters ?? 25_000) / 1000).toFixed(2).replace(".", ",");
		given[AT.distance] = (o.meters ?? 25_000).toFixed(1);
	}
	if (o.file) given[AT.file] = o.file;
	return cells({ ...given, ...o.more }, o.width);
}

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const csv = (header: string[], rows: string[][]) => `${[header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n")}\n`;

/** Strava's archive with this list: the kit's archive (gear, followers, media, the profile) around rows written cell by cell. */
function archive(rows: string[][], files: Record<string, string | Uint8Array> = {}, o: { header?: string[]; extra?: Record<string, string | Uint8Array> } = {}): Buffer {
	return makeStravaExport([], files, { extra: { "activities.csv": csv(o.header ?? STRAVA_HEADER_RU, rows), ...o.extra } });
}

/**
 * An activity in Garmin's list, starting at `gmt` (UTC) on a watch that shows Tashkent's time: a run
 * of an hour and 10 km unless said otherwise. `seconds` is Garmin's duration (the timer, pauses
 * left out), `clock` its elapsedDuration (start to end; the list has it only when given here),
 * `moving` its movingDuration. null leaves a field out of the list.
 */
function atGarmin(fake: FakeGarmin, id: number, gmt: string, o: { seconds?: number | null; clock?: number; moving?: number | null; meters?: number | null; type?: string; isParent?: boolean; parentId?: number } = {}) {
	fake.addActivity(id, plus(gmt, 5 * 3600), { type: o.type });
	const a = fake.activities.at(-1)!;
	a.startTimeGMT = gmt;
	if (o.seconds === null) delete a.duration;
	else a.duration = o.seconds ?? 3600;
	if (o.clock !== undefined) a.elapsedDuration = o.clock;
	if (o.moving === null) delete a.movingDuration;
	else if (o.moving !== undefined) a.movingDuration = o.moving;
	if (o.meters === null) delete a.distance;
	else a.distance = o.meters ?? 10_000;
	if (o.isParent) a.isParent = true;
	if (o.parentId !== undefined) a.parentId = o.parentId;
	return a;
}

const TCX = (firstTime: string) =>
	`<?xml version="1.0" encoding="UTF-8"?>\n<TrainingCenterDatabase><Activities><Activity Sport="Biking"><Id>${firstTime}</Id><Lap StartTime="${firstTime}"><Track><Trackpoint><Time>${firstTime}</Time></Trackpoint></Track></Lap></Activity></Activities></TrainingCenterDatabase>\n`;

const hashOf = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");

/** Runs an import that must be refused, and gives the refusal's message. */
function refusal(run: () => unknown): string {
	try {
		run();
	} catch (err) {
		assert.ok(err instanceof ImportRefused, `refused as an export that cannot be imported, not with ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
		return err.message;
	}
	assert.fail("the import went through");
}

/**
 * A copy of a zip the kit wrote, with the packed bytes of one entry changed by `how`. The zip's
 * directory still says what was there before. (The kit writes no extra fields and no comments.)
 */
function spoiled(zip: Buffer, name: string, how: (packed: Buffer) => void): Buffer {
	const out = Buffer.from(zip);
	const end = out.length - 22;
	let o = out.readUInt32LE(end + 16);
	for (let i = out.readUInt16LE(end + 10); i > 0; i--) {
		const nameLength = out.readUInt16LE(o + 28);
		if (out.toString("utf8", o + 46, o + 46 + nameLength) === name) {
			const local = out.readUInt32LE(o + 42);
			const start = local + 30 + out.readUInt16LE(local + 26);
			how(out.subarray(start, start + out.readUInt32LE(o + 20)));
			return out;
		}
		o += 46 + nameLength;
	}
	throw new Error(`the zip has no entry ${name}`);
}

describe("Strava's list", () => {
	it("is read by the place of a cell: the same rows under a Russian and an English header give the same activities", async () => {
		const list = () => [
			listed(8101, "2026-11-20 13:07:09", { file: "activities/8101.gpx", elapsed: 3000, meters: 21_500, more: { [AT.moving]: "2790.0", [AT.avgHr]: "131.0", [AT.maxHr]: "160.0", [AT.gain]: "250.5", [AT.avgSpeed]: "7.5", [AT.avgPower]: "187.4", [AT.calories]: "610.0", [AT.gear]: "Gravel" } }),
			listed(8102, "2021-04-24 20:25:00", { type: "Бег", elapsed: 1800, meters: 5000, more: { [AT.shortMaxHr]: "171.0" } }),
		];
		const files = { "activities/8101.gpx": GPX("2026-11-20T13:07:09Z") };
		const stored: Record<string, unknown>[] = [];
		for (const header of [STRAVA_HEADER_RU, STRAVA_HEADER_EN]) {
			const t = setup();
			atGarmin(t.fake, 101, "2026-11-20 13:07:09");
			await t.sync();
			t.importZip(archive(list(), files, { header }));
			assert.deepEqual(t.rows("SELECT row_json FROM strava_activity ORDER BY strava_id").map((r) => JSON.parse(r.row_json)), list(), "each row is kept as its cells, in their order");
			assert.deepEqual(JSON.parse(t.one("SELECT payload FROM export_record WHERE kind = 'activities.csv header'").payload), header);
			stored.push({ table: t.rows("SELECT * FROM strava_activity ORDER BY strava_id"), view: t.rows("SELECT * FROM v_strava_activities ORDER BY strava_id"), all: t.rows("SELECT * FROM v_all_activities ORDER BY start_gmt") });
		}
		assert.deepEqual(stored[1], stored[0]);
		// And what both give is the activities, not two empty lists.
		assert.deepEqual((stored[0]!.view as Record<string, unknown>[]).map((r) => [r.strava_id, r.file_path, r.distance_km, r.max_hr, r.garmin_activity_id]), [[8101, "activities/8101.gpx", 21.5, 160, 101], [8102, null, 5, 171, null]]);
	});

	it("of an English account, with its wording of dates and types, gives the activities a Russian account's list gives", async () => {
		const workouts: [id: number, gmt: string, ru: string, en: string][] = [
			[8111, "2026-11-20 13:07:09", "Велосипед", "Ride"],
			[8112, "2026-11-21 00:30:00", "Бег", "Run"],
			[8113, "2021-04-24 12:00:05", "Хайкинг", "Hike"],
		];
		const stored: Record<string, unknown>[][] = [];
		for (const english of [false, true]) {
			const t = setup();
			atGarmin(t.fake, 101, "2026-11-20 13:07:09");
			atGarmin(t.fake, 102, "2026-11-21 00:30:00", { type: "running" });
			await t.sync();
			const list = workouts.map(([id, gmt, typeRu, typeEn]) => listed(id, gmt, { name: `N ${id}`, type: english ? typeEn : typeRu, more: english ? { [AT.date]: en(gmt) } : {} }));
			t.importZip(archive(list, {}, { header: english ? STRAVA_HEADER_EN : STRAVA_HEADER_RU }));
			stored.push(t.rows("SELECT strava_id, start_gmt, start_local, sport, garmin_activity_id, garmin_match, distance_km, duration_min FROM v_strava_activities ORDER BY strava_id"));
		}
		assert.deepEqual(stored[0], [
			{ strava_id: 8111, start_gmt: "2026-11-20 13:07:09", start_local: "2026-11-20 18:07:09", sport: "cycling", garmin_activity_id: 101, garmin_match: "same_start", distance_km: 25, duration_min: 60 },
			{ strava_id: 8112, start_gmt: "2026-11-21 00:30:00", start_local: "2026-11-21 05:30:00", sport: "running", garmin_activity_id: 102, garmin_match: "same_start", distance_km: 25, duration_min: 60 },
			{ strava_id: 8113, start_gmt: "2021-04-24 12:00:05", start_local: "2021-04-24 17:00:05", sport: "walking_hiking", garmin_activity_id: null, garmin_match: null, distance_km: 25, duration_min: 60 },
		]);
		assert.deepEqual(stored[1], stored[0]);
	});

	it("may have more columns than today; one with fewer than the import knows the places of is refused", () => {
		// Strava adds columns at the end from time to time.
		const wide = setup();
		const header110 = [...STRAVA_HEADER_RU, ...Array.from({ length: 6 }, (_, i) => `Новая колонка ${i + 1}`)];
		const row110 = listed(8121, "2022-05-01 06:00:00", { width: 110, meters: 12_300, more: { [AT.calories]: "410.0", 109: "в последней ячейке" } });
		const s = wide.importZip(archive([row110], {}, { header: header110 }));
		assert.deepEqual([s.strava!.activities, s.strava!.added], [1, 1]);
		assert.deepEqual(wide.rows("SELECT strava_id, distance_km, calories FROM v_strava_activities"), [{ strava_id: 8121, distance_km: 12.3, calories: 410 }]);
		assert.deepEqual(JSON.parse(wide.one("SELECT row_json FROM strava_activity").row_json), row110, "the cells of the new columns are kept too");

		// 80 is the number the import states; a list cut off one column before it is not Strava's list.
		const exact = setup();
		exact.importZip(archive([listed(8122, "2022-05-01 06:00:00", { width: 80 })], {}, { header: STRAVA_HEADER_RU.slice(0, 80) }));
		assert.deepEqual(exact.rows("SELECT strava_id FROM strava_activity"), [{ strava_id: 8122 }]);
		for (const width of [79, 35, 34]) {
			const narrow = setup();
			const before = narrow.everything();
			const message = refusal(() => narrow.importZip(archive([listed(8123, "2022-05-01 06:00:00", { width })], {}, { header: STRAVA_HEADER_RU.slice(0, width) })));
			assert.equal(message, `activities.csv has ${width} columns, fewer than the 80 this import knows the places of`);
			assert.equal(narrow.everything(), before, `${width} columns: nothing was written`);
		}
		const blank = setup();
		assert.equal(refusal(() => blank.importZip(makeStravaExport([], {}, { extra: { "activities.csv": "" } }))), "activities.csv has 0 columns, fewer than the 80 this import knows the places of", "an empty list");
	});

	it("written with a byte order mark and Windows line ends is the same list", () => {
		const list = [listed(8131, "2022-05-02 06:00:00", { file: "activities/8131.gpx" }), listed(8132, "2022-05-03 06:00:00", { name: 'С "кавычками", и запятой' })];
		const files = { "activities/8131.gpx": GPX("2022-05-02T06:00:00Z") };
		const text = csv(STRAVA_HEADER_RU, list);
		const stored = [text, `﻿${text.replace(/\n/g, "\r\n")}`].map((activities) => {
			const t = setup();
			t.importZip(makeStravaExport([], files, { extra: { "activities.csv": activities } }));
			return { activities: t.rows("SELECT * FROM strava_activity ORDER BY strava_id"), beside: t.rows("SELECT kind, payload FROM export_record ORDER BY kind") };
		});
		assert.deepEqual(stored[1], stored[0]);
		assert.deepEqual(stored[0]!.activities.map((r) => [r.strava_id, r.name, JSON.parse(r.row_json).length]), [[8131, "Тренировка 8131", 104], [8132, 'С "кавычками", и запятой', 104]]);
	});

	it("is refused as a whole for one bad row, which the refusal names by its number, and nothing is written", async () => {
		const files = { "activities/7001.gpx": GPX("2022-03-01T06:00:00Z") };
		/** Six good rows: rows 2 to 7 of the list. The note of the second one runs over two lines of the file. */
		const good = () => [
			listed(7001, "2022-03-01 06:00:00", { file: "activities/7001.gpx" }),
			listed(7002, "2022-03-02 06:00:00", { more: { [AT.note]: "первая строка\nвторая строка" } }),
			listed(7003, "2022-03-03 06:00:00"),
			listed(7004, "2022-03-04 06:00:00"),
			listed(7005, "2022-03-05 06:00:00"),
			listed(7006, "2022-03-06 06:00:00"),
		];
		const withRow = (row: number, change: (cells: string[]) => string[]) => {
			const list = good();
			list[row - 2] = change(list[row - 2]!);
			return archive(list, files);
		};
		const set = (place: number, value: string) => (row: string[]) => row.map((cell, i) => (i === place ? value : cell));
		const unknownDate = (row: number) => `activities.csv, row ${row}: the date is written in a way this import does not know (it reads Strava's English and Russian)`;
		const cases: [what: string, zip: Buffer, message: string][] = [
			["a row one cell short", withRow(5, (row) => row.slice(0, 103)), "activities.csv, row 5 has 103 cells, the header has 104"],
			["a row one cell long", withRow(7, (row) => [...row, "лишняя"]), "activities.csv, row 7 has 105 cells, the header has 104"],
			["an id with a letter in it", withRow(4, set(AT.id, "12a")), "activities.csv, row 4: the first cell is not an activity id"],
			["no id", withRow(3, set(AT.id, "")), "activities.csv, row 3: the first cell is not an activity id"],
			["a negative id", withRow(4, set(AT.id, "-7")), "activities.csv, row 4: the first cell is not an activity id"],
			["an id with a fraction", withRow(4, set(AT.id, "7004.5")), "activities.csv, row 4: the first cell is not an activity id"],
			["an id in powers of ten", withRow(4, set(AT.id, "7e3")), "activities.csv, row 4: the first cell is not an activity id"],
			["an id too large to be kept exactly", withRow(4, set(AT.id, "9007199254740993")), "activities.csv, row 4: the first cell is not an activity id"],
			["an id listed twice", withRow(6, set(AT.id, "7001")), "activities.csv, row 6: activity 7001 is listed twice"],
			["a date in an unknown wording", withRow(7, set(AT.date, "2022-03-06 06:00:00")), unknownDate(7)],
			// A day or a time that does not exist is not moved on to the next one that does.
			["the 30th of February", withRow(5, set(AT.date, "30 февр. 2022 г., 06:00:00")), unknownDate(5)],
			["a time of day past midnight", withRow(6, set(AT.date, "5 мар. 2022 г., 24:00:00")), unknownDate(6)],
			["an elapsed time written as a clock", withRow(3, set(AT.elapsed, "1:00:00")), "activities.csv, row 3: the elapsed time is not a number"],
			["an elapsed time with a decimal comma", withRow(6, set(AT.elapsed, "3600,5")), "activities.csv, row 6: the elapsed time is not a number"],
			["a file that is not in the archive", withRow(2, set(AT.file, "activities/none.gpx")), "activities.csv, row 2 names the file activities/none.gpx, which is not in the archive"],
		];

		// Into an empty archive: it stays empty, and no copy of the export is kept.
		const t = setup();
		const empty = t.everything();
		for (const [what, zip, message] of cases) {
			assert.equal(refusal(() => t.importZip(zip)), message, what);
			assert.equal(t.everything(), empty, `${what}: nothing was written`);
		}
		assert.deepEqual([t.one("SELECT count(*) AS n FROM import_run").n, t.one("SELECT count(*) AS n FROM strava_activity").n, existsSync(join(t.dir, "export"))], [0, 0, false]);

		// Into an archive that holds an earlier, good import: every row of it stays as it was.
		atGarmin(t.fake, 101, "2022-03-01 06:00:00");
		await t.sync();
		t.importZip(archive(good(), files));
		const held = t.everything();
		assert.equal(t.one("SELECT count(*) AS n FROM strava_activity").n, 6);
		for (const [what, zip, message] of cases) {
			assert.equal(refusal(() => t.importZip(zip)), message, what);
			assert.equal(t.everything(), held, `${what}: nothing was written over the earlier import`);
		}
	});
});

describe("the header of Strava's list", () => {
	/** The refusal for a header that says `says` at a place where something else is read (places counted from 0, columns from 1). */
	const laidOutDifferently = (place: number, says: string) => `activities.csv is laid out differently from what this import knows: column ${place + 1} is "${says}", not "${STRAVA_HEADER_EN[place]}" (or its Russian name)`;
	/** A list in which the header and every row went through the same change of columns. */
	const changed = (header: string[], change: (cells: string[], isHeader: boolean) => string[]) =>
		archive([listed(8141, "2022-06-01 06:00:00", { more: { [AT.moving]: "2790.0", [AT.maxHr]: "160.0" } }), listed(8142, "2022-06-02 06:00:00")].map((row) => change(row, false)), {}, { header: change(header, true) });
	const inserted = (place: number, name: string) => (cells: string[], isHeader: boolean) => cells.toSpliced(place, 0, isHeader ? name : "");
	const removed = (place: number) => (cells: string[]) => cells.toSpliced(place, 1);
	const swapped = (place: number) => (cells: string[]) => cells.toSpliced(place, 2, cells[place + 1]!, cells[place]!);

	it("that has a column put in, taken out or swapped where cells are read is refused, and the refusal names the first column that says something else", () => {
		const t = setup();
		const before = t.everything();
		const cases: [what: string, zip: Buffer, message: string][] = [
			// Columns are counted from 1 in a refusal: the 17th is the moving time, the 19th the highest speed, which nothing reads.
			["a new column in front of the 17th, Russian", changed(STRAVA_HEADER_RU, inserted(16, "Новая колонка")), laidOutDifferently(16, "Новая колонка")],
			["a new column in front of the 17th, English", changed(STRAVA_HEADER_EN, inserted(16, "New Column")), laidOutDifferently(16, "New Column")],
			["the 19th column gone, Russian", changed(STRAVA_HEADER_RU, removed(18)), laidOutDifferently(19, "Набор высоты")],
			["the 19th column gone, English", changed(STRAVA_HEADER_EN, removed(18)), laidOutDifferently(19, "Elevation Gain")],
			// The elapsed and the moving time (cells 15 and 16) the other way round: every row would still look right.
			["elapsed and moving time swapped, Russian", changed(STRAVA_HEADER_RU, swapped(15)), laidOutDifferently(15, "Время в движении")],
			["elapsed and moving time swapped, English", changed(STRAVA_HEADER_EN, swapped(15)), laidOutDifferently(15, "Moving Time")],
		];
		for (const [what, zip, message] of cases) {
			assert.equal(refusal(() => t.importZip(zip)), message, what);
			assert.equal(t.everything(), before, `${what}: nothing was written, no copy kept`);
		}
	});

	it("is checked at each of the 16 places that are read: a column more or one fewer anywhere up to the last of them is refused at the first place it moves", () => {
		const t = setup();
		const before = t.everything();
		for (const header of [STRAVA_HEADER_RU, STRAVA_HEADER_EN]) {
			for (let place = 0; place <= AT.calories; place++) {
				/** The first place at or after the change where a cell is read: there the header says something else now. */
				const first = READ.find((read) => read >= place)!;
				assert.equal(refusal(() => t.importZip(changed(header, inserted(place, "Something new")))), laidOutDifferently(first, first === place ? "Something new" : header[first - 1]!), `a column put in at place ${place}`);
				assert.equal(refusal(() => t.importZip(changed(header, removed(place)))), laidOutDifferently(first, header[first + 1]!), `the column at place ${place} taken out`);
			}
			// Two neighbours the other way round, wherever one of the two is read.
			for (let place = 0; place < AT.calories; place++) {
				if (!READ.includes(place) && !READ.includes(place + 1)) continue;
				const message = READ.includes(place) ? laidOutDifferently(place, header[place + 1]!) : laidOutDifferently(place + 1, header[place]!);
				assert.equal(refusal(() => t.importZip(changed(header, swapped(place)))), message, `places ${place} and ${place + 1} swapped`);
			}
		}
		assert.equal(t.everything(), before, "nothing was written, no copy kept");
	});

	it("may have a column more at its end and spaces around its names; the list is read as before and the header kept as it was written", () => {
		const expected = [
			{ strava_id: 8141, distance_km: 25, duration_min: 46.5, elapsed_min: 60, moving_min: 46.5, max_hr: 160 },
			{ strava_id: 8142, distance_km: 25, duration_min: 60, elapsed_min: 60, moving_min: null, max_hr: null },
		];
		const read = (t: ReturnType<typeof setup>) => t.rows("SELECT strava_id, distance_km, duration_min, elapsed_min, moving_min, max_hr FROM v_strava_activities ORDER BY strava_id");
		for (const header of [STRAVA_HEADER_RU, STRAVA_HEADER_EN]) {
			const longer = setup();
			longer.importZip(changed(header, (cells, isHeader) => [...cells, isHeader ? "One more" : "x"]));
			assert.deepEqual(read(longer), expected);
			assert.equal(JSON.parse(longer.one("SELECT row_json FROM strava_activity WHERE strava_id = 8141").row_json).length, 105);

			const spaced = setup();
			const withSpaces = header.map((name, place) => (READ.includes(place) ? `  ${name} ` : name));
			spaced.importZip(changed(withSpaces, (cells) => cells));
			assert.deepEqual(read(spaced), expected);
			assert.deepEqual(JSON.parse(spaced.one("SELECT payload FROM export_record WHERE kind = 'activities.csv header'").payload), withSpaces, "nothing is tidied in what is stored");
		}
	});

	it("in a third language is refused: the refusal names the column and what it says there", () => {
		const t = setup();
		const before = t.everything();
		const german = (header: string[]) => archive([listed(8151, "2022-06-01 06:00:00", { more: { [AT.date]: "01.06.2022, 06:00:00" } })], {}, { header });
		assert.equal(refusal(() => t.importZip(german(STRAVA_HEADER_DE))), laidOutDifferently(0, "Aktivitäts-ID"));
		// The first four names as the import knows them, the rest in the other language: the next place that is read.
		assert.equal(refusal(() => t.importZip(german(STRAVA_HEADER_DE.map((name, place) => (place < 4 ? STRAVA_HEADER_EN[place]! : name))))), laidOutDifferently(7, "Max. Herzfrequenz"));
		// Every name right but the last one that is read.
		assert.equal(refusal(() => t.importZip(german(STRAVA_HEADER_RU.map((name, place) => (place === AT.calories ? "Kalorien" : name))))), laidOutDifferently(34, "Kalorien"));
		assert.equal(t.everything(), before, "nothing was written, no copy kept");
	});
});

describe("a damaged part of Strava's archive", () => {
	const track = GPX("2022-03-03T06:00:00Z");
	/** Rows 2 to 4 of the list; the second one's note runs over two lines of the file. The third names the file. */
	const list = (file: string) => [listed(7101, "2022-03-01 06:00:00"), listed(7102, "2022-03-02 06:00:00", { more: { [AT.note]: "первая строка\nвторая строка" } }), listed(7103, "2022-03-03 06:00:00", { file })];
	const gear = { "shoes.csv": "Название обуви,Марка обуви\nКроссовки,Brand\n" };
	const packedTrack = gz(track);
	const sound = archive(list("activities/7103.gpx"), { "activities/7103.gpx": track }, { extra: gear });
	/** The same archive written without compression: there a changed byte is a checksum that does not match, whatever the byte. */
	const stored = makeZip({ "activities.csv": csv(STRAVA_HEADER_RU, list("activities/7103.gpx")), "bikes.csv": "Название велосипеда,Марка велосипеда\nGravel,Giant\n", ...gear, "activities/7103.gpx": track }, { store: true });
	const flipLast = (packed: Buffer) => void (packed[packed.length - 1]! ^= 0xff);
	/** A first byte that no deflate stream begins with. */
	const noDeflate = (packed: Buffer) => void (packed[0] = 0xff);
	const withGz = (bytes: Uint8Array | string) => archive(list("activities/7103.gpx.gz"), { "activities/7103.gpx.gz": bytes }, { extra: gear });
	const flipped = (bytes: Buffer, fromEnd: number) => {
		const out = Buffer.from(bytes);
		out[out.length - fromEnd]! ^= 0xff;
		return out;
	};
	/** A gzip file of 277 KB that unpacks to 272 MB of nothing: seventeen times the same 16 MB. */
	const hugeGz = () => {
		const part = gz(Buffer.alloc(16 * 1024 * 1024));
		return Buffer.concat(Array.from({ length: 17 }, () => part));
	};
	const fileRefusal = (name: string, why: string) => `^activities\\.csv, row 4 names the file ${name.replaceAll(".", "\\.")}, which cannot be read \\(${why}\\)$`;
	const partRefusal = (name: string, why: string) => `^${name.replaceAll(".", "\\.")} in the export cannot be read \\(${why}\\)$`;
	const damagedZip = (name: string, how: string) => `damaged zip: ${name.replaceAll(".", "\\.")} ${how}`;
	/**
	 * Each damaged archive with the refusal it gets, as a pattern: the import's and the zip reader's
	 * own words stand in full, zlib's are whatever zlib says.
	 */
	const cases = (): [what: string, zip: Buffer, message: string][] => [
		["an activity file whose bytes in the zip changed", spoiled(stored, "activities/7103.gpx", flipLast), fileRefusal("activities/7103.gpx", damagedZip("activities/7103.gpx", "does not match its checksum"))],
		["an activity file whose packed bytes cannot be unpacked", spoiled(sound, "activities/7103.gpx", noDeflate), fileRefusal("activities/7103.gpx", damagedZip("activities/7103.gpx", "cannot be unpacked \\(.+\\)"))],
		["a .gz that is no gzip", withGz("this was cut off in the download and is no gzip"), fileRefusal("activities/7103.gpx.gz", "[^()]+")],
		["a .gz whose checksum does not match", withGz(flipped(packedTrack, 6)), fileRefusal("activities/7103.gpx.gz", "[^()]+")],
		["a .gz cut short", withGz(packedTrack.subarray(0, packedTrack.length - 12)), fileRefusal("activities/7103.gpx.gz", "[^()]+")],
		["a .gz of nothing at all", withGz(""), fileRefusal("activities/7103.gpx.gz", "[^()]+")],
		["the list itself, bytes changed", spoiled(stored, "activities.csv", flipLast), partRefusal("activities.csv", damagedZip("activities.csv", "does not match its checksum"))],
		["the list itself, not to be unpacked", spoiled(sound, "activities.csv", noDeflate), partRefusal("activities.csv", damagedZip("activities.csv", "cannot be unpacked \\(.+\\)"))],
		["the list of bikes, bytes changed", spoiled(stored, "bikes.csv", flipLast), partRefusal("bikes.csv", damagedZip("bikes.csv", "does not match its checksum"))],
		["the list of bikes, not to be unpacked", spoiled(sound, "bikes.csv", noDeflate), partRefusal("bikes.csv", damagedZip("bikes.csv", "cannot be unpacked \\(.+\\)"))],
		["the list of shoes, bytes changed", spoiled(stored, "shoes.csv", flipLast), partRefusal("shoes.csv", damagedZip("shoes.csv", "does not match its checksum"))],
	];

	it("is a refusal that names the part, an activity file by the row that names it; nothing is written and no copy of the archive is kept", () => {
		const t = setup();
		const empty = t.everything();
		for (const [what, zip, message] of cases()) {
			assert.match(refusal(() => t.importZip(zip)), new RegExp(message), what);
			assert.equal(t.everything(), empty, `${what}: nothing was written`);
		}
		assert.ok(!existsSync(join(t.dir, "export")), "not even the folder for the copies");
	});

	it("is also a .gz that unpacks to more than any activity file: refused by the row that names it before it is unpacked in full", () => {
		// Kept apart from the others for what it costs: about a quarter of a gigabyte of memory for a moment.
		const t = setup();
		const empty = t.everything();
		assert.equal(refusal(() => t.importZip(withGz(hugeGz()))), "activities.csv, row 4 names the file activities/7103.gpx.gz, which cannot be read (it unpacks to more than 256 MB)");
		assert.equal(t.everything(), empty);
	});

	it("leaves an earlier import as it was, and the same archive undamaged is imported", () => {
		const t = setup();
		// Both ways of writing the archive are sound before they are damaged.
		t.importZip(stored, "stored.zip");
		t.importZip(sound, "packed.zip");
		assert.deepEqual(t.rows("SELECT strava_id, file_path, first_run, last_run FROM strava_activity ORDER BY strava_id"), [
			{ strava_id: 7101, file_path: null, first_run: 1, last_run: 2 },
			{ strava_id: 7102, file_path: null, first_run: 1, last_run: 2 },
			{ strava_id: 7103, file_path: "activities/7103.gpx", first_run: 1, last_run: 2 },
		]);
		const held = t.everything();
		for (const [what, zip, message] of cases()) {
			assert.match(refusal(() => t.importZip(zip)), new RegExp(message), what);
			assert.equal(t.everything(), held, `${what}: nothing was written over the earlier imports, no third copy kept`);
		}
		// The packed track as it should be: imported, and indexed by what it unpacks to.
		const s = t.importZip(withGz(packedTrack), "gz.zip");
		assert.deepEqual([s.runId, s.files], [3, { seen: 1, added: 0, byKind: { gpx: 1 } }]);
		assert.equal(t.one("SELECT file_sha256 FROM strava_activity WHERE strava_id = 7103").file_sha256, hashOf(track));
	});
});

describe("the files of Strava's activities", () => {
	it("fit, fit.gz, gpx, gpx.gz and tcx.gz are indexed by their unpacked content, with format, type and first time; an activity may have no file", () => {
		const t = setup();
		// What is inside each file says a time a little after the list's, to show where created_gmt comes from.
		const content = {
			"activities/1.fit": makeFit(4, Date.parse("2023-06-01T05:00:11Z"), 1),
			"activities/2.fit.gz": makeFit(4, Date.parse("2023-06-02T05:00:12Z"), 2),
			"activities/3.gpx": Buffer.from(GPX("2023-06-03T05:00:13Z")),
			"activities/4.gpx.gz": Buffer.from(GPX("2023-06-04T05:00:14Z")),
			"activities/5.tcx.gz": Buffer.from(TCX("2023-06-05T05:00:15Z")),
		};
		const names = Object.keys(content) as (keyof typeof content)[];
		const list = [...names.map((name, i) => listed(8201 + i, `2023-06-0${i + 1} 05:00:00`, { file: name })), listed(8206, "2023-06-06 05:00:00")];
		const packed = Object.fromEntries(names.map((name) => [name, name.endsWith(".gz") ? gz(content[name]) : content[name]]));
		const s = t.importZip(archive(list, packed));
		assert.deepEqual(s.files, { seen: 5, added: 5, byKind: { "fit type 4": 2, gpx: 2, tcx: 1 } });
		assert.deepEqual(t.rows("SELECT path, format, fit_type, created_gmt, bytes, sha256 FROM export_file WHERE source = 'strava_export' ORDER BY path"), [
			{ path: "activities/1.fit", format: "fit", fit_type: 4, created_gmt: "2023-06-01 05:00:11", bytes: content["activities/1.fit"].length, sha256: hashOf(content["activities/1.fit"]) },
			{ path: "activities/2.fit.gz", format: "fit", fit_type: 4, created_gmt: "2023-06-02 05:00:12", bytes: content["activities/2.fit.gz"].length, sha256: hashOf(content["activities/2.fit.gz"]) },
			{ path: "activities/3.gpx", format: "gpx", fit_type: null, created_gmt: "2023-06-03 05:00:13", bytes: content["activities/3.gpx"].length, sha256: hashOf(content["activities/3.gpx"]) },
			{ path: "activities/4.gpx.gz", format: "gpx", fit_type: null, created_gmt: "2023-06-04 05:00:14", bytes: content["activities/4.gpx.gz"].length, sha256: hashOf(content["activities/4.gpx.gz"]) },
			{ path: "activities/5.tcx.gz", format: "tcx", fit_type: null, created_gmt: "2023-06-05 05:00:15", bytes: content["activities/5.tcx.gz"].length, sha256: hashOf(content["activities/5.tcx.gz"]) },
		]);
		// The list's row points at its file by name and by content.
		assert.deepEqual(t.rows("SELECT strava_id, file_path, file_sha256 FROM strava_activity ORDER BY strava_id"), [
			...names.map((name, i) => ({ strava_id: 8201 + i, file_path: name, file_sha256: hashOf(content[name]) })),
			{ strava_id: 8206, file_path: null, file_sha256: null },
		]);
		assert.equal(t.one("SELECT file_path FROM v_strava_activities WHERE strava_id = 8204").file_path, "activities/4.gpx.gz");
	});

	it("two activities that name the same file share one indexed file; so do two files with the same content", () => {
		const t = setup();
		const track = GPX("2023-07-01T05:00:00Z");
		const other = GPX("2023-07-03T05:00:00Z");
		const list = [
			listed(8211, "2023-07-01 05:00:00", { file: "activities/shared.gpx" }),
			listed(8212, "2023-07-01 05:00:00", { file: "activities/shared.gpx" }),
			// Plain in one place, packed in another: the content is the same.
			listed(8213, "2023-07-03 05:00:00", { file: "activities/plain.gpx" }),
			listed(8214, "2023-07-03 05:00:00", { file: "activities/packed.gpx.gz" }),
		];
		const zip = archive(list, { "activities/shared.gpx": track, "activities/plain.gpx": other, "activities/packed.gpx.gz": gz(other) });
		const s = t.importZip(zip, "strava.zip");
		assert.deepEqual(s.files, { seen: 2, added: 2, byKind: { gpx: 2 } });
		assert.deepEqual(t.rows("SELECT strava_id, file_path, file_sha256 FROM strava_activity ORDER BY strava_id"), [
			{ strava_id: 8211, file_path: "activities/shared.gpx", file_sha256: hashOf(track) },
			{ strava_id: 8212, file_path: "activities/shared.gpx", file_sha256: hashOf(track) },
			{ strava_id: 8213, file_path: "activities/plain.gpx", file_sha256: hashOf(other) },
			{ strava_id: 8214, file_path: "activities/packed.gpx.gz", file_sha256: hashOf(other) },
		]);
		const indexed = t.rows("SELECT sha256, path, bytes FROM export_file ORDER BY created_gmt");
		assert.deepEqual(indexed.map((f) => [f.sha256, f.bytes]), [[hashOf(track), track.length], [hashOf(other), other.length]]);
		assert.equal(indexed[0]!.path, "activities/shared.gpx");
		assert.ok(["activities/plain.gpx", "activities/packed.gpx.gz"].includes(indexed[1]!.path), "the one row names one of the two places");
		// Importing the archive again finds every file known.
		assert.deepEqual(t.importZip(zip, "strava.zip").files, { seen: 2, added: 0, byKind: { gpx: 2 } });
		assert.equal(t.one("SELECT count(*) AS n FROM export_file").n, 2);
	});
});

describe("Strava's files and Garmin's export", () => {
	it("a file both exports have is indexed once for each of them, and neither import touches the other's row", async () => {
		const t = setup();
		const ride = makeFit(4, Date.parse("2026-11-20T10:00:00Z"), 1);
		// The watch's file as all three hand it out: the API in a zip, Garmin's export as it is, Strava gzipped.
		t.fake.addActivity(101, "2026-11-20 10:00:00", { type: "road_biking", file: makeZip({ "101_ACTIVITY.fit": ride }) });
		await t.sync({ everything: true });
		const garminZip = makeGarminExport({ uploaded: { "1.fit": ride } });
		const stravaZip = archive([listed(8221, "2026-11-20 10:00:00", { file: "activities/8221.fit.gz" })], { "activities/8221.fit.gz": gz(ride) });
		const of = (source: string) => t.rows("SELECT * FROM export_file WHERE source = ?", source);
		const records = (source: string) => t.rows("SELECT * FROM export_record WHERE source = ? ORDER BY kind, sha256", source);

		t.importZip(garminZip, "garmin.zip");
		const garmins = [of("garmin_export"), records("garmin_export")];
		assert.deepEqual(of("garmin_export").map((f) => [f.sha256, f.activity_id, f.first_run, f.last_run]), [[hashOf(ride), 101, 1, 1]]);
		const s = t.importZip(stravaZip, "strava.zip");
		assert.deepEqual(s.files, { seen: 1, added: 1, byKind: { "fit type 4": 1 } }, "new to Strava's side, though Garmin's export has the same bytes");
		assert.deepEqual([of("garmin_export"), records("garmin_export")], garmins);
		// Garmin names its file with the account's address in front; the stored path is without it. Strava's is as the list names it.
		assert.deepEqual(t.rows("SELECT source, sha256, path, format, fit_type, created_gmt, first_run, last_run FROM export_file ORDER BY source"), [
			{ source: "garmin_export", sha256: hashOf(ride), path: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/1.fit", format: "fit", fit_type: 4, created_gmt: "2026-11-20 10:00:00", first_run: 1, last_run: 1 },
			{ source: "strava_export", sha256: hashOf(ride), path: "activities/8221.fit.gz", format: "fit", fit_type: 4, created_gmt: "2026-11-20 10:00:00", first_run: 2, last_run: 2 },
		]);
		assert.deepEqual(t.twins(), [[8221, 101, "same_start"]]);

		// And the other way round: Garmin's export once more leaves everything of Strava's as it is.
		const stravas = [of("strava_export"), records("strava_export"), t.rows("SELECT * FROM strava_activity")];
		t.importZip(garminZip, "garmin.zip");
		assert.deepEqual([of("strava_export"), records("strava_export"), t.rows("SELECT * FROM strava_activity")], stravas);
		assert.deepEqual(of("garmin_export").map((f) => [f.activity_id, f.first_run, f.last_run]), [[101, 1, 3]]);
	});
});

describe("twinOf, the rule for the same workout", () => {
	const T = Date.parse("2026-11-01T06:00:00Z");
	/** A Garmin activity as the rule sees it: it starts `after` seconds after T and takes `seconds` from start to end. */
	const g = (id: number, after: number, seconds: number, sport = "cycling") => ({ id, start: T + after * 1000, seconds, sport });
	/** An activity of Strava's list as the rule sees it. */
	const s = (after: number, elapsed: number, sport = "cycling") => ({ start: T + after * 1000, elapsed, sport });
	const sameStart = (id: number) => ({ id, match: "same_start" });
	const overlap = (id: number) => ({ id, match: "overlap" });

	it("is a Garmin activity that starts within 5 seconds, before or after, whatever its sport; a millisecond more is another workout", () => {
		const run = [g(1, 0, 3600, "running")];
		// No length on Strava's side: only the start can speak.
		assert.deepEqual(twinOf(s(0, 0), run), sameStart(1));
		assert.deepEqual(twinOf(s(5, 0), run), sameStart(1));
		assert.deepEqual(twinOf(s(-5, 0), run), sameStart(1));
		assert.equal(twinOf({ ...s(0, 0), start: T + 5001 }, run), undefined);
		assert.equal(twinOf({ ...s(0, 0), start: T - 5001 }, run), undefined);
		assert.equal(twinOf(s(6, 0), run), undefined);
		assert.equal(twinOf(s(-6, 0), run), undefined);
		// With an hour beside it, a ride that starts with the run is still its twin, and is called that.
		assert.deepEqual(twinOf(s(5, 3600, "cycling"), run), sameStart(1));
		// 6 seconds off with its hour: found by the overlap when the sport agrees, not at all when it does not.
		assert.deepEqual(twinOf(s(6, 3600, "running"), run), overlap(1));
		assert.equal(twinOf(s(6, 3600, "cycling"), run), undefined);
		assert.equal(twinOf(s(0, 3600), []), undefined, "nothing in Garmin's list");
	});

	it("of several that start with it, is the one nearest in length; the first of the list, which comes ordered by id, when two are equally near", () => {
		// As Garmin lists a multisport workout: the parent and its first leg start in the same second.
		const parentAndLeg = [g(500, 0, 780, "other"), g(501, 0, 655, "running")];
		assert.deepEqual(twinOf(s(0, 655, "running"), parentAndLeg), sameStart(501));
		assert.deepEqual(twinOf(s(0, 780, "running"), parentAndLeg), sameStart(500));
		assert.deepEqual(twinOf(s(0, 717, "running"), parentAndLeg), sameStart(501), "62 s from the leg, 63 from the parent");
		assert.deepEqual(twinOf(s(0, 718, "running"), parentAndLeg), sameStart(500), "63 s from the leg, 62 from the parent");
		assert.deepEqual(twinOf(s(0, 717.5, "running"), parentAndLeg), sameStart(500), "as far from one as from the other");
		assert.deepEqual(twinOf(s(0, 717.5), [g(500, 0, 655), g(501, 0, 780)]), sameStart(500), "the lower id, also when it is the shorter one");
		assert.deepEqual(twinOf(s(0, 2000), [g(1, 0, 600), g(2, 0, 900), g(3, 0, 1200), g(4, 0, 1200)]), sameStart(3), "of four");
		// The lengths decide, not which start is nearer.
		assert.deepEqual(twinOf(s(0, 600), [g(1, 1, 900), g(2, 4, 600)]), sameStart(2));
		assert.deepEqual(twinOf(s(0, 600), [g(1, -5, 601), g(2, 0, 4000), g(3, 5, 598), g(4, 6, 600)]), sameStart(1), "the fourth starts too late to be asked");
		// A recording of no length is nearest to the shortest.
		assert.deepEqual(twinOf(s(0, 0, "running"), parentAndLeg), sameStart(501));
		assert.deepEqual(twinOf(s(0, 0), [g(1, 0, 600), g(2, 0, 600)]), sameStart(1));
	});

	it("failing a same start, is the one it overlaps for at least half of the shorter of the two; a second less is not enough", () => {
		// Garmin's is the longer one: 2000 s against Strava's 1000 s. Half of the shorter is 500 s.
		const longer = [g(1, 0, 2000)];
		assert.deepEqual(twinOf(s(1500, 1000), longer), overlap(1), "the last 500 s of Garmin's");
		assert.equal(twinOf(s(1501, 1000), longer), undefined, "the last 499 s");
		assert.deepEqual(twinOf(s(-500, 1000), longer), overlap(1), "the first 500 s of Garmin's");
		assert.equal(twinOf(s(-501, 1000), longer), undefined, "the first 499 s");
		assert.deepEqual(twinOf(s(700, 1000), longer), overlap(1), "wholly inside");
		// Garmin's is the shorter one: 1000 s against Strava's 3000 s. Half is 500 s again.
		const shorter = [g(1, 0, 1000)];
		assert.deepEqual(twinOf(s(-2500, 3000), shorter), overlap(1), "ends 500 s into Garmin's");
		assert.equal(twinOf(s(-2501, 3000), shorter), undefined, "ends 499 s into it");
		assert.deepEqual(twinOf(s(500, 3000), shorter), overlap(1), "starts 500 s before Garmin's ends");
		assert.equal(twinOf(s(501, 3000), shorter), undefined, "starts 499 s before it ends");
		assert.deepEqual(twinOf(s(-1000, 3000), shorter), overlap(1), "Garmin's wholly inside");
		// Half of the shorter, not of the longer: 600 s shared are 60 % of 1000 s and 20 % of 3000 s.
		assert.deepEqual(twinOf(s(400, 3000), shorter), overlap(1));
		// One after the other, and far apart.
		assert.equal(twinOf(s(2000, 1000), longer), undefined);
		assert.equal(twinOf(s(-86_400, 1000), longer), undefined);
	});

	it("by overlap only when both are of the same sport group, or one of them is of the catch-all group and they share half of the longer as well", () => {
		const inside = (strava: string, garmin: string, garminSeconds: number) => twinOf(s(700, 1000, strava), [g(1, 0, garminSeconds, garmin)]);
		const groups = ["cycling", "running", "walking_hiking", "swimming", "gym", "mind_body", "other"];
		for (const strava of groups) {
			for (const garmin of groups) {
				const named = strava !== "other" && garmin !== "other";
				// Strava's 1000 s wholly inside Garmin's 2000 s: all of the shorter, and exactly half of the longer.
				assert.deepEqual(inside(strava, garmin, 2000), !named || strava === garmin ? overlap(1) : undefined, `${strava} inside ${garmin}, half of the longer`);
				// Inside 2001 s: all of the shorter, a little less than half of the longer.
				assert.deepEqual(inside(strava, garmin, 2001), named && strava === garmin ? overlap(1) : undefined, `${strava} inside ${garmin}, less than half of the longer`);
			}
		}
		// Of several it lies inside, the one of its sport, whatever the others share.
		assert.deepEqual(twinOf(s(700, 1000, "running"), [g(1, 0, 2000, "cycling"), g(2, 600, 4000, "running"), g(3, 0, 5000, "other")]), overlap(2));
	});

	it("of several it overlaps, is the one with the larger share; of equal shares the one nearest in length, then the first of the list", () => {
		// Three in a row, 1000 s each.
		const row = [g(1, 0, 1000), g(2, 1000, 1000), g(3, 2000, 1000)];
		assert.deepEqual(twinOf(s(400, 2200), row), overlap(2), "600 s of the first, all of the second, 600 s of the third");
		assert.deepEqual(twinOf(s(300, 1000), row), overlap(1), "700 s of the first, 300 s of the second");
		assert.deepEqual(twinOf(s(1300, 1000), row), overlap(2), "700 s of the second, 300 s of the third");
		assert.deepEqual(twinOf(s(1400, 2000), row), overlap(3), "600 s of the second, all of the third");
		assert.deepEqual(twinOf(s(500, 1000), row), overlap(1), "500 s of the first and 500 s of the second");
		assert.deepEqual(twinOf(s(400, 2200), [g(1, 0, 1000), g(2, 1000, 1000, "running"), g(3, 2000, 1000)]), overlap(1), "the one in the middle is of another sport: 600 s and 600 s");
		// Two of one length that lie wholly inside it: the lower id, whichever of them started first.
		assert.deepEqual(twinOf(s(0, 7200), [g(1, 3600, 1000), g(2, 600, 1000)]), overlap(1));
		assert.deepEqual(twinOf(s(0, 7200), [g(1, 600, 1000), g(2, 3600, 1000)]), overlap(1));
		// A hike of three hours, and inside it a walk of 20 minutes and one of 2 h 50: the long one, whatever the ids.
		assert.deepEqual(twinOf(s(0, 10_800), [g(1, 600, 1200), g(2, 60, 10_200)]), overlap(2));
		assert.deepEqual(twinOf(s(0, 10_800), [g(1, 60, 10_200), g(2, 600, 1200)]), overlap(1));
		// Equally near in length, one 1000 s shorter (inside it) and one 1000 s longer (around it): the first of the list.
		assert.deepEqual(twinOf(s(100, 3000), [g(1, 200, 2000), g(2, -500, 4000)]), overlap(1));
		assert.deepEqual(twinOf(s(100, 3000), [g(1, -500, 4000), g(2, 200, 2000)]), overlap(1));
	});

	it("is not found by overlap for a length of zero or below, on either side; a same start still counts", () => {
		const hour = [g(1, 0, 3600)];
		for (const elapsed of [0, -1, -3600]) {
			assert.equal(twinOf(s(60, elapsed), hour), undefined, `a recording of ${elapsed} s inside the hour`);
			// A length below zero would end before it starts: from the end of Garmin's hour back over all of it.
			assert.equal(twinOf(s(3600, elapsed), hour), undefined, `a recording of ${elapsed} s at the end of the hour`);
			assert.deepEqual(twinOf(s(2, elapsed), hour), sameStart(1), `a recording of ${elapsed} s that starts with it`);
		}
		for (const seconds of [0, -1, -3600]) {
			assert.equal(twinOf(s(-60, 3600), [g(1, 0, seconds)]), undefined, `an activity of ${seconds} s inside the recording`);
			assert.equal(twinOf(s(-3000, 3600), [g(1, 0, seconds)]), undefined, `an activity of ${seconds} s, the recording over the hour before it`);
			assert.deepEqual(twinOf(s(2, 3600), [g(1, 0, seconds)]), sameStart(1), `an activity of ${seconds} s that starts with it`);
		}
	});

	it("is a same start before it is an overlap", () => {
		// A short session of another sport starts with it, and a long one of its own sport holds all of it.
		assert.deepEqual(twinOf(s(0, 3600), [g(1, -600, 7200), g(2, 3, 300, "mind_body")]), sameStart(2));
		assert.deepEqual(twinOf(s(0, 3600), [g(1, -600, 7200), g(2, 6, 300, "mind_body")]), overlap(1));
	});
});

describe("the same workout in Garmin's list", () => {
	it("is one that starts within 5 seconds, before or after, whatever its sport; 6 seconds apart is another workout", async () => {
		const t = setup();
		// Runs at Garmin and rides in Strava's list: a same start asks for no agreement on the sport. Only the sixth is a ride at Garmin too.
		for (let i = 1; i <= 8; i++) atGarmin(t.fake, 300 + i, `2026-11-0${i} 06:00:00`, { type: i === 6 ? "cycling" : "running" });
		await t.sync();
		// No elapsed time in the first five rows: only the start can say anything.
		const s = t.importZip(
			archive([
				listed(8301, "2026-11-01 06:00:05", { elapsed: null }),
				listed(8302, "2026-11-02 05:59:55", { elapsed: null }),
				listed(8303, "2026-11-03 06:00:06", { elapsed: null }),
				listed(8304, "2026-11-04 05:59:54", { elapsed: null }),
				listed(8305, "2026-11-05 06:00:00", { elapsed: null }),
				// With its hour beside it, a start 6 seconds off is found by the overlap, and is called that.
				listed(8306, "2026-11-06 06:00:06"),
				listed(8307, "2026-11-07 06:00:05"),
				// The same 6 seconds off a run: nothing makes these two one workout.
				listed(8308, "2026-11-08 06:00:06"),
			]),
		);
		assert.deepEqual(t.twins(), [
			[8301, 301, "same_start"],
			[8302, 302, "same_start"],
			[8303, null, null],
			[8304, null, null],
			[8305, 305, "same_start"],
			[8306, 306, "overlap"],
			[8307, 307, "same_start"],
			[8308, null, null],
		]);
		assert.deepEqual(s.strava, { activities: 8, added: 8, changed: 0, sameAsGarmin: 4, overlapGarmin: 1, onlyInStrava: 3 });
		// The same count as a sentence, and the whole summary as the run's record of itself.
		assert.deepEqual(s.checks, ["Strava lists 8 activities: 4 are in Garmin's list too (same start), 1 overlap a Garmin activity (recorded twice), 3 are only in Strava"]);
		const run = t.one("SELECT source, started_at, finished_at, summary_json FROM import_run WHERE id = ?", s.runId);
		const clock = new Date(t.clock.t).toISOString();
		assert.match(clock, /^2026-11-26T08:00:0\d\.\d{3}Z$/, "the test's clock, a few made-up pauses of the sync on");
		assert.deepEqual([run.source, run.started_at, run.finished_at], ["strava_export", clock, clock]);
		assert.deepEqual(JSON.parse(run.summary_json), JSON.parse(JSON.stringify(s)));
	});

	it("failing that, is one of the same sport it overlaps for at least half of the shorter of the two; a second less than half is not enough", async () => {
		const t = setup();
		const ride = { type: "cycling" } as const;
		// Garmin's is the longer one: 2000 s against Strava's 1000 s, so half is 500 s.
		atGarmin(t.fake, 311, "2026-11-11 06:00:00", { ...ride, seconds: 2000 });
		atGarmin(t.fake, 312, "2026-11-12 06:00:00", { ...ride, seconds: 2000 });
		// Garmin's is the shorter one: 1000 s against Strava's 3000 s, half is 500 s again.
		atGarmin(t.fake, 313, "2026-11-13 06:00:00", { ...ride, seconds: 1000 });
		atGarmin(t.fake, 314, "2026-11-14 06:00:00", { ...ride, seconds: 1000 });
		// A run at Garmin, and Strava's ride lies wholly inside it.
		atGarmin(t.fake, 315, "2026-11-15 06:00:00", { type: "running", seconds: 2000 });
		await t.sync();
		// The short column for the elapsed time says something else in every row: it is not the one that is read.
		const more = { [AT.shortElapsed]: 7 };
		const s = t.importZip(
			archive([
				listed(8311, plus("2026-11-11 06:00:00", 1500), { elapsed: 1000, more }), // the last 500 s of Garmin's
				listed(8312, plus("2026-11-12 06:00:00", 1501), { elapsed: 1000, more }), // the last 499 s
				listed(8313, plus("2026-11-13 06:00:00", -2500), { elapsed: 3000, more }), // ends 500 s into Garmin's
				listed(8314, plus("2026-11-14 06:00:00", -2501), { elapsed: 3000, more }), // ends 499 s into it
				listed(8315, plus("2026-11-15 06:00:00", 700), { elapsed: 1000, more }), // all of it, in another sport
			]),
		);
		assert.deepEqual(t.twins(), [
			[8311, 311, "overlap"],
			[8312, null, null],
			[8313, 313, "overlap"],
			[8314, null, null],
			[8315, null, null],
		]);
		assert.deepEqual([s.strava!.sameAsGarmin, s.strava!.overlapGarmin, s.strava!.onlyInStrava], [0, 2, 3]);
	});

	it("of several Garmin activities it overlaps is the one it shares the most with; the lower id when the shares are equal", async () => {
		const t = setup();
		const ride = { type: "cycling", seconds: 1000 } as const;
		// Three in a row, 1000 s each. Strava's recording covers 600 s of the first, all of the second, 600 s of the third.
		atGarmin(t.fake, 321, "2026-11-15 06:00:00", ride);
		atGarmin(t.fake, 322, plus("2026-11-15 06:00:00", 1000), ride);
		atGarmin(t.fake, 323, plus("2026-11-15 06:00:00", 2000), ride);
		// Two that lie wholly inside one long recording. Once the lower id is the later of the two, once the earlier.
		atGarmin(t.fake, 325, "2026-11-16 07:00:00", ride);
		atGarmin(t.fake, 326, "2026-11-16 06:10:00", ride);
		atGarmin(t.fake, 327, "2026-11-17 06:10:00", ride);
		atGarmin(t.fake, 328, "2026-11-17 07:00:00", ride);
		await t.sync();
		t.importZip(archive([listed(8321, plus("2026-11-15 06:00:00", 400), { elapsed: 2200 }), listed(8325, "2026-11-16 06:00:00", { elapsed: 7200 }), listed(8327, "2026-11-17 06:00:00", { elapsed: 7200 })]));
		assert.deepEqual(t.twins(), [[8321, 322, "overlap"], [8325, 325, "overlap"], [8327, 327, "overlap"]]);
	});

	it("is not found by overlap when either side has no length: no duration at Garmin, no elapsed time in Strava's row, zero, or less than zero; the same start still counts", async () => {
		const t = setup();
		const ride = { type: "cycling" } as const;
		atGarmin(t.fake, 331, "2026-11-11 06:00:00", { ...ride, seconds: null });
		atGarmin(t.fake, 332, "2026-11-12 06:00:00", ride);
		atGarmin(t.fake, 333, "2026-11-13 06:00:00", { ...ride, seconds: null });
		atGarmin(t.fake, 334, "2026-11-14 06:00:00", ride);
		atGarmin(t.fake, 335, "2026-11-15 06:00:00", { ...ride, seconds: 0 });
		// Less than nothing, by the timer and by the clock: such an activity would end an hour before it starts.
		atGarmin(t.fake, 336, "2026-11-16 06:00:00", { ...ride, seconds: -3600, clock: -3600 });
		atGarmin(t.fake, 337, "2026-11-17 06:00:00", ride);
		atGarmin(t.fake, 338, "2026-11-18 06:00:00", ride);
		atGarmin(t.fake, 339, "2026-11-19 06:00:00", { ...ride, seconds: -3600, clock: -3600 });
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, duration_min FROM v_activities WHERE activity_id IN (331, 333) ORDER BY 1"), [{ activity_id: 331, duration_min: null }, { activity_id: 333, duration_min: null }]);
		t.importZip(
			archive([
				listed(8331, "2026-11-11 06:01:00"), // an hour, a minute into an activity of unknown length
				listed(8332, "2026-11-12 06:01:00", { elapsed: null }), // of unknown length, a minute into an hour
				listed(8333, "2026-11-13 06:00:02", { elapsed: null }), // neither has a length, the starts agree
				listed(8334, "2026-11-14 06:01:00", { elapsed: 0 }), // a recording of no length
				listed(8335, "2026-11-15 05:59:00"), // an hour around an activity of no length
				listed(8336, "2026-11-16 05:10:00"), // the hour that ends ten minutes after Garmin's starts: over the time it "ran" backwards
				listed(8337, "2026-11-17 07:00:00", { elapsed: -3600 }), // from the end of Garmin's hour backwards over all of it
				listed(8338, "2026-11-18 06:00:03", { elapsed: -3600 }), // the same nonsense, and the starts agree
				listed(8339, "2026-11-19 06:00:04"), // an hour that starts with Garmin's nonsense
			]),
		);
		assert.deepEqual(t.twins(), [
			[8331, null, null],
			[8332, null, null],
			[8333, 333, "same_start"],
			[8334, null, null],
			[8335, null, null],
			[8336, null, null],
			[8337, null, null],
			[8338, 338, "same_start"],
			[8339, 339, "same_start"],
		]);
	});

	it("measures Garmin's side from start to end on the clock, pauses included: the larger of its elapsedDuration and its duration", async () => {
		const t = setup();
		const ride = { type: "cycling" } as const;
		// A ride with long stops: the timer ran for 1800 s, from start to end it took 3400 s.
		atGarmin(t.fake, 341, "2026-11-01 06:00:00", { ...ride, seconds: 1800, clock: 3400 });
		// The same ride in a list without the time on the clock: the timer is all there is.
		atGarmin(t.fake, 342, "2026-11-02 06:00:00", { ...ride, seconds: 1800 });
		// The two the other way round: the larger one counts, whichever field has it.
		atGarmin(t.fake, 343, "2026-11-03 06:00:00", { ...ride, seconds: 3400, clock: 1800 });
		// Only the time on the clock.
		atGarmin(t.fake, 344, "2026-11-04 06:00:00", { ...ride, seconds: null, clock: 3400 });
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, duration_min, elapsed_min FROM v_activities ORDER BY 1"), [
			{ activity_id: 341, duration_min: 30, elapsed_min: 56.7 },
			{ activity_id: 342, duration_min: 30, elapsed_min: null },
			{ activity_id: 343, duration_min: 56.7, elapsed_min: 30 },
			{ activity_id: 344, duration_min: null, elapsed_min: 56.7 },
		]);
		// Strava's copy was cut at the front: it starts 1300 s in and ends with Garmin's, 2100 s later.
		// All of it lies inside the 3400 s on the clock; of the timer's 1800 s it would share 500, which is not half.
		const late = (id: number, day: string) => listed(id, plus(`${day} 06:00:00`, 1300), { elapsed: 2100 });
		const s = t.importZip(archive([late(8341, "2026-11-01"), late(8342, "2026-11-02"), late(8343, "2026-11-03"), late(8344, "2026-11-04")]));
		assert.deepEqual(t.twins(), [[8341, 341, "overlap"], [8342, null, null], [8343, 343, "overlap"], [8344, 344, "overlap"]]);
		assert.deepEqual([s.strava!.sameAsGarmin, s.strava!.overlapGarmin, s.strava!.onlyInStrava], [0, 3, 1]);
		// So the ride is in the list of all once, where the timer alone leaves it there twice.
		assert.deepEqual(t.rows("SELECT source, id FROM v_all_activities WHERE day IN ('2026-11-01', '2026-11-02') ORDER BY start_gmt"), [{ source: "garmin", id: 341 }, { source: "garmin", id: 342 }, { source: "strava", id: 8342 }]);
	});

	it("is not a short session of another sport that fell inside a long recording, nor a session left paused that a later workout falls into; with the sport agreeing both are twins", async () => {
		const t = setup();
		// Ten minutes of breathing exercises on the watch, in the middle of a three-hour ride only the phone recorded.
		atGarmin(t.fake, 351, "2026-10-01 10:00:00", { type: "breathwork", seconds: 600, meters: 0 });
		// A yoga session never ended on the watch: 900 s on the timer, 180 000 s from start to end. And a ride the day after.
		atGarmin(t.fake, 352, "2026-10-05 06:00:00", { type: "yoga", seconds: 900, clock: 180_000, meters: null });
		// The same two shapes where the watch recorded a ride: by the rule these are one workout recorded twice.
		atGarmin(t.fake, 353, "2026-10-11 10:00:00", { type: "road_biking", seconds: 600, meters: 0 });
		atGarmin(t.fake, 354, "2026-10-15 06:00:00", { type: "road_biking", seconds: 900, clock: 180_000, meters: null });
		await t.sync();
		const s = t.importZip(
			archive([
				listed(8351, "2026-10-01 09:00:00", { elapsed: 10_800, meters: 60_000 }),
				listed(8352, "2026-10-06 08:00:00", { meters: 30_000 }),
				listed(8353, "2026-10-11 09:00:00", { elapsed: 10_800, meters: 60_000 }),
				listed(8354, "2026-10-16 08:00:00", { meters: 30_000 }),
			]),
		);
		assert.deepEqual(t.twins(), [[8351, null, null], [8352, null, null], [8353, 353, "overlap"], [8354, 354, "overlap"]]);
		assert.deepEqual([s.strava!.sameAsGarmin, s.strava!.overlapGarmin, s.strava!.onlyInStrava], [0, 2, 2]);
		// The ride and the session beside it are both in the list of all, each with what it measured itself.
		assert.deepEqual(t.rows("SELECT source, id, sport, distance_km, strava_id FROM v_all_activities WHERE day < '2026-10-10' ORDER BY start_gmt"), [
			{ source: "strava", id: 8351, sport: "cycling", distance_km: 60, strava_id: 8351 },
			{ source: "garmin", id: 351, sport: "mind_body", distance_km: 0, strava_id: null },
			{ source: "garmin", id: 352, sport: "mind_body", distance_km: null, strava_id: null },
			{ source: "strava", id: 8352, sport: "cycling", distance_km: 30, strava_id: 8352 },
		]);
	});

	it("of a multisport workout: every part Strava lists has its twin among the parent and its legs, and no workout is counted twice", async () => {
		const t = setup();
		// As Garmin lists a multisport workout: the parent, and a leg for each sport. The first leg starts with the parent.
		const first = "2026-10-10 04:00:00";
		atGarmin(t.fake, 500, first, { seconds: 780, meters: 5000, type: "multi_sport", isParent: true });
		atGarmin(t.fake, 501, first, { seconds: 655, meters: 3000, type: "running", parentId: 500 });
		atGarmin(t.fake, 502, plus(first, 700), { seconds: 80, meters: 2000, type: "cycling", parentId: 500 });
		// Another day, the same again, and a phone that recorded the whole of it in one piece.
		const second = "2026-10-20 04:00:00";
		atGarmin(t.fake, 510, second, { seconds: 780, meters: 5000, type: "multi_sport", isParent: true });
		atGarmin(t.fake, 511, second, { seconds: 655, meters: 3000, type: "running", parentId: 510 });
		atGarmin(t.fake, 512, plus(second, 700), { seconds: 80, meters: 2000, type: "cycling", parentId: 510 });
		// And a third time, where the phone's one piece is called a workout of no sport in particular.
		const third = "2026-10-30 04:00:00";
		atGarmin(t.fake, 520, third, { seconds: 780, meters: 5000, type: "multi_sport", isParent: true });
		atGarmin(t.fake, 521, third, { seconds: 655, meters: 3000, type: "running", parentId: 520 });
		atGarmin(t.fake, 522, plus(third, 700), { seconds: 80, meters: 2000, type: "cycling", parentId: 520 });
		await t.sync();
		const totals = () => ({
			overall: t.rows("SELECT count(*) AS n, round(sum(distance_km), 3) AS km FROM v_all_activities WHERE parent_id IS NULL"),
			perSport: t.rows("SELECT sport, count(*) AS n, round(sum(distance_km), 3) AS km FROM v_all_activities WHERE is_parent = 0 GROUP BY sport ORDER BY sport"),
		});
		const before = totals();
		assert.deepEqual(before, { overall: [{ n: 3, km: 15 }], perSport: [{ sport: "cycling", n: 3, km: 6 }, { sport: "running", n: 3, km: 9 }] });
		t.importZip(
			archive([
				// Strava makes one activity of each leg (so it is on the real data).
				listed(8501, first, { elapsed: 655, meters: 3000, type: "Бег" }),
				listed(8502, plus(first, 700), { elapsed: 80, meters: 2000 }),
				// 760 s that begin 10 s after the parent. Listed as a ride, it lies wholly in the parent, whose group names no
				// sport, and shares nearly all of the parent's 780 s: the parent is its twin. The second leg, a ride, shares
				// 70 of its own 80 s: a smaller share.
				listed(8510, plus(second, 10), { elapsed: 760, meters: 5100 }),
				// Listed as a workout of no sport in particular, it is in the group the multisport parent is in: all of it lies in the parent.
				listed(8520, plus(third, 10), { elapsed: 760, meters: 5100, type: "Тренировка" }),
			]),
		);
		assert.deepEqual(t.twins(), [[8501, 501, "same_start"], [8502, 502, "same_start"], [8510, 510, "overlap"], [8520, 520, "overlap"]]);
		assert.deepEqual(t.rows("SELECT source, id FROM v_all_activities ORDER BY id"), [500, 501, 502, 510, 511, 512, 520, 521, 522].map((id) => ({ source: "garmin", id })));
		assert.deepEqual(totals(), before);
	});

	it("of a multisport leg is that leg, not the parent that starts in the same second", async () => {
		const t = setup();
		const first = "2026-10-10 04:00:00";
		atGarmin(t.fake, 500, first, { seconds: 780, meters: 5000, type: "multi_sport", isParent: true });
		atGarmin(t.fake, 501, first, { seconds: 655, meters: 3000, type: "running", parentId: 500 });
		atGarmin(t.fake, 502, plus(first, 700), { seconds: 80, meters: 2000, type: "cycling", parentId: 500 });
		await t.sync();
		t.importZip(archive([listed(8501, first, { elapsed: 655, meters: 3000, type: "Бег" }), listed(8502, plus(first, 700), { elapsed: 80, meters: 2000 })]));
		assert.deepEqual(t.twins(), [[8501, 501, "same_start"], [8502, 502, "same_start"]]);
		assert.deepEqual(t.rows("SELECT id, strava_id FROM v_all_activities ORDER BY id"), [{ id: 500, strava_id: null }, { id: 501, strava_id: 8501 }, { id: 502, strava_id: 8502 }]);
	});

	it("of several Garmin activities that start with it is the one nearest in length, by the time on the clock; the lower id when two are equally near", async () => {
		const t = setup();
		/** Two Garmin activities that start in the same second on `day`, the first with the lower id. */
		const pair = (id: number, day: number, first: { seconds: number; clock?: number }, second: { seconds: number; clock?: number }) => {
			atGarmin(t.fake, id, `2026-09-${String(day).padStart(2, "0")} 04:00:00`, { ...first, type: "multi_sport", isParent: true });
			atGarmin(t.fake, id + 1, `2026-09-${String(day).padStart(2, "0")} 04:00:02`, { ...second, type: "running", parentId: id });
		};
		const at = (id: number, day: number, elapsed: number | null) => listed(id, `2026-09-${String(day).padStart(2, "0")} 04:00:01`, { elapsed, type: "Бег" });
		pair(700, 1, { seconds: 780 }, { seconds: 655 });
		pair(710, 2, { seconds: 780 }, { seconds: 655 });
		pair(720, 3, { seconds: 780 }, { seconds: 655 });
		pair(730, 4, { seconds: 780 }, { seconds: 655 });
		// As far from one as from the other: 700 s and 600 s around Strava's 650 s, with the ids either way round.
		pair(740, 5, { seconds: 700 }, { seconds: 600 });
		pair(750, 6, { seconds: 600 }, { seconds: 700 });
		// Lengths are the time on the clock. By the timers one is 10 s from Strava's 650 s and the other 50 s;
		// from start to end the one took 1300 s, so the other is the nearer. With the ids either way round.
		pair(760, 7, { seconds: 640, clock: 1300 }, { seconds: 600 });
		pair(770, 8, { seconds: 600 }, { seconds: 640, clock: 1300 });
		// Strava's row has no elapsed time: a recording of no length is nearest to the shorter one, to the lower id among equals.
		pair(780, 9, { seconds: 780 }, { seconds: 655 });
		pair(790, 10, { seconds: 600 }, { seconds: 600 });
		await t.sync();
		t.importZip(archive([at(8700, 1, 655), at(8710, 2, 780), at(8720, 3, 717), at(8730, 4, 718), at(8740, 5, 650), at(8750, 6, 650), at(8760, 7, 650), at(8770, 8, 650), at(8780, 9, null), at(8790, 10, null)]));
		assert.deepEqual(t.twins(), [
			[8700, 701, "same_start"], // as long as the leg
			[8710, 710, "same_start"], // as long as the parent
			[8720, 721, "same_start"], // 62 s from the leg, 63 s from the parent
			[8730, 730, "same_start"], // 63 s from the leg, 62 s from the parent
			[8740, 740, "same_start"],
			[8750, 750, "same_start"],
			[8760, 761, "same_start"],
			[8770, 770, "same_start"],
			[8780, 781, "same_start"],
			[8790, 790, "same_start"],
		]);
	});

	it("is never a Garmin activity that has no start in GMT, and the import goes through", async () => {
		const t = setup();
		// Garmin's list gives this one a local start only.
		delete atGarmin(t.fake, 361, "2026-11-10 06:00:00", { type: "cycling" }).startTimeGMT;
		atGarmin(t.fake, 362, "2026-11-11 06:00:00", { type: "cycling" });
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, start_gmt, start_local FROM activity ORDER BY 1"), [
			{ activity_id: 361, start_gmt: null, start_local: "2026-11-10 11:00:00" },
			{ activity_id: 362, start_gmt: "2026-11-11 06:00:00", start_local: "2026-11-11 11:00:00" },
		]);
		const s = t.importZip(
			archive([
				listed(8361, "2026-11-10 06:00:00"), // when it began
				listed(8362, "2026-11-10 11:00:00"), // what its local start would be, read as GMT
				listed(8363, "2026-11-10 06:10:00", { elapsed: 3000 }), // inside its hour
				listed(8364, "2026-11-11 06:10:00", { elapsed: 3000 }), // inside the hour of the one that has a start
			]),
		);
		assert.deepEqual(t.twins(), [[8361, null, null], [8362, null, null], [8363, null, null], [8364, 362, "overlap"]]);
		assert.deepEqual(s.strava, { activities: 4, added: 4, changed: 0, sameAsGarmin: 0, overlapGarmin: 1, onlyInStrava: 3 });
	});
});

describe("the sport groups of Garmin's list and of Strava's", () => {
	/** For each group: a type of Garmin's list that v_activities puts there, and Strava's name for such a workout in Russian and in English. */
	const PAIRS: [group: string, garmin: string, russian: string, english: string][] = [
		["cycling", "road_biking", "Велосипед", "Ride"],
		["running", "treadmill_running", "Бег", "Run"],
		["walking_hiking", "rucking", "Хайкинг", "Hike"],
		["swimming", "lap_swimming", "Плавание", "Swim"],
		["gym", "strength_training", "Силовая тренировка", "Weight Training"],
		["mind_body", "yoga", "Йога", "Yoga"],
		// Whatever has no group of its own: a day on skis, recorded by the watch and by the phone.
		["other", "resort_skiing", "Горные лыжи", "Alpine Ski"],
	];
	/** More of the same: other types of Garmin's list and other names of Strava's that fall in each group. */
	const MORE: [group: string, garmin: string, strava: string][] = [
		["cycling", "cycling", "Virtual Ride"],
		["cycling", "virtual_ride", "Виртуальный заезд"],
		["cycling", "e_bike_fitness", "E-Bike Ride"],
		["cycling", "cyclocross", "Gravel Ride"],
		["running", "running", "Trail Run"],
		["running", "virtual_run", "Виртуальный забег"],
		["running", "ultra_run", "Забег"],
		["walking_hiking", "walking", "Walk"],
		["walking_hiking", "casual_walking", "Ходьба"],
		["walking_hiking", "hiking", "Прогулка"],
		["swimming", "swimming", "Заплыв"],
		["swimming", "open_water_swimming", "Swim"],
		["gym", "fitness_equipment", "Crossfit"],
		["gym", "indoor_cardio", "Кроссфит"],
		["gym", "hiit", "Workout with Weights"],
		["mind_body", "pilates", "Pilates"],
		["mind_body", "breathwork", "Пилатес"],
		["mind_body", "meditation", "Yoga"],
		["other", "multi_sport", "Тренировка"],
		["other", "motorcycling_v2", "Workout"],
		["other", "winter_sports", "Nordic Ski"],
		["other", "other", "Rowing"],
	];
	const GROUPS = PAIRS.map(([group]) => group);

	it("are the same seven words: every type of Garmin's list falls in one of them, and so does every name Strava has for a workout", async () => {
		const t = setup();
		// One activity of every type the fake Garmin's list of types knows, families included.
		const types = t.fake.activityTypes.map((type) => String(type.key));
		assert.equal(types.length, 30);
		types.forEach((type, i) => atGarmin(t.fake, 1000 + i, plus("2026-01-01 06:00:00", i * 86_400), { type }));
		await t.sync();
		const garminGroups = t.rows("SELECT DISTINCT sport FROM v_activities ORDER BY sport").map((r) => r.sport);
		assert.deepEqual(garminGroups, [...GROUPS].sort());
		// Strava's side: the names of the pairs, and a name the import has never seen.
		const stravaTypes = [...PAIRS.flatMap(([, , russian, english]) => [russian, english]), ...MORE.map(([, , strava]) => strava), "Что-то новое"];
		assert.deepEqual([...new Set(stravaTypes.map(stravaSport))].sort(), garminGroups);
		// And each side puts each of its types where the table above says.
		for (const [group, garmin, russian, english] of PAIRS) assert.deepEqual([t.one("SELECT sport FROM v_activities WHERE type = ?", garmin).sport, stravaSport(russian), stravaSport(english)], [group, group, group], group);
		for (const [group, garmin, strava] of MORE) assert.deepEqual([t.one("SELECT sport FROM v_activities WHERE type = ?", garmin).sport, stravaSport(strava)], [group, group], `${garmin} and ${strava}`);
	});

	it("make twins by overlap of the pairs that fall in the same group, and of the pairs with the catch-all group on one side that share half of the longer as well: every group of Strava's against every group of Garmin's", async () => {
		const t = setup();
		const OTHER = PAIRS.findIndex(([group]) => group === "other");
		// Day by day: Garmin's hour of one group, and Strava's recording of another (or the same), ten minutes into it:
		// 50 minutes, all of the shorter and most of the longer. Then the same with 25 minutes, under half of Garmin's hour.
		const day = (round: number, i: number, j: number) => plus("2026-01-01 06:00:00", ((round * PAIRS.length + i) * PAIRS.length + j) * 86_400);
		for (const round of [0, 1]) PAIRS.forEach(([, garmin], i) => PAIRS.forEach((_, j) => atGarmin(t.fake, 2000 + round * 100 + i * 10 + j, day(round, i, j), { type: garmin })));
		await t.sync();
		const list = [0, 1].flatMap((round) => PAIRS.flatMap((_, i) => PAIRS.map(([, , russian], j) => listed(9000 + round * 100 + i * 10 + j, plus(day(round, i, j), 600), { elapsed: round === 0 ? 3000 : 1500, type: russian }))));
		const s = t.importZip(archive(list));
		// The catch-all group names no sport, also when it is on both sides.
		const twin = (round: number, i: number, j: number) => (i === j && i !== OTHER) || (round === 0 && (i === OTHER || j === OTHER));
		assert.deepEqual(
			t.twins(),
			[0, 1].flatMap((round) => PAIRS.flatMap((_, i) => PAIRS.map((__, j) => [9000 + round * 100 + i * 10 + j, ...(twin(round, i, j) ? [2000 + round * 100 + i * 10 + j, "overlap"] : [null, null])]))),
		);
		// 50 minutes: each of the 7 groups with its own, and 6 + 6 with the catch-all group on one side. 25 minutes: the 6 named groups with their own.
		assert.deepEqual([s.strava!.sameAsGarmin, s.strava!.overlapGarmin, s.strava!.onlyInStrava], [0, 7 + 12 + 6, 98 - 25]);
		// What each side calls its group, pair by pair of the same group, is the same word.
		assert.deepEqual(
			t.rows("SELECT s.sport AS strava, a.sport AS garmin, a.type FROM strava_activity s JOIN v_activities a ON a.activity_id = s.garmin_activity_id WHERE s.strava_id < 9100 AND (s.strava_id - 9000) % 11 = 0 ORDER BY s.strava_id").map((r) => [r.strava, r.garmin, r.type]),
			PAIRS.map(([group, garmin]) => [group, group, garmin]),
		);
	});

	it("make twins of the other types and names of each group too", async () => {
		const t = setup();
		MORE.forEach(([, garmin], i) => atGarmin(t.fake, 3000 + i, plus("2026-03-01 06:00:00", i * 86_400), { type: garmin }));
		await t.sync();
		t.importZip(archive(MORE.map(([, , strava], i) => listed(9500 + i, plus("2026-03-01 06:10:00", i * 86_400), { elapsed: 3000, type: strava }))));
		assert.deepEqual(t.twins(), MORE.map((_, i) => [9500 + i, 3000 + i, "overlap"]));
		assert.deepEqual(t.rows("SELECT s.sport AS strava, a.sport AS garmin FROM strava_activity s JOIN v_activities a ON a.activity_id = s.garmin_activity_id ORDER BY s.strava_id").map((r) => [r.strava, r.garmin]), MORE.map(([group]) => [group, group]));
	});
});

describe("the twin of a Strava activity is said again", () => {
	it("by the next sync when the archive was imported before Garmin's list was there: no second import, every workout once, and status counts right", async () => {
		const t = setup();
		atGarmin(t.fake, 601, "2026-11-10 06:00:00", { type: "cycling" });
		// The watch measured no distance on this one; the phone recorded most of the same hour.
		atGarmin(t.fake, 602, "2026-11-11 06:00:00", { type: "cycling", meters: 0 });
		atGarmin(t.fake, 603, "2026-11-12 06:00:00", { meters: 8000 });
		const zip = archive([
			listed(8601, "2026-11-10 06:00:00", { meters: 30_000 }),
			listed(8602, "2026-11-11 06:10:00", { elapsed: 3000, meters: 21_500 }),
			listed(8603, "2021-04-24 08:25:00", { type: "Бег", meters: 5000 }),
		]);
		const workouts = () => t.rows("SELECT source, id, distance_km, strava_id FROM v_all_activities ORDER BY start_gmt");
		const total = () => t.one("SELECT count(*) AS workouts, round(sum(distance_km), 1) AS km FROM v_all_activities");

		// Garmin's list is not in the archive yet: every activity is Strava's alone, on UTC's clock.
		const first = t.importZip(zip, "strava.zip");
		assert.deepEqual(first.strava, { activities: 3, added: 3, changed: 0, sameAsGarmin: 0, overlapGarmin: 0, onlyInStrava: 3 });
		assert.deepEqual(t.rows("SELECT strava_id, start_local, garmin_activity_id, garmin_match FROM strava_activity ORDER BY strava_id"), [
			{ strava_id: 8601, start_local: "2026-11-10 06:00:00", garmin_activity_id: null, garmin_match: null },
			{ strava_id: 8602, start_local: "2026-11-11 06:10:00", garmin_activity_id: null, garmin_match: null },
			{ strava_id: 8603, start_local: "2021-04-24 08:25:00", garmin_activity_id: null, garmin_match: null },
		]);
		assert.deepEqual(total(), { workouts: 3, km: 56.5 });
		assert.equal(statusOfStrava(t.dir), "imported strava export: 3 activities, 3 of them only in Strava (last import 2026-11-26)");
		const listRows = () => t.rows("SELECT strava_id, start_gmt, type, sport, name, row_json, row_sha256, file_path, file_sha256, first_run, last_run FROM strava_activity ORDER BY strava_id");
		const asListed = listRows();

		// The sync lists Garmin's three: two of them are workouts Strava has too.
		await t.sync();
		assert.deepEqual(t.rows("SELECT strava_id, start_local, garmin_activity_id, garmin_match FROM strava_activity ORDER BY strava_id"), [
			{ strava_id: 8601, start_local: "2026-11-10 11:00:00", garmin_activity_id: 601, garmin_match: "same_start" },
			{ strava_id: 8602, start_local: "2026-11-11 11:10:00", garmin_activity_id: 602, garmin_match: "overlap" },
			{ strava_id: 8603, start_local: "2021-04-24 13:25:00", garmin_activity_id: null, garmin_match: null },
		]);
		assert.deepEqual(t.saidOfStrava(), ["Strava's list: 3 activities matched again with Garmin's list as it is now"]);
		// Four workouts, not six; and the ride the watch measured no distance for has the phone's at once.
		assert.deepEqual(workouts(), [
			{ source: "strava", id: 8603, distance_km: 5, strava_id: 8603 },
			{ source: "garmin", id: 601, distance_km: 10, strava_id: 8601 },
			{ source: "garmin", id: 602, distance_km: 21.5, strava_id: 8602 },
			{ source: "garmin", id: 603, distance_km: 8, strava_id: null },
		]);
		assert.deepEqual(total(), { workouts: 4, km: 44.5 });
		assert.equal(statusOfStrava(t.dir), "imported strava export: 3 activities, 1 of them only in Strava (last import 2026-11-26)");
		assert.deepEqual(listRows(), asListed, "the rows themselves are as the import left them");
		assert.equal(t.one("SELECT count(*) AS n FROM import_run").n, 1);

		// Importing the archive again finds nothing to put right, and a sync with nothing new says nothing.
		const second = t.importZip(zip, "strava.zip");
		assert.deepEqual(second.strava, { activities: 3, added: 0, changed: 0, sameAsGarmin: 1, overlapGarmin: 1, onlyInStrava: 1 });
		await t.sync();
		assert.deepEqual(t.saidOfStrava(), ["Strava's list: 3 activities matched again with Garmin's list as it is now"]);
		assert.deepEqual(total(), { workouts: 4, km: 44.5 });
	});

	it("by the next sync when Garmin's list no longer bears it out: an activity whose start was corrected there loses its twin, and gets it back when it is put right", async () => {
		const t = setup();
		atGarmin(t.fake, 601, "2026-11-10 06:00:00", { type: "cycling" });
		atGarmin(t.fake, 602, "2026-11-11 06:00:00", { type: "cycling" });
		await t.sync();
		t.importZip(archive([listed(8601, "2026-11-10 06:00:00"), listed(8602, "2026-11-11 06:10:00", { elapsed: 3000 }), listed(8603, "2021-04-24 08:25:00", { type: "Бег" })]), "strava.zip");
		assert.deepEqual(t.twins(), [[8601, 601, "same_start"], [8602, 602, "overlap"], [8603, null, null]]);
		assert.equal(statusOfStrava(t.dir), "imported strava export: 3 activities, 1 of them only in Strava (last import 2026-11-26)");

		// The start of the first one is corrected at Garmin by a day: it is no longer the workout Strava lists.
		const moved = t.fake.activities.find((a) => a.activityId === 601)!;
		Object.assign(moved, { startTimeGMT: "2026-11-09 06:00:00", startTimeLocal: "2026-11-09 11:00:00" });
		await t.sync();
		assert.deepEqual(t.twins(), [[8601, null, null], [8602, 602, "overlap"], [8603, null, null]]);
		assert.deepEqual(t.saidOfStrava(), ["Strava's list: 1 activities matched again with Garmin's list as it is now"]);
		assert.deepEqual(t.rows("SELECT source, id FROM v_all_activities WHERE start_gmt LIKE '2026-11-%' ORDER BY start_gmt"), [{ source: "garmin", id: 601 }, { source: "strava", id: 8601 }, { source: "garmin", id: 602 }]);
		assert.equal(statusOfStrava(t.dir), "imported strava export: 3 activities, 2 of them only in Strava (last import 2026-11-26)");

		// Six seconds beside Strava's start: with their hours it is the same ride, found by the overlap now.
		Object.assign(moved, { startTimeGMT: "2026-11-10 06:00:06", startTimeLocal: "2026-11-10 11:00:06" });
		await t.sync();
		assert.deepEqual(t.twins(), [[8601, 601, "overlap"], [8602, 602, "overlap"], [8603, null, null]]);
		assert.equal(t.one("SELECT count(*) AS n FROM import_run").n, 1, "all of it without another import");
	});

	it("by a sync that leaves everything else an import stored as it was: only the twin and the local start of a row change", async () => {
		const t = setup();
		const ride = makeFit(4, Date.parse("2026-11-10T06:00:00Z"), 7);
		t.fake.addActivity(611, "2026-11-10 11:00:00", { type: "road_biking", file: makeZip({ "611_ACTIVITY.fit": ride }) });
		t.fake.activities.at(-1)!.startTimeGMT = "2026-11-10 06:00:00";
		// Both exports, before the archive has ever synced.
		t.importZip(makeGarminExport({ uploaded: { "7.fit": ride }, activities: [{ activityId: 611, startTimeLocal: Date.parse("2026-11-10T11:00:00Z") }] }), "garmin.zip");
		t.importZip(archive([listed(8611, "2026-11-10 06:00:00", { file: "activities/8611.fit.gz" }), listed(8612, "2021-04-24 08:25:00")], { "activities/8611.fit.gz": gz(ride) }, { extra: { "shoes.csv": "Название обуви\nКроссовки\n" } }), "strava.zip");
		const imported = () => ({
			runs: t.rows("SELECT * FROM import_run ORDER BY id"),
			records: t.rows("SELECT * FROM export_record ORDER BY source, kind, sha256"),
			files: t.rows("SELECT * FROM export_file ORDER BY source, sha256"),
			list: t.rows("SELECT strava_id, start_gmt, type, sport, name, row_json, row_sha256, file_path, file_sha256, first_run, last_run FROM strava_activity ORDER BY strava_id"),
			kept: readdirSync(join(t.dir, "export")).sort(),
		});
		const before = imported();
		assert.deepEqual([before.runs.length, before.records.length, before.files.length, before.list.length, before.kept.length], [2, 4, 2, 2, 2]);
		const moving = () => t.rows("SELECT strava_id, start_local, garmin_activity_id, garmin_match FROM strava_activity ORDER BY strava_id");
		assert.deepEqual(moving(), [
			{ strava_id: 8611, start_local: "2026-11-10 06:00:00", garmin_activity_id: null, garmin_match: null },
			{ strava_id: 8612, start_local: "2021-04-24 08:25:00", garmin_activity_id: null, garmin_match: null },
		]);

		await t.sync({ everything: true });
		assert.deepEqual(moving(), [
			{ strava_id: 8611, start_local: "2026-11-10 11:00:00", garmin_activity_id: 611, garmin_match: "same_start" },
			{ strava_id: 8612, start_local: "2021-04-24 13:25:00", garmin_activity_id: null, garmin_match: null },
		]);
		assert.deepEqual(imported(), before);
	});

	it("by a sync that was stopped half way, too", async () => {
		const t = setup();
		atGarmin(t.fake, 621, "2026-11-10 06:00:00", { type: "cycling" });
		t.importZip(archive([listed(8621, "2026-11-10 06:00:00"), listed(8622, "2021-04-24 08:25:00")]));
		// Garmin lists the activities and then refuses the key.
		t.fake.fail = (call) => (call.path === "/usersummary-service/v2/dailysummaries" ? apiError(401, call.path) : undefined);
		const s = await t.run({ everything: true });
		assert.deepEqual([s.stoppedReason, s.steps.activity_list?.written], ["auth", 1]);
		assert.deepEqual(t.twins(), [[8621, 621, "same_start"], [8622, null, null]]);
		assert.deepEqual(t.rows("SELECT start_local FROM strava_activity ORDER BY strava_id").map((r) => r.start_local), ["2026-11-10 11:00:00", "2021-04-24 13:25:00"]);
		assert.deepEqual(t.saidOfStrava(), ["Strava's list: 2 activities matched again with Garmin's list as it is now"]);
	});

	it("or, when that fails, the sync says so in its log and ends as it would have: no row is left half matched", async () => {
		const t = setup();
		atGarmin(t.fake, 631, "2026-11-10 06:00:00", { type: "cycling" });
		atGarmin(t.fake, 632, "2026-11-11 06:00:00", { type: "cycling" });
		t.importZip(archive([listed(8631, "2026-11-10 06:00:00"), listed(8632, "2026-11-11 06:00:00")]));
		const stale = t.rows("SELECT * FROM strava_activity ORDER BY strava_id");
		// The second row cannot be written: the first one's new twin must not stay behind alone.
		t.db.exec("CREATE TEMP TRIGGER no_twin BEFORE UPDATE ON main.strava_activity WHEN NEW.strava_id = 8632 BEGIN SELECT RAISE(ABORT, 'this row was made to fail'); END");
		const s = await t.run();
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason, s.steps.activity_list?.written], [0, [], undefined, 2]);
		assert.equal(t.saidOfStrava().length, 1);
		assert.match(t.saidOfStrava()[0]!, /^Strava's list could not be matched again with Garmin's: .*this row was made to fail/);
		assert.deepEqual(t.rows("SELECT * FROM strava_activity ORDER BY strava_id"), stale);
		// The run is on record as finished, for any other reader of the archive as well.
		const reader = openArchive(t.dir, { readOnly: true });
		try {
			assert.deepEqual({ ...reader.prepare("SELECT count(*) AS runs, sum(finished_at IS NOT NULL) AS finished, sum(errors) AS errors FROM run").get() }, { runs: 1, finished: 1, errors: 0 });
			assert.deepEqual((reader.prepare("SELECT garmin_activity_id FROM strava_activity ORDER BY strava_id").all() as Record<string, unknown>[]).map((r) => r.garmin_activity_id), [null, null]);
		} finally {
			reader.close();
		}
		// With the obstacle gone the next sync does it.
		t.db.exec("DROP TRIGGER no_twin");
		await t.sync();
		assert.deepEqual(t.twins(), [[8631, 631, "same_start"], [8632, 632, "same_start"]]);
	});

	it("by every import for every row in the archive, also those of an older archive the newer one no longer lists; the import counts the rows of its own archive only", async () => {
		const t = setup();
		atGarmin(t.fake, 641, "2026-11-10 06:00:00", { type: "cycling" });
		atGarmin(t.fake, 642, "2026-11-11 06:00:00", { type: "cycling" });
		await t.sync();
		const b = listed(8642, "2026-11-11 06:10:00", { elapsed: 3000 });
		const first = t.importZip(archive([listed(8641, "2026-11-10 06:00:00"), b, listed(8644, "2021-04-24 08:25:00", { type: "Бег" })]), "older.zip");
		assert.deepEqual(first.strava, { activities: 3, added: 3, changed: 0, sameAsGarmin: 1, overlapGarmin: 1, onlyInStrava: 1 });
		const right = [[8641, 641, "same_start"], [8642, 642, "overlap"], [8644, null, null]];
		assert.deepEqual(t.twins(), right);
		const locals = () => t.rows("SELECT start_local FROM strava_activity ORDER BY strava_id").map((r) => r.start_local);
		const rightLocals = locals();
		assert.deepEqual(rightLocals, ["2026-11-10 11:00:00", "2026-11-11 11:10:00", "2021-04-24 13:25:00"]);
		// What a version of the program with another rule left behind: no twin where there is one, a twin where there is
		// none, and a start on another clock.
		t.db.exec("UPDATE strava_activity SET garmin_activity_id = NULL, garmin_match = NULL, start_local = start_gmt WHERE strava_id IN (8641, 8642)");
		t.db.exec("UPDATE strava_activity SET garmin_activity_id = 642, garmin_match = 'overlap', start_local = start_gmt WHERE strava_id = 8644");

		// The newer archive: the first and the last activity were deleted at Strava since, one is new.
		const second = t.importZip(archive([b, listed(8645, "2026-11-20 06:00:00")]), "newer.zip");
		assert.deepEqual(t.twins(), [...right, [8645, null, null]]);
		assert.deepEqual(locals(), [...rightLocals, "2026-11-20 11:00:00"]);
		assert.deepEqual(t.rows("SELECT strava_id, first_run, last_run FROM strava_activity ORDER BY strava_id").map((r) => [r.strava_id, r.first_run, r.last_run]), [[8641, 1, 1], [8642, 1, 2], [8644, 1, 1], [8645, 2, 2]]);
		// Of the two it lists: one overlaps, one is Strava's alone. The same-start twin of the older archive is not its business.
		assert.deepEqual(second.strava, { activities: 2, added: 1, changed: 0, sameAsGarmin: 0, overlapGarmin: 1, onlyInStrava: 1 });
		assert.deepEqual(second.checks, ["Strava lists 2 activities: 0 are in Garmin's list too (same start), 1 overlap a Garmin activity (recorded twice), 1 are only in Strava"]);
		assert.deepEqual(JSON.parse(t.one("SELECT summary_json FROM import_run WHERE id = 2").summary_json).strava, second.strava);
		// Status counts the whole list: four activities, two of them without a twin.
		assert.equal(statusOfStrava(t.dir), "imported strava export: 4 activities, 2 of them only in Strava (last import 2026-11-26)");
	});

	it("as the last write of an import, inside its transaction: when it fails nothing of the import is written and no copy of the archive is kept", async () => {
		const t = setup();
		atGarmin(t.fake, 661, "2026-11-10 06:00:00", { type: "cycling" });
		await t.sync();
		const zip = archive([listed(8661, "2026-11-10 06:00:00", { file: "activities/8661.gpx" }), listed(8662, "2021-04-24 08:25:00")], { "activities/8661.gpx": GPX("2026-11-10T06:00:00Z") });
		const before = t.everything();
		// The row that has a twin cannot be given it: the rows, the file, the run and the kept copy must not stay behind without it.
		t.db.exec("CREATE TEMP TRIGGER no_twin BEFORE UPDATE ON main.strava_activity WHEN NEW.garmin_activity_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'this row was made to fail'); END");
		assert.throws(() => t.importZip(zip, "strava.zip"), /this row was made to fail/);
		assert.equal(t.everything(), before);
		assert.ok(!t.db.isTransaction, "no transaction is left open");
		// Without the obstacle the same archive is the first import.
		t.db.exec("DROP TRIGGER no_twin");
		const s = t.importZip(zip, "strava.zip");
		assert.deepEqual([s.runId, s.strava], [1, { activities: 2, added: 2, changed: 0, sameAsGarmin: 1, overlapGarmin: 0, onlyInStrava: 1 }]);
		assert.deepEqual(t.twins(), [[8661, 661, "same_start"], [8662, null, null]]);
	});

	it("by rematchStrava, which gives the number of rows it changed: none when asked again, none where there is no list", async () => {
		const t = setup();
		assert.equal(rematchStrava(t.db), 0, "an archive without Strava's list");
		atGarmin(t.fake, 651, "2026-11-10 06:00:00", { type: "cycling" });
		atGarmin(t.fake, 652, "2026-11-11 06:00:00", { type: "cycling" });
		await t.sync();
		assert.equal(rematchStrava(t.db), 0, "Garmin's list and no Strava's");
		t.importZip(archive([listed(8651, "2026-11-10 06:00:00"), listed(8652, "2026-11-11 06:10:00", { elapsed: 3000 }), listed(8653, "2021-04-24 08:25:00"), listed(8654, "2021-04-25 08:25:00")]));
		const right = t.rows("SELECT * FROM strava_activity ORDER BY strava_id");
		assert.deepEqual(right.map((r) => [r.garmin_activity_id, r.garmin_match]), [[651, "same_start"], [652, "overlap"], [null, null], [null, null]]);
		assert.equal(rematchStrava(t.db), 0, "right after an import there is nothing left to say");

		// Three rows that say something else, each in one of the three columns.
		t.db.exec("UPDATE strava_activity SET garmin_activity_id = NULL, garmin_match = NULL WHERE strava_id = 8651");
		t.db.exec("UPDATE strava_activity SET garmin_match = 'same_start' WHERE strava_id = 8652");
		t.db.exec("UPDATE strava_activity SET start_local = '2021-04-24 08:25:00' WHERE strava_id = 8653");
		assert.equal(rematchStrava(t.db), 3);
		assert.deepEqual(t.rows("SELECT * FROM strava_activity ORDER BY strava_id"), right);
		assert.equal(rematchStrava(t.db), 0);
		// A twin Garmin's list does not have at all.
		t.db.exec("UPDATE strava_activity SET garmin_activity_id = 999, garmin_match = 'overlap' WHERE strava_id = 8654");
		assert.equal(rematchStrava(t.db), 1);
		assert.deepEqual(t.rows("SELECT * FROM strava_activity ORDER BY strava_id"), right);
		// The zone of the profile is another one now: every row moves, and then none.
		setMeta(t.db, "time_zone", "Asia/Kathmandu");
		assert.equal(rematchStrava(t.db), 4);
		assert.deepEqual(t.rows("SELECT strava_id, start_local, garmin_activity_id FROM strava_activity ORDER BY strava_id").map((r) => [r.strava_id, r.start_local, r.garmin_activity_id]), [
			[8651, "2026-11-10 11:45:00", 651],
			[8652, "2026-11-11 11:55:00", 652],
			[8653, "2021-04-24 14:10:00", null],
			[8654, "2021-04-25 14:10:00", null],
		]);
		assert.equal(rematchStrava(t.db), 0);
		assert.ok(!t.db.isTransaction, "it leaves no transaction open");
	});
});

describe("the time of a Strava activity", () => {
	it("start_gmt is the list's date, start_local the same moment on the clock of the profile's time zone", async () => {
		// Winter and summer: a zone that changes its clocks, one with a quarter of an hour in it, one a day ahead.
		const zones: [zone: string, january: string, july: string][] = [
			["America/New_York", "2022-01-14 22:30:00", "2022-07-14 23:30:00"],
			["Asia/Kathmandu", "2022-01-15 09:15:00", "2022-07-15 09:15:00"],
			["Pacific/Kiritimati", "2022-01-15 17:30:00", "2022-07-15 17:30:00"],
		];
		for (const [timeZone, january, july] of zones) {
			const t = setup({ timeZone });
			await t.sync();
			t.importZip(archive([listed(8701, "2022-01-15 03:30:00"), listed(8702, "2022-07-15 03:30:00")]));
			assert.deepEqual(
				t.rows("SELECT strava_id, start_gmt, start_local, day FROM v_strava_activities ORDER BY strava_id"),
				[
					{ strava_id: 8701, start_gmt: "2022-01-15 03:30:00", start_local: january, day: january.slice(0, 10) },
					{ strava_id: 8702, start_gmt: "2022-07-15 03:30:00", start_local: july, day: july.slice(0, 10) },
				],
				timeZone,
			);
			assert.deepEqual(t.rows("SELECT start_gmt, start_local FROM strava_activity ORDER BY strava_id"), [{ start_gmt: "2022-01-15 03:30:00", start_local: january }, { start_gmt: "2022-07-15 03:30:00", start_local: july }], timeZone);
		}
	});

	it("an evening in UTC is the next day from the profile's midnight on, to the second; without a zone in the archive the clock is UTC's until a sync brings the zone", async () => {
		// Tashkent is five hours ahead: its midnight is 19:00 UTC.
		const zip = archive([listed(8711, "2021-12-31 18:59:59", { type: "Бег" }), listed(8712, "2021-12-31 19:00:00", { type: "Бег" })]);
		const days = (t: ReturnType<typeof setup>) => ({
			list: t.rows("SELECT strava_id, start_gmt, start_local, day FROM v_strava_activities ORDER BY strava_id"),
			all: t.rows("SELECT id, start_local, day FROM v_all_activities ORDER BY id"),
		});
		const t = setup();
		t.importZip(zip, "strava.zip");
		assert.deepEqual(days(t), {
			list: [
				{ strava_id: 8711, start_gmt: "2021-12-31 18:59:59", start_local: "2021-12-31 18:59:59", day: "2021-12-31" },
				{ strava_id: 8712, start_gmt: "2021-12-31 19:00:00", start_local: "2021-12-31 19:00:00", day: "2021-12-31" },
			],
			all: [{ id: 8711, start_local: "2021-12-31 18:59:59", day: "2021-12-31" }, { id: 8712, start_local: "2021-12-31 19:00:00", day: "2021-12-31" }],
		});
		// The sync brings the profile's zone and says the local start of the stored rows again.
		await t.sync();
		const inTashkent = {
			list: [
				{ strava_id: 8711, start_gmt: "2021-12-31 18:59:59", start_local: "2021-12-31 23:59:59", day: "2021-12-31" },
				{ strava_id: 8712, start_gmt: "2021-12-31 19:00:00", start_local: "2022-01-01 00:00:00", day: "2022-01-01" },
			],
			all: [{ id: 8711, start_local: "2021-12-31 23:59:59", day: "2021-12-31" }, { id: 8712, start_local: "2022-01-01 00:00:00", day: "2022-01-01" }],
		};
		assert.deepEqual(days(t), inTashkent);
		// And an import after it goes by the same zone.
		t.importZip(zip, "strava.zip");
		assert.deepEqual(days(t), inTashkent);
	});

	it("moves with the profile's time zone: the next sync, or the next import, says start_local of every row again", async () => {
		const t = setup();
		await t.sync();
		const older = [listed(8721, "2022-01-15 03:30:00"), listed(8722, "2022-07-15 03:30:00"), listed(8723, "2021-12-31 19:00:00")];
		t.importZip(archive(older), "older.zip");
		const local = () => t.rows("SELECT strava_id, start_gmt, start_local, day FROM v_strava_activities ORDER BY strava_id").map((r) => [r.strava_id, r.start_gmt, r.start_local, r.day]);
		assert.deepEqual(local(), [
			[8721, "2022-01-15 03:30:00", "2022-01-15 08:30:00", "2022-01-15"],
			[8722, "2022-07-15 03:30:00", "2022-07-15 08:30:00", "2022-07-15"],
			[8723, "2021-12-31 19:00:00", "2022-01-01 00:00:00", "2022-01-01"],
		]);

		// The profile is set to New York's time at Garmin: the next sync is all it takes.
		t.fake.timeZone = "America/New_York";
		await t.sync();
		assert.deepEqual(local(), [
			[8721, "2022-01-15 03:30:00", "2022-01-14 22:30:00", "2022-01-14"],
			[8722, "2022-07-15 03:30:00", "2022-07-14 23:30:00", "2022-07-14"],
			[8723, "2021-12-31 19:00:00", "2021-12-31 14:00:00", "2021-12-31"],
		]);
		assert.deepEqual(t.saidOfStrava(), ["Strava's list: 3 activities matched again with Garmin's list as it is now"]);

		// The zone in the archive is another one than the rows were written by, and no sync has said them again:
		// an import does, also for the rows its archive does not list.
		setMeta(t.db, "time_zone", "Asia/Kathmandu");
		t.importZip(archive([older[1]!, listed(8724, "2022-07-16 03:30:00")]), "newer.zip");
		assert.deepEqual(local(), [
			[8721, "2022-01-15 03:30:00", "2022-01-15 09:15:00", "2022-01-15"],
			[8722, "2022-07-15 03:30:00", "2022-07-15 09:15:00", "2022-07-15"],
			[8723, "2021-12-31 19:00:00", "2022-01-01 00:45:00", "2022-01-01"],
			[8724, "2022-07-16 03:30:00", "2022-07-16 09:15:00", "2022-07-16"],
		]);
	});
});

describe("v_strava_activities", () => {
	it("takes every column from its own cell: a row whose every cell holds something else", async () => {
		const t = setup();
		atGarmin(t.fake, 880, "2023-08-09 21:04:05");
		await t.sync();
		// Every cell of the row has a number of its own; then the ones the archive reads get their values.
		const decoys: Cells = Object.fromEntries(Array.from({ length: 104 }, (_, i) => [i, `${9000 + i}.0`]));
		const row = cells({
			...decoys,
			[AT.id]: 8801,
			[AT.date]: ru("2023-08-09 21:04:05"),
			[AT.name]: "Каждая ячейка своя",
			[AT.type]: "Велосипед",
			[AT.shortMaxHr]: "158.0",
			[AT.gear]: "Gravel",
			[AT.file]: "activities/8801.gpx",
			[AT.elapsed]: "3000.0",
			[AT.moving]: "2790.0",
			[AT.distance]: "21504.4",
			[AT.avgSpeed]: "7.5",
			[AT.gain]: "250.5",
			[AT.maxHr]: "160.0",
			[AT.avgHr]: "131.0",
			[AT.avgPower]: "187.4",
			[AT.calories]: "610.0",
		});
		t.importZip(archive([row], { "activities/8801.gpx": GPX("2023-08-09T21:04:05Z") }));
		assert.deepEqual(t.rows("SELECT * FROM v_strava_activities"), [
			{
				strava_id: 8801,
				start_gmt: "2023-08-09 21:04:05",
				start_local: "2023-08-10 02:04:05",
				day: "2023-08-10",
				type: "Велосипед",
				sport: "cycling",
				name: "Каждая ячейка своя",
				distance_km: 21.504,
				// Strava has no timer: the moving time is its duration, the time from start to end stands beside it.
				duration_min: 46.5,
				elapsed_min: 50,
				moving_min: 46.5,
				avg_hr: 131,
				max_hr: 160,
				elevation_gain_m: 250.5,
				avg_speed_kmh: 27,
				avg_power_w: 187.4,
				calories: 610,
				gear: "Gravel",
				file_path: "activities/8801.gpx",
				garmin_activity_id: 880,
				garmin_match: "same_start",
			},
		]);
		// Strava writes every number as text; the view gives numbers to count with.
		const numbers = ["distance_km", "duration_min", "elapsed_min", "moving_min", "avg_hr", "max_hr", "elevation_gain_m", "avg_speed_kmh", "avg_power_w", "calories"];
		assert.deepEqual(t.one(`SELECT ${numbers.map((c) => `typeof(${c}) AS ${c}`).join(", ")} FROM v_strava_activities`), Object.fromEntries(numbers.map((c) => [c, "real"])));
		assert.deepEqual(t.one("SELECT sum(distance_km) AS km, max(avg_hr) + 1 AS hr, sum(calories) / 2 AS half FROM v_strava_activities"), { km: 21.504, hr: 132, half: 305 });
	});

	it("an empty cell is NULL and a zero is zero; max_hr falls back to the short column when the long one is empty", () => {
		const t = setup();
		const zeros = { [AT.elapsed]: "0.0", [AT.moving]: "0.0", [AT.distance]: "0.0", [AT.avgSpeed]: "0.0", [AT.gain]: "0.0", [AT.maxHr]: "0.0", [AT.avgHr]: "0.0", [AT.avgPower]: "0.0", [AT.calories]: "0.0" };
		t.importZip(
			archive([
				// Nothing but what every row has.
				cells({ [AT.id]: 8811, [AT.date]: ru("2023-08-11 06:00:00"), [AT.type]: "Тренировка" }),
				cells({ [AT.id]: 8812, [AT.date]: ru("2023-08-12 06:00:00"), [AT.name]: "Нули", [AT.type]: "Тренировка", ...zeros }),
				// The long column for the highest heart rate is empty in older rows; the short one has it.
				cells({ [AT.id]: 8813, [AT.date]: ru("2023-08-13 06:00:00"), [AT.name]: "Короткая", [AT.type]: "Бег", [AT.shortMaxHr]: "171.0", [AT.avgHr]: "140.0" }),
				cells({ [AT.id]: 8814, [AT.date]: ru("2023-08-14 06:00:00"), [AT.name]: "Обе", [AT.type]: "Бег", [AT.shortMaxHr]: "158.0", [AT.maxHr]: "160.0" }),
			]),
		);
		const columns = "strava_id, name, distance_km, duration_min, elapsed_min, moving_min, avg_hr, max_hr, elevation_gain_m, avg_speed_kmh, avg_power_w, calories, gear, file_path";
		const nothing = { distance_km: null, duration_min: null, elapsed_min: null, moving_min: null, avg_hr: null, max_hr: null, elevation_gain_m: null, avg_speed_kmh: null, avg_power_w: null, calories: null, gear: null, file_path: null };
		assert.deepEqual(t.rows(`SELECT ${columns} FROM v_strava_activities ORDER BY strava_id`), [
			{ strava_id: 8811, name: null, ...nothing },
			{ strava_id: 8812, name: "Нули", ...nothing, distance_km: 0, duration_min: 0, elapsed_min: 0, moving_min: 0, avg_hr: 0, max_hr: 0, elevation_gain_m: 0, avg_speed_kmh: 0, avg_power_w: 0, calories: 0 },
			{ strava_id: 8813, name: "Короткая", ...nothing, avg_hr: 140, max_hr: 171 },
			{ strava_id: 8814, name: "Обе", ...nothing, max_hr: 160 },
		]);
		assert.deepEqual(t.rows("SELECT strava_id, typeof(max_hr) AS max_hr FROM v_strava_activities ORDER BY strava_id").map((r) => r.max_hr), ["null", "real", "real", "real"]);
		// So an average leaves out the rows that have nothing, instead of counting them as zero.
		assert.deepEqual(t.one("SELECT count(avg_hr) AS n, avg(avg_hr) AS avg FROM v_strava_activities"), { n: 2, avg: 70 });
	});

	it("duration_min is the moving time, and the elapsed time where the moving cell is empty or zero; elapsed_min is cell 15 and moving_min cell 16, each as it stands", () => {
		const t = setup();
		const row = (id: number, elapsed: string, moving: string) => cells({ [AT.id]: id, [AT.date]: ru(plus("2023-08-20 06:00:00", (id - 8820) * 86_400)), [AT.type]: "Бег", [AT.elapsed]: elapsed, [AT.moving]: moving, [AT.shortElapsed]: "77777" });
		t.importZip(
			archive([
				row(8821, "3000.0", "2790.0"), // stops on the way
				row(8822, "3000.0", ""), // Strava gave no moving time
				row(8823, "3000.0", "0.0"), // a workout on the spot: Strava's moving time is 0
				row(8824, "3000.0", "0"),
				row(8825, "", "2790.0"),
				row(8826, "", ""),
				row(8827, "0.0", "0.0"),
				row(8828, "0.0", "606.0"),
				row(8829, "3000.0", "3000.0"),
			]),
		);
		assert.deepEqual(t.rows("SELECT strava_id, duration_min, elapsed_min, moving_min FROM v_strava_activities ORDER BY strava_id"), [
			{ strava_id: 8821, duration_min: 46.5, elapsed_min: 50, moving_min: 46.5 },
			{ strava_id: 8822, duration_min: 50, elapsed_min: 50, moving_min: null },
			{ strava_id: 8823, duration_min: 50, elapsed_min: 50, moving_min: 0 },
			{ strava_id: 8824, duration_min: 50, elapsed_min: 50, moving_min: 0 },
			{ strava_id: 8825, duration_min: 46.5, elapsed_min: null, moving_min: 46.5 },
			{ strava_id: 8826, duration_min: null, elapsed_min: null, moving_min: null },
			{ strava_id: 8827, duration_min: 0, elapsed_min: 0, moving_min: 0 },
			{ strava_id: 8828, duration_min: 10.1, elapsed_min: 0, moving_min: 10.1 },
			{ strava_id: 8829, duration_min: 50, elapsed_min: 50, moving_min: 50 },
		]);
		assert.deepEqual(t.one("SELECT round(sum(duration_min), 1) AS duration, round(sum(elapsed_min), 1) AS elapsed, round(sum(moving_min), 1) AS moving FROM v_strava_activities"), { duration: 303.1, elapsed: 250, moving: 153.1 });
	});
});

describe("v_all_activities", () => {
	it("has every Garmin activity once and a Strava activity only when it has no twin; two twins of one activity do not double it", async () => {
		const t = setup();
		atGarmin(t.fake, 401, "2026-09-01 06:00:00");
		atGarmin(t.fake, 402, "2026-09-02 06:00:00", { type: "cycling" });
		atGarmin(t.fake, 403, "2026-09-03 06:00:00");
		await t.sync();
		const s = t.importZip(
			archive([
				// The watch's upload and a phone's recording of the same run: both are twins of 401.
				listed(8415, "2026-09-01 06:00:00", { type: "Бег", meters: 10_000 }),
				listed(8411, "2026-09-01 06:10:00", { type: "Бег", elapsed: 3000, meters: 9_000 }),
				// Uploaded to Strava twice: both start with 402.
				listed(8422, "2026-09-02 06:00:00"),
				listed(8421, "2026-09-02 06:00:03"),
				listed(8430, "2026-09-04 06:00:00", { meters: 12_000, name: "Только в Strava" }),
			]),
		);
		assert.deepEqual(t.twins(), [[8411, 401, "overlap"], [8415, 401, "same_start"], [8421, 402, "same_start"], [8422, 402, "same_start"], [8430, null, null]]);
		assert.deepEqual([s.strava!.sameAsGarmin, s.strava!.overlapGarmin, s.strava!.onlyInStrava], [3, 1, 1]);
		const all = t.rows("SELECT source, id, day, sport, type, name, distance_km, duration_min, is_parent, parent_id, strava_id FROM v_all_activities ORDER BY start_gmt");
		// A Garmin row with two twins names one of them; which one is not laid down.
		assert.ok([8411, 8415].includes(all[0]!.strava_id) && [8421, 8422].includes(all[1]!.strava_id), JSON.stringify(all.map((r) => r.strava_id)));
		assert.deepEqual(all.map((r, i) => (i < 2 ? { ...r, strava_id: "one of its two" } : r)), [
			{ source: "garmin", id: 401, day: "2026-09-01", sport: "running", type: "running", name: "Бег", distance_km: 10, duration_min: 60, is_parent: 0, parent_id: null, strava_id: "one of its two" },
			{ source: "garmin", id: 402, day: "2026-09-02", sport: "cycling", type: "cycling", name: "Бег", distance_km: 10, duration_min: 60, is_parent: 0, parent_id: null, strava_id: "one of its two" },
			{ source: "garmin", id: 403, day: "2026-09-03", sport: "running", type: "running", name: "Бег", distance_km: 10, duration_min: 60, is_parent: 0, parent_id: null, strava_id: null },
			{ source: "strava", id: 8430, day: "2026-09-04", sport: "cycling", type: "Велосипед", name: "Только в Strava", distance_km: 12, duration_min: 60, is_parent: 0, parent_id: null, strava_id: 8430 },
		]);
		assert.equal(t.one("SELECT count(*) AS n FROM v_all_activities").n, t.one("SELECT count(*) AS n FROM v_activities").n + t.one("SELECT count(*) AS n FROM strava_activity WHERE garmin_activity_id IS NULL").n);
	});

	it("gives a Garmin row the distance of an overlapping Strava recording only when Garmin's own is zero or missing; never the distance of a same-start twin", async () => {
		const t = setup();
		// Rides on the watch, as the phone's recordings are: an overlap makes twins only within one sport.
		const ride = { type: "cycling" } as const;
		atGarmin(t.fake, 411, "2026-08-01 06:00:00", { ...ride, meters: 0 });
		atGarmin(t.fake, 412, "2026-08-02 06:00:00", { ...ride, meters: null });
		atGarmin(t.fake, 413, "2026-08-03 06:00:00", { ...ride, meters: 0 });
		atGarmin(t.fake, 414, "2026-08-04 06:00:00", { ...ride, meters: 10_000 });
		atGarmin(t.fake, 415, "2026-08-05 06:00:00", { ...ride, meters: 0 });
		atGarmin(t.fake, 416, "2026-08-06 06:00:00", { ...ride, meters: null });
		atGarmin(t.fake, 417, "2026-08-07 06:00:00", { ...ride, meters: 0 });
		atGarmin(t.fake, 418, "2026-08-08 06:00:00", { ...ride, meters: null });
		await t.sync();
		/** A phone's recording that starts ten minutes into the watch's hour and ends with it. */
		const phone = (id: number, day: string, meters: number | null) => listed(id, `${day} 06:10:00`, { elapsed: 3000, meters });
		t.importZip(
			archive([
				phone(8451, "2026-08-01", 21_500),
				phone(8452, "2026-08-02", 18_250),
				listed(8453, "2026-08-03 06:00:00", { meters: 12_000 }),
				phone(8454, "2026-08-04", 21_000),
				phone(8455, "2026-08-05", null),
				// As on the real data: the watch's own upload without a distance, and the phone's recording with one.
				listed(8457, "2026-08-07 06:00:00", { meters: 0 }),
				phone(8458, "2026-08-07", 34_900),
				listed(8459, "2026-08-08 06:00:00", { meters: 12_000 }),
			]),
		);
		assert.deepEqual(t.twins().map(([, garmin, match]) => [garmin, match]), [[411, "overlap"], [412, "overlap"], [413, "same_start"], [414, "overlap"], [415, "overlap"], [417, "same_start"], [417, "overlap"], [418, "same_start"]]);
		assert.deepEqual(t.rows("SELECT source, id, distance_km, duration_min FROM v_all_activities ORDER BY id"), [
			{ source: "garmin", id: 411, distance_km: 21.5, duration_min: 60 }, // zero at Garmin: the phone's
			{ source: "garmin", id: 412, distance_km: 18.25, duration_min: 60 }, // none at Garmin: the phone's
			{ source: "garmin", id: 413, distance_km: 0, duration_min: 60 }, // a same-start twin gives nothing
			{ source: "garmin", id: 414, distance_km: 10, duration_min: 60 }, // Garmin measured: Garmin's stands
			{ source: "garmin", id: 415, distance_km: 0, duration_min: 60 }, // the phone has none either: Garmin's zero stands
			{ source: "garmin", id: 416, distance_km: null, duration_min: 60 }, // no twin
			{ source: "garmin", id: 417, distance_km: 34.9, duration_min: 60 }, // of its two twins, the overlapping one's
			{ source: "garmin", id: 418, distance_km: null, duration_min: 60 }, // a same-start twin gives nothing
		]);
		// Each row says which Strava activity it is, whether or not that one gave its distance.
		assert.deepEqual(t.rows("SELECT id, strava_id FROM v_all_activities WHERE id <> 417 ORDER BY id").map((r) => [r.id, r.strava_id]), [[411, 8451], [412, 8452], [413, 8453], [414, 8454], [415, 8455], [416, null], [418, 8459]]);
		assert.ok([8457, 8458].includes(t.one("SELECT strava_id FROM v_all_activities WHERE id = 417").strava_id));
		// Garmin's own view is as Garmin has it.
		assert.deepEqual(t.rows("SELECT activity_id, distance_km FROM v_activities WHERE activity_id IN (411, 412, 417) ORDER BY 1"), [{ activity_id: 411, distance_km: 0 }, { activity_id: 412, distance_km: null }, { activity_id: 417, distance_km: 0 }]);
	});

	it("adds up over both sources: per sport with is_parent = 0, overall with parent_id IS NULL", async () => {
		const t = setup();
		atGarmin(t.fake, 500, "2026-10-10 04:00:00", { seconds: 780, meters: 5000, type: "multi_sport", isParent: true });
		atGarmin(t.fake, 501, "2026-10-10 04:00:00", { seconds: 655, meters: 3000, type: "running", parentId: 500 });
		atGarmin(t.fake, 502, "2026-10-10 04:11:40", { seconds: 80, meters: 2000, type: "cycling", parentId: 500 });
		atGarmin(t.fake, 503, "2026-10-11 04:00:00", { meters: 8000, type: "running" });
		await t.sync();
		t.importZip(
			archive([
				listed(8503, "2026-10-11 04:00:00", { type: "Бег", meters: 8000 }), // Garmin has it
				listed(8504, "2021-05-01 04:00:00", { type: "Бег", meters: 4000 }),
				listed(8505, "2021-05-02 04:00:00", { type: "Велосипед", meters: 30_000 }),
			]),
		);
		assert.equal(t.one("SELECT count(*) AS n FROM v_all_activities").n, 6);
		assert.deepEqual(t.rows("SELECT sport, count(*) AS n, round(sum(distance_km), 3) AS km FROM v_all_activities WHERE is_parent = 0 GROUP BY sport ORDER BY sport"), [
			{ sport: "cycling", n: 2, km: 32 }, // the leg and Strava's ride
			{ sport: "running", n: 3, km: 15 }, // the leg, Garmin's run, Strava's run
		]);
		assert.deepEqual(t.rows("SELECT source, count(*) AS n, round(sum(distance_km), 3) AS km FROM v_all_activities WHERE parent_id IS NULL GROUP BY source ORDER BY source"), [
			{ source: "garmin", n: 2, km: 13 }, // the multisport workout as a whole and the run
			{ source: "strava", n: 2, km: 34 },
		]);
		assert.deepEqual(t.one("SELECT count(*) AS n, round(sum(distance_km), 3) AS km FROM v_all_activities WHERE parent_id IS NULL"), { n: 4, km: 47 });
	});

	it("passes duration_min, elapsed_min and moving_min from both sources: Garmin's duration, elapsedDuration and movingDuration, and the three of Strava's own view", async () => {
		const t = setup();
		atGarmin(t.fake, 421, "2026-07-01 06:00:00", { seconds: 3000, clock: 3606, moving: 2700 });
		// A list that has neither the time on the clock nor a moving time for this one.
		atGarmin(t.fake, 422, "2026-07-02 06:00:00", { seconds: 1806, moving: null });
		await t.sync();
		t.importZip(
			archive([
				listed(8431, "2026-07-03 06:00:00", { elapsed: 3606, more: { [AT.moving]: "2790.0" } }),
				listed(8432, "2026-07-04 06:00:00", { elapsed: 3000 }), // no moving time: the elapsed time is its duration
				// Garmin has this one: its row is Garmin's, with Garmin's three numbers and none of these.
				listed(8421, "2026-07-01 06:00:00", { elapsed: 9999, more: { [AT.moving]: "1111.0" } }),
			]),
		);
		assert.deepEqual(t.rows("SELECT source, id, duration_min, elapsed_min, moving_min FROM v_all_activities ORDER BY start_gmt"), [
			{ source: "garmin", id: 421, duration_min: 50, elapsed_min: 60.1, moving_min: 45 },
			{ source: "garmin", id: 422, duration_min: 30.1, elapsed_min: null, moving_min: null },
			{ source: "strava", id: 8431, duration_min: 46.5, elapsed_min: 60.1, moving_min: 46.5 },
			{ source: "strava", id: 8432, duration_min: 50, elapsed_min: 50, moving_min: null },
		]);
		// The same three under the same names in the view of each source.
		assert.deepEqual(t.rows("SELECT activity_id AS id, duration_min, elapsed_min, moving_min FROM v_activities UNION ALL SELECT strava_id, duration_min, elapsed_min, moving_min FROM v_strava_activities WHERE garmin_activity_id IS NULL ORDER BY 1"), [
			{ id: 421, duration_min: 50, elapsed_min: 60.1, moving_min: 45 },
			{ id: 422, duration_min: 30.1, elapsed_min: null, moving_min: null },
			{ id: 8431, duration_min: 46.5, elapsed_min: 60.1, moving_min: 46.5 },
			{ id: 8432, duration_min: 50, elapsed_min: 50, moving_min: null },
		]);
		assert.deepEqual(Object.keys(t.one("SELECT * FROM v_all_activities LIMIT 1")), ["source", "id", "start_gmt", "start_local", "day", "sport", "type", "name", "distance_km", "duration_min", "elapsed_min", "moving_min", "avg_hr", "max_hr", "elevation_gain_m", "calories", "is_parent", "parent_id", "strava_id"]);
	});

	it("a total of duration_min does not change when the same workouts come from Garmin instead of Strava, as long as Garmin's timer and Strava's moving time agree", async () => {
		const t = setup();
		// Three workouts with stops in them: the timer and the moving time say the same, start to end took longer.
		const workouts: [garmin: number, strava: number, gmt: string, timer: number, clock: number][] = [
			[431, 8441, "2026-09-01 06:00:00", 1800, 2400],
			[432, 8442, "2026-09-02 06:00:00", 2790, 3000],
			[433, 8443, "2026-09-03 06:00:00", 3606, 9000],
		];
		for (const [garmin, , gmt, timer, clock] of workouts) atGarmin(t.fake, garmin, gmt, { seconds: timer, clock, moving: timer });
		t.importZip(archive(workouts.map(([, strava, gmt, timer, clock]) => listed(strava, gmt, { elapsed: clock, more: { [AT.moving]: timer.toFixed(1) } }))));
		const total = () => t.one("SELECT group_concat(DISTINCT source) AS source, count(*) AS n, round(sum(duration_min), 1) AS duration, round(sum(elapsed_min), 1) AS elapsed, round(sum(moving_min), 1) AS moving FROM v_all_activities");
		// Before the watch's list is in the archive the three are Strava's rows.
		assert.deepEqual(total(), { source: "strava", n: 3, duration: 136.6, elapsed: 240, moving: 136.6 });
		// After the sync they are Garmin's, and every total is what it was.
		await t.sync();
		assert.deepEqual(total(), { source: "garmin", n: 3, duration: 136.6, elapsed: 240, moving: 136.6 });
		// Side by side, twin by twin.
		assert.deepEqual(
			t.rows("SELECT a.activity_id, a.duration_min AS garmin, s.duration_min AS strava, a.elapsed_min AS garmin_elapsed, s.elapsed_min AS strava_elapsed FROM v_strava_activities s JOIN v_activities a ON a.activity_id = s.garmin_activity_id ORDER BY 1"),
			[
				{ activity_id: 431, garmin: 30, strava: 30, garmin_elapsed: 40, strava_elapsed: 40 },
				{ activity_id: 432, garmin: 46.5, strava: 46.5, garmin_elapsed: 50, strava_elapsed: 50 },
				{ activity_id: 433, garmin: 60.1, strava: 60.1, garmin_elapsed: 150, strava_elapsed: 150 },
			],
		);
	});
});

describe("a newer archive from Strava", () => {
	it("updates a renamed activity and counts it as changed, keeps one that is gone, adds a new one; first_run and last_run say which import saw what", () => {
		const t = setup();
		const files = { "activities/a.gpx": GPX("2023-09-01T05:00:00Z"), "activities/c.gpx": GPX("2023-09-03T05:00:00Z") };
		const older = [
			listed(8901, "2023-09-01 05:00:00", { file: "activities/a.gpx" }),
			listed(8902, "2023-09-02 05:00:00", { name: "Старое имя" }),
			listed(8903, "2023-09-03 05:00:00", { file: "activities/c.gpx", name: "Потом удалена" }),
		];
		const first = t.importZip(archive(older, files), "september.zip");
		assert.deepEqual([first.runId, first.strava!.added, first.strava!.changed, first.records.activities], [1, 3, 0, { seen: 3, added: 3 }]);

		t.clock.t += 30 * 86_400_000;
		const renamed = listed(8902, "2023-09-02 05:00:00", { name: "Новое имя" });
		const newer = [older[0]!, renamed, listed(8904, "2023-10-04 05:00:00", { file: "activities/d.gpx", name: "Новая" })];
		const second = t.importZip(archive(newer, { "activities/a.gpx": files["activities/a.gpx"], "activities/d.gpx": GPX("2023-10-04T05:00:00Z") }, { extra: { "bikes.csv": "Название велосипеда,Марка велосипеда\nGravel,Giant\nRoad,Other\n" } }), "october.zip");
		assert.equal(second.runId, 2);
		assert.deepEqual(second.strava, { activities: 3, added: 1, changed: 1, sameAsGarmin: 0, overlapGarmin: 0, onlyInStrava: 3 });
		assert.deepEqual(second.records, { activities: { seen: 3, added: 1 }, "activities.csv header": { seen: 1, added: 0 }, "bikes.csv": { seen: 1, added: 1 } });
		assert.deepEqual(second.files, { seen: 2, added: 1, byKind: { gpx: 2 } });
		assert.deepEqual(t.rows("SELECT strava_id, name, first_run, last_run FROM strava_activity ORDER BY strava_id"), [
			{ strava_id: 8901, name: "Тренировка 8901", first_run: 1, last_run: 2 },
			{ strava_id: 8902, name: "Новое имя", first_run: 1, last_run: 2 },
			{ strava_id: 8903, name: "Потом удалена", first_run: 1, last_run: 1 },
			{ strava_id: 8904, name: "Новая", first_run: 2, last_run: 2 },
		]);
		// The changed row is the newer archive's, cell for cell; the one that is gone is the older archive's.
		assert.deepEqual(JSON.parse(t.one("SELECT row_json FROM strava_activity WHERE strava_id = 8902").row_json), renamed);
		assert.deepEqual(JSON.parse(t.one("SELECT row_json FROM strava_activity WHERE strava_id = 8903").row_json), older[2]);
		assert.deepEqual(t.rows("SELECT strava_id, name FROM v_strava_activities ORDER BY strava_id").map((r) => r.name), ["Тренировка 8901", "Новое имя", "Потом удалена", "Новая"]);
		assert.deepEqual(t.rows("SELECT id FROM v_all_activities ORDER BY id").map((r) => r.id), [8901, 8902, 8903, 8904]);
		// The files and what is kept beside the list go the same way.
		assert.deepEqual(t.rows("SELECT path, first_run, last_run FROM export_file ORDER BY path"), [
			{ path: "activities/a.gpx", first_run: 1, last_run: 2 },
			{ path: "activities/c.gpx", first_run: 1, last_run: 1 },
			{ path: "activities/d.gpx", first_run: 2, last_run: 2 },
		]);
		assert.deepEqual(t.rows("SELECT kind, first_run, last_run FROM export_record ORDER BY kind, first_run"), [
			{ kind: "activities.csv header", first_run: 1, last_run: 2 },
			{ kind: "bikes.csv", first_run: 1, last_run: 1 },
			{ kind: "bikes.csv", first_run: 2, last_run: 2 },
		]);
		// Each archive is kept, under the day it was imported.
		assert.match(first.keptAs, /^export\/strava-export-2026-11-26-[0-9a-f]{8}\.zip$/);
		assert.match(second.keptAs, /^export\/strava-export-2026-12-26-[0-9a-f]{8}\.zip$/);
		assert.deepEqual(readdirSync(join(t.dir, "export")).sort(), [first.keptAs.slice(7), second.keptAs.slice(7)]);
		assert.deepEqual(t.rows("SELECT id, source, file_name, started_at FROM import_run ORDER BY id"), [
			{ id: 1, source: "strava_export", file_name: first.keptAs.slice(7), started_at: "2026-11-26T08:00:00.000Z" },
			{ id: 2, source: "strava_export", file_name: second.keptAs.slice(7), started_at: "2026-12-26T08:00:00.000Z" },
		]);
	});
});

describe("what is stored beside Strava's list", () => {
	it("the header as Strava wrote it, and the lists of bikes and shoes", () => {
		const t = setup();
		// Names twice, as in the real header, and one with spaces around it: nothing is tidied.
		const header = STRAVA_HEADER_RU.map((name, i) => (i === 40 ? "  Колонка с пробелами " : name));
		assert.equal(header.filter((name) => name === "Общее время").length, 2);
		const s = t.importZip(archive([listed(9101, "2023-11-01 05:00:00")], {}, { header, extra: { "shoes.csv": 'Название обуви,Марка обуви,Модель\n"Кроссовки, старые",Brand,"Модель ""А"""\n' } }));
		assert.deepEqual(s.records, { activities: { seen: 1, added: 1 }, "activities.csv header": { seen: 1, added: 1 }, "bikes.csv": { seen: 1, added: 1 }, "shoes.csv": { seen: 1, added: 1 } });
		assert.deepEqual(
			t.rows("SELECT source, kind, day, payload, first_run, last_run FROM export_record ORDER BY kind").map((r) => ({ ...r, payload: JSON.parse(r.payload) })),
			[
				{ source: "strava_export", kind: "activities.csv header", day: null, payload: header, first_run: 1, last_run: 1 },
				{ source: "strava_export", kind: "bikes.csv", day: null, payload: [["Название велосипеда", "Марка велосипеда"], ["Gravel", "Giant"]], first_run: 1, last_run: 1 },
				{ source: "strava_export", kind: "shoes.csv", day: null, payload: [["Название обуви", "Марка обуви", "Модель"], ["Кроссовки, старые", "Brand", 'Модель "А"']], first_run: 1, last_run: 1 },
			],
		);
		assert.deepEqual(t.rows("SELECT kind, records FROM v_export_coverage WHERE source = 'strava_export' ORDER BY kind"), [{ kind: "activities.csv header", records: 1 }, { kind: "bikes.csv", records: 1 }, { kind: "shoes.csv", records: 1 }]);
	});

	it("nothing of followers, comments, logins, media or the profile; a file the list does not name is left too", () => {
		const t = setup();
		const others: Record<string, string> = {
			"followers.csv": "Follower\nMARK-OF-A-FOLLOWER\n",
			"following.csv": "Following\nMARK-OF-A-FOLLOWED\n",
			"comments.csv": "Comment Date,Comment\n2023-11-01,MARK-OF-A-COMMENT\n",
			"logins.csv": "IP Address,Login Source\nMARK-OF-A-LOGIN,Web\n",
			"media.csv": "Media Filename,Media Caption\nmedia/2.jpg,MARK-OF-A-CAPTION\n",
			"media/2.jpg": "MARK-OF-A-PICTURE",
			"profile.csv": "Email Address,First Name\nMARK-OF-THE-PROFILE@example.com,MARK-OF-A-NAME\n",
			"profile.jpg": "MARK-OF-A-FACE",
			"messaging.json": '[{"text": "MARK-OF-A-MESSAGE"}]',
			"contacts.csv": "Contact\nMARK-OF-A-CONTACT\n",
			"clubs/1.json": '{"name": "MARK-OF-A-CLUB"}',
			"activities/unlisted.gpx": GPX("1999-09-09T09:09:09Z"),
		};
		const s = t.importZip(archive([listed(9111, "2023-11-01 05:00:00", { file: "activities/9111.gpx" })], { "activities/9111.gpx": GPX("2023-11-01T05:00:00Z") }, { extra: others }));
		// The kit's archive has a picture of its own in media/.
		assert.deepEqual(s.leftInZip, { "followers.csv": 1, "following.csv": 1, "comments.csv": 1, "logins.csv": 1, "media.csv": 1, "media/": 2, "profile.csv": 1, "profile.jpg": 1, "messaging.json": 1, "contacts.csv": 1, "clubs/": 1, "activities/": 1 });
		assert.deepEqual(t.rows("SELECT DISTINCT kind FROM export_record ORDER BY kind").map((r) => r.kind), ["activities.csv header", "bikes.csv"]);
		assert.deepEqual(t.rows("SELECT path, created_gmt FROM export_file"), [{ path: "activities/9111.gpx", created_gmt: "2023-11-01 05:00:00" }]);
		const stored = t.everything();
		assert.ok(stored.includes("9111") && stored.includes("Gravel"), "what was imported is in there");
		for (const mark of ["MARK-OF", "example.com", "A person", "not a picture", "1999-09-09", "unlisted"]) assert.ok(!stored.includes(mark), `${mark} is nowhere in the database`);
	});
});

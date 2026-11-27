// Round 7 on the import side, by the rules of review7/changes7.md (1 to 3), through runImport and
// the functions themselves:
//   - which Garmin activity is the twin of a Strava one when several may be: the larger share,
//     counted the way the threshold counts it (of the shorter one for two named sports, of the
//     longer one with the catch-all group 'other' on a side), of equal shares the one nearest in
//     length. Through an import, the sync of the fake Garmin and v_all_activities for a multisport
//     workout, and twinOf itself at the edges of the ranking;
//   - the day of a personal record set on a trip: a moment written the Java way that is the moment
//     one of the sync's daily summaries began (wellnessChronology.startTimestampGmt, its first 19
//     characters) is that summary's day; any other moment keeps round 6's rule (the profile's clock,
//     or GMT without a time zone); a record about an activity the archive has takes the activity's
//     own day first; only the API's daily summaries count, so an import made before the first sync
//     gets round 6's rule and importing again after a sync moves the days;
//   - the kept copy: the clean-up of half-written copies passes over the file being imported, and
//     when this run's .partial cannot be made because something lies under that name (EEXIST),
//     nothing is removed; any other failure of the write still removes this run's .partial. Also
//     when the file being imported is named in another case than the disk has it, on a file system
//     that ignores case (D7-1 in review7/tests-import7.md, fixed after round 7's checks).
// What the suite pinned before is not asserted again here: the twinOf cases of
// test/imports-strava.test.ts (a same start, the threshold of half the shorter, one candidate inside
// a longer one at the bound, three in a row, ties among named ones) and the multisport and plain
// workout cases of test/round6.test.ts; the personal record days of test/round6.test.ts; the stale
// .partial files, links at the .partial name and failing writes of test/round6-cli.test.ts and
// test/imports-cli.test.ts.
// Exports are built in memory with test/export-kit.ts; Garmin is test/fake-garmin.ts, whose
// profile is in Asia/Tashkent: five hours ahead of GMT all year. Every archive lives in a temp
// folder of its own; the command line runs fenced into it, on a fixed clock, without a network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DB_FILE, getMeta, openArchive } from "../src/db.ts";
import { ImportRefused, type ImportSummary, runImport, twinOf } from "../src/imports.ts";
import { runSync } from "../src/sync.ts";
import { sha256 } from "../src/util.ts";
import { makeGarminExport, makeStravaExport, type StravaRow, stravaDateRu } from "./export-kit.ts";
import { FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, "src", "cli.ts");
const NO_NETWORK = join(ROOT, "test", "no-network.mjs");
/** The moment every import here takes for "now": the name of a kept copy carries its day. */
const NOW = "2026-11-26T08:00:00Z";
const DAY = NOW.slice(0, 10);

const cleanups: (() => void)[] = [];
afterEach(() => {
	// Every one of them runs, also when one before it fails.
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
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round7-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * An archive in a temp folder (data/ beside inbox/, where the zips to import are put), with a fake
 * Garmin account behind it and a clock that moves only when the code sleeps.
 */
function bench() {
	const base = tempDir();
	const dir = join(base, "data");
	const inbox = join(base, "inbox");
	mkdirSync(inbox);
	const db = openArchive(dir);
	cleanups.push(() => db.close());
	const exportDir = join(dir, "export");
	const clock = { t: Date.parse(NOW) };
	const fake = new FakeGarmin();
	/** What the syncs of the test wrote to their log. */
	const said: string[] = [];
	/** A sync on the test's clock that has to go well; by default the two steps an import of Strava's archive builds on. */
	const sync = async (only = ["snapshots", "activity_list"]) => {
		const s = await runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000, only, log: (line) => said.push(line) });
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason], [0, [], undefined], "the sync behind the test went well");
	};
	/** Imports the file at `file` as it lies, on NOW. */
	const importFile = (file: string): ImportSummary => runImport({ db, dataDir: dir, file, now: () => new Date(NOW) });
	let n = 0;
	/** Puts the zip into the inbox, the way a browser leaves a download, and imports it. */
	const importZip = (zip: Buffer): ImportSummary => {
		const file = join(inbox, `export-${++n}.zip`);
		writeFileSync(file, zip);
		return importFile(file);
	};
	// Copies with an ordinary prototype, so rows compare equal to objects written out in a test.
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	/** Every row of every table: what "nothing was written" is judged by. */
	const tables = () => {
		const names = rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name as string);
		return JSON.stringify(names.map((name) => [name, rows(`SELECT * FROM ${name}`).map((r) => JSON.stringify(r)).sort()]));
	};
	/** What lies in data/export. */
	const kept = () => (existsSync(exportDir) ? readdirSync(exportDir).sort() : []);
	return { base, dir, inbox, exportDir, db, clock, fake, said, sync, importFile, importZip, rows, one, tables, kept };
}
type Bench = ReturnType<typeof bench>;

/** `seconds` after a moment written "YYYY-MM-DD HH:MM:SS" (UTC), written the same way. */
const plus = (gmt: string, seconds: number) => new Date(Date.parse(`${gmt.replace(" ", "T")}Z`) + seconds * 1000).toISOString().slice(0, 19).replace("T", " ");

// ---- 1. the twin: the larger share, counted as the threshold counts it ---------------------------

/**
 * An activity in Garmin's list. It starts at `gmt` (UTC) on a watch that shows Tashkent's time and
 * takes `seconds` from start to end, on the timer and on the clock alike.
 */
function atGarmin(fake: FakeGarmin, id: number, gmt: string, o: { seconds: number; meters: number; type: string; isParent?: boolean; parentId?: number }) {
	fake.addActivity(id, plus(gmt, 5 * 3600), { type: o.type, distance: o.meters });
	const a = fake.activities.at(-1)!;
	Object.assign(a, { startTimeGMT: gmt, duration: o.seconds, elapsedDuration: o.seconds });
	if (o.isParent) a.isParent = true;
	if (o.parentId !== undefined) a.parentId = o.parentId;
	return a;
}

/** Garmin's list has the indoor bike among the rides, as the real list of types does. */
const withIndoorBike = (fake: FakeGarmin) => fake.activityTypes.push({ key: "indoor_cycling", parent: "cycling" });

/**
 * As Garmin lists a multisport workout of an hour and a half that began at `gmt`: the parent (of no
 * sport, so of the catch-all group), a run of 30 minutes and 6 km, then an hour on an indoor bike
 * that measured no distance. The parent's length and distance are its legs' added up.
 */
function runThenIndoorBike(fake: FakeGarmin, id: number, gmt: string) {
	atGarmin(fake, id, gmt, { seconds: 5400, meters: 6000, type: "multi_sport", isParent: true });
	atGarmin(fake, id + 1, gmt, { seconds: 1800, meters: 6000, type: "running", parentId: id });
	atGarmin(fake, id + 2, plus(gmt, 1800), { seconds: 3600, meters: 0, type: "indoor_cycling", parentId: id });
}

/** The same the other way round, a brick: first the hour on the indoor bike, then the run. The bike is most of the whole. */
function indoorBikeThenRun(fake: FakeGarmin, id: number, gmt: string) {
	atGarmin(fake, id, gmt, { seconds: 5400, meters: 6000, type: "multi_sport", isParent: true });
	atGarmin(fake, id + 1, gmt, { seconds: 3600, meters: 0, type: "indoor_cycling", parentId: id });
	atGarmin(fake, id + 2, plus(gmt, 3600), { seconds: 1800, meters: 6000, type: "running", parentId: id });
}

/** An activity of Strava's list that starts at `gmt` (UTC). "Тренировка" is Strava's plain workout, of the catch-all group. */
const listed = (id: number, gmt: string, type: string, elapsedSeconds: number, distanceMeters: number): StravaRow => ({ id, date: stravaDateRu(`${gmt.replace(" ", "T")}Z`), name: `${type} ${id}`, type, elapsedSeconds, distanceMeters });

/** The twin of a Strava activity at Garmin, and how it was found. */
const twinIn = (t: Bench, stravaId: number) => {
	const r = t.one("SELECT garmin_activity_id, garmin_match FROM strava_activity WHERE strava_id = ?", stravaId);
	return [r.garmin_activity_id, r.garmin_match];
};
/** The list of all workouts on a day of the profile's clock. */
const allOn = (t: Bench, day: string) => t.rows("SELECT source, id, sport, distance_km, is_parent, strava_id FROM v_all_activities WHERE day = ? ORDER BY id", day);
/** Totals per sport on that day, as v_all_activities is meant to be added up: legs, not parents. */
const perSportOn = (t: Bench, day: string) => t.rows("SELECT sport, round(sum(distance_km), 3) AS km FROM v_all_activities WHERE day = ? AND is_parent = 0 GROUP BY sport ORDER BY sport", day);

describe("the twin of a Strava activity in a multisport workout, through an import and the sync: of several Garmin activities that may be its twin, the larger share counted as the threshold counts it", () => {
	it("a ride at Strava that starts 30 s before the indoor bike leg and lies inside the multisport parent is the bike leg's twin, not the parent's: cycling in v_all_activities has the ride's 30 km", async () => {
		const t = bench();
		withIndoorBike(t.fake);
		const start = "2026-10-10 04:00:00";
		runThenIndoorBike(t.fake, 100, start);
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, sport, is_parent FROM v_activities ORDER BY 1"), [
			{ activity_id: 100, sport: "other", is_parent: 1 },
			{ activity_id: 101, sport: "running", is_parent: 0 },
			{ activity_id: 102, sport: "cycling", is_parent: 0 },
		]);
		// The bike computer was started half a minute before the watch's lap press: 3600 s, of which 3570 lie in the
		// bike leg (the share of the shorter, 0.992, for two rides) and all lie in the parent, which is 5400 s long
		// (the share of the longer, 0.667, with the catch-all group on a side).
		const s = t.importZip(makeStravaExport([listed(9001, plus(start, 1770), "Велосипед", 3600, 30_000)]));
		assert.deepEqual(twinIn(t, 9001), [102, "overlap"]);
		assert.deepEqual(s.strava, { activities: 1, added: 1, changed: 0, sameAsGarmin: 0, overlapGarmin: 1, onlyInStrava: 0 });
		assert.deepEqual(allOn(t, "2026-10-10"), [
			{ source: "garmin", id: 100, sport: "other", distance_km: 6, is_parent: 1, strava_id: null },
			{ source: "garmin", id: 101, sport: "running", distance_km: 6, is_parent: 0, strava_id: null },
			{ source: "garmin", id: 102, sport: "cycling", distance_km: 30, is_parent: 0, strava_id: 9001 },
		]);
		assert.deepEqual(perSportOn(t, "2026-10-10"), [
			{ sport: "cycling", km: 30 },
			{ sport: "running", km: 6 },
		]);
		// The next sync says the twin again by the same rule: nothing moves.
		await t.sync();
		assert.deepEqual(twinIn(t, 9001), [102, "overlap"]);
		assert.deepEqual(t.said.filter((line) => line.startsWith("Strava's list")), [], "no row was matched again");
	});

	it("a plain workout at Strava that starts 10 s after a multisport workout and covers the rest of it, and 10 s beyond, is the parent's twin, not its last leg's: the indoor bike leg keeps its 0 km", async () => {
		const t = bench();
		withIndoorBike(t.fake);
		const start = "2026-10-11 04:00:00";
		runThenIndoorBike(t.fake, 110, start);
		await t.sync();
		// 5400 s from 10 s in: 5390 s of the parent's 5400, and all of the bike leg's 3600 (two thirds of the recording).
		t.importZip(makeStravaExport([listed(9002, plus(start, 10), "Тренировка", 5400, 36_000)]));
		assert.deepEqual(twinIn(t, 9002), [110, "overlap"]);
		assert.deepEqual(allOn(t, "2026-10-11"), [
			{ source: "garmin", id: 110, sport: "other", distance_km: 6, is_parent: 1, strava_id: 9002 },
			{ source: "garmin", id: 111, sport: "running", distance_km: 6, is_parent: 0, strava_id: null },
			{ source: "garmin", id: 112, sport: "cycling", distance_km: 0, is_parent: 0, strava_id: null },
		]);
		assert.deepEqual(perSportOn(t, "2026-10-11"), [
			{ sport: "cycling", km: 0 },
			{ sport: "running", km: 6 },
		]);
	});

	it("a plain workout at Strava that copies the first leg of a multisport workout, a leg that is most of the parent, 30 s late, is that leg's twin, not the parent's", async () => {
		const t = bench();
		withIndoorBike(t.fake);
		const start = "2026-10-12 04:00:00";
		indoorBikeThenRun(t.fake, 120, start);
		await t.sync();
		// 3600 s from 30 s in: 3570 s of the bike leg's 3600, and all of it inside the parent's 5400 (two thirds of the parent).
		t.importZip(makeStravaExport([listed(9003, plus(start, 30), "Тренировка", 3600, 30_000)]));
		assert.deepEqual(twinIn(t, 9003), [121, "overlap"]);
		assert.deepEqual(allOn(t, "2026-10-12"), [
			{ source: "garmin", id: 120, sport: "other", distance_km: 6, is_parent: 1, strava_id: null },
			{ source: "garmin", id: 121, sport: "cycling", distance_km: 30, is_parent: 0, strava_id: 9003 },
			{ source: "garmin", id: 122, sport: "running", distance_km: 6, is_parent: 0, strava_id: null },
		]);
	});
});

describe("twinOf at the edges of the ranking", () => {
	const T = Date.parse("2026-11-01T06:00:00Z");
	/** A Garmin activity as the rule sees it: it starts `after` seconds after T and takes `seconds` from start to end. */
	const g = (id: number, after: number, seconds: number, sport: string) => ({ id, start: T + after * 1000, seconds, sport });
	/** An activity of Strava's list as the rule sees it. */
	const s = (after: number, elapsed: number, sport: string) => ({ start: T + after * 1000, elapsed, sport });
	const overlap = (id: number) => ({ id, match: "overlap" });
	/** The twin among these candidates, the same whichever order the list gives them in. */
	const twinAmong = (strava: ReturnType<typeof s>, candidates: ReturnType<typeof g>[], what: string) => {
		const asListed = twinOf(strava, candidates);
		assert.deepEqual(twinOf(strava, [...candidates].reverse()), asListed, `${what}: the order of the list decides nothing`);
		return asListed;
	};

	it("a named candidate is ranked by the share of the shorter and one of the catch-all group by the share of the longer, whatever the other share would say and whichever comes first in the list", () => {
		// A multisport workout: the parent (catch-all group) 5400 s, a run of 1800 s, an indoor ride of 3600 s.
		const multi = [g(100, 0, 5400, "other"), g(101, 0, 1800, "running"), g(102, 1800, 3600, "cycling")];
		// A ride from 30 s before the bike leg: 0.992 of the leg (the shorter), all of itself in the parent but 0.667 of the parent (the longer).
		assert.deepEqual(twinAmong(s(1770, 3600, "cycling"), multi, "a ride inside the parent"), overlap(102));
		// A plain workout from 10 s in to 10 s past the end: 0.998 of the parent; all of the bike leg, but 0.667 of itself, the longer.
		assert.deepEqual(twinAmong(s(10, 5400, "other"), multi, "a plain workout over the whole"), overlap(100));
		// A brick: the indoor ride of 3600 s first, then the run. A plain workout of 3600 s from 30 s in: 0.992 of the
		// ride (equal lengths), all of itself in the parent but 0.667 of the parent.
		const brick = [g(120, 0, 5400, "other"), g(121, 0, 3600, "cycling"), g(122, 3600, 1800, "running")];
		assert.deepEqual(twinAmong(s(30, 3600, "other"), brick, "a plain copy of the first leg"), overlap(121));
		// The same shape with every part of the catch-all group, as a multisport of two plain legs: 790 s, 650 s and 140 s.
		const plain = [g(130, 0, 790, "other"), g(131, 0, 650, "other"), g(132, 650, 140, "other")];
		assert.deepEqual(twinAmong(s(30, 650, "other"), plain, "a plain copy of a plain first leg"), overlap(131));
		// A ride of 1000 s: a ride of 2000 s around it has all of the shorter (1.0, though only half of the longer);
		// a plain workout of 1100 s around it has all of the shorter as well, but counts 0.909 of the longer.
		// The ride's own sport, ranked by the shorter, comes first, though the other is far nearer in length.
		assert.deepEqual(twinAmong(s(0, 1000, "cycling"), [g(1, -500, 2000, "cycling"), g(2, -50, 1100, "other")], "a ride and a plain workout around it"), overlap(1));
	});

	it("two candidates of the Strava activity's own sport are ranked by the share of the shorter, also where the share of the longer says otherwise", () => {
		// Inside a ride of 1000 s a ride of 500 s (all of it; half of the longer) and across its end one of 1000 s (700 s, 0.7 of either).
		assert.deepEqual(twinAmong(s(0, 1000, "cycling"), [g(1, 100, 500, "cycling"), g(2, 300, 1000, "cycling")], "two rides"), overlap(1));
		// A run of 1000 s inside a run of 3000 s (all of the shorter, a third of the longer) and across the end of one of 1000 s (0.6).
		assert.deepEqual(twinAmong(s(0, 1000, "running"), [g(1, -1000, 3000, "running"), g(2, 400, 1000, "running")], "two runs"), overlap(1));
	});

	it("of equal shares counted that way the one nearest in length, also where the shares of the shorter differ; of those equally near the first of the list", () => {
		// A plain workout of 4000 s. Inside it one of 3000 s (all of the shorter, 0.75 of the longer), and one of 4800 s
		// over its last 3600 s (0.9 of the shorter, 0.75 of the longer): equal, and the second is the nearer in length.
		assert.deepEqual(twinAmong(s(0, 4000, "other"), [g(1, 500, 3000, "other"), g(2, 400, 4800, "other")], "two plain ones"), overlap(2));
		// A ride of 4000 s. A ride of 4000 s that shares 3000 s of it (0.75 of the shorter) and a plain workout of 4800 s
		// that shares 3600 s (0.75 of the longer, 0.9 of the shorter): equal, and the ride is the nearer in length.
		assert.deepEqual(twinAmong(s(0, 4000, "cycling"), [g(1, 1000, 4000, "cycling"), g(2, 400, 4800, "other")], "a ride and a plain workout"), overlap(1));
		// A ride of 2000 s that shares 1500 s (0.75 of the shorter) and the same plain workout: equal, and the plain one is the nearer.
		assert.deepEqual(twinAmong(s(0, 4000, "cycling"), [g(1, 2500, 2000, "cycling"), g(2, 400, 4800, "other")], "a short ride and a plain workout"), overlap(2));
		// Equal shares and equally near, 800 s shorter and 800 s longer: the first of the list.
		const near = (first: ReturnType<typeof g>, second: ReturnType<typeof g>) => [twinOf(s(0, 4000, "cycling"), [first, second]), twinOf(s(0, 4000, "cycling"), [second, first])];
		// A ride of 3200 s that shares 2400 s (0.75 of the shorter) and a plain workout of 4800 s that shares 3600 s (0.75 of the longer).
		assert.deepEqual(near(g(1, 1600, 3200, "cycling"), g(2, 400, 4800, "other")), [overlap(1), overlap(2)]);
		// Two plain workouts of 4800 s, over the start and over the end of a plain one of 4000 s.
		const plainBoth = (first: ReturnType<typeof g>, second: ReturnType<typeof g>) => [twinOf(s(0, 4000, "other"), [first, second]), twinOf(s(0, 4000, "other"), [second, first])];
		assert.deepEqual(plainBoth(g(1, 400, 4800, "other"), g(2, -1200, 4800, "other")), [overlap(1), overlap(2)]);
	});

	it("who may be a twin is as before: with the catch-all group on a side exactly half of the longer is enough and a second less is not, also where Garmin's activity lies inside Strava's recording or the two only partly overlap", () => {
		const pairs: [strava: string, garmin: string][] = [
			["other", "other"],
			["other", "cycling"],
			["cycling", "other"],
			["cycling", "cycling"],
		];
		for (const [strava, garmin] of pairs) {
			const named = strava !== "other" && garmin !== "other";
			const what = `${strava} at Strava, ${garmin} at Garmin`;
			// Garmin's 1000 s inside Strava's recording: of 2000 s exactly half of the longer, of 2001 s less.
			assert.deepEqual(twinOf(s(0, 2000, strava), [g(1, 500, 1000, garmin)]), overlap(1), `${what}: inside a recording twice as long`);
			assert.deepEqual(twinOf(s(0, 2001, strava), [g(1, 500, 1000, garmin)]), named ? overlap(1) : undefined, `${what}: inside a recording a second longer than that`);
			// Strava's 1000 s and Garmin's 1200 s over its end: 600 s shared, 0.6 of the shorter and half of the longer; 599 s less.
			assert.deepEqual(twinOf(s(0, 1000, strava), [g(1, 400, 1200, garmin)]), overlap(1), `${what}: half of the longer shared`);
			assert.deepEqual(twinOf(s(0, 1000, strava), [g(1, 401, 1200, garmin)]), named ? overlap(1) : undefined, `${what}: a second less`);
			// Strava's 1200 s and Garmin's 1000 s over its end: the same the other way round.
			assert.deepEqual(twinOf(s(0, 1200, strava), [g(1, 600, 1000, garmin)]), overlap(1), `${what}: half of Strava's longer recording shared`);
			assert.deepEqual(twinOf(s(0, 1200, strava), [g(1, 601, 1000, garmin)]), named ? overlap(1) : undefined, `${what}: a second less of it`);
		}
		// One that falls a second short is passed over, also when it comes first and the other is no nearer in length.
		assert.deepEqual(twinOf(s(0, 1000, "other"), [g(1, 401, 1200, "other"), g(2, 400, 1200, "cycling")]), overlap(2));
	});
});

// ---- 2. the day of a personal record set on a trip ------------------------------------------------

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A moment written as Garmin's export writes prStartTimeGMT, the way Java prints a moment in GMT: "Sat Feb 07 15:00:00 GMT 2026". */
function java(iso: string): string {
	const d = new Date(iso);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} GMT ${d.getUTCFullYear()}`;
}

/** The moment local midnight began `day` on a clock `offset` hours ahead of GMT, as the API writes it: "2026-02-07T15:00:00.0". */
const midnightOf = (day: string, offset: number) => `${new Date(Date.parse(`${day}T00:00:00Z`) - offset * 3600_000).toISOString().slice(0, 19)}.0`;

/** A day of the API's daily summaries. `chronology` is its wellnessChronology as it stands (left out when undefined). */
function summaryOf(fake: FakeGarmin, day: string, chronology: Record<string, unknown> | undefined) {
	fake.daily.set(day, { calendarDate: day, movement: { steps: { value: 31_000, goal: 7000, distanceInMeters: 24_000 } }, ...(chronology === undefined ? {} : { wellnessChronology: chronology }) });
}
/** A day of the daily summaries as the API writes them: begun at local midnight on a clock `offset` hours ahead of GMT. */
const summaryAt = (fake: FakeGarmin, day: string, offset: number) =>
	summaryOf(fake, day, { startTimestampGmt: midnightOf(day, offset), startTimestampLocal: `${day}T00:00:00.0`, totalDurationInMillis: 86_400_000 });

/**
 * At home in Tashkent (five hours ahead of GMT) on 5 and 6 February 2026, then three days on a clock
 * nine hours ahead (7, 8 and 9 February; each began at 15:00 GMT the evening before, which is 20:00
 * on the profile's clock), and home again on the 10th (which began at 19:00 GMT on the 9th).
 */
function trip(fake: FakeGarmin) {
	for (const day of ["2026-02-05", "2026-02-06"]) summaryAt(fake, day, 5);
	for (const day of ["2026-02-07", "2026-02-08", "2026-02-09"]) summaryAt(fake, day, 9);
	summaryAt(fake, "2026-02-10", 5);
}

/** A personal record as Garmin's export writes it, set at `at` (ISO, UTC): of a day when `activityId` is 0, else about that activity. */
const record = (id: number, at: string, type: string, activityId = 0) => ({ personalRecordId: id, activityId, value: 30_000 + id, prStartTimeGMT: java(at), personalRecordType: type, createdDate: "2026-02-20", current: true, confirmed: true });
/** [personalRecordId, day] of every personal record in the archive. */
const recordDays = (t: Bench) => t.rows("SELECT json_extract(payload, '$.personalRecordId') AS id, day FROM export_record WHERE kind = 'personalRecord' ORDER BY 1").map((r) => [r.id, r.day]);

describe("the day of a personal record set on a trip", () => {
	it("a record written at the moment one of the sync's daily summaries began has that summary's day: east of the profile's zone the day after the profile's clock; any other moment keeps the profile's clock", async () => {
		const t = bench();
		trip(t.fake);
		await t.sync(["snapshots", "daily_summary"]);
		assert.equal(getMeta(t.db, "time_zone"), "Asia/Tashkent", "the fake profile's zone");
		assert.deepEqual(
			t.rows("SELECT day, json_extract(payload, '$.wellnessChronology.startTimestampGmt') AS began FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL ORDER BY day").map((r) => [r.day, r.began]),
			[
				["2026-02-05", "2026-02-04T19:00:00.0"],
				["2026-02-06", "2026-02-05T19:00:00.0"],
				["2026-02-07", "2026-02-06T15:00:00.0"],
				["2026-02-08", "2026-02-07T15:00:00.0"],
				["2026-02-09", "2026-02-08T15:00:00.0"],
				["2026-02-10", "2026-02-09T19:00:00.0"],
			],
			"the sync stored the daily summaries as the API wrote them",
		);
		t.importZip(
			makeGarminExport({
				personalRecords: [
					// Midnight on the trip's clock, each the moment a daily summary began.
					record(1, "2026-02-07T15:00:00Z", "Most Steps in a Day"),
					record(2, "2026-02-08T15:00:00Z", "Most Steps in a Week"),
					record(3, "2026-02-06T15:00:00Z", "Longest Goal Streak"),
					// A second after and a second before: no daily summary began then.
					record(4, "2026-02-07T15:00:01Z", "Most Steps in a Day"),
					record(5, "2026-02-07T14:59:59Z", "Most Steps in a Day"),
					// Midnight on the profile's clock, while no day began there.
					record(6, "2026-02-06T19:00:00Z", "Most Steps in a Day"),
					// Home again: the profile's midnight is when that day began.
					record(7, "2026-02-09T19:00:00Z", "Most Steps in a Month"),
					// About an activity the archive does not have, at a moment a daily summary began.
					record(8, "2026-02-08T15:00:00Z", "Farthest Run", 999),
				],
			}),
		);
		assert.deepEqual(recordDays(t), [
			[1, "2026-02-08"],
			[2, "2026-02-09"],
			[3, "2026-02-07"],
			[4, "2026-02-07"],
			[5, "2026-02-07"],
			[6, "2026-02-07"],
			[7, "2026-02-10"],
			[8, "2026-02-09"],
		]);
		assert.deepEqual(t.rows("SELECT first_day, last_day, records FROM v_export_coverage WHERE kind = 'personalRecord'"), [{ first_day: "2026-02-07", last_day: "2026-02-10", records: 8 }]);
	});

	it("without a time zone in the archive a moment a daily summary began at still has that summary's day, and any other moment its GMT day", async () => {
		const t = bench();
		trip(t.fake);
		// The daily summaries, and no profile yet.
		await t.sync(["daily_summary"]);
		assert.equal(getMeta(t.db, "time_zone"), undefined);
		assert.equal(t.one("SELECT count(*) AS n FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL").n, 6);
		t.importZip(
			makeGarminExport({
				personalRecords: [
					record(1, "2026-02-07T15:00:00Z", "Most Steps in a Day"),
					record(4, "2026-02-07T15:00:01Z", "Most Steps in a Day"),
					record(6, "2026-02-06T19:00:00Z", "Most Steps in a Day"),
					record(7, "2026-02-09T19:00:00Z", "Most Steps in a Month"),
				],
			}),
		);
		assert.deepEqual(recordDays(t), [
			[1, "2026-02-08"],
			[4, "2026-02-07"],
			[6, "2026-02-06"],
			[7, "2026-02-10"],
		]);
	});

	it("a record about an activity the archive has takes that activity's own local day, also when its moment is the one a daily summary began at; a record of a day at the same moment takes the summary's day", async () => {
		const t = bench();
		trip(t.fake);
		// A run that began at 15:00 GMT on 7 February, on a watch showing a clock three hours ahead: 18:00 on the 7th.
		t.fake.addActivity(301, "2026-02-07 18:00:00");
		t.fake.activities.at(-1)!.startTimeGMT = "2026-02-07 15:00:00";
		await t.sync(["snapshots", "activity_list", "daily_summary"]);
		assert.deepEqual(t.rows("SELECT activity_id, start_local, start_gmt FROM activity"), [{ activity_id: 301, start_local: "2026-02-07 18:00:00", start_gmt: "2026-02-07 15:00:00" }]);
		t.importZip(
			makeGarminExport({
				personalRecords: [
					record(11, "2026-02-07T15:00:00Z", "Fastest 5K", 301),
					record(12, "2026-02-07T15:00:00Z", "Most Steps in a Day"),
					// A best effort ten minutes into the run.
					record(13, "2026-02-07T15:10:00Z", "Fastest 1K", 301),
				],
			}),
		);
		assert.deepEqual(recordDays(t), [
			[11, "2026-02-07"],
			[12, "2026-02-08"],
			[13, "2026-02-07"],
		]);
	});

	it("a daily summary whose startTimestampGmt is missing, null, a number, true, an object, a list or text written another way is not used; text of the form counts by its first 19 characters, with or without what follows the seconds", async () => {
		const t = bench();
		// Days of a trip nine hours ahead of GMT, each of which began at 15:00 GMT the day before.
		const began = (day: string) => midnightOf(day, 9);
		const odd: [day: string, chronology: Record<string, unknown> | undefined][] = [
			["2026-03-02", { totalDurationInMillis: 86_400_000 }],
			["2026-03-03", { startTimestampGmt: null }],
			["2026-03-04", { startTimestampGmt: Date.parse(`${began("2026-03-04").slice(0, 19)}Z`) }],
			["2026-03-05", { startTimestampGmt: true }],
			["2026-03-06", { startTimestampGmt: { value: began("2026-03-06") } }],
			["2026-03-07", { startTimestampGmt: [began("2026-03-07")] }],
			["2026-03-08", { startTimestampGmt: began("2026-03-08").replace("T", " ") }],
			["2026-03-09", undefined],
			// Text of the form: as it stands, without the tenth of a second, and with milliseconds and a Z.
			["2026-03-10", { startTimestampGmt: began("2026-03-10") }],
			["2026-03-11", { startTimestampGmt: began("2026-03-11").slice(0, 19) }],
			["2026-03-12", { startTimestampGmt: `${began("2026-03-12").slice(0, 19)}.000Z` }],
		];
		for (const [day, chronology] of odd) summaryOf(t.fake, day, chronology);
		await t.sync(["snapshots", "daily_summary"]);
		assert.equal(t.one("SELECT count(*) AS n FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL").n, odd.length);
		// For each day a record of a day at the moment it began: 15:00 GMT the day before, 20:00 on the profile's clock.
		t.importZip(makeGarminExport({ personalRecords: odd.map(([day], i) => record(i + 1, `${began(day).slice(0, 19)}Z`, "Most Steps in a Day")) }));
		assert.deepEqual(recordDays(t), [
			[1, "2026-03-01"],
			[2, "2026-03-02"],
			[3, "2026-03-03"],
			[4, "2026-03-04"],
			[5, "2026-03-05"],
			[6, "2026-03-06"],
			[7, "2026-03-07"],
			[8, "2026-03-08"],
			[9, "2026-03-10"],
			[10, "2026-03-11"],
			[11, "2026-03-12"],
		]);
	});

	it("an export imported before any sync gets round 6's rule; imported again after a sync that brought the daily summaries, the days they began; the export's own daily records do not count, and the records stay as they were", async () => {
		const t = bench();
		trip(t.fake);
		const zip = makeGarminExport({
			personalRecords: [
				record(1, "2026-02-07T15:00:00Z", "Most Steps in a Day"),
				// Midnight on the profile's clock: the 8th there, still the 7th in GMT.
				record(2, "2026-02-07T19:00:00Z", "Most Steps in a Day"),
				record(3, "2026-02-07T15:00:01Z", "Most Steps in a Day"),
			],
			// The export's own record of each day says when it began too. Only the API's daily summaries count.
			uds: ["2026-02-07", "2026-02-08"].map((calendarDate) => ({ calendarDate, totalSteps: 31_000, wellnessStartTimeGmt: midnightOf(calendarDate, 9), wellnessStartTimeLocal: `${calendarDate}T00:00:00.0` })),
		});
		const stored = () => t.rows("SELECT kind, sha256, payload, first_run FROM export_record ORDER BY kind, sha256");
		const coverage = () => t.one("SELECT first_day, last_day FROM v_export_coverage WHERE kind = 'personalRecord'");

		t.importZip(zip);
		const first = stored();
		assert.deepEqual(recordDays(t), [
			[1, "2026-02-07"],
			[2, "2026-02-07"],
			[3, "2026-02-07"],
		], "no zone and no daily summary yet: the GMT days");
		assert.deepEqual(coverage(), { first_day: "2026-02-07", last_day: "2026-02-07" });

		await t.sync(["snapshots"]);
		assert.deepEqual(t.importZip(zip).records.personalRecord, { seen: 3, added: 0 });
		assert.deepEqual(recordDays(t), [
			[1, "2026-02-07"],
			[2, "2026-02-08"],
			[3, "2026-02-07"],
		], "the zone, and no daily summary yet: the profile's days");

		await t.sync(["daily_summary"]);
		assert.deepEqual(t.importZip(zip).records.personalRecord, { seen: 3, added: 0 });
		assert.deepEqual(recordDays(t), [
			[1, "2026-02-08"],
			[2, "2026-02-08"],
			[3, "2026-02-07"],
		], "the daily summaries: the day that began at the moment");
		assert.deepEqual(coverage(), { first_day: "2026-02-07", last_day: "2026-02-08" });
		assert.deepEqual(stored(), first, "the same records, as they were first stored");
		assert.deepEqual(t.rows("SELECT day FROM export_record WHERE kind = 'UDSFile' ORDER BY day").map((r) => r.day), ["2026-02-07", "2026-02-08"]);
	});
});

// ---- 3. the kept copy and the file being imported --------------------------------------------------

/** The names an import on NOW gives the copy of this zip: the final one, and the one it is written under first. */
const namesOf = (source: "garmin" | "strava", zip: Uint8Array) => {
	const final = `${source}-export-${DAY}-${sha256(Buffer.from(zip)).slice(0, 8)}.zip`;
	return { final, partial: `${final}.partial` };
};
const mode = (path: string) => statSync(path).mode & 0o777;
/** A small Garmin export of its own. */
const garminZip = () => makeGarminExport({ uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }] });
/** A small Strava archive of its own. */
const stravaZip = () => makeStravaExport([{ id: 9101, date: stravaDateRu("2026-11-20T06:00:00Z"), elapsedSeconds: 3600, distanceMeters: 25_000 }]);
/** What another import left half written: a name of this program's, of another day and another export. */
const STALE = "strava-export-2021-06-15-12345678.zip.partial";

/** The file as it is now, to tell later that it is the same file, untouched: where it lies, its bytes and its mode. */
function fileAsItIs(path: string) {
	const stat = lstatSync(path);
	return { regular: stat.isFile(), ino: stat.ino, size: stat.size, mode: stat.mode & 0o777, sha256: sha256(readFileSync(path)) };
}

/** Whether the temp folder's file system takes a name in capitals for the same name in small letters, as macOS's own does. */
const IGNORES_CASE = (() => {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round7-case-"));
	try {
		writeFileSync(join(dir, "name"), "");
		return existsSync(join(dir, "NAME"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
})();

describe("the kept copy: the clean-up of half-written copies passes over the file being imported", () => {
	it("the export being imported that lies in data/export under a name of this program's half-written copies, of another day or of another export, stays there byte for byte; the copy is kept under its final name, and half-written copies that are other files are removed, one with the same bytes too", () => {
		const zip = garminZip();
		const { final, partial } = namesOf("garmin", zip);
		const hash = final.slice(-12, -4);
		const names = [
			"garmin-export-2020-01-01-deadbeef.zip.partial", // another day, another export
			`garmin-export-${DAY}-0badc0de.zip.partial`, // this day, another export
			`garmin-export-2020-01-01-${hash}.zip.partial`, // another day, this export
			`strava-export-${DAY}-${hash}.zip.partial`, // the name Strava's archive of this hash would have
		];
		// Another file with the very bytes of this export, left by an import of it that was stopped on another day.
		const sameBytes = `garmin-export-2019-12-31-${hash}.zip.partial`;
		for (const name of names) {
			assert.ok(![partial, sameBytes, STALE].includes(name), "not this run's own name, nor one of the others");
			const t = bench();
			mkdirSync(t.exportDir, { recursive: true });
			const given = join(t.exportDir, name);
			writeFileSync(given, zip);
			chmodSync(given, 0o644);
			writeFileSync(join(t.exportDir, STALE), "half of another export");
			writeFileSync(join(t.exportDir, sameBytes), zip);
			const before = fileAsItIs(given);

			const s = t.importFile(given);
			assert.equal(s.keptAs, `export/${final}`, name);
			assert.deepEqual(fileAsItIs(given), before, `${name}: the file that was imported is still there, as it was`);
			assert.ok(readFileSync(given).equals(zip), `${name}: byte for byte`);
			const copy = join(t.exportDir, final);
			assert.ok(lstatSync(copy).isFile() && readFileSync(copy).equals(zip), `${name}: the copy is a file of its own with the export's bytes`);
			assert.equal(mode(copy), 0o600, name);
			assert.deepEqual(t.kept(), [final, name].sort(), `${name}: the half-written copies of other imports are gone, the one with the same bytes too`);
			assert.deepEqual(t.rows("SELECT file_name, finished_at IS NOT NULL AS finished FROM import_run"), [{ file_name: final, finished: 1 }], name);
		}
	});

	it("the same when the export is given by a link elsewhere that leads to it; and an entry of data/export under such a name that is a link to the export being imported stays as well", () => {
		const zip = garminZip();
		const { final } = namesOf("garmin", zip);
		const name = "garmin-export-2020-01-01-deadbeef.zip.partial";

		// The export lies in data/export under a half-written copy's name; it is given by a link in the inbox.
		const t = bench();
		mkdirSync(t.exportDir, { recursive: true });
		const lying = join(t.exportDir, name);
		writeFileSync(lying, zip);
		const link = join(t.inbox, "export.zip");
		symlinkSync(lying, link);
		const before = fileAsItIs(lying);
		assert.equal(t.importFile(link).keptAs, `export/${final}`);
		assert.deepEqual(fileAsItIs(lying), before, "the file the link leads to is still there, as it was");
		assert.ok(lstatSync(link).isSymbolicLink() && readlinkSync(link) === lying, "and so is the link");
		assert.deepEqual(t.kept(), [final, name].sort());
		assert.ok(readFileSync(join(t.exportDir, final)).equals(zip));

		// The export is the download; data/export holds a link to it under a half-written copy's name.
		const u = bench();
		mkdirSync(u.exportDir, { recursive: true });
		const download = join(u.inbox, "export.zip");
		writeFileSync(download, zip);
		const toIt = join(u.exportDir, name);
		symlinkSync(download, toIt);
		assert.equal(u.importFile(download).keptAs, `export/${final}`);
		assert.ok(lstatSync(toIt).isSymbolicLink() && readlinkSync(toIt) === download, "the link to the export being imported stays");
		assert.ok(readFileSync(download).equals(zip));
		assert.deepEqual(u.kept(), [final, name].sort());
	});

	it(
		"the same where the path is spelled in another case than the disk has it, on a file system that takes both spellings for one file: the export's own name in capitals, the data folder in capitals on the path given, or the data folder given in capitals",
		{ skip: IGNORES_CASE ? false : "this file system tells a name in capitals from the same name in small letters" },
		() => {
			const zip = garminZip();
			const { final } = namesOf("garmin", zip);
			const name = "garmin-export-2020-01-01-deadbeef.zip.partial";
			for (const spelled of ["its own name in capitals", "the data folder in capitals on the path given", "the data folder given in capitals"] as const) {
				const t = bench();
				mkdirSync(t.exportDir, { recursive: true });
				const lying = join(t.exportDir, name);
				writeFileSync(lying, zip);
				const before = fileAsItIs(lying);
				const capitals = join(t.base, "DATA");
				const file = spelled === "its own name in capitals" ? join(t.exportDir, name.toUpperCase()) : spelled === "the data folder in capitals on the path given" ? join(capitals, "export", name) : lying;
				const dataDir = spelled === "the data folder given in capitals" ? capitals : t.dir;
				assert.equal(runImport({ db: t.db, dataDir, file, now: () => new Date(NOW) }).keptAs, `export/${final}`, spelled);
				assert.ok(readdirSync(t.exportDir).includes(name), `${spelled}: the export being imported is still there under its own name`);
				assert.deepEqual(fileAsItIs(lying), before, `${spelled}: as it was`);
			}
		},
	);

	it("when the database writes fail after the copy was made, the export being imported is still there byte for byte and the copy made for the import is taken away again; once the disk is in order the same file imports", () => {
		const zip = garminZip();
		const { final } = namesOf("garmin", zip);
		const name = "garmin-export-2020-01-01-deadbeef.zip.partial";
		for (const through of ["its own path", "a link elsewhere"] as const) {
			const t = bench();
			mkdirSync(t.exportDir, { recursive: true });
			const lying = join(t.exportDir, name);
			writeFileSync(lying, zip);
			const given = through === "a link elsewhere" ? join(t.inbox, "export.zip") : lying;
			if (given !== lying) symlinkSync(lying, given);
			const before = fileAsItIs(lying);
			const rows = t.tables();
			// The last write of the import fails, as on a full disk.
			t.db.exec("CREATE TEMP TRIGGER the_test_fails_the_import BEFORE UPDATE ON main.import_run BEGIN SELECT RAISE(ABORT, 'the disk is full, says the test'); END");

			assert.throws(() => t.importFile(given), /the disk is full, says the test/, through);
			assert.ok(!t.db.isTransaction, `${through}: no transaction is left open`);
			assert.deepEqual(fileAsItIs(lying), before, `${through}: the export is still there, as it was`);
			assert.deepEqual(t.kept(), [name], `${through}: the copy made for the import is gone, and nothing else is left`);
			assert.equal(t.tables(), rows, `${through}: no row was written`);

			t.db.exec("DROP TRIGGER the_test_fails_the_import");
			assert.equal(t.importFile(given).keptAs, `export/${final}`, through);
			assert.deepEqual(fileAsItIs(lying), before, through);
			assert.deepEqual(t.kept(), [final, name].sort(), through);
		}
	});

	it("an export that lies at this run's own .partial name, the same day and the same hash: the import is refused with 'the export cannot be kept in ...' and the file is left as it was; nothing is written", () => {
		for (const [source, zip] of [
			["garmin", garminZip()],
			["strava", stravaZip()],
		] as const) {
			const t = bench();
			const { partial } = namesOf(source, zip);
			mkdirSync(t.exportDir, { recursive: true });
			const given = join(t.exportDir, partial);
			writeFileSync(given, zip);
			chmodSync(given, 0o644);
			const before = fileAsItIs(given);
			const rows = t.tables();
			assert.throws(
				() => t.importFile(given),
				(err: unknown) => {
					assert.ok(err instanceof ImportRefused, `${source}: refused as an export that cannot be kept, not ${String(err)}`);
					assert.equal(err.message, `the export cannot be kept in ${t.exportDir} (EEXIST: file already exists, open '${given}')`, source);
					return true;
				},
			);
			assert.deepEqual(fileAsItIs(given), before, `${source}: the file is left as it was`);
			assert.ok(readFileSync(given).equals(zip), `${source}: byte for byte`);
			assert.deepEqual(t.kept(), [partial], `${source}: nothing else was put into data/export`);
			assert.equal(t.tables(), rows, `${source}: no row was written`);
		}
	});
});

// ---- the kept copy through the command line --------------------------------------------------------

interface Result {
	code: number | null;
	out: string;
	err: string;
	/** Everything the process said, for the message of a failed assertion. */
	all: string;
}

/**
 * A temp folder for the command line: the archive's folder (made on the first command), a folder
 * for downloads, and a module that stops the clock of the process at NOW, so that the name of the
 * kept copy is known beforehand.
 */
function shell() {
	const base = tempDir();
	const dir = join(base, "data");
	const downloads = join(base, "downloads");
	mkdirSync(downloads);
	const clock = join(base, "fixed-clock.mjs");
	writeFileSync(
		clock,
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
	/**
	 * A module that reaches into the import's own process at the one place a test cannot reach
	 * otherwise: the moment it writes its .partial in data/export (fs.writeFileSync, flag "wx").
	 * AT_PARTIAL=plant puts a file of PLANT_BYTES (mode 640) under that name just before, as another
	 * process could; AT_PARTIAL=full writes half of the copy and then fails as a full disk does.
	 */
	const reaching = join(base, "reach-in.mjs");
	writeFileSync(
		reaching,
		`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
const { AT_PARTIAL, EXPORT_DIR, PLANT_BYTES } = process.env;
const real = fs.writeFileSync;
let reached = false;
fs.writeFileSync = (path, data, ...rest) => {
	if (!reached && typeof path === "string" && dirname(path) === EXPORT_DIR && path.endsWith(".partial")) {
		reached = true;
		if (AT_PARTIAL === "plant") {
			real(path, PLANT_BYTES);
			fs.chmodSync(path, 0o640);
		} else if (AT_PARTIAL === "full") {
			const bytes = Buffer.from(data);
			real(path, bytes.subarray(0, bytes.length >> 1), ...rest);
			throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		}
	}
	return real(path, data, ...rest);
};
syncBuiltinESMExports();
`,
	);
	const exportDir = join(dir, "export");
	const t = {
		base,
		dir,
		downloads,
		exportDir,
		lock: join(dir, "sync.lock"),
		/** Writes a zip the way a browser leaves a download. */
		download(name: string, zip: Uint8Array): string {
			const path = join(downloads, name);
			writeFileSync(path, zip);
			chmodSync(path, 0o644);
			return path;
		},
		/**
		 * `import` of this file into the archive on the stopped clock: PATH, HOME and the fence (this
		 * test's folder), no key, no network; `reach` reaches into it as said above.
		 */
		importing(file: string, reach?: { at: "plant" | "full"; bytes?: string }): Result {
			const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: base };
			const preload = [NO_NETWORK, clock];
			if (reach) {
				preload.push(reaching);
				Object.assign(env, { AT_PARTIAL: reach.at, EXPORT_DIR: exportDir, PLANT_BYTES: reach.bytes ?? "" });
			}
			const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", ...preload.flatMap((f) => ["--import", f]), CLI, "import", file, "--data", dir], { encoding: "utf8", env, timeout: 120_000 });
			const out = r.stdout ?? "";
			const err = r.stderr ?? "";
			return { code: r.status, out, err, all: `${r.error ? `${r.error.message}\n` : ""}${out}${err}` };
		},
		/** How many imports the archive has on record, read straight from the file. */
		imports(): number {
			const db = new DatabaseSync(join(dir, DB_FILE), { readOnly: true });
			try {
				return Number((db.prepare("SELECT count(*) AS n FROM import_run").get() as { n: number }).n);
			} finally {
				db.close();
			}
		},
		/** What lies in data/export. */
		kept: () => (existsSync(exportDir) ? readdirSync(exportDir).sort() : []),
	};
	return t;
}

/** The first line of an import's summary names the copy it kept. */
const keptAs = (r: Result) => r.out.match(/^import \d+: (?:garmin|strava) export from .+, kept as (export\/\S+)$/m)?.[1] ?? assert.fail(`the summary does not say where the export is kept\n${r.all}`);

describe("the kept copy through the command line: what lay at this run's .partial name before it is not this run's to remove", () => {
	it("an export that lies at this run's own .partial name: one line 'error: the export cannot be kept in ...', exit code 1, no row written, no lock left, and the file as it was", () => {
		const t = shell();
		const zip = garminZip();
		const { partial } = namesOf("garmin", zip);
		mkdirSync(t.exportDir, { recursive: true });
		const given = join(t.exportDir, partial);
		writeFileSync(given, zip);
		chmodSync(given, 0o644);
		const before = fileAsItIs(given);
		const r = t.importing(given);
		assert.deepEqual([r.code, r.err], [1, `error: the export cannot be kept in ${t.exportDir} (EEXIST: file already exists, open '${given}')\n`], r.all);
		assert.doesNotMatch(r.out, /^import \d+:/m, "no summary of an import");
		assert.deepEqual(fileAsItIs(given), before, "the file is left as it was");
		assert.ok(readFileSync(given).equals(zip), "byte for byte");
		assert.deepEqual(t.kept(), [partial]);
		assert.equal(t.imports(), 0, "no row was written");
		assert.ok(!existsSync(t.lock), "no lock is left");
	});

	it("a file of other bytes that turns up at this run's .partial name after the clean-up, as another process could put it there, is not removed: the import is refused in one line and that file is left as it was; the next import clears it as a half-written copy", () => {
		const t = shell();
		const zip = garminZip();
		const { final, partial } = namesOf("garmin", zip);
		const download = t.download("export.zip", zip);
		const planted = "bytes another process put there, not this import's";
		const r = t.importing(download, { at: "plant", bytes: planted });
		assert.deepEqual([r.code, r.err], [1, `error: the export cannot be kept in ${t.exportDir} (EEXIST: file already exists, open '${join(t.exportDir, partial)}')\n`], r.all);
		assert.doesNotMatch(r.out, /^import \d+:/m, "no summary of an import");
		const there = join(t.exportDir, partial);
		assert.ok(lstatSync(there).isFile(), "the file that turned up is still there");
		assert.equal(readFileSync(there, "utf8"), planted, "with its own bytes");
		assert.equal(mode(there), 0o640, "and its own mode");
		assert.deepEqual(t.kept(), [partial], "no copy carries the final name");
		assert.equal(t.imports(), 0, "no row was written");
		assert.ok(!existsSync(t.lock), "no lock is left");

		// With nothing in the way, the next import takes it for what its name says and keeps a copy of its own.
		const next = t.importing(download);
		assert.equal(next.code, 0, next.all);
		assert.equal(keptAs(next), `export/${final}`);
		assert.deepEqual(t.kept(), [final]);
		assert.ok(readFileSync(join(t.exportDir, final)).equals(zip));
	});

	it("a failure of the write other than EEXIST still leaves no .partial behind: half a copy written before a full disk is removed, also beside an export being imported that lies in data/export under another run's .partial name, which stays", () => {
		const zip = garminZip();
		for (const lying of [false, true]) {
			const what = lying ? "the export lying in data/export" : "the export given from the downloads";
			const t = shell();
			mkdirSync(t.exportDir, { recursive: true });
			const name = "garmin-export-2020-01-01-deadbeef.zip.partial";
			const given = lying ? join(t.exportDir, name) : t.download("export.zip", zip);
			if (lying) writeFileSync(given, zip);
			const before = fileAsItIs(given);
			const r = t.importing(given, { at: "full" });
			assert.deepEqual([r.code, r.err], [1, `error: the export cannot be kept in ${t.exportDir} (ENOSPC: no space left on device, write)\n`], `${what}\n${r.all}`);
			assert.doesNotMatch(r.out, /^import \d+:/m, `${what}: no summary of an import`);
			assert.deepEqual(t.kept(), lying ? [name] : [], `${what}: no half of a copy is left`);
			assert.deepEqual(fileAsItIs(given), before, `${what}: the export itself is as it was`);
			assert.equal(t.imports(), 0, what);
			assert.ok(!existsSync(t.lock), `${what}: no lock is left`);
		}
	});
});

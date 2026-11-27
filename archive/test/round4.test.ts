// What the fourth round's rules still let through after the other test files were written:
// single changes to the sources that no test noticed. Each test here fails on one of them
// and passes on the sources as they are.
//
// The six small fixes after the third review:
//   - a refusal that is not a 404 is logged with Garmin's own words, not as "no such thing";
//   - refused answers are in a row only for neighbours: a day or a window that is in order
//     from an earlier run stands between them like one stored now;
//   - a failed request between refused answers is no answer in order: it does not break the row;
//   - ten refused answers in one step end it, and the note says so in its own words;
//   - a file or detail with a status and no time of the look is due, early or late;
//   - the settings snapshot must name a time zone the runtime knows;
//   - the fence follows a link also when the folder below it does not exist yet, may itself
//     be named through a link, and is asked by runSync too;
//   - the word help is help after options, and only as the command.
//
// The import of account exports:
//   - a record's date written as a number is a day only as milliseconds of this century;
//   - an import that fails while it writes leaves nothing behind (one transaction), and
//     since the fifth round no copy of the export either;
//   - runImport asks the fence itself; started_at is the clock before the export is read;
//   - a JSON file in a folder below a taken folder is left;
//   - a folder in data/export is no kept copy, whatever size the file system gives it; nor
//     is a link, also one that leads to the very export and has its size; a file there that
//     cannot be read is passed over (the last two since the fifth round, when the look at
//     that folder stopped following links and stopped failing on what it cannot read);
//   - the same export imported again on a later day is not kept a second time;
//   - an export larger than the import reads at once is refused by its size, unread (the
//     one gap the fourth round left open; the limit can be given since the fifth);
//   - a zip is Strava's only by an activities.csv at its top, and Garmin's when it has both;
//   - a Strava row with an elapsed time below zero overlaps nothing, nor does a Garmin
//     activity with such a length; of two equal overlaps the lower id is the twin; a
//     Garmin activity without a start is nobody's twin and stops nothing (since the fifth
//     round an overlap twin is of the same sport, so the Garmin activities of these tests
//     are rides like the kit's Strava rows); Garmin's length is the longer of its timer and
//     its time from start to end;
//   - the first time in a GPX file is found behind a long preamble;
//   - the import says how many files of the watch it indexed;
//   - a Strava activity a newer archive lists with another start, type or file is brought
//     up to date in every column, its row's hash too;
//   - a Strava file named in capitals has its format in small letters, and is unpacked;
//   - a record of the export's list of activities without an id is no activity to count;
//   - the export's days and nights are told also when the archive has none from the API;
//   - v_all_activities: of several twins the lowest id is strava_id, and the longest of
//     the overlapping recordings fills a missing distance; every number of a row stands
//     under its own name, for Garmin's rows and for Strava's, the three lengths of an
//     activity (duration, elapsed, moving) among them;
//   - v_biometrics has no row for a change without a day; v_export_coverage keeps the two
//     exports apart for a kind both have;
//   - a file named .fit that is no FIT file is counted as "fit type ?";
//   - a file of the export that holds no object at all is one record without a day;
//   - only a file the archive holds as downloaded (status 200) gives a watch file its activity;
//   - viewsOf names the views of a writing connection too, in the program's order;
//   - the import command prints what the import logs, has no line about what was left when
//     nothing was, and folds the write-ahead log back in while a reader is connected;
//     status passes over an import run without an end.
//
// The same fake Garmin and the same clock as in the other files: time passes only when
// the code sleeps or a test moves the clock.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { activityDetailPath, activityFilePath, SNAPSHOTS } from "../src/datasets.ts";
import { insideFence, openArchive, VIEW_NAMES, viewsOf } from "../src/db.ts";
import { IMPORT_VIEWS } from "../src/imports-schema.ts";
import { ImportRefused, runImport } from "../src/imports.ts";
import { runSync, type SyncOptions } from "../src/sync.ts";
import { addDays, sha256 } from "../src/util.ts";
import { GPX, gz, makeFit, makeGarminExport, makeStravaExport, makeZip, type StravaRow, stravaCsv, stravaDateRu } from "./export-kit.ts";
import { apiError, type Call, FakeGarmin } from "./fake-garmin.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NO_NETWORK = fileURLToPath(new URL("./no-network.mjs", import.meta.url));

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round4-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Local today in the fake's zone (Asia/Tashkent, UTC+5) at the clock every test starts with: 2026-11-26. */
const TODAY = "2026-11-26";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** The day n days before TODAY. */
const ago = (n: number) => addDays(TODAY, -n);

/** A temp archive, a fake Garmin and a clock that only moves when the code sleeps. */
function setup() {
	const dir = tempDir();
	const db = openArchive(dir);
	cleanups.push(() => db.close());
	const clock = { t: Date.parse("2026-11-25T20:00:00Z") };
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
	// Copies with an ordinary prototype, so rows compare equal to objects written out in a test.
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	return { dir, db, clock, fake, logs, run, rows, one };
}
type Bench = ReturnType<typeof setup>;

/** `days` days of data ending today, and one activity on the first of them (history starts 30 days before it). */
function account(fake: FakeGarmin, days = 10) {
	for (let i = 0; i < days; i++) fake.addDay(ago(i));
	fake.addActivity(101, `${ago(days - 1)} 18:15:00`);
}

/** What Garmin sends in place of an answer while it is under maintenance: HTTP 200 and this. No endpoint's answer looks like it. */
const MAINTENANCE = { error: "maintenance" };
const HEART_RATE = "/wellness-service/wellness/dailyHeartRate";
const SLEEP = "/sleep-service/sleep/dailySleepSummariesByDate";
/** The days heart rate was asked for since call number `from`, in the order asked. */
const heartRateDays = (t: Bench, from = 0) => t.fake.calls.slice(from).filter((c) => c.path === HEART_RATE).map((c) => String(c.params?.date));
/** The last day of each window of sleep asked for since call number `from`, in the order asked. */
const sleepWindows = (t: Bench, from = 0) => t.fake.calls.slice(from).filter((c) => c.path === SLEEP).map((c) => String(c.params?.endDate));
/** From here on the heart rate of these days (counted back from today) is answered with the maintenance object. */
const refuseHeartRate = (t: Bench, back: (n: number) => boolean) => {
	t.fake.override = (c: Call) => (c.path === HEART_RATE && back((Date.parse(TODAY) - Date.parse(String(c.params?.date))) / DAY) ? { value: MAINTENANCE } : undefined);
};

// ---- EN-1: a refusal on an item path is an answer, and is said as what it was ------------

describe("a file or detail Garmin refuses with something other than 404", () => {
	const kinds = [
		{ what: "file", step: "activity_files", path: activityFilePath, notThere: "Garmin has no file for it" },
		{ what: "detail", step: "activity_details", path: activityDetailPath, notThere: "Garmin says there is no such activity" },
	];
	for (const k of kinds) {
		it(`${k.what}: the log gives the refusal as Garmin made it (HTTP 403), not as "no such thing"; a 404 beside it is still said in those words`, async () => {
			const t = setup();
			account(t.fake);
			t.fake.addActivity(102, `${ago(2)} 08:00:00`);
			t.fake.addActivity(103, `${ago(1)} 08:00:00`);
			t.fake.fail = (c) => (c.path === k.path(102) ? apiError(403, c.path) : c.path === k.path(103) ? apiError(404, c.path) : undefined);
			const s = await t.run();
			assert.deepEqual(s.failedSteps, [k.step]);
			const said = (id: number) => t.logs.filter((l) => l.startsWith(`activity ${k.what} ${id}: `));
			assert.equal(said(102).length, 1, t.logs.join("\n"));
			assert.match(said(102)[0]!, /HTTP 403/, "the status Garmin answered is in the line");
			assert.ok(!said(102)[0]!.includes(k.notThere) && !said(102)[0]!.includes("404"), `a refusal is not "not there": ${said(102)[0]}`);
			assert.ok(said(102)[0]!.endsWith(`; answer 1 without the ${k.what}, asked again on a later day`), said(102)[0]);
			assert.deepEqual(said(103), [`activity ${k.what} 103: ${k.notThere} (HTTP 404); answer 1 without the ${k.what}, asked again on a later day`]);
		});
	}
});

// ---- EN-2: refused answers in a row, and the cap for a step ------------------------------

describe("refused answers are in a row only for neighbours", () => {
	it("one-day data: a day that is in order from an earlier run stands between refused ones, so two and two do not end the step", async () => {
		const t = setup();
		account(t.fake);
		// Days 5, 6, 8 and 9 back are refused; day 7 between them is answered and stored.
		refuseHeartRate(t, (n) => [5, 6, 8, 9].includes(n));
		const first = await t.run();
		assert.deepEqual(heartRateDays(t), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(ago), "the first run asks every day");
		assert.ok((first.steps.heart_rate!.note ?? "").endsWith(" (and 3 more)"), first.steps.heart_rate!.note);

		// An hour later day 7 is settled and is not asked again: it is in order all the same.
		t.clock.t += HOUR;
		const mark = t.fake.calls.length;
		const second = await t.run({ only: ["heart_rate"] });
		const asked = heartRateDays(t, mark);
		assert.ok(!asked.includes(ago(7)) && !asked.includes(ago(4)), `settled days are not asked again: ${asked}`);
		assert.deepEqual(asked.slice(-4), [5, 6, 8, 9].map(ago), "all four refused days are asked again: the step did not stop at the third");
		assert.equal(second.steps.heart_rate!.errors, 4);
		const note = second.steps.heart_rate!.note ?? "";
		assert.ok(note.startsWith(`unexpected answer shape, nothing stored: asked for ${ago(5)}, `), note);
		assert.ok(note.endsWith(" (and 3 more)"), `four refused answers and no word of stopping: ${note}`);
	});

	it("range data: a window that is in order from an earlier run stands between refused ones, so two and two do not end the step", async () => {
		const t = setup();
		account(t.fake);
		// A long history, so that sleep has many windows, each with a night in it.
		t.fake.addActivity(100, `${ago(400)} 09:00:00`);
		for (let back = 20; back <= 420; back += 20) t.fake.addDay(ago(back));
		// The second, third, fifth and sixth window (counted from the newest) are refused.
		const refused = new Set<string>();
		let nth = 0;
		t.fake.override = (c) => {
			if (c.path !== SLEEP) return undefined;
			if ([2, 3, 5, 6].includes(++nth)) refused.add(String(c.params?.endDate));
			return refused.has(String(c.params?.endDate)) ? { value: MAINTENANCE } : undefined;
		};
		const first = await t.run({ only: ["snapshots", "activity_list", "sleep"] });
		const windows = sleepWindows(t);
		assert.ok(windows.length >= 8, `sleep has windows enough: ${windows.length}`);
		assert.deepEqual([...refused], [windows[1], windows[2], windows[4], windows[5]]);
		assert.ok((first.steps.sleep!.note ?? "").endsWith(" (and 3 more)"), first.steps.sleep!.note);

		// An hour later the fourth window is settled and is not asked again: it is in order all the same.
		t.clock.t += HOUR;
		const mark = t.fake.calls.length;
		const second = await t.run({ only: ["sleep"] });
		const asked = sleepWindows(t, mark);
		assert.ok(!asked.includes(windows[3]!), `the window between them is not asked again: ${asked}`);
		assert.deepEqual(asked.filter((end) => refused.has(end)), [...refused], "all four refused windows are asked again: the step did not stop at the third");
		assert.equal(second.steps.sleep!.errors, 4);
		const note = second.steps.sleep!.note ?? "";
		assert.ok(note.endsWith(" (and 3 more)"), `four refused answers and no word of stopping: ${note}`);
	});
});

describe("a failed request between refused answers", () => {
	it("one-day data: is no answer in order, so the refused ones on either side of it are still in a row: the third ends the step", async () => {
		const t = setup();
		account(t.fake);
		// Days 2 and 3 back are refused, day 4 is not answered at all (HTTP 400, no retry), day 5 is refused again.
		refuseHeartRate(t, (n) => [2, 3, 5].includes(n));
		t.fake.fail = (c) => (c.path === HEART_RATE && c.params?.date === ago(4) ? apiError(400, c.path) : undefined);
		const s = await t.run();
		assert.deepEqual(heartRateDays(t), [0, 1, 2, 3, 4, 5].map(ago), "the day behind the third refused answer is not asked for");
		assert.deepEqual([s.steps.heart_rate!.requests, s.steps.heart_rate!.errors], [6, 4], "three refused answers and one failed request");
		assert.deepEqual(s.failedSteps, ["heart_rate"]);
		assert.ok((s.steps.heart_rate!.note ?? "").includes(" (and 2 more); stopped asking after 3 in a row"), s.steps.heart_rate!.note);
	});

	it("range data: is no answer in order either: the third refused window ends the step", async () => {
		const t = setup();
		account(t.fake);
		t.fake.addActivity(100, `${ago(400)} 09:00:00`);
		for (let back = 20; back <= 420; back += 20) t.fake.addDay(ago(back));
		// Of sleep's windows, counted from the newest: the second and third are refused, the fourth fails, the fifth is refused.
		let nth = 0;
		const kinds: string[] = [];
		t.fake.fail = (c) => {
			if (c.path !== SLEEP) return undefined;
			nth++;
			kinds.push(nth === 4 ? "failed" : [2, 3, 5].includes(nth) ? "refused" : "good");
			return nth === 4 ? apiError(400, c.path) : undefined;
		};
		t.fake.override = (c) => (c.path === SLEEP && [2, 3, 5].includes(nth) ? { value: MAINTENANCE } : undefined);
		const s = await t.run({ only: ["snapshots", "activity_list", "sleep"] });
		assert.deepEqual(kinds, ["good", "refused", "refused", "failed", "refused"], "the sixth window is not asked for");
		assert.deepEqual([s.steps.sleep!.requests, s.steps.sleep!.errors], [5, 4]);
		assert.ok((s.steps.sleep!.note ?? "").includes(" (and 2 more); stopped asking after 3 in a row"), s.steps.sleep!.note);
	});
});

describe("ten refused answers in one step", () => {
	it("end it although no three of them were in a row; the day behind the tenth is not asked for, and the note says so in its own words", async () => {
		const t = setup();
		account(t.fake, 20);
		// Two refused, one good, and so on: never three in a row. The tenth refused answer is the 14th day asked.
		refuseHeartRate(t, (n) => n % 3 !== 2);
		const s = await t.run();
		assert.deepEqual(heartRateDays(t), Array.from({ length: 14 }, (_, n) => ago(n)), "the step stops at the tenth refused answer, not before and not after");
		assert.deepEqual(s.failedSteps, ["heart_rate"]);
		assert.equal(s.stoppedReason, undefined, "the step ends, the run goes on");
		assert.deepEqual([s.steps.heart_rate!.requests, s.steps.heart_rate!.errors], [14, 10]);
		const note = s.steps.heart_rate!.note ?? "";
		assert.ok(note.startsWith(`unexpected answer shape, nothing stored: asked for ${TODAY}, `), note);
		assert.ok(note.endsWith(" (and 9 more); stopped asking after 10 in this run"), `the note counts them and says why the step ended: ${note}`);
		assert.deepEqual(t.rows("SELECT day FROM day_data WHERE dataset = 'heart_rate' ORDER BY day DESC").map((r) => r.day), [2, 5, 8, 11].map(ago), "the good days between them are stored");
		assert.equal(t.one("SELECT count(*) n FROM day_data WHERE dataset = 'spo2' AND payload IS NOT NULL").n, 20, "the steps after it ran");
	});

	it("nine are not enough: every day is asked for and the note has no word of stopping", async () => {
		const t = setup();
		account(t.fake, 20);
		// As above, but the answers are in order again from the 13th day on: nine refused in all.
		refuseHeartRate(t, (n) => n % 3 !== 2 && n < 13);
		const s = await t.run();
		assert.equal(heartRateDays(t).length, 20);
		assert.equal(s.steps.heart_rate!.errors, 9);
		assert.ok((s.steps.heart_rate!.note ?? "").endsWith(" (and 8 more)"), s.steps.heart_rate!.note);
	});

	it("when the tenth is also the third in a row, the note gives that reason: three in a row", async () => {
		const t = setup();
		account(t.fake, 20);
		// Seven refused, never three in a row (0 1 . 3 4 . 6 7 . 9 .), then 11, 12 and 13.
		refuseHeartRate(t, (n) => [0, 1, 3, 4, 6, 7, 9, 11, 12, 13].includes(n));
		const s = await t.run();
		assert.equal(heartRateDays(t).length, 14);
		assert.equal(s.steps.heart_rate!.errors, 10);
		assert.ok((s.steps.heart_rate!.note ?? "").endsWith(" (and 9 more); stopped asking after 3 in a row"), s.steps.heart_rate!.note);
	});
});

// ---- EN-4: a status without a time of the look ------------------------------------------

describe("a file or detail that has a status but no time of the look", () => {
	const kinds = [
		{ what: "file", step: "activity_files", path: activityFilePath, status: "file_status", looks: "file_attempts", fetched: "file_fetched_at" },
		{ what: "detail", step: "activity_details", path: activityDetailPath, status: "detail_status", looks: "detail_attempts", fetched: "detail_fetched_at" },
	];
	for (const k of kinds) {
		for (const looks of [1, 3, 5]) {
			it(`${k.what}, ${looks} ${looks === 1 ? "look" : "looks"} so far: it is due on the next run, like one never asked for`, async () => {
				const t = setup();
				account(t.fake);
				t.fake.addActivity(102, `${ago(2)} 08:00:00`);
				assert.deepEqual((await t.run()).failedSteps, []);
				// The state an older version or a hand's edit can leave: Garmin's answer is noted, when it came is not.
				t.db.prepare(`UPDATE activity SET ${k.status} = 404, ${k.looks} = ?, ${k.fetched} = NULL WHERE activity_id = 102`).run(looks);
				const mark = t.fake.calls.length;
				const s = await t.run({ only: [k.step] });
				assert.deepEqual(t.fake.calls.slice(mark).map((c) => c.path), [k.path(102)], "asked at once, and nothing else");
				assert.deepEqual(s.failedSteps, []);
				const now = t.one(`SELECT ${k.status} status, ${k.looks} looks, ${k.fetched} IS NOT NULL timed FROM activity WHERE activity_id = 102`);
				assert.deepEqual(now, { status: 200, looks, timed: 1 }, "Garmin had it: stored, and the time of the look is there again");
			});
		}
	}
});

// ---- EN-3: the settings snapshot names a time zone the runtime knows ----------------------

describe("the settings snapshot's time zone", () => {
	const settings = SNAPSHOTS.find((s) => s.name === "settings")!;

	it("has to be a zone the runtime knows: a name it does not know, a padded one or an offset written out is refused", async () => {
		for (const zone of ["Mars/Olympus_Mons", "Tashkent", " Asia/Tashkent", "Asia/Tashkent ", "GMT+5 (Tashkent)", "5"]) {
			assert.equal(settings.looksRight({ timeZone: zone, measurementSystem: "metric" }), false, JSON.stringify(zone));
			const t = setup();
			account(t.fake);
			t.fake.timeZone = zone;
			const s = await t.run({ only: ["snapshots"] });
			assert.deepEqual(s.failedSteps, ["snapshots"], JSON.stringify(zone));
			assert.equal(s.steps.snapshots!.note, "unexpected answer shape, nothing stored: settings", JSON.stringify(zone));
			assert.equal(t.one("SELECT count(*) n FROM snapshot WHERE dataset = 'settings'").n, 0, `${JSON.stringify(zone)}: nothing is stored`);
			assert.equal(t.one("SELECT count(*) n FROM meta WHERE key = 'time_zone'").n, 0, `${JSON.stringify(zone)}: and no zone is taken from it`);
		}
	});

	it("may be any zone the runtime knows, and the field has to be there", () => {
		for (const zone of ["Asia/Tashkent", "Europe/Berlin", "America/Los_Angeles", "UTC"]) assert.equal(settings.looksRight({ timeZone: zone }), true, zone);
		for (const answer of [{ measurementSystem: "metric" }, { timeZone: undefined }, { timeZone: null }, { timeZone: "" }, { timeZone: 5 }, { timeZone: ["Asia/Tashkent"] }]) {
			assert.equal(settings.looksRight(answer as never), false, JSON.stringify(answer));
		}
	});
});

// ---- F-1: the fence goes by place ---------------------------------------------------------

/** Runs `body` with the fence set to `fence`, and puts the variable back. */
async function fenced(fence: string, body: () => void | Promise<void>) {
	const saved = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
	try {
		process.env.GARMIN_ARCHIVE_ONLY_UNDER = fence;
		await body();
	} finally {
		if (saved === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		else process.env.GARMIN_ARCHIVE_ONLY_UNDER = saved;
	}
}

describe("the fence and a folder that does not exist yet", () => {
	it("a new folder below a link that leads out of the fence is outside: refused, the place named, nothing made", async () => {
		const base = tempDir();
		const fence = join(base, "fenced");
		const outside = join(base, "outside");
		mkdirSync(fence);
		mkdirSync(outside);
		symlinkSync(outside, join(fence, "link"));
		await fenced(fence, () => {
			for (const below of ["archive", join("deeper", "still", "archive")]) {
				const dir = join(fence, "link", below);
				const message = `refusing to work on an archive outside ${fence}: ${dir} (a link to ${join(realpathSync(outside), below)})`;
				assert.throws(() => insideFence(dir), (err: Error) => err.message === message, `the folder as it was given, and where it would really be: ${below}`);
				assert.throws(() => openArchive(dir), (err: Error) => err.message === message);
			}
			assert.deepEqual(readdirSync(outside), [], "nothing was made behind the link");
			// A new folder below a link that stays inside is let in, and so is one below a real folder.
			mkdirSync(join(fence, "real"));
			symlinkSync(join(fence, "real"), join(fence, "inner-link"));
			assert.doesNotThrow(() => insideFence(join(fence, "inner-link", "archive")));
			assert.doesNotThrow(() => insideFence(join(fence, "real", "not", "there", "yet")));
			assert.ok(!existsSync(join(fence, "real", "not")), "asking the fence makes nothing");
		});
	});

	it("the fence may itself be named through a link: the folder it leads to is inside by either name, and a refusal names the fence as it was set", async () => {
		const base = tempDir();
		const real = join(base, "real-fence");
		const link = join(base, "fence-link");
		mkdirSync(real);
		symlinkSync(real, link);
		await fenced(link, () => {
			assert.doesNotThrow(() => insideFence(join(link, "archive")), "named through the link");
			assert.doesNotThrow(() => insideFence(join(real, "archive")), "named by where it is");
			openArchive(join(real, "archive")).close();
			assert.ok(existsSync(join(link, "archive", "garmin.sqlite")), "an archive is made there");
			const beside = join(base, "beside");
			assert.throws(() => insideFence(beside), (err: Error) => err.message === `refusing to work on an archive outside ${link}: ${beside}`, "no word of a link: none leads there");
			assert.throws(() => insideFence(real), /^Error: refusing to work on an archive outside /, "the fence itself is no archive's folder");
		});
	});
});

describe("the fence and the library", () => {
	it("runSync asks the fence itself: a data folder outside it is refused before anything is asked of Garmin or written", async () => {
		const base = tempDir();
		const fence = join(base, "fenced");
		const outside = join(base, "outside");
		mkdirSync(outside);
		// The database is one inside the fence; only the folder the files would go to is not.
		const db = openArchive(join(fence, "archive"));
		cleanups.push(() => db.close());
		const fake = new FakeGarmin();
		account(fake);
		await fenced(fence, async () => {
			await assert.rejects(
				runSync({ db, client: fake, dataDir: outside, sleep: async () => {}, minIntervalMs: 1, budget: 10_000 }),
				(err: Error) => err.message === `refusing to work on an archive outside ${fence}: ${outside}`,
			);
		});
		assert.deepEqual(fake.calls, [], "Garmin was not asked");
		assert.deepEqual(readdirSync(outside), [], "nothing was written outside");
		assert.equal((db.prepare("SELECT count(*) AS n FROM run").get() as { n: number }).n, 0, "and no run was begun");
	});
});

// ---- help after options ---------------------------------------------------------------------

interface Result {
	code: number | null;
	out: string;
	err: string;
	/** Everything the process said, for the message of a failed assertion. */
	all: string;
}

/**
 * Runs the command line as a separate process, in a folder of the test's own. No key and no
 * network, and fenced into the temp folder like every CLI process the tests start.
 */
function cli(args: string[], cwd: string): Result {
	const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: tmpdir() };
	const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK, CLI, ...args], { encoding: "utf8", env, cwd });
	const out = r.stdout ?? "";
	const err = r.stderr ?? "";
	return { code: r.status, out, err, all: `${r.error ? `${r.error.message}\n` : ""}${out}${err}` };
}

describe("the word help", () => {
	it("is help after options too: the usage, exit code 0, and no folder is made", () => {
		const base = tempDir();
		const dir = join(base, "not-made");
		const usage = cli(["help"], base);
		assert.equal(usage.code, 0, usage.all);
		assert.match(usage.out, /bin\/archive status\n/);
		for (const command of ["sync", "status", "schema", "query", "import"]) assert.match(usage.out, new RegExp(`^  bin/archive ${command}\\b`, "m"), `the usage names ${command}`);
		assert.match(usage.out, /^  bin\/archive import <zip> +a Garmin account export or a Strava archive, as downloaded$/m);
		for (const args of [["--data", dir, "help"], [`--data=${dir}`, "help"], ["--budget", "5", "--data", dir, "help"]]) {
			const r = cli(args, base);
			assert.deepEqual([r.code, r.out, r.err], [0, usage.out, ""], args.join(" "));
		}
		assert.ok(!existsSync(dir));
	});

	it("is a word like any other behind a command: an argument too many, a statement, a file's name", () => {
		const base = tempDir();
		const dir = join(base, "archive");
		openArchive(dir).close();
		const usage = cli(["help"], base).out;
		const status = cli(["status", "help", "--data", dir], base);
		assert.deepEqual([status.code, status.out, status.err], [1, "", "error: unexpected argument: help\n"]);
		const query = cli(["query", "help", "--data", dir], base);
		assert.equal(query.code, 1, query.all);
		assert.ok(!query.out.includes(usage) && query.err.startsWith("error: "), `refused as a statement, not answered with the usage: ${query.all}`);
		const imported = cli(["import", "help", "--data", dir], base);
		assert.equal(imported.code, 1, imported.all);
		assert.ok(!imported.out.includes(usage), imported.all);
		assert.match(imported.err, /^error: there is no file at .*help\n$/);
	});
});

// ---- the import of account exports ----------------------------------------------------------

const NOW = "2026-11-26T08:00:00Z";

/** An archive in a temp folder, a fake Garmin account behind it, and a way to import a zip that lies outside it. */
function importBench() {
	const dir = tempDir();
	const inbox = tempDir();
	const db = openArchive(dir);
	cleanups.push(() => db.close());
	const clock = { t: Date.parse(NOW) };
	const fake = new FakeGarmin();
	const logs: string[] = [];
	/** The two steps an import of Strava's archive builds on: the profile and the list of activities. */
	const sync = async () => {
		const s = await runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000, only: ["snapshots", "activity_list"] });
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason], [0, [], undefined], "the sync behind the test went well");
	};
	let n = 0;
	/** Puts the zip into the inbox and gives its path. */
	const placed = (zip: Buffer, name = `export-${++n}.zip`) => {
		const file = join(inbox, name);
		writeFileSync(file, zip);
		return file;
	};
	const importZip = (zip: Buffer, name?: string) => runImport({ db, dataDir: dir, file: placed(zip, name), now: () => new Date(clock.t), log: (l) => logs.push(l) });
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	/** How many rows each table of the import holds, and the exports kept. */
	const held = () => ({
		runs: one("SELECT count(*) AS n FROM import_run").n as number,
		records: one("SELECT count(*) AS n FROM export_record").n as number,
		files: one("SELECT count(*) AS n FROM export_file").n as number,
		activities: one("SELECT count(*) AS n FROM strava_activity").n as number,
	});
	const kept = () => (existsSync(join(dir, "export")) ? readdirSync(join(dir, "export")).sort() : []);
	/** Every Strava activity with its twin at Garmin: [strava id, Garmin id, how it was found]. */
	const twins = () => rows("SELECT strava_id, garmin_activity_id, garmin_match FROM strava_activity ORDER BY strava_id").map((r) => [r.strava_id, r.garmin_activity_id, r.garmin_match]);
	return { dir, db, clock, fake, logs, sync, placed, importZip, rows, one, held, kept, twins };
}

/** Strava's Russian wording of a moment written "YYYY-MM-DD HH:MM:SS" (UTC). */
const ru = (gmt: string) => stravaDateRu(`${gmt.replace(" ", "T")}Z`);
/**
 * A ride in Garmin's list that lasted `seconds`, on its timer and from start to end on the clock
 * alike. The kit's Strava rows are rides unless they say otherwise, and a recording can only be
 * the twin of another by overlap when both are of the same sport.
 */
const garminRide = (fake: FakeGarmin, id: number, startGmt: string, seconds: number, o: { distance?: number } = {}) => {
	fake.addActivity(id, startGmt, { type: "cycling", ...o });
	Object.assign(fake.activities.at(-1)!, { duration: seconds, elapsedDuration: seconds });
};
/** Two rides as Strava lists them, the first with its GPX file. */
const twoRides = (): [StravaRow[], Record<string, string>] => [
	[
		{ id: 9001, date: ru("2026-11-20 13:07:09"), file: "activities/9001.gpx" },
		{ id: 9002, date: ru("2026-11-21 07:00:00") },
	],
	{ "activities/9001.gpx": GPX("2026-11-20T13:07:09Z") },
];
/** A small export of Garmin's: three records of two kinds and three files of the watch. */
const smallGarminExport = () =>
	makeGarminExport({
		trainingHistory: [
			{ calendarDate: "2026-11-20", timestamp: "2026-11-20T05:00:00.0", trainingStatus: "PRODUCTIVE" },
			{ calendarDate: "2026-11-21", timestamp: "2026-11-21T05:00:00.0", trainingStatus: "MAINTAINING" },
		],
		uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }],
		uploaded: { "1.fit": makeFit(4, Date.parse("2026-11-20T10:00:00Z"), 1), "2.fit": makeFit(4, Date.parse("2026-11-21T10:00:00Z"), 2), "3.fit": makeFit(32, Date.parse("2026-11-21T00:00:00Z"), 3) },
	});

describe("a record's date written as a number", () => {
	it("is a day only as milliseconds of this century: a count of seconds, a date run together, zero and a moment after 2100 are no day", () => {
		const t = importBench();
		const cases: [written: number, day: string | null][] = [
			[Date.parse("2023-11-14T22:13:20Z"), "2023-11-14"],
			[Date.parse("2000-01-02T00:00:00Z"), "2000-01-02"],
			[Date.parse("2099-12-31T23:59:59Z"), "2099-12-31"],
			// The same moment in seconds, as some of Garmin's fields count.
			[1_700_000_000, null],
			[20231114, null],
			[1, null],
			[0, null],
			[-86_400_000, null],
			[Date.parse("2100-01-02T00:00:00Z"), null],
			[Date.parse("2200-06-01T00:00:00Z"), null],
		];
		const s = t.importZip(makeGarminExport({ trainingHistory: cases.map(([calendarDate], n) => ({ calendarDate, n, trainingStatus: "PRODUCTIVE" })) }));
		assert.deepEqual(s.records, { TrainingHistory: { seen: cases.length, added: cases.length } });
		assert.deepEqual(
			t.rows("SELECT json_extract(payload, '$.calendarDate') AS written, day FROM export_record WHERE kind = 'TrainingHistory' ORDER BY json_extract(payload, '$.n')").map((r) => [r.written, r.day]),
			cases,
		);
		assert.deepEqual(t.rows("SELECT day FROM v_training_status ORDER BY day").map((r) => r.day), ["2000-01-02", "2023-11-14", "2099-12-31"], "and only those are in a view that goes by day");
	});
});

describe("an import that fails while it writes", () => {
	const exports: [string, () => Buffer][] = [
		["Strava's archive", () => makeStravaExport(...twoRides())],
		["Garmin's export", smallGarminExport],
	];
	for (const [what, make] of exports) {
		it(`${what}: no run, no record, no file and no activity stays, and the same import goes through afterwards as the first`, () => {
			const t = importBench();
			const zip = make();
			const file = t.placed(zip);
			// The clock is read once before anything is written and once for the end of the run, after every row.
			let asked = 0;
			const breaks = () => {
				if (++asked > 1) throw new Error("the clock broke");
				return new Date(t.clock.t);
			};
			assert.throws(() => runImport({ db: t.db, dataDir: t.dir, file, now: breaks }), /^Error: the clock broke$/);
			assert.equal(asked, 2, "it broke at the end of the writing");
			assert.deepEqual(t.held(), { runs: 0, records: 0, files: 0, activities: 0 }, "everything written before the failure is taken back");
			assert.deepEqual(t.kept(), [], "and so is the copy of the export this attempt had put into data/export");

			const s = runImport({ db: t.db, dataDir: t.dir, file, now: () => new Date(t.clock.t) });
			assert.equal(s.runId, 1);
			assert.deepEqual(t.kept(), [basename(s.keptAs)], "the import that goes through keeps its copy");
			const held = t.held();
			assert.equal(held.runs, 1);
			assert.ok(held.records > 0 && held.files > 0, JSON.stringify(held));
			assert.deepEqual([s.files.added, s.files.seen], [held.files, held.files], "nothing of the failed attempt was there to be found");
			assert.deepEqual(Object.values(s.records).filter((c) => c.added !== c.seen), [], "every record counts as new");
			assert.deepEqual(t.rows("SELECT DISTINCT first_run, last_run FROM export_record"), [{ first_run: 1, last_run: 1 }]);
		});
	}
});

describe("the kept copy of an export", () => {
	it("is not made a second time when the same export is imported on a later day, from another place and under another name", () => {
		const t = importBench();
		const zip = makeStravaExport(...twoRides());
		const first = t.importZip(zip, "export_12345.zip");
		assert.match(first.keptAs, /^export\/strava-export-2026-11-26-[0-9a-f]{8}\.zip$/);
		t.clock.t += 3 * DAY;
		const second = t.importZip(zip, "the same once more.zip");
		assert.equal(second.keptAs, first.keptAs, "the copy of the first day is the copy");
		assert.deepEqual(t.kept(), [basename(first.keptAs)]);
		assert.deepEqual(t.rows("SELECT id, file_name, substr(started_at, 1, 10) AS day FROM import_run ORDER BY id"), [
			{ id: 1, file_name: basename(first.keptAs), day: "2026-11-26" },
			{ id: 2, file_name: basename(first.keptAs), day: "2026-11-29" },
		]);
		assert.deepEqual([second.fileName, second.files.added, second.strava?.added], ["the same once more.zip", 0, 0]);
	});

	it("another export of the very same size is another export: it gets a copy of its own", () => {
		const t = importBench();
		// Stored entries, one digit apart: the same length to the byte.
		const stepsOf = (steps: number) => makeZip({ "DI_CONNECT/DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json": JSON.stringify([{ calendarDate: "2026-11-20", totalSteps: steps }]) }, { store: true });
		const [one, other] = [stepsOf(8000), stepsOf(9000)];
		assert.equal(one.length, other.length);
		const first = t.importZip(one);
		const second = t.importZip(other);
		assert.notEqual(second.keptAs, first.keptAs);
		assert.deepEqual(t.kept(), [basename(first.keptAs), basename(second.keptAs)].sort());
		assert.deepEqual([sha256(one), sha256(other)], [first.fileSha256, second.fileSha256]);
		assert.equal(sha256(new Uint8Array(readFileSync(join(t.dir, second.keptAs)))), second.fileSha256, "the copy named for the second import is the second export");
		assert.deepEqual(t.rows("SELECT id, file_name, file_sha256 FROM import_run ORDER BY id"), [
			{ id: 1, file_name: basename(first.keptAs), file_sha256: first.fileSha256 },
			{ id: 2, file_name: basename(second.keptAs), file_sha256: second.fileSha256 },
		]);
	});

	it("a folder that lies in data/export is no kept copy, even when the file system gives it the very size of the export", (ctx) => {
		const t = importBench();
		const folder = join(t.dir, "export", "unpacked by hand");
		mkdirSync(folder, { recursive: true });
		// A zip of exactly `more` bytes more than the smallest: stored entries, so its length is known beforehand.
		const exportOf = (more: number) => makeZip({ "DI_CONNECT/DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json": JSON.stringify([{ calendarDate: "2026-11-20", totalSteps: 8000 }]), "padding.bin": "x".repeat(more) }, { store: true });
		const smallest = exportOf(0).length;
		// A folder's size grows with what is in it (64 bytes and 32 more for each entry on this Mac; 4096 on others).
		for (let n = 0; statSync(folder).size < smallest && n < 400; n++) writeFileSync(join(folder, `note-${n}.txt`), "");
		const size = statSync(folder).size;
		if (size < smallest) return ctx.skip(`a folder is ${size} bytes here whatever it holds: no export can be that small`);
		const zip = exportOf(size - smallest);
		assert.equal(zip.length, statSync(folder).size, "the export and the folder have the same size");
		const inside = readdirSync(folder).length;
		const s = t.importZip(zip);
		assert.deepEqual(s.records, { UDSFile: { seen: 1, added: 1 } });
		assert.deepEqual(t.kept(), [basename(s.keptAs), "unpacked by hand"].sort());
		assert.ok(statSync(join(t.dir, s.keptAs)).isFile() && statSync(folder).isDirectory());
		assert.equal(readdirSync(folder).length, inside, "the folder is left as it was");
	});

	it("a link that lies in data/export is no kept copy either, even when it leads to the very export and the file system gives it the export's size", (ctx) => {
		const t = importBench();
		// A zip of exactly `more` bytes more than the smallest: stored entries, so its length is known beforehand.
		const exportOf = (more: number) => makeZip({ "DI_CONNECT/DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json": JSON.stringify([{ calendarDate: "2026-11-20", totalSteps: 8000 }]), "padding.bin": "x".repeat(more) }, { store: true });
		const smallest = exportOf(0).length;
		const file = t.placed(Buffer.alloc(0), "export.zip");
		// A link's size is the length of the path it holds. With "./" in it as often as it takes, the path to
		// the export is as long as the export itself; a byte of padding in the export makes the two meet.
		const size = Math.max(smallest, file.length) + (Math.abs(Math.max(smallest, file.length) - file.length) % 2);
		if (size > 1000) return ctx.skip(`the temp folder's path is ${file.length} characters long: no path this long can be linked to`);
		const zip = exportOf(size - smallest);
		const target = `${dirname(file)}/${"./".repeat((size - file.length) / 2)}${basename(file)}`;
		assert.deepEqual([zip.length, target.length], [size, size]);
		t.placed(zip, "export.zip");
		mkdirSync(join(t.dir, "export"));
		const link = join(t.dir, "export", "from-the-inbox.zip");
		symlinkSync(target, link);
		if (lstatSync(link).size !== size) return ctx.skip(`a link to a path of ${size} characters is ${lstatSync(link).size} bytes here: it cannot be given the export's size`);
		assert.equal(sha256(new Uint8Array(readFileSync(link))), sha256(zip), "the link leads to the very export");
		const modeOfTheExport = statSync(file).mode;

		const s = runImport({ db: t.db, dataDir: t.dir, file, now: () => new Date(t.clock.t) });
		assert.match(s.keptAs, /^export\/garmin-export-2026-11-26-[0-9a-f]{8}\.zip$/, "the import keeps a copy of its own");
		assert.deepEqual(t.kept(), [basename(s.keptAs), "from-the-inbox.zip"].sort());
		assert.ok(lstatSync(join(t.dir, s.keptAs)).isFile(), "a file, not a second link");
		assert.equal(sha256(new Uint8Array(readFileSync(join(t.dir, s.keptAs)))), s.fileSha256);
		assert.ok(lstatSync(link).isSymbolicLink(), "the link is left as it was");
		assert.equal(statSync(file).mode, modeOfTheExport, "and what it leads to is not touched");
		assert.deepEqual(t.rows("SELECT file_name FROM import_run"), [{ file_name: basename(s.keptAs) }]);
	});

	it("a file in data/export that has the export's size and cannot be read is passed over: the import goes through and keeps a copy of its own", (ctx) => {
		if (process.getuid?.() === 0) return ctx.skip("this user reads every file, whatever its mode says");
		const t = importBench();
		const zip = makeStravaExport(...twoRides());
		mkdirSync(join(t.dir, "export"));
		const locked = join(t.dir, "export", "locked.zip");
		writeFileSync(locked, Buffer.alloc(zip.length, 7));
		chmodSync(locked, 0o000);
		cleanups.push(() => chmodSync(locked, 0o600));
		assert.throws(() => readFileSync(locked), /EACCES/, "it cannot be read");
		const s = t.importZip(zip);
		assert.deepEqual([s.runId, s.strava?.added], [1, 2]);
		assert.match(s.keptAs, /^export\/strava-export-2026-11-26-[0-9a-f]{8}\.zip$/);
		assert.deepEqual(t.kept(), ["locked.zip", basename(s.keptAs)].sort());
		assert.deepEqual([lstatSync(locked).mode & 0o777, lstatSync(locked).size], [0, zip.length], "the file that could not be read is left as it was");
	});
});

describe("an export larger than the import reads at once", () => {
	it("is refused by its size, before a byte of it is read: the message gives both numbers, nothing is written or kept; a file of exactly the limit is read", () => {
		const t = importBench();
		const zip = makeStravaExport(...twoRides());
		const file = t.placed(zip);
		const tooLarge = (size: number, limit: number) => (err: unknown) => err instanceof ImportRefused && err.message === `the file has ${size} bytes, more than the ${limit} this import reads at once`;
		assert.throws(() => runImport({ db: t.db, dataDir: t.dir, file, maxBytes: zip.length - 1 }), tooLarge(zip.length, zip.length - 1));
		// What is no zip at all is refused for its size all the same: it was not looked into.
		const junk = t.placed(Buffer.alloc(5000, 7), "junk.bin");
		assert.throws(() => runImport({ db: t.db, dataDir: t.dir, file: junk, maxBytes: 4999 }), tooLarge(5000, 4999));
		assert.throws(() => runImport({ db: t.db, dataDir: t.dir, file: junk, maxBytes: 5000 }), /^ImportRefused: junk\.bin cannot be read as a zip file/, "at the limit it is read, and then it is what it holds that is refused");
		assert.deepEqual(t.held(), { runs: 0, records: 0, files: 0, activities: 0 });
		assert.deepEqual(t.kept(), []);

		const s = runImport({ db: t.db, dataDir: t.dir, file, maxBytes: zip.length, now: () => new Date(t.clock.t) });
		assert.deepEqual([s.runId, s.strava?.activities], [1, 2], "an export of exactly the largest size is imported");
		// Without the option the limit is far above any export of one person's.
		assert.equal(runImport({ db: t.db, dataDir: t.dir, file, now: () => new Date(t.clock.t) }).runId, 2);
	});
});

describe("whose export a zip is", () => {
	it("a list of activities that does not lie at the top of the zip does not make it Strava's: refused, nothing written or kept", () => {
		const t = importBench();
		const [rows, files] = twoRides();
		// What comes of zipping the unpacked folder again: everything one level down.
		const zip = makeZip({ "export_12345/activities.csv": stravaCsv(rows), "export_12345/activities/9001.gpx": files["activities/9001.gpx"]!, "export_12345/bikes.csv": "Name\nGravel\n" });
		assert.throws(
			() => t.importZip(zip, "folder.zip"),
			(err: unknown) => err instanceof ImportRefused && err.message === "folder.zip is neither a Garmin account export (no DI_CONNECT folder) nor a Strava archive (no activities.csv)",
		);
		assert.deepEqual(t.held(), { runs: 0, records: 0, files: 0, activities: 0 });
		assert.deepEqual(t.kept(), []);
	});

	it("a zip with a DI_CONNECT folder is Garmin's, also when a file called activities.csv lies at its top: that one is left", () => {
		const t = importBench();
		const [rows] = twoRides();
		const s = t.importZip(makeGarminExport({ uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }], extra: { "activities.csv": stravaCsv([rows[1]!]) } }));
		assert.equal(s.source, "garmin_export");
		assert.equal(s.strava, undefined);
		assert.deepEqual(s.records, { UDSFile: { seen: 1, added: 1 } });
		assert.equal(s.leftInZip["activities.csv"], 1);
		assert.match(s.keptAs, /^export\/garmin-export-/);
		assert.deepEqual(t.held(), { runs: 1, records: 1, files: 0, activities: 0 });
	});
});

describe("the same workout in Garmin's list, at the edges", () => {
	it("a Strava row with an elapsed time below zero overlaps nothing; with a real one in the same place it does", async () => {
		const t = importBench();
		// Garmin: a ride from 06:00:00 for a little over an hour.
		garminRide(t.fake, 501, "2026-11-20 06:00:00", 4000);
		await t.sync();
		const inside = (elapsedSeconds: number) => makeStravaExport([{ id: 9001, date: ru("2026-11-20 06:30:00"), elapsedSeconds }]);
		const backwards = t.importZip(inside(-600));
		assert.deepEqual(t.twins(), [[9001, null, null]]);
		assert.deepEqual([backwards.strava?.overlapGarmin, backwards.strava?.onlyInStrava], [0, 1]);
		const real = t.importZip(inside(600));
		assert.deepEqual(t.twins(), [[9001, 501, "overlap"]], "the place is one where a recording does overlap");
		assert.deepEqual([real.strava?.overlapGarmin, real.strava?.onlyInStrava], [1, 0]);
	});

	it("a Garmin activity with a length below zero overlaps nothing either; with a real one in the same place it does", async () => {
		const t = importBench();
		// Garmin: two rides at 06:30:00 on two days, the first with a length no recording has, on its timer
		// and on the clock alike. Strava: 06:00:00 for an hour on both days, right across them.
		garminRide(t.fake, 501, "2026-11-20 06:30:00", -100);
		garminRide(t.fake, 502, "2026-11-21 06:30:00", 100);
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, json_extract(list_json, '$.duration') AS timer, json_extract(list_json, '$.elapsedDuration') AS clock FROM activity ORDER BY activity_id"), [
			{ activity_id: 501, timer: -100, clock: -100 },
			{ activity_id: 502, timer: 100, clock: 100 },
		]);
		const s = t.importZip(makeStravaExport([{ id: 9001, date: ru("2026-11-20 06:00:00"), elapsedSeconds: 3600 }, { id: 9002, date: ru("2026-11-21 06:00:00"), elapsedSeconds: 3600 }]));
		assert.deepEqual(t.twins(), [[9001, null, null], [9002, 502, "overlap"]], "only the one with a real length is a twin");
		assert.deepEqual([s.strava?.overlapGarmin, s.strava?.onlyInStrava], [1, 1]);
	});

	it("Garmin's length is the longer of its timer and its time from start to end: a recording that falls into either is its twin", async () => {
		const t = importBench();
		// 501 stood paused for most of an hour: ten minutes on its timer, sixty from start to end.
		garminRide(t.fake, 501, "2026-11-20 06:00:00", 600);
		t.fake.activities.at(-1)!.elapsedDuration = 3600;
		// 502 as Garmin lists an activity it gives no time from start to end for: an hour on the timer alone.
		garminRide(t.fake, 502, "2026-11-21 06:00:00", 3600);
		delete t.fake.activities.at(-1)!.elapsedDuration;
		// 503 lasted ten minutes by either: half an hour in, nothing of it is left to overlap.
		garminRide(t.fake, 503, "2026-11-22 06:00:00", 600);
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, json_extract(list_json, '$.duration') AS timer, json_extract(list_json, '$.elapsedDuration') AS clock FROM activity ORDER BY activity_id"), [
			{ activity_id: 501, timer: 600, clock: 3600 },
			{ activity_id: 502, timer: 3600, clock: null },
			{ activity_id: 503, timer: 600, clock: 600 },
		]);
		// Strava: twenty minutes on each of the three days, begun half an hour after Garmin's start.
		const halfAnHourIn = (id: number, day: string): StravaRow => ({ id, date: ru(`${day} 06:30:00`), elapsedSeconds: 1200 });
		t.importZip(makeStravaExport([halfAnHourIn(9001, "2026-11-20"), halfAnHourIn(9002, "2026-11-21"), halfAnHourIn(9003, "2026-11-22")]));
		assert.deepEqual(t.twins(), [[9001, 501, "overlap"], [9002, 502, "overlap"], [9003, null, null]]);
	});

	it("of two Garmin activities it overlaps to the same share, the twin is the one with the lower id, whichever started first", async () => {
		for (const [first, second] of [[501, 502], [502, 501]] as const) {
			const t = importBench();
			// Two rides of half an hour, one after the other; Strava's 40 minutes take 20 of each.
			garminRide(t.fake, first, "2026-11-20 06:00:00", 1800);
			garminRide(t.fake, second, "2026-11-20 06:30:00", 1800);
			await t.sync();
			t.importZip(makeStravaExport([{ id: 9001, date: ru("2026-11-20 06:10:00"), elapsedSeconds: 2400 }]));
			assert.deepEqual(t.twins(), [[9001, 501, "overlap"]], `the earlier one is ${first}`);
		}
	});

	it("a Garmin activity without a start in GMT is nobody's twin, and the import goes through", async () => {
		const t = importBench();
		t.fake.addActivity(501, "2026-11-20 06:00:00");
		t.fake.addActivity(502, "2026-11-21 06:00:00");
		delete t.fake.activities.at(-1)!.startTimeGMT;
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, start_gmt FROM activity ORDER BY activity_id"), [{ activity_id: 501, start_gmt: "2026-11-20 06:00:00" }, { activity_id: 502, start_gmt: null }]);
		const s = t.importZip(makeStravaExport([{ id: 9001, date: ru("2026-11-20 06:00:00") }, { id: 9002, date: ru("2026-11-21 06:00:00") }]));
		assert.deepEqual(t.twins(), [[9001, 501, "same_start"], [9002, null, null]]);
		assert.deepEqual([s.strava?.sameAsGarmin, s.strava?.onlyInStrava], [1, 1]);
	});
});

describe("the first time in a GPX file", () => {
	it("is found behind a preamble of several thousand characters", () => {
		const t = importBench();
		const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx creator="StravaGPX"><metadata><name>${"A long ride. ".repeat(500)}</name><time>2026-11-20T13:07:09Z</time></metadata><trk><trkseg><trkpt lat="1" lon="2"><time>2026-11-20T13:07:10Z</time></trkpt></trkseg></trk></gpx>\n`;
		assert.ok(gpx.indexOf("<time>") > 6000);
		t.importZip(makeStravaExport([{ id: 9001, date: ru("2026-11-20 13:07:09"), file: "activities/9001.gpx" }], { "activities/9001.gpx": gpx }));
		assert.deepEqual(t.rows("SELECT path, format, created_gmt FROM export_file"), [{ path: "activities/9001.gpx", format: "gpx", created_gmt: "2026-11-20 13:07:09" }]);
	});
});

describe("what an import says while it works", () => {
	it("Garmin's export: one line, how many files of the watch were indexed; Strava's archive: nothing", () => {
		const t = importBench();
		const s = t.importZip(smallGarminExport());
		assert.equal(s.files.seen, 3);
		assert.deepEqual(t.logs, ["3 files from the watch indexed"]);
		t.importZip(makeStravaExport(...twoRides()));
		assert.deepEqual(t.logs, ["3 files from the watch indexed"]);
	});
});

describe("a Strava activity a newer archive lists differently", () => {
	it("is brought up to date in every column worked out from its row: start, type, sport, name, file and the file's hash", async () => {
		const t = importBench();
		// A zone east of UTC in the archive, so that the local start is not the GMT one.
		await t.sync();
		const older = t.importZip(makeStravaExport([{ id: 9001, date: ru("2026-11-20 13:07:09"), name: "Заезд", type: "Велосипед", file: "activities/9001.gpx" }], { "activities/9001.gpx": GPX("2026-11-20T13:07:09Z") }));
		const before = t.one("SELECT start_gmt, start_local, type, sport, name, file_path, file_sha256, first_run, last_run FROM strava_activity WHERE strava_id = 9001");
		assert.deepEqual(before, { start_gmt: "2026-11-20 13:07:09", start_local: "2026-11-20 18:07:09", type: "Велосипед", sport: "cycling", name: "Заезд", file_path: "activities/9001.gpx", file_sha256: sha256(GPX("2026-11-20T13:07:09Z")), first_run: older.runId, last_run: older.runId });

		// Edited at Strava since: the start moved, it is a run now, it has another name, and the file was uploaded anew.
		const fit = makeFit(4, Date.parse("2026-11-20T21:30:00Z"), 7);
		const newer = t.importZip(makeStravaExport([{ id: 9001, date: ru("2026-11-20 21:30:00"), name: "Вечерний бег", type: "Бег", file: "activities/9001-again.fit" }], { "activities/9001-again.fit": fit }));
		assert.deepEqual([newer.strava?.added, newer.strava?.changed], [0, 1]);
		assert.deepEqual(t.one("SELECT start_gmt, start_local, type, sport, name, file_path, file_sha256, first_run, last_run FROM strava_activity WHERE strava_id = 9001"), {
			start_gmt: "2026-11-20 21:30:00",
			start_local: "2026-11-21 02:30:00",
			type: "Бег",
			sport: "running",
			name: "Вечерний бег",
			file_path: "activities/9001-again.fit",
			file_sha256: sha256(fit),
			first_run: older.runId,
			last_run: newer.runId,
		});
		assert.deepEqual(t.rows("SELECT day, sport, file_path FROM v_strava_activities"), [{ day: "2026-11-21", sport: "running", file_path: "activities/9001-again.fit" }]);
		// The row's hash is the newer row's too: the same archive once more changes nothing.
		const again = t.importZip(makeStravaExport([{ id: 9001, date: ru("2026-11-20 21:30:00"), name: "Вечерний бег", type: "Бег", file: "activities/9001-again.fit" }], { "activities/9001-again.fit": fit }));
		assert.deepEqual([again.strava?.added, again.strava?.changed, again.files.added], [0, 0, 0]);
	});
});

describe("a Strava file whose name is written in capitals", () => {
	it("has its format in small letters all the same, and is read as what it is", () => {
		const t = importBench();
		const fit = makeFit(4, Date.parse("2026-11-21T07:00:00Z"), 9);
		const s = t.importZip(
			makeStravaExport(
				[
					{ id: 9001, date: ru("2026-11-20 13:07:09"), file: "activities/9001.GPX" },
					{ id: 9002, date: ru("2026-11-21 07:00:00"), file: "activities/9002.FIT" },
					{ id: 9003, date: ru("2026-11-22 09:00:00"), file: "activities/9003.GPX.GZ" },
				],
				{ "activities/9001.GPX": GPX("2026-11-20T13:07:09Z"), "activities/9002.FIT": fit, "activities/9003.GPX.GZ": gz(GPX("2026-11-22T09:00:00Z")) },
			),
		);
		assert.deepEqual(s.files, { seen: 3, added: 3, byKind: { gpx: 2, "fit type 4": 1 } });
		assert.deepEqual(t.rows("SELECT path, format, fit_type, created_gmt, sha256 FROM export_file ORDER BY path"), [
			{ path: "activities/9001.GPX", format: "gpx", fit_type: null, created_gmt: "2026-11-20 13:07:09", sha256: sha256(GPX("2026-11-20T13:07:09Z")) },
			{ path: "activities/9002.FIT", format: "fit", fit_type: 4, created_gmt: "2026-11-21 07:00:00", sha256: sha256(fit) },
			// Packed under a name in capitals: unpacked all the same, and indexed by what is inside.
			{ path: "activities/9003.GPX.GZ", format: "gpx", fit_type: null, created_gmt: "2026-11-22 09:00:00", sha256: sha256(GPX("2026-11-22T09:00:00Z")) },
		]);
	});
});

describe("the export's days, counted against the API's", () => {
	it("are told also when the archive has no day from the API at all: an export imported before the first sync", () => {
		const t = importBench();
		const s = t.importZip(
			makeGarminExport({
				uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }, { calendarDate: "2026-11-21", totalSteps: 9000 }],
				sleep: [{ calendarDate: "2026-11-21", sleepStartTimestampGMT: "2026-11-20T19:00:00.0", sleepEndTimestampGMT: "2026-11-21T02:00:00.0" }],
			}),
		);
		assert.equal(t.one("SELECT count(*) AS n FROM day_data").n, 0);
		assert.deepEqual(s.checks, ["days with a daily summary: 2 in the export, 0 from the API, 0 in both", "nights of sleep: 1 in the export, 0 from the API, 0 in both"]);
	});
});

describe("the export's activities, counted against the API's", () => {
	it("a record of the list that has no id, or none that is a number, is stored but is no activity to count; nor is a record of another kind that names one", async () => {
		const t = importBench();
		t.fake.addActivity(501, "2026-11-20 06:00:00");
		t.fake.addActivity(502, "2026-11-21 06:00:00");
		await t.sync();
		const s = t.importZip(
			makeGarminExport({
				activities: [
					{ activityId: 501, startTimeLocal: "2026-11-20T11:00:00.0" },
					{ startTimeLocal: "2026-11-21T11:00:00.0", name: "the id is missing" },
					{ activityId: null, startTimeLocal: "2026-11-22T11:00:00.0" },
				],
				// A record of another kind that names an activity, as the sweat loss of each one does.
				hydration: [{ activityId: 777, calendarDate: "2026-11-20", estimatedSweatLossInML: 500, duration: 3600 }],
			}),
		);
		assert.deepEqual(s.records, { summarizedActivities: { seen: 3, added: 3 }, HydrationLogFile: { seen: 1, added: 1 } });
		assert.deepEqual(s.checks, ["activities: 1 in the export, 2 from the API, 1 in both, 0 only in the export, 1 only from the API"]);
	});
});

describe("a file of the watch that is named .fit and is no FIT file", () => {
	it("is indexed without a type and counted as 'fit type ?', and never is an activity's file", async () => {
		const t = importBench();
		const junk = Buffer.from("this was cut off before the watch had written anything of a FIT file");
		const s = t.importZip(makeGarminExport({ uploaded: { "1.fit": makeFit(4, Date.parse("2026-11-20T10:00:00Z"), 1), "2.fit": junk } }));
		assert.deepEqual(s.files, { seen: 2, added: 2, byKind: { "fit type 4": 1, "fit type ?": 1 } });
		assert.deepEqual(t.one("SELECT format, fit_type, created_gmt, activity_id, bytes FROM export_file WHERE sha256 = ?", sha256(junk)), { format: "fit", fit_type: null, created_gmt: null, activity_id: null, bytes: junk.length });
		assert.deepEqual(s.checks.filter((c) => c.startsWith("activity files: ")), ["activity files: 1 in the export, 0 of them byte for byte the file the API gave"]);
	});
});

describe("a file of Garmin's export that holds no object", () => {
	it("null, a number, a text or a list of such is one record as it stands, without a day, whatever kind it is", () => {
		const t = importBench();
		const contents: Record<string, unknown> = {
			"DI-Connect-Metrics/TrainingHistory_20260101_20260410_123456789.json": null,
			"DI-Connect-Wellness/123456789_fitnessAgeData.json": 31.5,
			"DI-Connect-Wellness/123456789_userBioMetrics.json": "nothing yet",
			"DI-Connect-Fitness/someone@example.com_1_summarizedActivities.json": [null, 7, "x", { activityId: 5, startTimeLocal: "2026-11-20T10:00:00.0" }],
			"DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json": [null],
		};
		const s = t.importZip(makeGarminExport({ extra: Object.fromEntries(Object.entries(contents).map(([path, value]) => [`DI_CONNECT/${path}`, JSON.stringify(value)])) }));
		assert.deepEqual(s.records, { TrainingHistory: { seen: 1, added: 1 }, fitnessAgeData: { seen: 1, added: 1 }, userBioMetrics: { seen: 1, added: 1 }, summarizedActivities: { seen: 1, added: 1 }, UDSFile: { seen: 1, added: 1 } });
		assert.deepEqual(
			t.rows("SELECT kind, payload, day FROM export_record ORDER BY kind"),
			[
				{ kind: "TrainingHistory", payload: "null", day: null },
				{ kind: "UDSFile", payload: "[null]", day: null },
				{ kind: "fitnessAgeData", payload: "31.5", day: null },
				{ kind: "summarizedActivities", payload: JSON.stringify(contents["DI-Connect-Fitness/someone@example.com_1_summarizedActivities.json"]), day: null },
				{ kind: "userBioMetrics", payload: '"nothing yet"', day: null },
			],
		);
		assert.deepEqual(s.checks, [], "nothing in it is an activity or a day to compare");
	});
});

describe("a watch file and the file the API gave", () => {
	it("only a file the archive holds as downloaded gives the watch's file its activity: a path beside another status does not", async () => {
		const t = importBench();
		const ride = makeFit(4, Date.parse("2026-11-20T10:00:00Z"), 1);
		const run = makeFit(4, Date.parse("2026-11-21T10:00:00Z"), 2);
		t.fake.addActivity(501, "2026-11-20 10:00:00", { file: makeZip({ "501_ACTIVITY.fit": ride }) });
		t.fake.addActivity(502, "2026-11-21 10:00:00", { file: makeZip({ "502_ACTIVITY.fit": run }) });
		const s = await runSync({ db: t.db, client: t.fake, dataDir: t.dir, now: () => new Date(t.clock.t), sleep: async (ms) => void (t.clock.t += ms), minIntervalMs: 1, budget: 10_000 });
		assert.deepEqual(s.failedSteps, []);
		assert.deepEqual(t.rows("SELECT activity_id, file_status, file_path IS NOT NULL AS has_path FROM activity ORDER BY activity_id"), [{ activity_id: 501, file_status: 200, has_path: 1 }, { activity_id: 502, file_status: 200, has_path: 1 }]);
		// A state only a hand's edit leaves: the file lies there, but the archive no longer counts it as Garmin's answer.
		t.db.prepare("UPDATE activity SET file_status = 404 WHERE activity_id = 502").run();
		const imported = t.importZip(makeGarminExport({ uploaded: { "1.fit": ride, "2.fit": run } }));
		assert.deepEqual(t.rows("SELECT sha256, activity_id FROM export_file ORDER BY activity_id IS NULL, activity_id"), [{ sha256: sha256(ride), activity_id: 501 }, { sha256: sha256(run), activity_id: null }]);
		assert.deepEqual(imported.checks.filter((c) => c.startsWith("activity files: ")), ["activity files: 2 in the export, 1 of them byte for byte the file the API gave"]);
	});
});

describe("what is taken from Garmin's export", () => {
	it("a JSON file in a folder below a taken folder is left, and counted under that folder", () => {
		const t = importBench();
		const s = t.importZip(
			makeGarminExport({
				uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }],
				extra: {
					"DI_CONNECT/DI-Connect-Wellness/older/2020-01-01_2020-04-10_123456789_sleepData.json": JSON.stringify([{ calendarDate: "2020-01-02", sleepStartTimestampGMT: "2020-01-01T19:00:00.0" }]),
					"DI_CONNECT/DI-Connect-Metrics/a/b/TrainingHistory_20200101_20200410_123456789.json": JSON.stringify([{ calendarDate: "2020-01-02", trainingStatus: "PRODUCTIVE" }]),
					"DI_CONNECT/DI-Connect-User/more/UserGoal_2020.json": JSON.stringify([{ userGoalType: "STEPS" }]),
				},
			}),
		);
		assert.deepEqual(s.records, { UDSFile: { seen: 1, added: 1 } });
		assert.deepEqual(t.rows("SELECT kind FROM export_record"), [{ kind: "UDSFile" }]);
		assert.deepEqual([s.leftInZip["DI_CONNECT/DI-Connect-Wellness/"], s.leftInZip["DI_CONNECT/DI-Connect-Metrics/"], s.leftInZip["DI_CONNECT/DI-Connect-User/"]], [1, 1, 3], "the kit's two files of the user folder and the one below it");
	});
});

describe("the fence and the import", () => {
	it("runImport asks the fence itself: a data folder outside it is refused before the export is read, and nothing is kept there", async () => {
		const base = tempDir();
		const fence = join(base, "fenced");
		const outside = join(base, "outside");
		mkdirSync(outside);
		// The database is one inside the fence; only the folder the export would be kept in is not.
		const db = openArchive(join(fence, "archive"));
		cleanups.push(() => db.close());
		const file = join(base, "export.zip");
		writeFileSync(file, smallGarminExport());
		await fenced(fence, () => {
			for (const given of [file, join(base, "no-such.zip")]) {
				assert.throws(() => runImport({ db, dataDir: outside, file: given }), (err: Error) => err.message === `refusing to work on an archive outside ${fence}: ${outside}`, basename(given));
			}
		});
		assert.deepEqual(readdirSync(outside), [], "no export folder, no copy");
		assert.equal((db.prepare("SELECT count(*) AS n FROM import_run").get() as { n: number }).n, 0);
	});
});

describe("the times of an import run", () => {
	it("started_at is the clock when the import began, before the export was read; finished_at the clock after the last row", () => {
		const t = importBench();
		const file = t.placed(makeStravaExport(...twoRides()));
		// A clock that is a minute further on every time it is read.
		let read = 0;
		const s = runImport({ db: t.db, dataDir: t.dir, file, now: () => new Date(Date.parse("2026-11-26T23:59:30Z") + 60_000 * read++) });
		assert.deepEqual(t.one("SELECT started_at, finished_at FROM import_run WHERE id = ?", s.runId), { started_at: "2026-11-26T23:59:30.000Z", finished_at: "2026-11-27T00:00:30.000Z" });
		assert.equal(read, 2, "the clock is read at the beginning and at the end, not in between");
		assert.match(s.keptAs, /^export\/strava-export-2026-11-26-/, "the kept copy carries the day the import began");
	});
});

describe("v_all_activities, a Garmin activity with several twins at Strava", () => {
	it("is one row: strava_id is the lowest of them, and a distance the watch did not measure is the longest of the overlapping recordings", async () => {
		const t = importBench();
		// A ride of two hours on the watch, without a distance.
		garminRide(t.fake, 501, "2026-11-20 06:00:00", 7200, { distance: 0 });
		await t.sync();
		t.importZip(
			makeStravaExport([
				// Listed in an order that is not the order of their ids.
				{ id: 9003, date: ru("2026-11-20 06:00:02"), elapsedSeconds: 7200, distanceMeters: 99_000 },
				{ id: 9002, date: ru("2026-11-20 06:45:00"), elapsedSeconds: 3600, distanceMeters: 12_000 },
				{ id: 9001, date: ru("2026-11-20 06:30:00"), elapsedSeconds: 1800, distanceMeters: 5000 },
			]),
		);
		assert.deepEqual(t.twins(), [[9001, 501, "overlap"], [9002, 501, "overlap"], [9003, 501, "same_start"]]);
		assert.deepEqual(t.rows("SELECT source, id, distance_km, strava_id FROM v_all_activities"), [{ source: "garmin", id: 501, distance_km: 12, strava_id: 9001 }]);
	});
});

describe("v_all_activities, column by column", () => {
	it("a Garmin row has what v_activities has for it and a Strava row what v_strava_activities has, each number under its own name", async () => {
		const t = importBench();
		// Garmin's run: the fake's timer and time in motion, and a time from start to end beside them.
		t.fake.addActivity(501, "2026-11-20 06:00:00");
		t.fake.activities.at(-1)!.elapsedDuration = 4000;
		await t.sync();
		t.importZip(
			makeStravaExport([
				{ id: 9001, date: ru("2026-11-22 06:00:00"), elapsedSeconds: 3000, movingSeconds: 2790, distanceMeters: 21_500, avgHr: 131, maxHr: 160, elevationGain: 250.5, calories: 610 },
				// One Strava gives no moving time for.
				{ id: 9002, date: ru("2026-11-23 06:00:00"), elapsedSeconds: 1800, movingSeconds: 0, distanceMeters: 5000, avgHr: 120, maxHr: 150, elevationGain: 30.5, calories: 300 },
			]),
		);
		const columns = "start_gmt, start_local, day, sport, type, name, distance_km, duration_min, elapsed_min, moving_min, avg_hr, max_hr, elevation_gain_m, calories";
		const numbers = (row: Record<string, unknown>) => [row.distance_km, row.duration_min, row.elapsed_min, row.moving_min, row.avg_hr, row.max_hr, row.elevation_gain_m, row.calories];
		const garmin = t.one(`SELECT ${columns} FROM v_activities WHERE activity_id = 501`);
		const strava = t.one(`SELECT ${columns} FROM v_strava_activities WHERE strava_id = 9001`);
		const still = t.one(`SELECT ${columns} FROM v_strava_activities WHERE strava_id = 9002`);
		assert.deepEqual(numbers(garmin), [8.126, 61.5, 66.7, 61.2, 141, 167, 48, 642], "the fake's activity, every number another");
		// Strava has no timer: the duration is the moving time. Between them the two rows have every pair of
		// the three lengths apart, so none of the three can stand in another's column unseen.
		assert.deepEqual(numbers(strava), [21.5, 46.5, 50, 46.5, 131, 160, 250.5, 610], "the listed one: duration and moving time 2790 s, elapsed 3000 s");
		assert.deepEqual(numbers(still), [5, 30, 30, 0, 120, 150, 30.5, 300], "the one without a moving time: its duration is the elapsed 1800 s");
		assert.deepEqual(t.rows(`SELECT source, id, ${columns}, is_parent, parent_id, strava_id FROM v_all_activities ORDER BY id`), [
			{ source: "garmin", id: 501, ...garmin, is_parent: 0, parent_id: null, strava_id: null },
			{ source: "strava", id: 9001, ...strava, is_parent: 0, parent_id: null, strava_id: 9001 },
			{ source: "strava", id: 9002, ...still, is_parent: 0, parent_id: null, strava_id: 9002 },
		]);
	});
});

describe("views over Garmin's export", () => {
	it("v_biometrics leaves out a change that has no day", () => {
		const t = importBench();
		const s = t.importZip(makeGarminExport({ bioMetrics: [{ metaData: { calendarDate: "2026-11-20T00:00:00.0" }, weight: { weight: 82_400 } }, { weight: { weight: 83_000 } }, { metaData: { calendarDate: null }, weight: { weight: 81_000 } }] }));
		assert.deepEqual(s.records, { userBioMetrics: { seen: 3, added: 3 } });
		assert.deepEqual(t.rows("SELECT day FROM export_record WHERE kind = 'userBioMetrics' ORDER BY day IS NULL, day").map((r) => r.day), ["2026-11-20", null, null]);
		assert.deepEqual(t.rows("SELECT day, weight_kg FROM v_biometrics"), [{ day: "2026-11-20", weight_kg: 82.4 }]);
	});

	it("v_export_coverage keeps the two exports apart also for a kind both of them have", () => {
		const t = importBench();
		// A file of Garmin's whose kind comes out as the name of one of Strava's lists.
		t.importZip(makeGarminExport({ extra: { "DI_CONNECT/DI-Connect-Fitness/bikes.csv.json": JSON.stringify([{ calendarDate: "2026-11-20", name: "Gravel" }, { calendarDate: "2026-11-22", name: "Road" }]) } }));
		t.importZip(makeStravaExport(...twoRides()));
		assert.deepEqual(t.rows("SELECT source, kind, records, first_day, last_day FROM v_export_coverage WHERE kind = 'bikes.csv' ORDER BY source"), [
			{ source: "garmin_export", kind: "bikes.csv", records: 2, first_day: "2026-11-20", last_day: "2026-11-22" },
			{ source: "strava_export", kind: "bikes.csv", records: 1, first_day: null, last_day: null },
		]);
	});
});

describe("viewsOf", () => {
	it("names the program's views on the connection that writes too, where they are the file's own and none is temporary; the API's first, then those over imports", () => {
		const dir = tempDir();
		const db = openArchive(dir);
		cleanups.push(() => db.close());
		assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_temp_master WHERE type = 'view'").get() as { n: number }).n, 0);
		assert.deepEqual(viewsOf(db), VIEW_NAMES);
		assert.deepEqual(viewsOf(db).slice(-Object.keys(IMPORT_VIEWS).length), Object.keys(IMPORT_VIEWS));
		assert.equal(viewsOf(db)[0], "v_daily");
		// One of them gone from the file: it is not named any more.
		db.exec("DROP VIEW v_strava_activities");
		assert.deepEqual(viewsOf(db), VIEW_NAMES.filter((name) => name !== "v_strava_activities"));
	});
});

// ---- the import command ---------------------------------------------------------------------

describe("the import command", () => {
	it("prints what the import says while it works, before its summary", () => {
		const base = tempDir();
		const file = join(base, "export.zip");
		writeFileSync(file, smallGarminExport());
		const r = cli(["import", file, "--data", join(base, "archive")], base);
		assert.equal(r.code, 0, r.all);
		const said = r.out.split("\n");
		assert.equal(said[0], "3 files from the watch indexed");
		assert.match(said[1]!, /^import 1: garmin export from export\.zip, kept as export\/garmin-export-\d{4}-\d\d-\d\d-[0-9a-f]{8}\.zip$/);
	});

	it("has no line about what was left when nothing of the zip was left", () => {
		const base = tempDir();
		const file = join(base, "export.zip");
		// Nothing but one file that is taken.
		writeFileSync(file, makeZip({ "DI_CONNECT/DI-Connect-Aggregator/UDSFile_2026-01-01_2026-04-10.json": JSON.stringify([{ calendarDate: "2026-11-20", totalSteps: 8000 }]) }));
		const r = cli(["import", file, "--data", join(base, "archive")], base);
		assert.equal(r.code, 0, r.all);
		const said = r.out.split("\n").filter(Boolean);
		assert.match(said[1]!, /^import 1: garmin export from export\.zip, kept as export\/garmin-export-/);
		assert.deepEqual(said.slice(2, 4), ["  records: 1 read, 1 new (UDSFile 1)", "  files indexed: 0, 0 new ()"]);
		assert.deepEqual(said.filter((line) => line.includes("left in the zip")), [], r.out);
		assert.equal(said.at(-1), "  days with a daily summary: 1 in the export, 0 from the API, 0 in both", "the comparison is the last line");
	});

	it("folds the write-ahead log back into the one database file, also while a reader has the archive open", () => {
		const base = tempDir();
		const dir = join(base, "archive");
		openArchive(dir).close();
		const file = join(base, "export.zip");
		writeFileSync(file, smallGarminExport());
		// Somebody looking at the archive: connected, and not in the middle of a question.
		const reader = new DatabaseSync(join(dir, "garmin.sqlite"), { readOnly: true });
		cleanups.push(() => reader.close());
		assert.equal((reader.prepare("SELECT count(*) AS n FROM import_run").get() as { n: number }).n, 0);
		const r = cli(["import", file, "--data", dir], base);
		assert.equal(r.code, 0, r.all);
		const wal = join(dir, "garmin.sqlite-wal");
		assert.ok(!existsSync(wal) || statSync(wal).size === 0, `nothing is left in the write-ahead log: ${existsSync(wal) ? statSync(wal).size : 0} bytes`);
		assert.equal((reader.prepare("SELECT count(*) AS n FROM import_run").get() as { n: number }).n, 1, "and the reader sees the import");
	});
});

describe("status and an import run that never finished", () => {
	it("such a row, left by a hand or a version that wrote differently, is no import: no line for it, and the line of a finished one is as ever", () => {
		const base = tempDir();
		const dir = join(base, "archive");
		const db = openArchive(dir);
		try {
			const file = join(base, "strava.zip");
			writeFileSync(file, makeStravaExport(...twoRides()));
			runImport({ db, dataDir: dir, file });
			// This program writes a run and its end in one transaction, so it never leaves such a row itself.
			db.prepare("INSERT INTO import_run (source, file_name, file_sha256, file_bytes, started_at) VALUES ('garmin_export', 'half.zip', '00', 1, '2026-11-01T00:00:00.000Z')").run();
		} finally {
			db.close();
		}
		const r = cli(["status", "--data", dir], base);
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(r.out.split("\n").filter((line) => line.startsWith("imported ")).map((line) => line.replace(/\d{4}-\d\d-\d\d\)$/, "DAY)")), ["imported strava export: 2 activities, 2 of them only in Strava (last import DAY)"]);
	});
});

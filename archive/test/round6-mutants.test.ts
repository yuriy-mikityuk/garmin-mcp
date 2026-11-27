// What the rules of rounds 5 and 6 still let through after the other test files were written:
// single changes to the sources that no test noticed. Each test here fails on one of them and
// passes on the sources as they are. The change is named in the describe block by its id in the
// mutation lists of the round (m-round56.mjs, or m-round4.mjs brought up to date); what was
// found, and the changes that are equivalent, are in review6/mutation6.md.
//
//   - runImport itself refuses a folder given for the export (the command line asks first since
//     round 5, so only a caller of runImport sees its own check);
//   - importing an export whose copy is kept changes nothing in data/export: the copy and the
//     folder are not chmod'ed when their mode is right (their status time stays), and a stale
//     half-written copy stays until the next new copy is written;
//   - a record of another kind than personalRecord that names an activity keeps the date Garmin
//     wrote in it;
//   - an ImportRefused is one line by itself, for whoever reads it in-process;
//   - the order of asking for refused files and details: a loud one first, then those down to a
//     look a week by the time of their last look, oldest first;
//   - of two versions of a key one import brings, the view shows the one with the lower sha256,
//     whatever order the export lists them in; v_sweat_loss has a row for each activity of a day;
//   - the fence: a loop of links where garmin.sqlite should be does not run it out of stack, and a
//     relative link that is not there yet leads from where it really lies.
//
// Exports are built in memory with test/export-kit.ts; Garmin is test/fake-garmin.ts, whose
// profile is in Asia/Tashkent (five hours ahead of GMT all year). Nothing here talks to the
// network, and every archive lives in a temp folder of its own.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { insideFence, openArchive } from "../src/db.ts";
import { ImportRefused, type ImportSummary, runImport } from "../src/imports.ts";
import { runSync } from "../src/sync.ts";
import { makeGarminExport, makeStravaExport, makeZip, stravaDateRu } from "./export-kit.ts";
import { FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const NOW = "2026-11-26T08:00:00Z";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round6-mutants-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * An archive in a temp folder (data/ beside inbox/, where the zips to import are put), a fake
 * Garmin account and a clock that moves only when the code sleeps or the test moves it.
 */
function bench() {
	const base = tempDir();
	const dir = join(base, "data");
	const inbox = join(base, "inbox");
	mkdirSync(inbox);
	const db = openArchive(dir);
	cleanups.push(() => db.close());
	const clock = { t: Date.parse(NOW) };
	const fake = new FakeGarmin();
	const logs: string[] = [];
	/** A sync on the test's clock; by default the two steps an import builds on, the profile and the list of activities. */
	const sync = (only: string[] | undefined = ["snapshots", "activity_list"]) =>
		runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000, only, log: (l) => logs.push(l) });
	let n = 0;
	const importZip = (zip: Buffer, name = `export-${++n}.zip`): ImportSummary => {
		const file = join(inbox, name);
		writeFileSync(file, zip);
		return runImport({ db, dataDir: dir, file, now: () => new Date(clock.t), log: (l) => logs.push(l) });
	};
	// Copies with an ordinary prototype, so rows compare equal to objects written out in a test.
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	return { base, dir, inbox, db, clock, fake, logs, sync, importZip, rows, one };
}
type Bench = ReturnType<typeof bench>;

/** Waits `ms` without letting anything else run, so that a time stamp taken after it differs. */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ---- the kept copy -------------------------------------------------------------------------

describe("the kept copy and data/export are made mode 600 and 700 only where their mode differs (m-round56 KP9)", () => {
	it("importing the same export again changes the mode of neither, so neither's status time moves", () => {
		const t = bench();
		const zip = makeGarminExport({ uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }] });
		const first = t.importZip(zip);
		const copy = join(t.dir, first.keptAs);
		const folder = join(t.dir, "export");
		const before = [statSync(copy), statSync(folder)];
		assert.deepEqual(before.map((s) => s.mode & 0o777), [0o600, 0o700]);
		pause(30);
		const again = t.importZip(zip);
		assert.equal(again.keptAs, first.keptAs, "the copy already there is the kept copy");
		const after = [statSync(copy), statSync(folder)];
		assert.deepEqual(after.map((s) => s.mode & 0o777), [0o600, 0o700]);
		// chmod marks a file changed even when it gives the mode the file already has.
		assert.deepEqual(after.map((s) => s.ctimeMs), before.map((s) => s.ctimeMs), "the copy and the folder were not touched");
	});
});

// ---- the fence -------------------------------------------------------------------------------

describe("the fence and links whose target is not there yet (m-round56 FC9, FC7)", () => {
	/** Calls insideFence with the fence set to `fence`, and gives what it threw (undefined when it let the folder in). */
	const fenced = (fence: string, dataDir: string): unknown => {
		const was = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		process.env.GARMIN_ARCHIVE_ONLY_UNDER = fence;
		try {
			insideFence(dataDir);
			return undefined;
		} catch (err) {
			return err;
		} finally {
			if (was === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
			else process.env.GARMIN_ARCHIVE_ONLY_UNDER = was;
		}
	};

	it("links that lead to each other where garmin.sqlite should be are followed at most 40 deep: the fence answers and does not run out of stack", () => {
		for (const relative of [false, true]) {
			const fence = tempDir();
			const dir = join(fence, "data");
			mkdirSync(dir);
			symlinkSync(relative ? "loop" : join(dir, "loop"), join(dir, "garmin.sqlite"));
			symlinkSync(relative ? "garmin.sqlite" : join(dir, "garmin.sqlite"), join(dir, "loop"));
			const err = fenced(fence, dir);
			assert.ok(!(err instanceof RangeError), `the fence gave an answer for a loop of ${relative ? "relative" : "absolute"} links, not ${err instanceof Error ? err.message : String(err)}`);
			if (err !== undefined) assert.match(String((err as Error).message), /^refusing to work on an archive outside /);
		}
	});

	it("a relative link that is not there yet leads from where it really lies, also when the data folder is named through a link", () => {
		// The data folder is fence/a/b, where fence/a is a link to fence/deep/er. Its garmin.sqlite is a link
		// "../../../x.sqlite": from the folder where it really lies that is fence/x.sqlite, inside the fence;
		// counted from the folder as it was named it would be beside the fence.
		const fence = tempDir();
		mkdirSync(join(fence, "deep", "er", "b"), { recursive: true });
		symlinkSync(join(fence, "deep", "er"), join(fence, "a"));
		const dir = join(fence, "a", "b");
		symlinkSync("../../../x.sqlite", join(dir, "garmin.sqlite"));
		assert.equal(fenced(fence, dir), undefined, "let in");
		// The system follows the link the same way: the archive is made at fence/x.sqlite.
		const was = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		process.env.GARMIN_ARCHIVE_ONLY_UNDER = fence;
		try {
			openArchive(dir).close();
		} finally {
			if (was === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
			else process.env.GARMIN_ARCHIVE_ONLY_UNDER = was;
		}
		assert.ok(lstatSync(join(fence, "x.sqlite")).isFile(), "the archive is where the link leads");
		// One step more leads out of the fence, and that is refused.
		rmSync(join(dir, "garmin.sqlite"));
		symlinkSync("../../../../x.sqlite", join(dir, "garmin.sqlite"));
		const err = fenced(fence, dir);
		assert.ok(err instanceof Error && err.message.startsWith(`refusing to work on an archive outside ${fence}: ${join(dir, "garmin.sqlite")} (a link to `), String(err));
	});
});

describe("half-written copies are cleared only before a new copy is written (m-round56 KP22)", () => {
	it("importing an export whose copy is already kept changes nothing in data/export, not even a half-written copy left by an import that was stopped; the next new copy clears it", () => {
		const t = bench();
		const exportOf = (steps: number) => makeZip({ "DI_CONNECT/DI-Connect-Aggregator/UDSFile_2026-11-20_2026-11-20.json": JSON.stringify([{ calendarDate: "2026-11-20", totalSteps: steps }]) });
		const first = t.importZip(exportOf(8000));
		const stale = join(t.dir, "export", "garmin-export-2026-11-01-0123abcd.zip.partial");
		writeFileSync(stale, "half of an export");
		const listing = () => readdirSync(join(t.dir, "export")).sort();
		const before = listing();
		const again = t.importZip(exportOf(8000));
		assert.equal(again.keptAs, first.keptAs);
		assert.deepEqual(listing(), before, "the folder is as it was");
		const other = t.importZip(exportOf(9000));
		assert.notEqual(other.keptAs, first.keptAs);
		assert.deepEqual(listing(), [basename(first.keptAs), basename(other.keptAs)].sort(), "a new copy was written and the half-written one is gone");
	});
});

// ---- the day of a record ---------------------------------------------------------------------

describe("only a personal record takes the day of the activity it names (m-round56 DV9)", () => {
	it("a record of another kind that names an activity of the archive keeps the date Garmin wrote in it", async () => {
		const t = bench();
		// A run that began at 23:30 on the profile's clock (Asia/Tashkent): its day is 2026-11-20.
		t.fake.addActivity(701, "2026-11-20 23:30:00");
		Object.assign(t.fake.activities.at(-1)!, { startTimeGMT: "2026-11-20 18:30:00" });
		const s = await t.sync();
		assert.deepEqual([s.errors, s.failedSteps], [0, []]);
		t.importZip(
			makeGarminExport({
				// Garmin logged the sweat loss of that run under the next day.
				hydration: [{ activityId: 701, calendarDate: "2026-11-21", estimatedSweatLossInML: 640, duration: 3690 }],
				personalRecords: [{ personalRecordId: 7, activityId: 701, typeId: 3, value: 1800, prStartTimeGMT: "Fri Nov 20 18:30:00 GMT 2026", current: true }],
			}),
		);
		assert.deepEqual(t.rows("SELECT kind, day FROM export_record WHERE kind IN ('HydrationLogFile', 'personalRecord') ORDER BY kind"), [
			{ kind: "HydrationLogFile", day: "2026-11-21" },
			{ kind: "personalRecord", day: "2026-11-20" },
		]);
		assert.deepEqual(t.rows("SELECT activity_id, day, sweat_loss_ml FROM v_sweat_loss"), [{ activity_id: 701, day: "2026-11-21", sweat_loss_ml: 640 }]);
	});
});

// ---- refusals are one line ------------------------------------------------------------------

describe("an ImportRefused is one line by itself, whoever reads it (m-round56 OL4, OL3)", () => {
	/** The refusal runImport throws for this export, as the error object itself. */
	const refusal = (t: Bench, zip: Buffer): ImportRefused => {
		try {
			t.importZip(zip);
		} catch (err) {
			assert.ok(err instanceof ImportRefused, `refused, not ${String(err)}`);
			return err;
		}
		assert.fail("the import went through");
	};
	const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

	it("names out of the zip with a line break, an escape, DEL or a C1 control come out of the message as one space per run of them", () => {
		const t = bench();
		const garmin = refusal(t, makeZip({ "DI_CONNECT/DI-Connect-Wellness/line\nbreak\u001b[31m\u007f\u0085x_fitnessAgeData.json": "{ not json" }));
		assert.equal(garmin.message, "DI_CONNECT/DI-Connect-Wellness/line break [31m x_fitnessAgeData.json in the export is not readable JSON");
		assert.doesNotMatch(garmin.message, CONTROL);
		const strava = refusal(t, makeStravaExport([{ id: 1, date: stravaDateRu("2026-11-20T06:00:00Z"), file: "activities/one\r\ntwo\u009b.gpx" }]));
		assert.equal(strava.message, "activities.csv, row 2 names the file activities/one two .gpx, which is not in the archive");
		assert.doesNotMatch(strava.message, CONTROL);
	});
});

// ---- the order of asking for files and details ------------------------------------------------

describe("the order of asking for what Garmin keeps refusing (m-round56 SY19, SY21)", () => {
	const DAY = 24 * 3600_000;
	const KINDS = [
		{ what: "file", step: "activity_files", status: "file_status", looks: "file_attempts", fetched: "file_fetched_at", path: (id: number) => `/download-service/files/activity/${id}` },
		{ what: "detail", step: "activity_details", status: "detail_status", looks: "detail_attempts", fetched: "detail_fetched_at", path: (id: number) => `/activity-service/activity/${id}` },
	] as const;
	for (const k of KINDS) {
		it(`${k.what}s: a loud one first, then those down to a look a week by the time of their last look, the oldest first, however many looks each had and whenever it began`, async () => {
			const t = bench();
			// Four activities, newest first in Garmin's list. Garmin answers each with 404.
			const starts: [number, string][] = [
				[801, "2026-11-25 10:00:00"],
				[802, "2026-11-24 10:00:00"],
				[803, "2026-11-23 10:00:00"],
				[804, "2026-11-22 10:00:00"],
			];
			for (const [id, start] of starts) t.fake.addActivity(id, start);
			for (const [id] of starts) {
				if (k.what === "file") t.fake.files.delete(id);
				else t.fake.details.delete(id);
			}
			assert.deepEqual((await t.sync(["activity_list"])).errors, 0);
			// What earlier runs left: 804 had one loud look two days ago; the others are down to a look a
			// week, 801 after three looks a week and a day ago, 803 after five looks 15 days ago, 802 after
			// seven looks 30 days ago. Every one of them is due.
			const mark = t.db.prepare(`UPDATE activity SET ${k.status} = 404, ${k.looks} = ?, ${k.fetched} = ? WHERE activity_id = ?`);
			const ago = (days: number) => new Date(t.clock.t - days * DAY).toISOString();
			mark.run(3, ago(8), 801);
			mark.run(7, ago(30), 802);
			mark.run(5, ago(15), 803);
			mark.run(1, ago(2), 804);
			const from = t.fake.calls.length;
			await t.sync([k.step]);
			const asked = t.fake.calls.slice(from).map((c) => c.path).filter((p) => starts.some(([id]) => p === k.path(id)));
			assert.deepEqual(asked, [804, 802, 803, 801].map(k.path));
		});
	}
});

// ---- one row per key ---------------------------------------------------------------------------

describe("one row per key: of two versions one import brings, the lower sha256 (m-round56 OK9)", () => {
	it("v_training_readiness shows the same one of two wordings of a calculation whichever the export lists first: the one whose sha256 is lower", () => {
		const a = { calendarDate: "2026-03-02", timestampLocal: "2026-03-02T07:00:00.0", inputContext: "AFTER_WAKEUP_RESET", score: 81, level: "HIGH" };
		const b = { ...a, score: 88 };
		const shown = (records: object[]) => {
			const t = bench();
			t.importZip(makeGarminExport({ readiness: records }));
			const lower = t.one("SELECT json_extract(payload, '$.score') AS score FROM export_record WHERE kind = 'TrainingReadinessDTO' ORDER BY sha256 LIMIT 1").score;
			return { rows: t.rows("SELECT day, context, score FROM v_training_readiness"), lower };
		};
		const ab = shown([a, b]);
		const ba = shown([b, a]);
		assert.deepEqual(ab, ba, "the same row whatever the order in the export");
		assert.deepEqual(ab.rows, [{ day: "2026-03-02", context: "AFTER_WAKEUP_RESET", score: ab.lower }]);
	});
});

// ---- runImport on its own ------------------------------------------------------------------------

describe("runImport itself refuses a folder given for the export (m-round4 TX6)", () => {
	// The command line asks first since round 5, so only a caller of runImport sees its own check.
	it("a folder, also one named like a zip, is 'no file': an ImportRefused, and nothing is written or kept", () => {
		const t = bench();
		const folder = join(t.inbox, "export.zip");
		mkdirSync(folder);
		assert.throws(
			() => runImport({ db: t.db, dataDir: t.dir, file: folder, now: () => new Date(t.clock.t) }),
			(err: unknown) => err instanceof ImportRefused && err.message === `there is no file at ${folder}`,
		);
		assert.equal(t.one("SELECT count(*) AS n FROM import_run").n, 0);
		assert.ok(!existsSync(join(t.dir, "export")), "no folder for kept copies was made");
	});
});

describe("v_sweat_loss has one row per activity, not per day (m-round56 OK8)", () => {
	it("two activities of one day, each with its sweat loss, are two rows", () => {
		const t = bench();
		const loss = (activityId: number, ml: number) => ({ userProfilePK: 1, calendarDate: "2026-03-01", hydrationSource: "GARMIN_ACTIVITY", valueInML: 0, activityId, capped: false, estimatedSweatLossInML: ml, duration: 3600 });
		t.importZip(makeGarminExport({ hydration: [loss(501, 640), loss(502, 410)] }));
		assert.deepEqual(t.rows("SELECT activity_id, day, sweat_loss_ml FROM v_sweat_loss ORDER BY activity_id"), [
			{ activity_id: 501, day: "2026-03-01", sweat_loss_ml: 640 },
			{ activity_id: 502, day: "2026-03-01", sweat_loss_ml: 410 },
		]);
	});
});

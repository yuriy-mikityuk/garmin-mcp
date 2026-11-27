// Round 7 (review7/changes7.md), the parts the suite did not pin yet: each test here was written for a change to the
// sources that the rest of the suite let through (review7/mutation7.md, list scratchpad/mut6/m-round7.mjs). The rules,
// as changes7.md states them:
//   - the day of a personal record: only the API's daily summaries say when a day began (dataset daily_summary,
//     wellnessChronology.startTimestampGmt); another dataset's answer carrying the same field dates nothing (DM5);
//   - the fence: each path may follow 40 links, the links of the folders on its way counted with its own, so a chain
//     whose end lies in a folder that is a chain itself needs both; a loop of links, also one that runs through a
//     folder (a link into itself), is refused as a link to nowhere, never a stack overflow (FF6); "(a link to nowhere:
//     more than 40 links)" only when the path's name lies under the fence (FF17);
//   - the order of asking: in the quiet state a refusal ends the asking ("refusing, not failing"), an outage does not:
//     the next item that met an outage before is still asked (SQ15 files, SQ16 details);
//   - the twin: of several that may be, the larger share, however little larger; equal shares only when equal (TR15);
//   - the kept copy: the clean-up passes over an entry only when its real path is the real path of the file being
//     imported; a file that vanished after it was read has none, so a link that leads nowhere is removed as before (KR6).
// Garmin is test/fake-garmin.ts, whose profile is in Asia/Tashkent (five hours ahead of GMT all year); the clock moves
// only when the code sleeps; every archive lives in a temp folder of its own; nothing here talks to the network.
import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { activityDetailPath, activityFilePath } from "../src/datasets.ts";
import { DB_FILE, getMeta, insideFence, openArchive } from "../src/db.ts";
import { runImport, twinOf } from "../src/imports.ts";
import { runSync } from "../src/sync.ts";
import { sha256 } from "../src/util.ts";
import { makeGarminExport } from "./export-kit.ts";
import { apiError, type Call, FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

/** The moment every import here takes for "now". */
const NOW = "2026-11-26T08:00:00Z";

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
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round7-mutants-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

// ---- the day of a personal record: only the daily summaries say when a day began ---------------------------------

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A moment written as Garmin's export writes prStartTimeGMT: "Sat Feb 07 15:00:00 GMT 2026". */
function java(iso: string): string {
	const d = new Date(iso);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} GMT ${d.getUTCFullYear()}`;
}
/** The moment local midnight began `day` on a clock `offset` hours ahead of GMT, as the API writes it: "2026-02-07T15:00:00.0". */
const midnightOf = (day: string, offset: number) => `${new Date(Date.parse(`${day}T00:00:00Z`) - offset * 3600_000).toISOString().slice(0, 19)}.0`;
/** A personal record of a day as Garmin's export writes it, set at `at` (ISO, UTC). */
const dayRecord = (id: number, at: string) => ({ personalRecordId: id, activityId: 0, value: 30_000 + id, prStartTimeGMT: java(at), personalRecordType: "Most Steps in a Day", createdDate: "2026-02-20", current: true, confirmed: true });

describe("the day of a personal record: only the API's daily summaries say when a day began", () => {
	it("a sleep day whose answer carries wellnessChronology.startTimestampGmt, as a daily summary's does, dates no record: a record at that moment keeps the day on the profile's clock, and one at a daily summary's moment still takes that summary's day", async () => {
		const dir = join(tempDir(), "data");
		const db = openArchive(dir);
		cleanups.push(() => db.close());
		const fake = new FakeGarmin();
		const days = ["2026-02-05", "2026-02-06", "2026-02-07", "2026-02-08", "2026-02-09", "2026-02-10"];
		// Every dataset of each day as the fake fills it, then the daily summaries of a trip: at home (five hours ahead
		// of GMT) on the 5th and 6th, nine hours ahead on the 7th to the 9th, home again on the 10th.
		for (const day of days) fake.addDay(day);
		for (const day of days) {
			const offset = day >= "2026-02-07" && day <= "2026-02-09" ? 9 : 5;
			fake.daily.set(day, { calendarDate: day, movement: { steps: { value: 31_000, goal: 7000 } }, wellnessChronology: { startTimestampGmt: midnightOf(day, offset), totalDurationInMillis: 86_400_000 } });
		}
		// Two nights whose answers carry the same field, with moments no daily summary began at: 19:00 GMT on the 6th
		// (midnight of the 7th on the profile's clock, while the trip's 7th began at 15:00) and 15:00 GMT on the 9th.
		Object.assign(fake.sleep.get("2026-02-08")!, { wellnessChronology: { startTimestampGmt: "2026-02-06T19:00:00.0" } });
		Object.assign(fake.sleep.get("2026-02-06")!, { wellnessChronology: { startTimestampGmt: "2026-02-09T15:00:00.0" } });
		const clock = { t: Date.parse(NOW) };
		const s = await runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000, only: ["snapshots", "daily_summary", "sleep"] });
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason], [0, [], undefined], "the sync went well");
		assert.equal(getMeta(db, "time_zone"), "Asia/Tashkent");
		const began = (dataset: string) =>
			(db.prepare("SELECT day, json_extract(payload, '$.wellnessChronology.startTimestampGmt') AS at FROM day_data WHERE dataset = ? AND json_extract(payload, '$.wellnessChronology.startTimestampGmt') IS NOT NULL ORDER BY day").all(dataset) as { day: string; at: string }[]).map((r) => [r.day, r.at]);
		assert.deepEqual(began("sleep"), [["2026-02-06", "2026-02-09T15:00:00.0"], ["2026-02-08", "2026-02-06T19:00:00.0"]], "the sync stored the two nights with the field");
		assert.equal(began("daily_summary").length, 6, "and the six daily summaries");

		const file = join(dir, "..", "export.zip");
		writeFileSync(file, makeGarminExport({ personalRecords: [dayRecord(1, "2026-02-06T19:00:00Z"), dayRecord(2, "2026-02-09T15:00:00Z"), dayRecord(3, "2026-02-07T15:00:00Z")] }));
		runImport({ db, dataDir: dir, file, now: () => new Date(NOW) });
		const recordDays = (db.prepare("SELECT json_extract(payload, '$.personalRecordId') AS id, day FROM export_record WHERE kind = 'personalRecord' ORDER BY 1").all() as { id: number; day: string }[]).map((r) => [r.id, r.day]);
		assert.deepEqual(recordDays, [
			// 19:00 GMT on the 6th is midnight of the 7th on the profile's clock.
			[1, "2026-02-07"],
			// 15:00 GMT on the 9th is 20:00 of the 9th on the profile's clock.
			[2, "2026-02-09"],
			// The moment the trip's 8th began.
			[3, "2026-02-08"],
		]);
	});
});

// ---- the fence: the links of the folders on a path's way count with its own -----------------------------------------

/** Runs `body` with the fence set to `fence`, and puts the variable back. */
function fenced<T>(fence: string, body: () => T): T {
	const saved = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
	try {
		process.env.GARMIN_ARCHIVE_ONLY_UNDER = fence;
		return body();
	} finally {
		if (saved === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		else process.env.GARMIN_ARCHIVE_ONLY_UNDER = saved;
	}
}

/** A chain of `links` links whose end is not there: `head` is the first, the others are 1, 2, ... in the folder `hops`, the last leads to `end`. */
function chain(head: string, links: number, end: string, hops: string) {
	mkdirSync(hops, { recursive: true });
	const names = [head, ...Array.from({ length: links - 1 }, (_, i) => join(hops, String(i + 1)))];
	names.forEach((name, i) => symlinkSync(names[i + 1] ?? end, name));
	return () => names.map((name) => readlinkSync(name));
}

/** A fence with a data folder below it. */
function fenceLayout() {
	const base = tempDir();
	const fence = join(base, "fence");
	const dataDir = join(fence, "data");
	mkdirSync(dataDir, { recursive: true });
	return { base, fence, dataDir };
}

/** An assert.throws check: an Error with exactly this message, so a stack overflow does not pass for a refusal. */
const saying = (message: string) => (err: unknown) => {
	assert.ok(err instanceof Error, `an Error, not ${String(err)}`);
	assert.equal(err.message, message);
	return true;
};
const toNowhere = (fence: string, path: string) => `refusing to work on an archive outside ${fence}: ${path} (a link to nowhere: more than 40 links)`;

describe("the fence: the links of the folders on a path's way count with its own 40, and a loop through a folder leads nowhere", () => {
	it("garmin.sqlite at the head of 20 links that lead into a folder which is itself the head of 20 links, all where nothing is yet: 40 links, let in; 21 in the folder's chain make 41, refused as a link to nowhere by insideFence and openArchive, and nothing is made", () => {
		for (const second of [20, 21]) {
			const t = fenceLayout();
			// The folder the first chain leads into: a chain to a folder inside the fence that is not there yet.
			const folder = join(t.fence, "folder");
			const sayFolder = chain(folder, second, join(t.fence, "store"), join(t.fence, "hops-folder"));
			const sayFile = chain(join(t.dataDir, DB_FILE), 20, join(folder, "db.sqlite"), join(t.fence, "hops-file"));
			const before = [sayFolder(), sayFile()];
			fenced(t.fence, () => {
				if (second === 20) assert.doesNotThrow(() => insideFence(t.dataDir), "20 and 20 links");
				else {
					assert.throws(() => insideFence(t.dataDir), saying(toNowhere(t.fence, join(t.dataDir, DB_FILE))), "20 and 21 links: insideFence");
					assert.throws(() => openArchive(t.dataDir).close(), saying(toNowhere(t.fence, join(t.dataDir, DB_FILE))), "20 and 21 links: openArchive");
				}
			});
			assert.deepEqual([sayFolder(), sayFile()], before, `${second}: the links are as they were`);
			assert.deepEqual(readdirSync(t.dataDir), [DB_FILE], `${second}: nothing was made beside the link`);
			assert.ok(!readdirSync(t.fence).includes("store"), `${second}: nothing was made where the links lead`);
		}
	});

	it("export or garmin.sqlite a link into itself (export -> export/x, written absolute or relative), or into a folder that is a loop through itself (a -> b/c, b -> a): refused as a link to nowhere, never a stack overflow, and nothing is made", () => {
		const shapes: Record<string, (head: string, dir: string) => void> = {
			"into itself, absolute": (head) => symlinkSync(join(head, "x"), head),
			"into itself, relative": (head) => symlinkSync(join(head.slice(head.lastIndexOf("/") + 1), "x", "y"), head),
			"into a loop through a folder": (head, dir) => {
				symlinkSync(join(dir, "b", "c"), join(dir, "a"));
				symlinkSync(join(dir, "a"), join(dir, "b"));
				symlinkSync(join(dir, "a", "x"), head);
			},
		};
		for (const name of ["export", DB_FILE]) {
			for (const [shape, make] of Object.entries(shapes)) {
				const t = fenceLayout();
				make(join(t.dataDir, name), t.fence);
				const refused = saying(toNowhere(t.fence, join(t.dataDir, name)));
				fenced(t.fence, () => {
					assert.throws(() => insideFence(t.dataDir), refused, `${name}, ${shape}: insideFence`);
					assert.throws(() => openArchive(t.dataDir).close(), refused, `${name}, ${shape}: openArchive`);
				});
				assert.deepEqual(readdirSync(t.dataDir), [name], `${name}, ${shape}: nothing was made beside the link`);
			}
		}
	});

	it("a data folder named outside the fence goes by where it leads: through 40 links that lead inside it is let in; through 41, or a link to itself, it leads nowhere and is refused, named as it was given and nothing more, since its name does not lie under the fence", () => {
		for (const shape of ["40 links", "41 links", "a link to itself"] as const) {
			const t = fenceLayout();
			const named = join(t.base, "data-outside");
			if (shape === "a link to itself") symlinkSync(named, named);
			else chain(named, shape === "40 links" ? 40 : 41, join(t.fence, "data-inside"), join(t.base, "hops"));
			fenced(t.fence, () => {
				if (shape === "40 links") assert.doesNotThrow(() => insideFence(named), shape);
				else {
					const refused = saying(`refusing to work on an archive outside ${t.fence}: ${named}`);
					assert.throws(() => insideFence(named), refused, `${shape}: insideFence`);
					assert.throws(() => openArchive(named).close(), refused, `${shape}: openArchive`);
				}
			});
			assert.ok(!readdirSync(t.fence).includes("data-inside"), `${shape}: nothing was made where the links lead`);
		}
	});
});

// ---- the order of asking: only a refusal ends the asking in the quiet state, an outage does not --------------------

/** The two things kept per activity: where each is asked for and where its state is stored. */
const KINDS = [
	{ what: "file", step: "activity_files", path: activityFilePath, status: "file_status", looks: "file_attempts" },
	{ what: "detail", step: "activity_details", path: activityDetailPath, status: "detail_status", looks: "detail_attempts" },
] as const;
type Kind = (typeof KINDS)[number];
/** The activity a request asks the route of `k` about, or undefined for any other request. */
const itemOf = (k: Kind, path: string) => {
	const id = Number(path.slice(path.lastIndexOf("/") + 1));
	return path === k.path(id) ? id : undefined;
};

describe("the order of asking after a refusal: in the quiet state a refusal ends the asking, an outage does not", () => {
	for (const k of KINDS) {
		it(`${k.what}s: ten new ones refused make the route quiet; of the two that met an outage before, the first meets one again and the second is still asked, and given, and stored`, async () => {
			const dir = tempDir();
			const db = openArchive(dir);
			cleanups.push(() => db.close());
			const fake = new FakeGarmin();
			// Two activities whose first ask meets an outage (HTTP 503 to the request and to its retry).
			fake.addActivity(600, "2026-11-20 10:00:00");
			fake.addActivity(601, "2026-11-19 10:00:00");
			/** How the route answers an item: with an HTTP status, or (undefined) with the thing. */
			const answers = new Map<number, number>([
				[600, 503],
				[601, 503],
			]);
			fake.fail = (c: Call) => {
				const id = itemOf(k, c.path);
				const status = id === undefined ? undefined : answers.get(id);
				return status === undefined ? undefined : apiError(status, c.path);
			};
			const start = Date.parse("2026-11-25T20:00:00Z");
			const clock = { t: start };
			const logs: string[] = [];
			let day = 0;
			const daily = async () => {
				const from = fake.calls.length;
				const said = logs.length;
				await runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1000, budget: 10_000, only: ["activity_list", k.step], log: (line) => logs.push(line) });
				clock.t = start + ++day * 24 * 3600_000;
				const asked = fake.calls.slice(from).flatMap((c) => {
					const id = itemOf(k, c.path);
					return id === undefined ? [] : [id];
				});
				return { asked, rowLines: logs.slice(said).filter((line) => line.includes("answers in a row")) };
			};
			const states = () => (db.prepare(`SELECT activity_id AS id, ${k.status} AS status, ${k.looks} AS looks FROM activity ORDER BY activity_id`).all() as { id: number; status: number | null; looks: number }[]).map((r) => [r.id, r.status, r.looks]);

			assert.deepEqual((await daily()).asked, [600, 600, 601, 601], "each asked and asked again once");
			assert.deepEqual(states(), [[600, 503, 0], [601, 503, 0]], "two items that met an outage, without a look");

			// The next day twelve new activities, never asked and so first in line (700 the newest), all refused; 600
			// meets an outage again, 601 is given.
			for (let i = 0; i < 12; i++) {
				fake.addActivity(700 + i, `2026-11-26 ${String(23 - i).padStart(2, "0")}:00:00`);
				answers.set(700 + i, 404);
			}
			answers.delete(601);
			const second = await daily();
			const unique = second.asked.filter((id, i) => second.asked.indexOf(id) === i);
			assert.deepEqual(unique, [...Array.from({ length: 10 }, (_, i) => 700 + i), 600, 601], "ten refused, the outage asked and asked again, then the one given");
			assert.equal(second.rowLines.length, 1, "quiet once, never stopped");
			const now = new Map(states().map(([id, ...rest]) => [id, rest]));
			assert.deepEqual([600, 601, 710, 711].map((id) => now.get(id)), [[503, 0], [200, 0], [null, 0], [null, 0]], "601 is stored; 600 waits as an outage; the two new ones behind the ten wait");
		});
	}
});

// ---- the twin: the larger share, however little larger ----------------------------------------------------------------

describe("twinOf: of several that may be, the larger share wins however little larger it is; only equal shares go by length", () => {
	const T = Date.parse("2026-11-01T06:00:00Z");
	/** A Garmin activity as the rule sees it: it starts `after` seconds after T and takes `seconds` from start to end. */
	const g = (id: number, after: number, seconds: number, sport: string) => ({ id, start: T + after * 1000, seconds, sport });
	/** An activity of Strava's list as the rule sees it. */
	const s = (after: number, elapsed: number, sport: string) => ({ start: T + after * 1000, elapsed, sport });
	const both = (strava: ReturnType<typeof s>, a: ReturnType<typeof g>, b: ReturnType<typeof g>) => [twinOf(strava, [a, b]), twinOf(strava, [b, a])];
	const overlap = (id: number) => ({ id, match: "overlap" });

	it("two rides: 0.755 of the shorter beats 0.75, though the 0.75 one is of the ride's own length; and a hair less is a hair less", () => {
		// A ride of 1000 s. Garmin's ride 1 of 1000 s shares its last 750 s (0.75 of either); ride 2 of 2000 s shares its
		// first 755 s (0.755 of the shorter, Strava's).
		assert.deepEqual(both(s(0, 1000, "cycling"), g(1, 250, 1000, "cycling"), g(2, -1245, 2000, "cycling")), [overlap(2), overlap(2)]);
		// Ride 2 sharing 749 s instead: 0.749 against 0.75.
		assert.deepEqual(both(s(0, 1000, "cycling"), g(1, 250, 1000, "cycling"), g(2, -1251, 2000, "cycling")), [overlap(1), overlap(1)]);
	});

	it("with the catch-all group on a side: 0.755 of the longer beats 0.75, though the 0.75 one is nearer in length", () => {
		// A plain workout of 4000 s. Garmin's plain workout 1 of 4000 s shares its last 3000 s (0.75 of the longer); plain
		// workout 2 of 4800 s shares 3624 s from 376 s in (0.755 of the longer, 4800 s).
		assert.deepEqual(both(s(0, 4000, "other"), g(1, 1000, 4000, "other"), g(2, -1176, 4800, "other")), [overlap(2), overlap(2)]);
		// A ride against a plain workout of 4800 s: 0.755 of the longer beats the ride's 0.75 of the shorter.
		assert.deepEqual(both(s(0, 4000, "cycling"), g(1, 1000, 4000, "cycling"), g(2, -1176, 4800, "other")), [overlap(2), overlap(2)]);
	});
});

// ---- the kept copy: only a real path is passed over ---------------------------------------------------------------

describe("the kept copy: the clean-up passes over only what has the real path of the file being imported", () => {
	it("an export taken away from the downloads right after the import read it has no real path any more: the import keeps its copy from the bytes it read, and a link named like a half-written copy that leads nowhere is removed as before", () => {
		const base = tempDir();
		const dir = join(base, "data");
		const db = openArchive(dir);
		cleanups.push(() => db.close());
		const exportDir = join(dir, "export");
		mkdirSync(exportDir);
		const dangling = join(exportDir, "garmin-export-2020-01-01-deadbeef.zip.partial");
		symlinkSync(join(base, "gone.zip"), dangling);
		const zip = makeGarminExport({ uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }] });
		const download = join(base, "export.zip");
		writeFileSync(download, zip);
		// The download is cleaned away as soon as the import has read it whole, as a browser or another program could.
		const real = fs.readFileSync;
		fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
			const out = (real as (...a: unknown[]) => unknown)(path, ...rest);
			if (path === download) unlinkSync(download);
			return out;
		}) as typeof fs.readFileSync;
		syncBuiltinESMExports();
		let keptAs: string;
		try {
			keptAs = runImport({ db, dataDir: dir, file: download, now: () => new Date(NOW) }).keptAs;
		} finally {
			fs.readFileSync = real;
			syncBuiltinESMExports();
		}
		assert.ok(!existsSync(download), "the download is gone");
		const final = `garmin-export-${NOW.slice(0, 10)}-${sha256(zip).slice(0, 8)}.zip`;
		assert.equal(keptAs, join("export", final));
		assert.ok(lstatSync(join(exportDir, final)).isFile() && readFileSync(join(exportDir, final)).equals(zip), "the copy holds the bytes that were imported");
		assert.deepEqual(readdirSync(exportDir), [final], "the link that leads nowhere is gone");
	});
});

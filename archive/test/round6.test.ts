// Round 6 on the import side, by the rules of review6/changes6.md, through runImport and the
// functions themselves:
//   - the twin rule where one side is of the catch-all group 'other' (Strava's plain
//     "Тренировка"): through an import, v_all_activities, the import's counts and `status`;
//   - the day of a personal record: a moment written the Java way is a moment in GMT whose day is
//     the one on the profile's clock; a record about an activity the archive has takes that
//     activity's own day; importing again after a sync moves the days;
//   - the bounds on unpacking: 256 MiB from one part and 1 GiB in all, judged on the sizes the zip
//     declares, before anything is unpacked;
//   - the depth of a record, counted record by record: 1000 levels, as SQLite's JSON functions read;
//   - one row per key, the parts of the key compared as text;
//   - a digital-signature record at the end of a zip's directory;
//   - depthOf, oneLine and bigIntsWhole of src/util.ts.
// What the suite pinned before is not asserted again here: the pure twinOf cases
// (test/imports-strava.test.ts), an entry declared to hold nothing (test/import-readers.test.ts),
// a whole file nested 5000 levels deep (test/imports-garmin.test.ts).
// Exports are built in memory with test/export-kit.ts, and with a zip writer of this file's own
// where an entry's packed bytes or declared size are not what a writer would put there. Garmin is
// test/fake-garmin.ts, whose profile is in Asia/Tashkent: five hours ahead of GMT all year.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { constants, crc32, deflateRawSync } from "node:zlib";
import { getMeta, openArchive } from "../src/db.ts";
import { type ImportSummary, ImportRefused, runImport } from "../src/imports.ts";
import { runSync } from "../src/sync.ts";
import { bigIntsWhole, depthOf, oneLine, parseExact } from "../src/util.ts";
import { readZip, ZipError } from "../src/zip.ts";
import { makeFit, makeGarminExport, makeStravaExport, makeZip, type StravaRow, stravaDateRu } from "./export-kit.ts";
import { FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NO_NETWORK = fileURLToPath(new URL("./no-network.mjs", import.meta.url));
const NOW = "2026-11-26T08:00:00Z";
/** The address the kit puts in front of names, the way Garmin's export does. */
const ADDRESS = "someone@example.com";
/** When the watch made the files below. */
const MADE = Date.parse("2026-11-20T10:00:00Z");
const MiB = 1024 * 1024;
/** The most one part of an export may unpack to, and all the parts one import reads together. */
const PART = 256 * MiB;
const ALL = 1024 * MiB;

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/**
 * An archive in a temp folder of its own (data/ beside inbox/, where the zips to import are put),
 * with a fake Garmin account behind it. Removed when the test is over, or by `close` when `shared`.
 */
function bench(o: { shared?: boolean } = {}) {
	const base = mkdtempSync(join(tmpdir(), "garmin-archive-round6-"));
	const dir = join(base, "data");
	const inbox = join(base, "inbox");
	mkdirSync(inbox);
	const db = openArchive(dir);
	const clock = { t: Date.parse(NOW) };
	const fake = new FakeGarmin();
	const close = () => {
		db.close();
		rmSync(base, { recursive: true, force: true });
	};
	if (!o.shared) cleanups.push(close);
	/** A sync on the test's clock that has to go well: by default the two steps an import builds on, the profile and the list of activities. */
	const sync = async (only = ["snapshots", "activity_list"]) => {
		const s = await runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000, only });
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason], [0, [], undefined], "the sync behind the test went well");
	};
	let n = 0;
	const importZip = (zip: Buffer): ImportSummary => {
		const file = join(inbox, `export-${++n}.zip`);
		writeFileSync(file, zip);
		return runImport({ db, dataDir: dir, file, now: () => new Date(clock.t) });
	};
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	/** Every row of every table, and the exports kept: what "nothing was written" is judged by. */
	const everything = () => {
		const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name as string);
		const kept = existsSync(join(dir, "export")) ? readdirSync(join(dir, "export")).sort() : [];
		return JSON.stringify([tables.map((name) => [name, rows(`SELECT * FROM ${name}`).map((r) => JSON.stringify(r)).sort()]), kept]);
	};
	/**
	 * Imports a zip that has to be refused. Gives the refusal's words, how long the import took and
	 * how much more memory (heap and buffers) was in use right after it; nothing may have been
	 * written, and no copy of the zip kept.
	 */
	const refused = (zip: Buffer) => {
		const before = everything();
		const memory = () => {
			const m = process.memoryUsage();
			return m.heapUsed + m.arrayBuffers;
		};
		const start = { at: performance.now(), memory: memory() };
		let message: string | undefined;
		try {
			importZip(zip);
		} catch (err) {
			assert.ok(err instanceof ImportRefused, `refused as an export that cannot be imported, not with ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
			message = err.message;
		}
		const ms = performance.now() - start.at;
		const grew = memory() - start.memory;
		assert.ok(message !== undefined, "the import went through");
		assert.equal(everything(), before, `nothing was written and no copy kept (${message})`);
		return { message, ms, grew };
	};
	/** What `status` prints: the program in a process of its own, fenced into this test's folder, with no key and no network. */
	const status = () => {
		const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK, CLI, "status", "--data", dir], {
			encoding: "utf8",
			env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: base },
		});
		assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
		return r.stdout.split("\n");
	};
	return { base, dir, db, clock, fake, sync, importZip, rows, one, everything, refused, status, close };
}
type Bench = ReturnType<typeof bench>;

/** A value as a few words for the message of an assertion. (A number kept as its digits has no prototype: String() of it throws.) */
const label = (v: unknown): string => {
	try {
		return JSON.stringify(v) ?? String(v);
	} catch {
		return typeof v;
	}
};

/** `seconds` after a moment written "YYYY-MM-DD HH:MM:SS" (UTC), written the same way. */
const plus = (gmt: string, seconds: number) => new Date(Date.parse(`${gmt.replace(" ", "T")}Z`) + seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
/** Strava's Russian wording of a moment written "YYYY-MM-DD HH:MM:SS" (UTC). */
const ru = (gmt: string) => stravaDateRu(`${gmt.replace(" ", "T")}Z`);

/**
 * An activity in Garmin's list. It starts at `gmt` (UTC) on a clock `offset` hours ahead of GMT
 * (five, Tashkent's, unless said) and takes `seconds` on the timer (an hour unless said), which is
 * the whole of it from start to end: the list gives no elapsedDuration.
 */
function atGarmin(fake: FakeGarmin, id: number, gmt: string, o: { seconds?: number; type?: string; meters?: number; offset?: number; isParent?: boolean; parentId?: number } = {}) {
	fake.addActivity(id, plus(gmt, (o.offset ?? 5) * 3600), { type: o.type, distance: o.meters });
	const a = fake.activities.at(-1)!;
	a.startTimeGMT = gmt;
	a.duration = o.seconds ?? 3600;
	if (o.isParent) a.isParent = true;
	if (o.parentId !== undefined) a.parentId = o.parentId;
	return a;
}

// ---- a zip writer for what no writer puts in a zip --------------------------------

interface Entry {
	name: string;
	/** The content, deflated unless `method` is 0. */
	data?: string | Uint8Array;
	/** Packed bytes written as they stand, instead of `data` packed; `size` and `crc` then say what they unpack to. */
	packed?: Uint8Array;
	/** The size the directory declares, instead of the length of `data`. */
	size?: number;
	crc?: number;
	method?: number;
}

/**
 * A zip of these entries. `tail` is written after the directory's entries and counted in its size;
 * `gap` lies between the directory and the end record, outside what the end record counts. Every
 * place is counted as if the zip began `base` bytes into a file: for a zip that follows other bytes.
 */
function zipOf(entries: Entry[], o: { tail?: Uint8Array; gap?: Uint8Array; base?: number } = {}): Buffer {
	const parts: Buffer[] = [];
	const directory: Buffer[] = [];
	const base = o.base ?? 0;
	let offset = 0;
	for (const e of entries) {
		const data = Buffer.from(e.data ?? "");
		const method = e.method ?? 8;
		const packed = e.packed ? Buffer.from(e.packed) : method === 8 ? deflateRawSync(data) : data;
		const size = e.size ?? data.length;
		const sum = e.crc ?? crc32(data);
		const name = Buffer.from(e.name, "utf8");
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(sum, 14);
		local.writeUInt32LE(packed.length, 18);
		local.writeUInt32LE(size, 22);
		local.writeUInt16LE(name.length, 26);
		parts.push(local, name, packed);
		const entry = Buffer.alloc(46);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		entry.writeUInt16LE(20, 6);
		entry.writeUInt16LE(0x0800, 8);
		entry.writeUInt16LE(method, 10);
		entry.writeUInt32LE(sum, 16);
		entry.writeUInt32LE(packed.length, 20);
		entry.writeUInt32LE(size, 24);
		entry.writeUInt16LE(name.length, 28);
		entry.writeUInt32LE(base + offset, 42);
		directory.push(entry, name);
		offset += 30 + name.length + packed.length;
	}
	const counted = Buffer.concat([...directory, Buffer.from(o.tail ?? new Uint8Array())]);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(counted.length, 12);
	end.writeUInt32LE(base + offset, 16);
	return Buffer.concat([...parts, counted, Buffer.from(o.gap ?? new Uint8Array()), end]);
}

/** The entries of a zip the kit made, to write again with others beside them. */
const entriesOf = (zip: Buffer): Entry[] => readZip(zip).map((e) => ({ name: e.name, data: e.read() }));

/** A copy of a zip (with no comment after its end record) whose directory declares `size` bytes for the entry `name`. */
function declaring(zip: Buffer, name: string, size: number): Buffer {
	const out = Buffer.from(zip);
	const end = out.length - 22;
	let o = out.readUInt32LE(end + 16);
	for (let i = out.readUInt16LE(end + 10); i > 0; i--) {
		const nameLength = out.readUInt16LE(o + 28);
		if (out.toString("utf8", o + 46, o + 46 + nameLength) === name) {
			out.writeUInt32LE(size, o + 24);
			return out;
		}
		o += 46 + nameLength + out.readUInt16LE(o + 30) + out.readUInt16LE(o + 32);
	}
	throw new Error(`the zip has no entry ${name}`);
}

/** A mebibyte of zeros as deflate packs it, ending on a whole byte and not the end of a stream: any number of them in a row is one stream. */
const ZEROS = Buffer.alloc(MiB);
const ZEROS_PACKED = deflateRawSync(ZEROS, { finishFlush: constants.Z_SYNC_FLUSH });

/** Packed bytes that unpack to `zeros` zero bytes and then `then`, with the size and checksum of what they unpack to. What they unpack to is never held. */
function zerosThen(zeros: number, then: Uint8Array = new Uint8Array()): { packed: Buffer; size: number; crc: number } {
	const whole = Math.floor(zeros / MiB);
	const rest = Buffer.concat([Buffer.alloc(zeros - whole * MiB), then]);
	let crc = 0;
	for (let i = 0; i < whole; i++) crc = crc32(ZEROS, crc);
	crc = crc32(rest, crc);
	return { packed: Buffer.concat([...Array.from({ length: whole }, () => ZEROS_PACKED), deflateRawSync(rest)]), size: zeros + then.length, crc };
}

/** A .gz file of `bytes` zero bytes, made without holding them. */
function gzOfZeros(bytes: number): Buffer {
	const z = zerosThen(bytes);
	const trailer = Buffer.alloc(8);
	trailer.writeUInt32LE(z.crc, 0);
	trailer.writeUInt32LE(bytes % 2 ** 32, 4);
	return Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]), z.packed, trailer]);
}

/** The 22 bytes of the end record of a zip without entries. With nothing but zeros before it, it is still a zip of nothing. */
const EMPTY_END = (() => {
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	return end;
})();

// ---- the twin rule and the catch-all group ------------------------------------------

describe("the same workout in Garmin's list, through an import: where Strava calls it a plain workout, and of equal shares the one nearest in length", () => {
	// One archive for every test of this part, built once and only read: Garmin's list, then
	// Strava's archive with one plain workout ("Тренировка", the catch-all group) or hike per case.
	let t: Bench;
	let summary: ImportSummary;
	/** Where the multisport workout begins. */
	const MULTI = "2026-11-18 04:00:00";
	before(async () => {
		t = bench({ shared: true });
		const f = t.fake;
		// A breathing session of 934 s, as the real one the fifth review cut (F5-1).
		atGarmin(f, 401, "2026-11-14 11:48:57", { type: "breathwork", seconds: 934, meters: 0 });
		// Ten minutes of breathing exercises in the middle of a three-hour plain workout the phone recorded.
		atGarmin(f, 402, "2026-11-15 07:00:00", { type: "breathwork", seconds: 600, meters: 0 });
		// An hour of cardio in the gym.
		atGarmin(f, 403, "2026-11-16 06:00:00", { type: "indoor_cardio", meters: 0 });
		// A ride the watch measured no distance for.
		atGarmin(f, 404, "2026-11-17 06:00:00", { type: "road_biking", meters: 0 });
		// A multisport workout: the parent (group 'other', 780 s), a run of 400 s, a ride of 380 s.
		atGarmin(f, 500, MULTI, { type: "multi_sport", seconds: 780, meters: 5000, isParent: true });
		atGarmin(f, 501, MULTI, { type: "running", seconds: 400, meters: 3000, parentId: 500 });
		atGarmin(f, 502, plus(MULTI, 400), { type: "cycling", seconds: 380, meters: 2000, parentId: 500 });
		// Two days with two walks of the watch inside a hike of three hours: a short one and one of 2 h 50.
		// On the first day the long one has the higher id, on the second the lower one.
		atGarmin(f, 406, plus("2026-11-19 05:00:00", 600), { type: "walking", seconds: 1200, meters: 1500 });
		atGarmin(f, 407, plus("2026-11-19 05:00:00", 60), { type: "walking", seconds: 10_200, meters: 11_000 });
		atGarmin(f, 408, plus("2026-11-20 05:00:00", 60), { type: "walking", seconds: 10_200, meters: 11_000 });
		atGarmin(f, 409, plus("2026-11-20 05:00:00", 600), { type: "walking", seconds: 1200, meters: 1500 });
		await t.sync();
		const plain = (id: number, gmt: string, elapsedSeconds: number, distanceMeters: number): StravaRow => ({ id, date: ru(gmt), name: `Тренировка ${id}`, type: "Тренировка", elapsedSeconds, distanceMeters });
		summary = t.importZip(
			makeStravaExport([
				// Strava's copy of the breathing, cut at the front: it starts 120 s later and is 120 s shorter.
				plain(8401, plus("2026-11-14 11:48:57", 120), 814, 0),
				plain(8402, "2026-11-15 06:00:00", 10_800, 0),
				// The phone started 40 s after the watch and stopped 20 s before it.
				plain(8403, "2026-11-16 06:00:40", 3540, 0),
				plain(8404, "2026-11-17 06:01:00", 3480, 25_000),
				// 800 s from 30 s after the parent's start: most of the parent, and 50 s beyond its end.
				plain(8405, plus(MULTI, 30), 800, 5100),
				{ id: 8406, date: ru("2026-11-19 05:00:00"), name: "Хайкинг", type: "Хайкинг", elapsedSeconds: 10_800, distanceMeters: 12_000 },
				{ id: 8407, date: ru("2026-11-20 05:00:00"), name: "Хайкинг", type: "Хайкинг", elapsedSeconds: 10_800, distanceMeters: 12_000 },
			]),
		);
	});
	after(() => t.close());

	/** The twin of a Strava activity at Garmin, and how it was found. */
	const twin = (stravaId: number) => {
		const r = t.one("SELECT garmin_activity_id, garmin_match FROM strava_activity WHERE strava_id = ?", stravaId);
		return [r.garmin_activity_id, r.garmin_match];
	};
	/** The rows of the list of all workouts on a day of the profile's clock, in the order they began. */
	const allOn = (day: string) => t.rows("SELECT source, id, sport, distance_km, strava_id FROM v_all_activities WHERE day = ? ORDER BY start_gmt, id", day);

	it("Garmin's breathing session and Strava's plain workout cut from it at the front, 120 s later and 120 s shorter, are one workout: one row, Garmin's", () => {
		assert.deepEqual(twin(8401), [401, "overlap"]);
		assert.deepEqual(allOn("2026-11-14"), [{ source: "garmin", id: 401, sport: "mind_body", distance_km: 0, strava_id: 8401 }]);
	});

	it("a plain workout of three hours at Strava is not the twin of ten minutes of breathing on the watch inside it: all of the short one, but not half of the long one, is shared; two rows", () => {
		assert.deepEqual(twin(8402), [null, null]);
		assert.deepEqual(allOn("2026-11-15"), [
			{ source: "strava", id: 8402, sport: "other", distance_km: 0, strava_id: 8402 },
			{ source: "garmin", id: 402, sport: "mind_body", distance_km: 0, strava_id: null },
		]);
	});

	it("an hour of cardio on the watch and the same hour as a plain workout on the phone are one workout: one row", () => {
		assert.deepEqual(twin(8403), [403, "overlap"]);
		assert.deepEqual(allOn("2026-11-16"), [{ source: "garmin", id: 403, sport: "gym", distance_km: 0, strava_id: 8403 }]);
	});

	it("a ride the watch measured no distance for and the same ride as a plain workout on the phone are one row, with the phone's 25 km", () => {
		assert.deepEqual(twin(8404), [404, "overlap"]);
		assert.deepEqual(allOn("2026-11-17"), [{ source: "garmin", id: 404, sport: "cycling", distance_km: 25, strava_id: 8404 }]);
	});

	it("a multisport workout, whose parent is of the catch-all group, and a plain workout of the phone over most of it are twins; its legs, which share less than half of the plain workout's length, are not, though one of them lies wholly inside it", () => {
		assert.deepEqual(twin(8405), [500, "overlap"]);
		assert.deepEqual(allOn("2026-11-18"), [
			{ source: "garmin", id: 500, sport: "other", distance_km: 5, strava_id: 8405 },
			{ source: "garmin", id: 501, sport: "running", distance_km: 3, strava_id: null },
			{ source: "garmin", id: 502, sport: "cycling", distance_km: 2, strava_id: null },
		]);
	});

	it("of a hike of three hours and two walks of the watch that lie wholly inside it, the twin is the walk nearest to it in length, whichever of the two has the lower id", () => {
		assert.deepEqual([twin(8406), twin(8407)], [
			[407, "overlap"],
			[408, "overlap"],
		]);
		assert.deepEqual(
			["2026-11-19", "2026-11-20"].flatMap((day) => allOn(day).map((r) => [r.source, r.id, r.strava_id])),
			[
				["garmin", 407, 8406],
				["garmin", 406, null],
				["garmin", 408, 8407],
				["garmin", 409, null],
			],
		);
	});

	it("the import counts six workouts recorded twice and one only in Strava, and so does status", () => {
		assert.deepEqual(summary.strava, { activities: 7, added: 7, changed: 0, sameAsGarmin: 0, overlapGarmin: 6, onlyInStrava: 1 });
		assert.deepEqual(summary.checks, ["Strava lists 7 activities: 0 are in Garmin's list too (same start), 6 overlap a Garmin activity (recorded twice), 1 are only in Strava"]);
		assert.equal(t.one("SELECT count(*) AS n FROM v_all_activities").n, 12, "Garmin's eleven and the one only Strava has");
		assert.deepEqual(
			t.status().filter((line) => line.startsWith("imported strava export:")),
			["imported strava export: 7 activities, 1 of them only in Strava (last import 2026-11-26)"],
		);
	});
});

// ---- the day of a personal record ----------------------------------------------------

describe("the day of a personal record", () => {
	/** A personal record as Garmin's export writes it: of a day when `activityId` is 0, else about that activity. `at` is its prStartTimeGMT. */
	const record = (id: number, at: string, activityId = 0) => ({ personalRecordId: id, activityId, typeId: activityId ? 3 : 12, value: 31_000 + id, prStartTimeGMT: at, current: true });
	const exportOf = (records: object[]) => makeGarminExport({ personalRecords: records });
	/** [personalRecordId, day] of every personal record in the archive. */
	const days = (t: Bench) => t.rows("SELECT json_extract(payload, '$.personalRecordId') AS id, day FROM export_record WHERE kind = 'personalRecord' ORDER BY 1").map((r) => [r.id, r.day]);
	/**
	 * Two runs for Garmin's list. 301 was recorded at 22:17 on a clock three hours ahead of GMT (19:17
	 * GMT), when it was 00:17 the next day on the profile's clock. 302 at 20:00 on a clock seven hours
	 * behind GMT, which was 03:00 GMT the next day and 08:00 on the profile's clock.
	 */
	const twoRuns = (t: Bench) => {
		atGarmin(t.fake, 301, "2023-07-08 19:17:00", { offset: 3 });
		atGarmin(t.fake, 302, "2023-07-08 03:00:00", { offset: -7 });
	};

	it("is the day on the profile's clock of a moment written the Java way, which is a moment in GMT: a record of a day written at local midnight, the evening before in GMT, has the next GMT day, one written before midnight there its own; an archive without a time zone yet gives each its GMT day", async () => {
		const zip = exportOf([
			// Midnight in Tashkent: 2023-07-09 there.
			record(1, "Sat Jul 08 19:00:00 GMT 2023"),
			record(2, "Sat Jul 08 18:59:59 GMT 2023"),
			// In the morning.
			record(3, "Sat Jul 08 04:00:00 GMT 2023"),
			// Midnight on a clock three hours ahead of GMT is 02:00 in Tashkent.
			record(4, "Tue Sep 17 21:00:00 GMT 2024"),
			// The new year in Tashkent.
			record(5, "Sun Dec 31 19:00:00 GMT 2023"),
			record(6, "Wed Oct 14 19:00:00 GMT 2026"),
		]);
		const zoned = bench();
		await zoned.sync(["snapshots"]);
		assert.equal(getMeta(zoned.db, "time_zone"), "Asia/Tashkent", "the fake profile's zone");
		zoned.importZip(zip);
		assert.deepEqual(days(zoned), [
			[1, "2023-07-09"],
			[2, "2023-07-08"],
			[3, "2023-07-08"],
			[4, "2024-09-18"],
			[5, "2024-01-01"],
			[6, "2026-10-15"],
		]);
		const bare = bench();
		bare.importZip(zip);
		assert.equal(getMeta(bare.db, "time_zone"), undefined);
		assert.deepEqual(days(bare), [
			[1, "2023-07-08"],
			[2, "2023-07-08"],
			[3, "2023-07-08"],
			[4, "2024-09-17"],
			[5, "2023-12-31"],
			[6, "2026-10-14"],
		]);
	});

	it("is none for a time of day that does not exist, with a time zone in the archive or without one", async () => {
		const zip = exportOf([
			record(1, "Sat Jul 08 24:00:00 GMT 2023"),
			record(2, "Sat Jul 08 23:60:00 GMT 2023"),
			record(3, "Sat Jul 08 23:59:60 GMT 2023"),
			record(4, "Sat Jul 08 99:99:99 GMT 2023"),
			// The last second of the GMT day is one.
			record(5, "Sat Jul 08 23:59:59 GMT 2023"),
		]);
		const zoned = bench();
		await zoned.sync(["snapshots"]);
		zoned.importZip(zip);
		assert.deepEqual(days(zoned), [
			[1, null],
			[2, null],
			[3, null],
			[4, null],
			[5, "2023-07-09"],
		]);
		const bare = bench();
		bare.importZip(zip);
		assert.deepEqual(days(bare), [
			[1, null],
			[2, null],
			[3, null],
			[4, null],
			[5, "2023-07-08"],
		]);
	});

	it("of a record about an activity the archive has is that activity's own local day, also where the profile's clock gives another; one about an activity the archive does not have takes the profile's day", async () => {
		const t = bench();
		twoRuns(t);
		await t.sync();
		assert.deepEqual(t.rows("SELECT activity_id, start_local, start_gmt FROM activity ORDER BY 1"), [
			{ activity_id: 301, start_local: "2023-07-08 22:17:00", start_gmt: "2023-07-08 19:17:00" },
			{ activity_id: 302, start_local: "2023-07-07 20:00:00", start_gmt: "2023-07-08 03:00:00" },
		]);
		t.importZip(
			exportOf([
				record(11, "Sat Jul 08 19:17:00 GMT 2023", 301),
				// A best effort a minute into the run.
				record(12, "Sat Jul 08 19:18:00 GMT 2023", 301),
				record(13, "Sat Jul 08 03:00:00 GMT 2023", 302),
				// An activity Garmin's list does not have.
				record(14, "Sat Jul 08 19:17:00 GMT 2023", 303),
				// A record of a day, at the same moment as the first.
				record(15, "Sat Jul 08 19:17:00 GMT 2023"),
			]),
		);
		assert.deepEqual(days(t), [
			[11, "2023-07-08"],
			[12, "2023-07-08"],
			[13, "2023-07-07"],
			[14, "2023-07-09"],
			[15, "2023-07-09"],
		]);
	});

	it("moves when the same export is imported again after a sync has brought the profile's time zone, and again after one has brought the activities; the records themselves stay as they were", async () => {
		const t = bench();
		twoRuns(t);
		const zip = exportOf([record(1, "Sat Jul 08 19:00:00 GMT 2023"), record(11, "Sat Jul 08 19:17:00 GMT 2023", 301), record(13, "Sat Jul 08 03:00:00 GMT 2023", 302)]);
		const stored = () => t.rows("SELECT sha256, payload, first_run FROM export_record ORDER BY sha256");
		t.importZip(zip);
		const first = stored();
		assert.deepEqual(days(t), [
			[1, "2023-07-08"],
			[11, "2023-07-08"],
			[13, "2023-07-08"],
		], "no zone and no activity yet: the GMT days");
		await t.sync(["snapshots"]);
		assert.deepEqual(t.importZip(zip).records, { personalRecord: { seen: 3, added: 0 } });
		assert.deepEqual(days(t), [
			[1, "2023-07-09"],
			[11, "2023-07-09"],
			[13, "2023-07-08"],
		], "the zone, and no activity yet: the profile's days");
		await t.sync(["activity_list"]);
		t.importZip(zip);
		assert.deepEqual(days(t), [
			[1, "2023-07-09"],
			[11, "2023-07-08"],
			[13, "2023-07-07"],
		], "the activities: their own days");
		assert.deepEqual(stored(), first, "the same three records, as they were first stored");
	});
});

// ---- the bounds on unpacking ---------------------------------------------------------

describe("what one import unpacks: at most 256 MiB from one part and 1 GiB from all it reads, judged on the sizes the zip declares", () => {
	const HISTORY = "DI_CONNECT/DI-Connect-Metrics/TrainingHistory_20260101_20260410_123456789.json";
	const UPLOADS = (part: number) => `DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part${part}.zip`;
	const onePart = (where: string, bytes: number) => `${where} in the export unpacks to ${bytes} bytes, more than the 268435456 this import takes from one part`;
	const TOO_MUCH = "the parts of the export this import reads unpack to more than 1073741824 bytes, more than it takes at once";
	const training = [{ calendarDate: "2026-09-01", timestamp: "2026-09-01T05:00:00.0", trainingStatus: "PRODUCTIVE" }];
	/** An uploaded-files zip as the kit writes one, with one watch file named the way Garmin names them. */
	const uploaded = () => makeZip({ [`${ADDRESS}_1.fit`]: makeFit(4, MADE, 1) });
	/** Strava's archive with one activity, whose file is `file` when given; `files` are put beside the list. */
	const strava = (file?: string, files: Record<string, string | Uint8Array> = {}) => makeStravaExport([{ id: 9001, date: stravaDateRu("2026-11-20T06:00:00Z"), file }], files);

	it("a part that declares more than 256 MiB is refused by its name before anything of it is unpacked, at once and without the memory unpacking takes: a file of records, an uploaded-files zip, a watch file in one, Strava's list, an activity file it names, plain or gzipped, and its list of bikes", () => {
		const t = bench();
		t.importZip(makeGarminExport({ trainingHistory: training }));
		// Two gibibytes of zeros in some two megabytes, declared as what they are, checksum and all: a
		// program that unpacked them first and counted afterwards would refuse in the same words, but
		// would take seconds and gibibytes to get there.
		const bomb = zerosThen(2048 * MiB);
		assert.ok(bomb.packed.length < 3 * MiB, `${bomb.packed.length} bytes packed`);
		const cases: [what: string, zip: Buffer, message: string][] = [
			["a file of records, two gibibytes", zipOf([...entriesOf(makeGarminExport()), { name: HISTORY, ...bomb }]), onePart(HISTORY, 2048 * MiB)],
			["a file of records, one byte too many", declaring(makeGarminExport({ trainingHistory: training }), HISTORY, PART + 1), onePart(HISTORY, PART + 1)],
			["an uploaded-files zip", declaring(makeGarminExport({ extra: { [UPLOADS(1)]: uploaded() } }), UPLOADS(1), PART + 1), onePart(UPLOADS(1), PART + 1)],
			// The address in the watch file's name stays out, as everywhere.
			["a watch file in an uploaded-files zip", makeGarminExport({ extra: { [UPLOADS(1)]: declaring(uploaded(), `${ADDRESS}_1.fit`, PART + 1) } }), onePart(`${UPLOADS(1)}!/1.fit`, PART + 1)],
			["Strava's list", declaring(strava(), "activities.csv", PART + 1), onePart("activities.csv", PART + 1)],
			// An activity file is refused by the row that names it.
			[
				"an activity file of Strava's, two gibibytes",
				zipOf([...entriesOf(strava("activities/9001.fit")), { name: "activities/9001.fit", ...bomb }]),
				`activities.csv, row 2 names the file activities/9001.fit, which cannot be read (${onePart("activities/9001.fit", 2048 * MiB)})`,
			],
			[
				"a gzipped activity file of Strava's, by what its own entry declares",
				declaring(strava("activities/9001.gpx.gz", { "activities/9001.gpx.gz": gzOfZeros(1000) }), "activities/9001.gpx.gz", PART + 1),
				`activities.csv, row 2 names the file activities/9001.gpx.gz, which cannot be read (${onePart("activities/9001.gpx.gz", PART + 1)})`,
			],
			["Strava's list of bikes", declaring(strava(), "bikes.csv", PART + 1), onePart("bikes.csv", PART + 1)],
		];
		for (const [what, zip, message] of cases) {
			const r = t.refused(zip);
			assert.equal(r.message, message, what);
			assert.ok(r.ms < 1000, `${what}: refused after ${Math.round(r.ms)} ms`);
			assert.ok(r.grew < 64 * MiB, `${what}: ${r.grew} bytes more in use after it`);
		}
	});

	it("a part that declares exactly 256 MiB is not refused for its size: it is unpacked, and refused because it does not hold what it declares", () => {
		const t = bench();
		const cases: [what: string, zip: Buffer, message: string][] = [
			[
				"a file of records",
				declaring(makeGarminExport({ trainingHistory: training }), HISTORY, PART),
				`${HISTORY} in the export cannot be read (damaged zip: ${HISTORY} does not match its checksum)`,
			],
			[
				"a watch file in an uploaded-files zip",
				makeGarminExport({ extra: { [UPLOADS(1)]: declaring(uploaded(), `${ADDRESS}_1.fit`, PART) } }),
				`${UPLOADS(1)}!/1.fit in the export cannot be read (damaged zip: 1.fit does not match its checksum)`,
			],
			[
				"an activity file of Strava's",
				declaring(strava("activities/9001.fit", { "activities/9001.fit": makeFit(4, MADE, 2) }), "activities/9001.fit", PART),
				"activities.csv, row 2 names the file activities/9001.fit, which cannot be read (damaged zip: activities/9001.fit does not match its checksum)",
			],
		];
		for (const [what, zip, message] of cases) assert.equal(t.refused(zip).message, message, what);
	});

	it("parts of Garmin's export, the watch files inside its uploaded-files zips among them, may unpack to 1 GiB together and are read; one byte more is refused in the words for all of them, and nothing is written, no copy kept", () => {
		const t = bench();
		t.importZip(makeGarminExport({ trainingHistory: training, uploaded: { "1.fit": makeFit(4, MADE, 1) } }));
		// The kit's export has no part that is read but its uploaded-files zips. Three of exactly 256 MiB,
		// each read in full: zeros, and the end of a zip that holds nothing, so nothing inside is read.
		// Of the three, one packed copy.
		const full = zerosThen(PART - EMPTY_END.length, EMPTY_END);
		assert.equal(full.size, PART);
		// A fourth: zeros, and after them a zip that holds one watch file. That zip and the watch file in
		// it bring the parts to `total`.
		const fit = makeFit(4, MADE, 7);
		const holding = (at: number) => zipOf([{ name: `${ADDRESS}_7.fit`, data: fit, method: 0 }], { base: at });
		const fourth = (total: number) => {
			const zeros = total - 3 * PART - holding(0).length - fit.length;
			return zerosThen(zeros, holding(zeros));
		};
		const exportOf = (total: number) => zipOf([...entriesOf(makeGarminExport()), ...[1, 2, 3].map((n) => ({ name: UPLOADS(n), ...full })), { name: UPLOADS(4), ...fourth(total) }]);
		assert.equal(t.refused(exportOf(ALL + 1)).message, TOO_MUCH);
		// Exactly 1 GiB: every part is read, the watch file at the very end of it too.
		const s = t.importZip(exportOf(ALL));
		assert.deepEqual(s.files, { seen: 1, added: 1, byKind: { "fit type 4": 1 } });
		assert.deepEqual(t.rows("SELECT path FROM export_file WHERE last_run = ?", s.runId), [{ path: `${UPLOADS(4)}!/7.fit` }]);
	});

	it("a Strava archive whose gzipped activity files unpack to more than 1 GiB together is refused by the row of the one that goes over, in the words for all the parts; nothing is written and no copy kept", () => {
		const t = bench();
		t.importZip(strava());
		// Four rows, each naming a file of its own that unpacks to 256 MiB of zeros. With the list and the
		// files' own packed bytes, the fourth goes over.
		const zeros = gzOfZeros(PART);
		const ids = [9101, 9102, 9103, 9104];
		const rows: StravaRow[] = ids.map((id, i) => ({ id, date: stravaDateRu(`2026-11-2${i}T06:00:00Z`), file: `activities/${id}.fit.gz` }));
		const zip = makeStravaExport(rows, Object.fromEntries(ids.map((id) => [`activities/${id}.fit.gz`, zeros])));
		assert.equal(t.refused(zip).message, `activities.csv, row 5 names the file activities/9104.fit.gz, which cannot be read (${TOO_MUCH})`);
	});

	it("a sound export of the kit, Garmin's or Strava's, declares a small part of either bound and is imported", () => {
		const garmin = makeGarminExport({
			trainingHistory: training,
			readiness: [{ calendarDate: "2026-03-02", timestampLocal: "2026-03-02T07:00:00.0", inputContext: "AFTER_WAKEUP_RESET", score: 81 }],
			activities: [{ activityId: 101, startTimeLocal: MADE }],
			personalRecords: [{ personalRecordId: 1, activityId: 0, prStartTimeGMT: "Sat Jul 08 19:00:00 GMT 2023" }],
			uploaded: { "1.fit": makeFit(4, MADE, 1), "2.fit": makeFit(32, MADE, 2) },
		});
		const archive = strava("activities/9001.fit.gz", { "activities/9001.fit.gz": gzOfZeros(4096) });
		/** Every size the zip and the zips inside it declare. */
		const declared = (zip: Buffer): number[] => readZip(zip).flatMap((e) => [e.size, ...(e.name.endsWith(".zip") ? declared(e.read()) : [])]);
		for (const [what, zip] of [["Garmin's", garmin], ["Strava's", archive]] as const) {
			const sizes = declared(zip);
			assert.ok(Math.max(...sizes) < PART / 1000 && sizes.reduce((a, b) => a + b, 0) < ALL / 1000, `${what}: ${sizes.join(", ")}`);
			const t = bench();
			const s = t.importZip(zip);
			assert.ok(Object.keys(s.records).length > 0, what);
		}
	});
});

// ---- the depth of a record -----------------------------------------------------------

describe("a record nested deep", () => {
	const HISTORY = "DI_CONNECT/DI-Connect-Metrics/TrainingHistory_20260101_20260410_123456789.json";
	const RECORDS = `DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_personalRecord.json`;
	const tooDeep = (file: string) => `${file} in the export is nested deeper than this import can store`;
	/** Lists `levels` deep around `inner`. */
	const lists = (levels: number, inner = "") => `${"[".repeat(levels)}${inner}${"]".repeat(levels)}`;
	/** A record of Training Status for `day` that is `levels` deep, the record itself counted: its field "deep" holds lists one level fewer. */
	const deepRecord = (day: string, levels: number, inner = "") => `{"calendarDate":"${day}","timestamp":"${day}T05:00:00.0","trainingStatus":"RECOVERY","deep":${lists(levels - 1, inner)}}`;
	const flatRecord = (day: string) => `{"calendarDate":"${day}","timestamp":"${day}T05:00:00.0","trainingStatus":"PRODUCTIVE"}`;
	/** A personal record that is `levels` deep, the record itself counted. */
	const deepPersonal = (id: number, levels: number) => `{"personalRecordId":${id},"activityId":0,"prStartTimeGMT":"Sat Jul 08 04:00:00 GMT 2023","deep":${lists(levels - 1)}}`;

	it("of exactly 1000 levels, the record itself counted, is imported as it was written and its kind's view reads it; so is one whose innermost list holds a number too large for JavaScript", () => {
		const t = bench();
		const records = [flatRecord("2026-03-01"), deepRecord("2026-03-02", 1000), deepRecord("2026-03-03", 1000, "12345678901234567890")];
		const s = t.importZip(makeGarminExport({ extra: { [HISTORY]: `[${records.join(",")}]` } }));
		assert.deepEqual(s.records, { TrainingHistory: { seen: 3, added: 3 } });
		assert.deepEqual(t.rows("SELECT payload FROM export_record ORDER BY day").map((r) => r.payload), records);
		assert.deepEqual(t.rows("SELECT day, status FROM v_training_status ORDER BY day"), [
			{ day: "2026-03-01", status: "PRODUCTIVE" },
			{ day: "2026-03-02", status: "RECOVERY" },
			{ day: "2026-03-03", status: "RECOVERY" },
		]);
	});

	it("of 1001 levels is refused in the words for a record nested too deep, and nothing is written; so is one of 5000, where the parser itself gives up", () => {
		const t = bench();
		t.importZip(makeGarminExport({ trainingHistory: [{ calendarDate: "2026-02-01", timestamp: "2026-02-01T05:00:00.0", trainingStatus: "MAINTAINING" }] }));
		for (const levels of [1001, 1002, 2000, 5000]) {
			const zip = makeGarminExport({ extra: { [HISTORY]: `[${flatRecord("2026-03-01")},${deepRecord("2026-03-02", levels)}]` } });
			assert.equal(t.refused(zip).message, tooDeep(HISTORY), `${levels} levels`);
		}
		assert.deepEqual(t.rows("SELECT day, status FROM v_training_status"), [{ day: "2026-02-01", status: "MAINTAINING" }]);
	});

	it("is measured record by record: records of 1000 levels in a file that wraps its list, and in a file of one record, are taken however deep the file is; one of 1001 levels in either is refused", () => {
		const t = bench();
		// [{"personalRecords": [...]}]: the file is two levels deeper than its records.
		const wrapped = (levels: number[]) => `[{"personalRecords":[${levels.map((n, i) => deepPersonal(i + 1, n)).join(",")}]}]`;
		const single = (levels: number) => `{"calendarDate":"2026-03-04","deep":${lists(levels - 1)}}`;
		const ZONES = "DI_CONNECT/DI-Connect-Wellness/123456789_heartRateZones.json";
		const s = t.importZip(makeGarminExport({ extra: { [RECORDS]: wrapped([1000, 1000, 3]), [ZONES]: single(1000) } }));
		assert.deepEqual(s.records, { personalRecord: { seen: 3, added: 3 }, heartRateZones: { seen: 1, added: 1 } });
		// SQLite reads every one of them.
		assert.deepEqual(t.rows("SELECT json_extract(payload, '$.personalRecordId') AS id, json_array_length(payload, '$.deep') AS n FROM export_record WHERE kind = 'personalRecord' ORDER BY 1"), [
			{ id: 1, n: 1 },
			{ id: 2, n: 1 },
			{ id: 3, n: 1 },
		]);
		assert.equal(t.one("SELECT json_extract(payload, '$.calendarDate') AS day FROM export_record WHERE kind = 'heartRateZones'").day, "2026-03-04");
		assert.equal(t.refused(makeGarminExport({ extra: { [RECORDS]: wrapped([1000, 1001]) } })).message, tooDeep(`DI_CONNECT/DI-Connect-Fitness/personalRecord.json`));
		assert.equal(t.refused(makeGarminExport({ extra: { [ZONES]: single(1001) } })).message, tooDeep(ZONES));
	});
});

// ---- one row per key -------------------------------------------------------------------

describe("one row per key, the parts of the key compared as text", () => {
	it("a sweat loss of activity 500 written as a number in one export and as text in a later one, a change of body numbers whose sequence is a number once and text once, and a readiness calculation whose local time is the same text: one row each, the later import's; the earlier export imported again makes its version the one shown", () => {
		const t = bench();
		const older = makeGarminExport({
			hydration: [{ calendarDate: "2026-03-01", hydrationSource: "GARMIN_ACTIVITY", activityId: 500, estimatedSweatLossInML: 640, duration: 3600 }],
			bioMetrics: [{ metaData: { calendarDate: "2026-02-10T13:29:12.217", sequence: 7 }, vo2MaxRunning: 49 }],
			// The day in milliseconds, the way Garmin writes it in places.
			readiness: [{ calendarDate: Date.parse("2026-03-02T00:00:00Z"), timestampLocal: "2026-03-02T07:00:00.0", inputContext: "AFTER_WAKEUP_RESET", score: 81 }],
		});
		const later = makeGarminExport({
			hydration: [{ calendarDate: "2026-03-01", hydrationSource: "GARMIN_ACTIVITY", activityId: "500", estimatedSweatLossInML: 700, duration: 3600 }],
			bioMetrics: [{ metaData: { calendarDate: "2026-02-10T13:29:12.217", sequence: "7" }, vo2MaxRunning: 50 }],
			readiness: [{ calendarDate: "2026-03-02", timestampLocal: "2026-03-02T07:00:00.0", inputContext: "AFTER_WAKEUP_RESET", score: 77 }],
		});
		const shown = () => ({
			sweat: t.rows("SELECT activity_id, day, sweat_loss_ml FROM v_sweat_loss"),
			body: t.rows("SELECT day, vo2max_running FROM v_biometrics"),
			readiness: t.rows("SELECT day, at_local, context, score FROM v_training_readiness"),
		});
		const olderShown = {
			sweat: [{ activity_id: 500, day: "2026-03-01", sweat_loss_ml: 640 }],
			body: [{ day: "2026-02-10", vo2max_running: 49 }],
			readiness: [{ day: "2026-03-02", at_local: "2026-03-02 07:00:00.0", context: "AFTER_WAKEUP_RESET", score: 81 }],
		};
		t.importZip(older);
		assert.deepEqual(shown(), olderShown);
		const s = t.importZip(later);
		assert.deepEqual(s.records, { HydrationLogFile: { seen: 1, added: 1 }, userBioMetrics: { seen: 1, added: 1 }, TrainingReadinessDTO: { seen: 1, added: 1 } }, "each is another record, stored beside the first");
		assert.deepEqual(shown(), {
			// The key as the later export wrote it.
			sweat: [{ activity_id: "500", day: "2026-03-01", sweat_loss_ml: 700 }],
			body: [{ day: "2026-02-10", vo2max_running: 50 }],
			readiness: [{ day: "2026-03-02", at_local: "2026-03-02 07:00:00.0", context: "AFTER_WAKEUP_RESET", score: 77 }],
		});
		t.importZip(older);
		assert.deepEqual(shown(), olderShown);
		assert.equal(t.one("SELECT count(*) AS n FROM export_record").n, 6, "both versions of each are kept");
	});
});

// ---- the zip reader: a digital-signature record ------------------------------------------

describe("a digital-signature record at the end of a zip's directory", () => {
	/** A digital-signature record (APPNOTE 4.3.13) with `length` bytes of signature; `mark` in place of its own signature when given. */
	const signature = (length: number, mark = 0x05054b50) => {
		const b = Buffer.alloc(6 + length, 0x5a);
		b.writeUInt32LE(mark, 0);
		b.writeUInt16LE(length, 4);
		return b;
	};
	const ENTRIES: Entry[] = [
		{ name: "one.txt", data: "the content of one" },
		{ name: "two.bin", data: "two two two", method: 0 },
		{ name: "three.json", data: '[{"calendarDate":"2026-03-01"}]' },
	];
	const contents = (zip: Buffer) => readZip(zip).map((e) => [e.name, e.read().toString()]);
	const EXPECTED = ENTRIES.map((e) => [e.name, String(e.data)]);
	const SHORT = "damaged zip: its directory does not hold the number of entries its end record says";
	const refusedWith = (what: string, zip: Buffer, message: string) =>
		assert.throws(
			() => readZip(zip),
			(err: unknown) => {
				assert.ok(err instanceof ZipError, `${what}: ${String(err)}`);
				assert.equal(err.message, message, what);
				return true;
			},
		);

	it("after the entries and counted in the directory's size, is passed over: the zip is read, with a signature of any length, and a zip of nothing but such a record too", () => {
		for (const length of [0, 1, 40, 0xffff]) assert.deepEqual(contents(zipOf(ENTRIES, { tail: signature(length) })), EXPECTED, `a signature of ${length} bytes`);
		assert.deepEqual(readZip(zipOf([], { tail: signature(40) })), []);
	});

	it("is passed over once: two of them, a record of that shape under another mark, and one whose length reaches past the directory's size are refused", () => {
		refusedWith("two records", zipOf(ENTRIES, { tail: Buffer.concat([signature(10), signature(10)]) }), SHORT);
		refusedWith("another mark", zipOf(ENTRIES, { tail: signature(10, 0x05054b51) }), SHORT);
		refusedWith("an end record's mark", zipOf(ENTRIES, { tail: signature(0, 0x06054b50) }), SHORT);
		// The record says 40 bytes of signature; the size counts 10 of them.
		const reaching = zipOf(ENTRIES, { tail: signature(40).subarray(0, 16) });
		refusedWith("a record longer than the directory", reaching, SHORT);
		// Bytes after the record that the size counts as directory.
		refusedWith("more after the record", zipOf(ENTRIES, { tail: Buffer.concat([signature(10), Buffer.from("more")]) }), SHORT);
	});

	it("that the directory's size does not count is not looked at: the zip is read", () => {
		for (const gap of [signature(0), signature(40), Buffer.concat([signature(10), signature(10)])]) assert.deepEqual(contents(zipOf(ENTRIES, { gap })), EXPECTED);
	});

	it("does not keep Garmin's export from being imported", () => {
		const t = bench();
		const zip = zipOf(entriesOf(makeGarminExport({ trainingHistory: [{ calendarDate: "2026-09-01", timestamp: "2026-09-01T05:00:00.0", trainingStatus: "PRODUCTIVE" }] })), { tail: signature(256) });
		assert.deepEqual(t.importZip(zip).records, { TrainingHistory: { seen: 1, added: 1 } });
	});
});

// ---- depthOf, oneLine, bigIntsWhole ---------------------------------------------------

describe("depthOf", () => {
	it("measures any depth without running out of stack: lists, objects, and both by turns, 100,000 levels deep", () => {
		const deep = (wrap: (inner: unknown, level: number) => unknown, inner: unknown) => {
			let v = inner;
			for (let level = 1; level < 100_000; level++) v = wrap(v, level);
			return v;
		};
		assert.equal(depthOf(deep((v) => [v], [])), 100_000);
		assert.equal(depthOf(deep((v) => ({ a: v }), {})), 100_000);
		assert.equal(depthOf(deep((v, level) => (level % 2 ? [1, v, "x"] : { before: null, v, after: true }), [7])), 100_000);
	});

	it("is 0 for a plain value, a number kept as its digits among them; 1 for an empty list or object, and for one that holds plain values only; the deepest branch wherever it is", () => {
		const big = parseExact("12345678901234567890");
		for (const v of [0, -1.5, "", "text", true, false, null, undefined, big, parseExact("-9223372036854775808")]) assert.equal(depthOf(v), 0, label(v));
		for (const v of [[], {}, [1, "a", null], { a: 1, b: "x", c: null }, [big], parseExact('{"uuidMsb":-8286627693859718627,"uuidLsb":9223372036854775807}')]) assert.equal(depthOf(v), 1, label(v));
		assert.equal(depthOf({ a: [1, { b: [] }], c: 2 }), 4);
		assert.equal(depthOf([[[]], [], [[[[]]]], [[]]]), 5);
		assert.equal(depthOf([[[[[]]]], [], [[]]]), 5);
		assert.equal(depthOf({ first: [[big]], last: [] }), 3);
	});
});

describe("oneLine", () => {
	it("turns every control character, C0 and C1, into a space, and leaves text without one as it is", () => {
		const controls = [...Array.from({ length: 0x20 }, (_, c) => c), ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i)].map((c) => String.fromCharCode(c));
		assert.equal(controls.length, 65);
		for (const c of controls) assert.equal(oneLine(`name${c}more`), "name more", `U+${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
		// All of them in a row: one line, and nothing of them left.
		assert.match(oneLine(`a${controls.join("")}b\r\nc\u001b[31md`), /^a +b +c +\[31md$/);
		for (const text of ["", "plain", " spaces around ", "~ and !", " no-break space", "¡¡ and ÿ", "пути/три.txt", "写真/東京 2026.gpx", "run 🏃‍♀️ № 5.fit", "zero​width"]) assert.equal(oneLine(text), text, JSON.stringify(text));
	});
});

describe("bigIntsWhole", () => {
	it("writes a whole number SQLite gave as a bigint with all its digits, safe or not, negative too, wherever it stands; every other value as JSON.stringify writes it without", () => {
		const cases: [bigint, string][] = [
			[0n, "0"],
			[5n, "5"],
			[-5n, "-5"],
			[9007199254740991n, "9007199254740991"],
			[-9007199254740991n, "-9007199254740991"],
			[9007199254740992n, "9007199254740992"],
			[9007199254740993n, "9007199254740993"],
			[-9007199254740993n, "-9007199254740993"],
			// The two halves of an activity's uuid, and the ends of what SQLite holds.
			[-8286627693859718627n, "-8286627693859718627"],
			[9223372036854775807n, "9223372036854775807"],
			[-9223372036854775808n, "-9223372036854775808"],
		];
		for (const [v, digits] of cases) {
			assert.equal(JSON.stringify(v, bigIntsWhole), digits);
			assert.equal(JSON.stringify({ uuidMsb: v, list: [1, v] }, bigIntsWhole), `{"uuidMsb":${digits},"list":[1,${digits}]}`);
		}
		const record = { a: [1, "2", null, { b: 1.25 }], c: undefined };
		const others: unknown[] = [0, -0, 1.5, 1e21, 2 ** 53, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY, "9007199254740993", "", null, true, false, [], {}, record, new Date(0), parseExact("12345678901234567890")];
		for (const v of others) assert.equal(JSON.stringify(v, bigIntsWhole), JSON.stringify(v), label(v));
		// Handed anything but a bigint, it gives back the very same value.
		for (const v of [1, "x", null, true, undefined, record]) assert.equal(bigIntsWhole("key", v), v);
	});
});

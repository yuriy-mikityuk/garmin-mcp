// The `import` command from end to end, as a separate process the way a person runs it, and
// beside the rest of the archive: what it prints and how it ends, what it refuses, the lock it
// shares with the sync, the fence, what status, schema and query say afterwards, an archive
// written before imports existed, the copy of the export it keeps (written from the bytes that
// were imported, under another name until it is whole, taken away again when the import fails),
// what a damaged export is refused with, the account's address that stays out of everything said
// and stored, what a sync does for an imported Strava list, and the bin/archive wrapper.
// What an import stores, record by record, is in imports.test.ts; here the exports are small.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DB_FILE, openArchive, VIEW_NAMES } from "../src/db.ts";
import { ImportRefused, runImport } from "../src/imports.ts";
import { IMPORT_VIEWS } from "../src/imports-schema.ts";
import { runSync } from "../src/sync.ts";
import { addDays, sha256, todayIn } from "../src/util.ts";
import { readZip } from "../src/zip.ts";
import { GPX, gz, makeFit, makeGarminExport, makeStravaExport, makeZip, STRAVA_HEADER_RU, type StravaRow, stravaCsv, stravaDateRu } from "./export-kit.ts";
import { FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, "src", "cli.ts");
const NO_NETWORK = join(ROOT, "test", "no-network.mjs");
const FAKE_NETWORK = join(ROOT, "test", "fake-network.ts");
const STRIP = ["--experimental-strip-types", "--no-warnings"];
const KEY = "GCDC_a-key-for-the-fake-only";
/** The four tables an import writes to, and the views over them. */
const IMPORT_TABLE_NAMES = ["import_run", "export_record", "export_file", "strava_activity"];
const IMPORT_VIEW_NAMES = Object.keys(IMPORT_VIEWS);
/** When the fake account was synced. The commands under test read the real clock; nothing here is compared with it. */
const NOW = "2026-11-26T08:00:00Z";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-imports-cli-"));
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

/**
 * PATH, HOME and the fence, nothing else: no key, no time zone, no locale. The fence keeps every
 * process started here in the temp folder, so a folder worked out wrongly ends in an error and
 * not in the owner's archive.
 */
const bareEnv = (): Record<string, string> => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: tmpdir() });

interface StartOptions {
	/** Laid over PATH, HOME and the fence. */
	env?: Record<string, string>;
	cwd?: string;
	/** Modules loaded before the program. Without any, the one that blocks the network. */
	preload?: string[];
	/** The umask the program is started under, e.g. "022". Without it, this process's own. */
	umask?: string;
}

const nodeArgs = (args: string[], o: StartOptions) => [...STRIP, ...(o.preload ?? [NO_NETWORK]).flatMap((file) => ["--import", file]), CLI, ...args];

/** Runs the command line to its end. */
function cli(args: string[], o: StartOptions = {}): Result {
	const env = { ...bareEnv(), ...o.env };
	const r = o.umask
		? spawnSync("/bin/sh", ["-c", `umask ${o.umask}; exec "$0" "$@"`, process.execPath, ...nodeArgs(args, o)], { encoding: "utf8", env, cwd: o.cwd })
		: spawnSync(process.execPath, nodeArgs(args, o), { encoding: "utf8", env, cwd: o.cwd });
	const out = r.stdout ?? "";
	const err = r.stderr ?? "";
	return { code: r.status, out, err, all: `${r.error ? `${r.error.message}\n` : ""}${out}${err}` };
}

/** Starts the command line and does not wait for it. It never outlives the test. */
function started(args: string[], o: StartOptions = {}) {
	const child = spawn(process.execPath, nodeArgs(args, o), { env: { ...bareEnv(), ...o.env }, cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"] });
	cleanups.push(() => child.kill("SIGKILL"));
	const said = { out: "", err: "" };
	child.stdout.setEncoding("utf8").on("data", (chunk) => (said.out += chunk));
	child.stderr.setEncoding("utf8").on("data", (chunk) => (said.err += chunk));
	const ended = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
	return { child, said, ended, all: () => said.out + said.err };
}

/** Waits until `there()` holds, for as long as the process lives. The limit is for a process that hangs; no test waits it out. */
async function until(there: () => boolean, child: ChildProcess, what: string, all: () => string): Promise<void> {
	for (let i = 0; i < 1500 && !there() && child.exitCode === null; i++) await pause(20);
	assert.ok(there(), `${what}\n${all()}`);
}

/** For a `sync` that reaches the fake Garmin of test/fake-network.ts: the fake in place of the network, and a key for it. */
const fakeSync = (scenario: string): StartOptions => ({ preload: [FAKE_NETWORK], env: { GARMIN_API_KEY: KEY, FAKE_GARMIN: scenario } });

/** The lines of what a command printed. */
const lines = (text: string) => text.split("\n").filter(Boolean);
/** The rows `query` printed, one JSON object a line. */
const rowsOf = (r: Result): Record<string, unknown>[] => lines(r.out).map((line) => JSON.parse(line));
/** The names of the views `schema` lists, in its order. */
const viewsListed = (r: Result) => [...r.out.matchAll(/^(v_\w+) \(/gm)].map((m) => m[1]!);
const mode = (path: string) => statSync(path).mode & 0o777;

// ---- the exports ------------------------------------------------------------

const RIDE_START = Date.parse("2026-11-20T10:00:00Z");
/** The file of activity 101, as the watch wrote it. */
const RIDE = makeFit(4, RIDE_START, 1);

/** A small account: two days of data and three activities, the first of them with the watch's own file. */
function account(fake: FakeGarmin): void {
	fake.addDay("2026-11-20");
	fake.addDay("2026-11-21");
	fake.addActivity(101, "2026-11-20 10:00:00", { type: "road_biking", distance: 30_000, file: makeZip({ "101_ACTIVITY.fit": RIDE }) });
	// Recorded by the watch without GPS: no distance.
	fake.addActivity(102, "2026-11-21 10:00:00", { type: "cycling", distance: 0 });
	fake.addActivity(103, "2026-11-22 07:00:00", { type: "running" });
}

/**
 * Garmin's export of that account, a little out of step with the API: an activity the API does
 * not list (999) and one it lists that the export lacks (103), two days more, one other night.
 * 10 records of four kinds, three files from the watch (and a note among them that is no file).
 */
const garminExport = () =>
	makeGarminExport({
		trainingHistory: [{ calendarDate: "2026-11-20", timestamp: "2026-11-20T05:00:00.0", trainingStatus: "PRODUCTIVE" }],
		uds: ["2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21"].map((calendarDate) => ({ calendarDate, totalSteps: 8000 })),
		sleep: [
			{ calendarDate: "2026-11-20", sleepStartTimestampGMT: "2026-11-19T19:00:00.0" },
			{ calendarDate: "2026-11-22", sleepStartTimestampGMT: "2026-11-21T19:00:00.0" },
		],
		activities: [{ activityId: 101, startTimeLocal: RIDE_START }, { activityId: 102, startTimeLocal: RIDE_START + 86_400_000 }, { activityId: 999, startTimeLocal: RIDE_START }],
		uploaded: { "1.fit": RIDE, "2.fit": makeFit(4, RIDE_START + 86_400_000, 2), "3.fit": makeFit(32, RIDE_START), "notes.txt": Buffer.from("x") },
	});

/** Three rides in Strava's list: one Garmin has too (101), one the phone recorded beside the watch (102), one from before the watch. */
const STRAVA_ROWS: StravaRow[] = [
	{ id: 9001, date: stravaDateRu("2026-11-20T10:00:00Z"), name: "С часов", file: "activities/11.fit.gz", elapsedSeconds: 3690, distanceMeters: 30_000 },
	{ id: 9002, date: stravaDateRu("2026-11-21T10:10:00Z"), name: "С телефона", file: "activities/12.gpx", elapsedSeconds: 3000, distanceMeters: 21_500 },
	{ id: 9003, date: stravaDateRu("2021-04-24T20:25:00Z"), name: "До часов", type: "Бег", file: "activities/13.gpx.gz", elapsedSeconds: 1800, distanceMeters: 5000 },
];
const stravaFiles = (): Record<string, string | Uint8Array> => ({
	"activities/11.fit.gz": gz(makeFit(4, RIDE_START)),
	// Long enough for the zip to pack it: the damaged archives below are damaged in the packed bytes.
	"activities/12.gpx": `${GPX("2026-11-21T10:10:00Z")}<!-- ${"a track point like the one before it ".repeat(30)}-->\n`,
	"activities/13.gpx.gz": gz(GPX("2021-04-24T20:25:00Z")),
});
const stravaExport = () => makeStravaExport(STRAVA_ROWS, stravaFiles());

/** The zip with one byte of an entry's content changed: the first of it, or the one `at` bytes in. */
function damaged(zip: Buffer, entry: string, at = 0): Buffer {
	const copy = Buffer.from(zip);
	// An entry begins with a header of 30 bytes that ends in its name, and the kit puts the content
	// right behind the name. (The name alone also stands in Strava's list and in the zip's directory.)
	const name = Buffer.from(entry, "utf8");
	let found = copy.indexOf(name);
	while (found >= 0 && (found < 30 || copy.readUInt32LE(found - 30) !== 0x04034b50)) found = copy.indexOf(name, found + 1);
	assert.ok(found >= 0, `${entry} is in the zip`);
	copy[found + name.length + at]! ^= 0xff;
	return copy;
}

/** The zip with its directory declaring another unpacked size for an entry than the entry has. */
function declaring(zip: Buffer, entry: string, size: number): Buffer {
	const copy = Buffer.from(zip);
	// An entry of the directory is 46 bytes that end in the name; the unpacked size is 24 bytes in.
	const name = Buffer.from(entry, "utf8");
	let found = copy.indexOf(name);
	while (found >= 0 && (found < 46 || copy.readUInt32LE(found - 46) !== 0x02014b50)) found = copy.indexOf(name, found + 1);
	assert.ok(found >= 0, `${entry} is in the zip's directory`);
	copy.writeUInt32LE(size, found - 46 + 24);
	return copy;
}

/** The same zip with nothing packed, so that a changed byte is a changed byte of the file itself. */
const unpacked = (zip: Buffer): Buffer => makeZip(Object.fromEntries(readZip(zip).map((e) => [e.name, e.read()])), { store: true });

/**
 * The account's address, which Garmin puts in front of many names in its export: read from the
 * kit's own export (it is made up there), so that these tests look for the one the kit uses.
 */
const ADDRESS =
	readZip(makeGarminExport({ activities: [] }))
		.map((e) => e.name.match(/([^/]+@[^/_]+)_/)?.[1])
		.find(Boolean) ?? assert.fail("the kit's Garmin export names no file after the account's address");
/** An address of another shape, for names this file makes up itself: an underscore before the @, a host of three parts. */
const OTHER_ADDRESS = "first_last@mail.example.org";

/** Fails when the text holds an address: any @ outside the temp folder's own path, or a half of either address. */
function assertNoAddress(text: string, what: string): void {
	const said = [tmpdir(), realpathSync(tmpdir())].reduce((rest, path) => rest.replaceAll(path, ""), text);
	assert.ok(!said.includes("@"), `${what} holds an @\n${text}`);
	for (const part of [...ADDRESS.split("@"), ...OTHER_ADDRESS.split("@")]) assert.ok(!said.toLowerCase().includes(part.toLowerCase()), `${what} holds a part of the account's address\n${text}`);
}

// ---- the archive ------------------------------------------------------------

/**
 * A temp folder with the archive's own folder in it (not made yet) and, beside it, a folder for
 * the downloads. Nothing of the test's stays open between two commands: every look at the
 * database opens the file and closes it again.
 */
function archive() {
	const base = tempDir();
	const dir = join(base, "data");
	const downloads = join(base, "downloads");
	mkdirSync(downloads);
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
		dir,
		downloads,
		file,
		lock: join(dir, "sync.lock"),
		exportDir: join(dir, "export"),
		/** Writes a zip the way a browser leaves a download: in a folder of its own, readable by everyone. */
		download(name: string, zip: Uint8Array | string): string {
			const path = join(downloads, name);
			writeFileSync(path, zip);
			chmodSync(path, 0o644);
			return path;
		},
		/** The command line on this archive. */
		cli: (args: string[], o: StartOptions = {}) => cli([...args, "--data", dir], o),
		started: (args: string[], o: StartOptions = {}) => started([...args, "--data", dir], o),
		/** Syncs the fake account into the archive, in this process and on a clock of its own. */
		async synced(fill: (fake: FakeGarmin) => void = account) {
			const fake = new FakeGarmin();
			fill(fake);
			const clock = { t: Date.parse(NOW) };
			const db = openArchive(dir);
			try {
				await runSync({ db, client: fake, dataDir: dir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000 });
			} finally {
				db.close();
			}
		},
		/** Imports a zip in this process, at a moment of the test's choosing. */
		importedAt(at: string, zip: Uint8Array, name = "export.zip") {
			const path = t.download(name, zip);
			const db = openArchive(dir);
			try {
				return runImport({ db, dataDir: dir, file: path, now: () => new Date(at) });
			} finally {
				db.close();
			}
		},
		/** One number read straight from the file, past the command line. */
		count: (sql: string) => read((db) => Number((db.prepare(sql).get() as { n: number }).n)),
		rows: (sql: string) => read((db) => (db.prepare(sql).all() as Record<string, unknown>[]).map((r) => ({ ...r }))),
		tables: () => read((db) => (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name").all() as { name: string }[]).map((r) => r.name)),
		/** Every row of every table, as one hash: what the archive holds, whatever the file's bytes are. */
		contents: () =>
			read((db) => {
				const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
				return sha256(JSON.stringify(tables.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()])));
			}),
		/** Every row an import wrote, as one hash. */
		imports: () => read((db) => sha256(JSON.stringify(IMPORT_TABLE_NAMES.map((name) => db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all())))),
		/** What is kept in data/export. */
		kept: () => (existsSync(t.exportDir) ? readdirSync(t.exportDir).sort() : []),
		/**
		 * Makes the file what a version of the program without imports left behind: the four tables and
		 * the views over them are not there.
		 */
		forgetImports() {
			const db = new DatabaseSync(file);
			try {
				for (const view of IMPORT_VIEW_NAMES) db.exec(`DROP VIEW IF EXISTS ${view}`);
				for (const table of IMPORT_TABLE_NAMES) db.exec(`DROP TABLE IF EXISTS ${table}`);
			} finally {
				db.close();
			}
		},
	};
	return t;
}

/**
 * Reaches into an import from inside its own process, where a test cannot get otherwise: an import
 * is over in milliseconds. A module preloaded into the command holds the import up at one place
 * until the test lets it go (the file `reached` appears when it has got there):
 *
 *   read   right after the export was read, before anything is made of it
 *   half   when half of the kept copy is written to data/export
 *   kept   right after the kept copy got its name, before anything is written to the database
 *
 * or makes it fail there:
 *
 *   copy   the writing of the kept copy breaks off half-way, as on a full disk
 *   name   the copy is whole and cannot be given its name
 *
 * It goes by how the import reads the export and keeps its copy today (readFileSync, then
 * writeFileSync and renameSync in data/export). Should that change, a test that holds an import
 * fails with "the import got as far as ..." instead of hanging, and one that makes it fail
 * because nothing failed.
 */
function reachingIn(t: ReturnType<typeof archive>, how: { holdAt: "read" | "half" | "kept"; file?: string } | { failAt: "copy" | "name" }) {
	const dir = tempDir();
	const preload = join(dir, "reach-in.mjs");
	writeFileSync(
		preload,
		`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
const { HOLD_AT, HOLD_FILE, HOLD_REACHED, HOLD_UNTIL, FAIL_AT, EXPORT_DIR } = process.env;
const real = { readFileSync: fs.readFileSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
const hold = () => {
	real.writeFileSync(HOLD_REACHED, "");
	const cell = new Int32Array(new SharedArrayBuffer(4));
	while (!fs.existsSync(HOLD_UNTIL)) Atomics.wait(cell, 0, 0, 20);
};
const inExportDir = (path) => typeof path === "string" && dirname(path) === EXPORT_DIR;
fs.readFileSync = (path, ...rest) => {
	const data = real.readFileSync(path, ...rest);
	if (HOLD_AT === "read" && path === HOLD_FILE) hold();
	return data;
};
fs.writeFileSync = (path, data, ...rest) => {
	if (inExportDir(path) && (HOLD_AT === "half" || FAIL_AT === "copy")) {
		const bytes = Buffer.from(data);
		real.writeFileSync(path, bytes.subarray(0, bytes.length >> 1), ...rest);
		if (FAIL_AT === "copy") throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		hold();
		// The rest of the same write: the file is there now, so it is written over, whatever the first open asked for.
		const options = typeof rest[0] === "object" && rest[0] !== null ? { ...rest[0], flag: "w" } : { flag: "w" };
		return real.writeFileSync(path, data, options);
	}
	return real.writeFileSync(path, data, ...rest);
};
fs.renameSync = (from, to) => {
	if (inExportDir(to) && FAIL_AT === "name") throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
	real.renameSync(from, to);
	if (inExportDir(to) && HOLD_AT === "kept") hold();
};
syncBuiltinESMExports();
`,
	);
	const reached = join(dir, "reached");
	const go = join(dir, "go");
	const env: Record<string, string> = { EXPORT_DIR: t.exportDir, HOLD_REACHED: reached, HOLD_UNTIL: go };
	if ("holdAt" in how) Object.assign(env, { HOLD_AT: how.holdAt, HOLD_FILE: how.file ?? "" });
	else env.FAIL_AT = how.failAt;
	return { options: { preload: [NO_NETWORK, preload], env } satisfies StartOptions, reached, letGo: () => writeFileSync(go, "") };
}

/** The first line of an import's summary: its number, the kind of export, the name it was given by, where it is kept. */
const HEAD = /^import (\d+): (garmin|strava) export from (.+), kept as (export\/(?:garmin|strava)-export-\d{4}-\d\d-\d\d-[0-9a-f]{8}\.zip)$/m;
const keptAs = (r: Pick<Result, "out" | "all">) => r.out.match(HEAD)?.[4] ?? assert.fail(`the summary does not say where the export is kept\n${r.all}`);
/** A kept copy's name as import_run and the folder have it: without the folder. */
const nameOf = (keptAs: string) => keptAs.slice("export/".length);

describe("import through the command line", () => {
	it("a Garmin account export: exit code 0 and a summary of the export, the kept copy, records and files with how many were new, the comparison with the API and what stayed in the zip", async () => {
		const t = archive();
		await t.synced();
		const zip = garminExport();
		const r = t.cli(["import", t.download("Garmin Export.zip", zip)]);
		assert.equal(r.code, 0, r.all);
		assert.equal(r.err, "");
		const said = lines(r.out);
		const head = r.out.match(HEAD) ?? assert.fail(r.all);
		assert.deepEqual(head.slice(1, 4), ["1", "garmin", "Garmin Export.zip"]);
		assert.deepEqual(readFileSync(join(t.dir, head[4]!)), zip, "the copy it names is the export, byte for byte");
		assert.ok(said.includes("  records: 10 read, 10 new (UDSFile 4, summarizedActivities 3, sleepData 2, TrainingHistory 1)"), r.all);
		assert.ok(said.includes("  files indexed: 3, 3 new (fit type 4: 2, fit type 32: 1)"), r.all);
		for (const line of [
			"  activities: 3 in the export, 3 from the API, 2 in both, 1 only in the export, 1 only from the API",
			"  activity files: 2 in the export, 1 of them byte for byte the file the API gave",
			"  days with a daily summary: 4 in the export, 2 from the API, 2 in both",
			"  nights of sleep: 2 in the export, 2 from the API, 1 in both",
		]) {
			assert.ok(said.includes(line), `${line}\n${r.all}`);
		}
		const left = said.find((line) => line.startsWith("  left in the zip, not imported: ")) ?? assert.fail(r.all);
		assert.deepEqual(left.slice(left.indexOf(": ") + 2).split(", ").sort(), ["DI_CONNECT/DI-Connect-Fitness/", "DI_CONNECT/DI-Connect-Uploaded-Files/", "DI_CONNECT/DI-Connect-User/ (2)", "IT_CONSENT_HISTORY/", "customer_data/"]);
		assert.doesNotMatch(r.all, /@|example\.com|Friend|Someone/, "the address in the export's file names and the people in it are not printed");
		assert.ok(!existsSync(t.lock), "the lock is gone");
		assert.equal(t.count("SELECT count(*) AS n FROM import_run WHERE finished_at IS NOT NULL"), 1);

		// The same export once more, under another name: everything is read, nothing is new.
		const again = t.cli(["import", t.download("the same again.zip", zip)]);
		assert.equal(again.code, 0, again.all);
		assert.deepEqual((again.out.match(HEAD) ?? assert.fail(again.all)).slice(1), ["2", "garmin", "the same again.zip", head[4]]);
		assert.ok(lines(again.out).includes("  records: 10 read, 0 new (UDSFile 4, summarizedActivities 3, sleepData 2, TrainingHistory 1)"), again.all);
		assert.ok(lines(again.out).includes("  files indexed: 3, 0 new (fit type 4: 2, fit type 32: 1)"), again.all);
		assert.deepEqual(lines(again.out).filter((line) => !/^import |^  records: |^  files indexed: /.test(line)), said.filter((line) => !/^import |^  records: |^  files indexed: /.test(line)), "the comparison and what was left read as before");
		assert.ok(!existsSync(t.lock));
	});

	it("a Strava archive: exit code 0 and a summary with the activities and how they relate to Garmin's; importing it again says 0 new, and a query gives every workout once", async () => {
		const t = archive();
		await t.synced();
		const zip = stravaExport();
		const r = t.cli(["import", t.download("export_12345678.zip", zip)]);
		assert.equal(r.code, 0, r.all);
		assert.equal(r.err, "");
		const head = r.out.match(HEAD) ?? assert.fail(r.all);
		assert.deepEqual(head.slice(1, 4), ["1", "strava", "export_12345678.zip"]);
		assert.deepEqual(readFileSync(join(t.dir, head[4]!)), zip);
		assert.deepEqual(lines(r.out).slice(1), [
			"  records: 5 read, 5 new (activities 3, activities.csv header 1, bikes.csv 1)",
			"  files indexed: 3, 3 new (gpx: 2, fit type 4: 1)",
			"  activities: 3, 3 new, 0 changed",
			"  Strava lists 3 activities: 1 are in Garmin's list too (same start), 1 overlap a Garmin activity (recorded twice), 1 are only in Strava",
			"  left in the zip, not imported: followers.csv, media/, profile.csv",
		]);
		assert.doesNotMatch(r.all, /@|example\.com|A person/);
		assert.ok(!existsSync(t.lock), "the lock is gone");

		const again = t.cli(["import", t.download("export_12345678 (1).zip", zip)]);
		assert.equal(again.code, 0, again.all);
		assert.deepEqual(lines(again.out), [
			`import 2: strava export from export_12345678 (1).zip, kept as ${head[4]}`,
			"  records: 5 read, 0 new (activities 3, activities.csv header 1, bikes.csv 1)",
			"  files indexed: 3, 0 new (gpx: 2, fit type 4: 1)",
			"  activities: 3, 0 new, 0 changed",
			...lines(r.out).slice(4),
		]);

		const q = t.cli(["query", "SELECT source, id, day, sport, distance_km, strava_id FROM v_all_activities ORDER BY start_gmt"]);
		assert.equal(q.code, 0, q.all);
		assert.deepEqual(rowsOf(q), [
			// On the clock of the profile's zone, five hours ahead: a run late on the 24th in UTC is the 25th's.
			{ source: "strava", id: 9003, day: "2021-04-25", sport: "running", distance_km: 5, strava_id: 9003 },
			{ source: "garmin", id: 101, day: "2026-11-20", sport: "cycling", distance_km: 30, strava_id: 9001 },
			{ source: "garmin", id: 102, day: "2026-11-21", sport: "cycling", distance_km: 21.5, strava_id: 9002 },
			{ source: "garmin", id: 103, day: "2026-11-22", sport: "running", distance_km: 8.126, strava_id: null },
		]);
	});

	it("an import into a folder that holds no archive yet makes one, the read commands work on it, and the first sync after it leaves what was imported alone", () => {
		const t = archive();
		const r = t.cli(["import", t.download("export.zip", garminExport())]);
		assert.equal(r.code, 0, r.all);
		assert.ok(lines(r.out).includes("  activities: 3 in the export, 0 from the API, 0 in both, 3 only in the export, 0 only from the API"), r.all);
		const IMPORTED = /^imported garmin export: 10 records, 3 files from the watch \(last import \d{4}-\d\d-\d\d\)$/m;
		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, /^The archive has never been synced\.$/m, "an import is not a sync");
		assert.match(status.out, IMPORTED);
		assert.equal(t.cli(["schema"]).code, 0);
		assert.deepEqual(rowsOf(t.cli(["query", "SELECT day, status FROM v_training_status"])), [{ day: "2026-11-20", status: "PRODUCTIVE" }]);

		const imported = t.imports();
		const sync = t.cli(["sync", "--interval-ms", "1"], fakeSync("healthy"));
		assert.equal(sync.code, 0, sync.all);
		assert.match(sync.out, /run 1: /);
		assert.equal(t.imports(), imported, "the sync wrote to none of the import's tables");
		const after = t.cli(["status"]);
		assert.doesNotMatch(after.all, /never been synced|WARNING/);
		assert.match(after.out, /^activities: 2 /m);
		assert.match(after.out, IMPORTED);
	});
});

/** The text as a pattern that matches just that text. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/**
 * How the zip reader says that an entry's bytes are not what the zip recorded, as a pattern. Which
 * of the three it is depends on where the damage falls in the packed bytes; the reason for the
 * first is in zlib's own words.
 */
const zipDamage = (entry: string) => `damaged zip: ${literal(entry)} (?:cannot be unpacked \\([^()]+\\)|does not match its checksum|unpacks to more than the \\d+ bytes its directory declares)`;

/** What every refusal has in common: exit code 1, the one line that says why and nothing else, and an archive that is as it was. */
function assertRefused(t: ReturnType<typeof archive>, before: string, what: string, r: Result, why: RegExp): void {
	assert.equal(r.code, 1, `${what}\n${r.all}`);
	assert.equal(r.out, "", `${what}: nothing but the reason`);
	assert.match(r.err, /^error: [^\n]+\n$/, `${what}: one line`);
	assert.match(r.err.trimEnd(), why, what);
	assert.equal(t.contents(), before, `${what}: the archive holds what it held`);
	assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 0, what);
	assert.deepEqual(t.kept(), [], `${what}: no copy was kept, nor half of one`);
	assert.ok(!existsSync(t.lock), `${what}: no lock is left`);
}

describe("an import that is refused", () => {
	it("ends with exit code 1 and one line that says why, and the archive is as it was: no import, no kept copy, no lock", async () => {
		const t = archive();
		await t.synced();
		const before = t.contents();
		const garmin = garminExport();
		const good = t.download("export.zip", garmin);
		// Strava's archive with nothing packed, so that a changed byte is a changed byte of the file itself.
		const stored = makeZip({ "activities.csv": stravaCsv(STRAVA_ROWS), ...stravaFiles() }, { store: true });
		mkdirSync(join(t.downloads, "a folder.zip"));
		const cases: [what: string, args: string[], why: RegExp][] = [
			["no file given", ["import"], /^error: give the export as it was downloaded: bin\/archive import \S+$/],
			["a file that is not there", ["import", join(t.downloads, "no-such.zip")], /^error: there is no file at .*no-such\.zip$/],
			["a folder", ["import", join(t.downloads, "a folder.zip")], /^error: there is no file at .*a folder\.zip$/],
			["a file that is no zip", ["import", t.download("notes.zip", "this is a text file, not an archive of any kind")], /^error: notes\.zip cannot be read as a zip file \(not a zip file\)$/],
			["an empty file", ["import", t.download("empty.zip", "")], /^error: empty\.zip cannot be read as a zip file \(not a zip file\)$/],
			["a download that broke off", ["import", t.download("half.zip", garmin.subarray(0, Math.floor(garmin.length / 2)))], /^error: half\.zip cannot be read as a zip file \(not a zip file\)$/],
			["a zip that is no export", ["import", t.download("photos.zip", makeZip({ "holiday.jpg": "x" }))], /^error: photos\.zip is neither a Garmin account export \(no DI_CONNECT folder\) nor a Strava archive \(no activities\.csv\)$/],
			[
				"a Garmin export with a record file that is not JSON",
				["import", t.download("bad-json.zip", makeGarminExport({ uds: [{ calendarDate: "2026-11-20" }], extra: { "DI_CONNECT/DI-Connect-Metrics/HillScore_20260101_20260410_1.json": "<html>maintenance</html>" } }))],
				// The file is named and nothing of it is quoted: the parser's own words would quote what it stumbled on.
				/^error: DI_CONNECT\/DI-Connect-Metrics\/HillScore_20260101_20260410_1\.json in the export is not readable JSON$/,
			],
			[
				"a Garmin export whose zip of watch files is damaged",
				["import", t.download("bad-inner.zip", makeGarminExport({ uds: [{ calendarDate: "2026-11-20" }], extra: { "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip": "PK not really" } }))],
				/^error: DI_CONNECT\/DI-Connect-Uploaded-Files\/UploadedFiles_0-_Part1\.zip in the export cannot be read as a zip file \(.+\)$/,
			],
			[
				"a Strava archive with a changed byte in an activity's file",
				["import", t.download("bad-file.zip", damaged(stored, "activities/12.gpx", 40))],
				/^error: activities\.csv, row 3 names the file activities\/12\.gpx, which cannot be read \(damaged zip: activities\/12\.gpx does not match its checksum\)$/,
			],
			[
				"a Strava archive whose list names a file it does not hold",
				["import", t.download("no-file.zip", makeStravaExport(STRAVA_ROWS, { "activities/11.fit.gz": stravaFiles()["activities/11.fit.gz"]! }))],
				/^error: activities\.csv, row 3 names the file activities\/12\.gpx, which is not in the archive$/,
			],
			[
				"a Strava archive whose list has another thing in one of the columns that are read",
				["import", t.download("other-list.zip", makeStravaExport(STRAVA_ROWS, stravaFiles(), { header: STRAVA_HEADER_RU.map((name, i) => (i === 12 ? "Вложение" : name)) }))],
				/^error: activities\.csv is laid out differently from what this import knows: column 13 is "Вложение", not "Filename" \(or its Russian name\)$/,
			],
			["a second word after the file", ["import", good, "strava.zip"], /^error: unexpected argument: strava\.zip$/],
			["a second word that reads like a mistyped option", ["import", good, "--data-dir"], /^error: unknown option --data-dir$/],
			["an unknown option", ["import", good, "--force"], /^error: unknown option --force$/],
			["an unknown option before the command", ["--dry-run", "import", good], /^error: unknown option --dry-run$/],
		];
		for (const [what, args, why] of cases) assertRefused(t, before, what, t.cli(args), why);
		// The archive is none the worse for it: the export that is in order goes in.
		assert.equal(t.cli(["import", good]).code, 0);
	});

	it("a damaged part of a Strava archive is named in the line that refuses it", async () => {
		const t = archive();
		await t.synced();
		const before = t.contents();
		const zip = stravaExport();
		// With nothing packed, a changed byte is a changed byte of the file itself, and the checksum is what notices.
		const stored = makeZip({ "activities.csv": stravaCsv(STRAVA_ROWS), "bikes.csv": "Название велосипеда,Марка велосипеда\nGravel,Giant\n", ...stravaFiles() }, { store: true });
		const cases: [what: string, zip: Buffer, why: RegExp][] = [
			[
				"a changed byte in the packed bytes of an activity's file",
				damaged(zip, "activities/12.gpx"),
				new RegExp(`^error: activities\\.csv, row 3 names the file activities/12\\.gpx, which cannot be read \\(${zipDamage("activities/12.gpx")}\\)$`),
			],
			["a changed byte in the packed bytes of the list", damaged(zip, "activities.csv"), new RegExp(`^error: activities\\.csv in the export cannot be read \\(${zipDamage("activities.csv")}\\)$`)],
			["a changed byte in the list itself", damaged(stored, "activities.csv", 300), /^error: activities\.csv in the export cannot be read \(damaged zip: activities\.csv does not match its checksum\)$/],
			[
				"a list that unpacks to more than the zip's directory says",
				declaring(zip, "activities.csv", 5),
				/^error: activities\.csv in the export cannot be read \(damaged zip: activities\.csv unpacks to more than the 5 bytes its directory declares\)$/,
			],
			["a changed byte in the list of gear", damaged(stored, "bikes.csv", 2), /^error: bikes\.csv in the export cannot be read \(damaged zip: bikes\.csv does not match its checksum\)$/],
			[
				"an activity's file that ends in .gz and is not gzip",
				makeStravaExport(STRAVA_ROWS, { ...stravaFiles(), "activities/13.gpx.gz": "not gzip at all" }),
				// Why is in zlib's own words: they are about the bytes, and name neither the file nor the row.
				/^error: activities\.csv, row 4 names the file activities\/13\.gpx\.gz, which cannot be read \([^()]+\)$/,
			],
			[
				"an activity's .gz file that breaks off",
				makeStravaExport(STRAVA_ROWS, { ...stravaFiles(), "activities/13.gpx.gz": gz(GPX("2021-04-24T20:25:00Z")).subarray(0, 40) }),
				/^error: activities\.csv, row 4 names the file activities\/13\.gpx\.gz, which cannot be read \([^()]+\)$/,
			],
		];
		for (const [what, bad, why] of cases) assertRefused(t, before, what, t.cli(["import", t.download("strava.zip", bad)]), why);
		assert.equal(t.cli(["import", t.download("strava.zip", zip)]).code, 0, "the archive as Strava made it goes in");
	});

	it("a damaged part of a Garmin export is named in the line that refuses it, without the account's address that Garmin puts into its names", async () => {
		const t = archive();
		await t.synced();
		const before = t.contents();
		const ACTIVITIES = `DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_1_summarizedActivities.json`;
		const RECORDS = `DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_personalRecord.json`;
		const UPLOADS = "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip";
		const parts = {
			uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }],
			activities: [{ activityId: 101, startTimeLocal: RIDE_START }],
			personalRecords: Array.from({ length: 12 }, (_, i) => ({ personalRecordId: i + 1, prStartTimeGMT: "Thu May 07 07:48:21 GMT 2026" })),
			uploaded: { "1.fit": RIDE, "2.fit": makeFit(4, RIDE_START + 86_400_000, 2) },
		};
		const whole = makeGarminExport(parts);
		for (const name of [ACTIVITIES, RECORDS]) assert.ok(readZip(whole).some((e) => e.name === name), "the kit names these two files after the account's address, as Garmin does");
		// The watch's files, as Garmin names them inside their zip, with nothing packed and with everything packed.
		const watchFiles = { [`${ADDRESS}_1.fit`]: RIDE, [`${ADDRESS}_2.fit`]: Buffer.concat([makeFit(4, RIDE_START + 86_400_000, 2), Buffer.alloc(300, 7)]) };
		const withUploads = (zip: Buffer | string, name = UPLOADS) => makeGarminExport({ ...parts, uploaded: undefined, extra: { [name]: zip } });
		const inExport = (name: string, why: string) => new RegExp(`^error: ${literal(name)} in the export cannot be read \\(${why}\\)$`);
		const cases: [what: string, zip: Buffer, why: RegExp][] = [
			[
				// What it holds would be quoted by the parser's own words; the line names the file and quotes nothing.
				"a record file that is not JSON",
				makeGarminExport({ ...parts, extra: { [ACTIVITIES]: '[{"summarizedActivitiesExport": [{"activityId": 101, "name": "Morning ride' } }),
				/^error: DI_CONNECT\/DI-Connect-Fitness\/1_summarizedActivities\.json in the export is not readable JSON$/,
			],
			[
				"a record file that is not JSON, named after an address with an underscore in it",
				makeGarminExport({ ...parts, extra: { [`DI_CONNECT/DI-Connect-Fitness/${OTHER_ADDRESS}_7_summarizedActivities.json`]: "<html>maintenance</html>" } }),
				/^error: DI_CONNECT\/DI-Connect-Fitness\/7_summarizedActivities\.json in the export is not readable JSON$/,
			],
			[
				"a record file nested deeper than anything can read",
				makeGarminExport({ ...parts, extra: { [`DI_CONNECT/DI-Connect-Fitness/${ADDRESS}_gear.json`]: "[".repeat(100_000) + "]".repeat(100_000) } }),
				/^error: DI_CONNECT\/DI-Connect-Fitness\/gear\.json in the export is (?:not readable JSON|nested deeper than this import can store)$/,
			],
			["a changed byte in the packed bytes of a record file", damaged(whole, RECORDS), inExport("DI_CONNECT/DI-Connect-Fitness/personalRecord.json", zipDamage("DI_CONNECT/DI-Connect-Fitness/personalRecord.json"))],
			[
				"a changed byte in a record file itself",
				damaged(unpacked(whole), ACTIVITIES, 3),
				inExport("DI_CONNECT/DI-Connect-Fitness/1_summarizedActivities.json", "damaged zip: DI_CONNECT/DI-Connect-Fitness/1_summarizedActivities\\.json does not match its checksum"),
			],
			[
				"a record file that unpacks to more than the zip's directory says",
				declaring(whole, RECORDS, 7),
				inExport("DI_CONNECT/DI-Connect-Fitness/personalRecord.json", "damaged zip: DI_CONNECT/DI-Connect-Fitness/personalRecord\\.json unpacks to more than the 7 bytes its directory declares"),
			],
			["a zip of watch files that is no zip", withUploads("PK not really"), new RegExp(`^error: ${literal(UPLOADS)} in the export cannot be read as a zip file \\(not a zip file\\)$`)],
			[
				"a zip of watch files that is no zip and has the address in its own name",
				withUploads("PK not really", `DI_CONNECT/DI-Connect-Uploaded-Files/${ADDRESS}_UploadedFiles_Part9.zip`),
				/^error: DI_CONNECT\/DI-Connect-Uploaded-Files\/UploadedFiles_Part9\.zip in the export cannot be read as a zip file \(not a zip file\)$/,
			],
			["a changed byte in the zip of watch files", damaged(unpacked(whole), UPLOADS, 40), inExport(UPLOADS, `damaged zip: ${literal(UPLOADS)} does not match its checksum`)],
			[
				"a changed byte in one of the watch's files",
				withUploads(damaged(makeZip(watchFiles, { store: true }), `${ADDRESS}_2.fit`, 20)),
				inExport(`${UPLOADS}!/2.fit`, "damaged zip: 2\\.fit does not match its checksum"),
			],
			["a changed byte in the packed bytes of one of the watch's files", withUploads(damaged(makeZip(watchFiles), `${ADDRESS}_2.fit`)), inExport(`${UPLOADS}!/2.fit`, zipDamage("2.fit"))],
		];
		for (const [what, bad, why] of cases) {
			const r = t.cli(["import", t.download("garmin.zip", bad)]);
			assertRefused(t, before, what, r, why);
			assertNoAddress(r.all, what);
		}
		const good = t.cli(["import", t.download("garmin.zip", whole)]);
		assert.equal(good.code, 0, `the export as Garmin made it goes in\n${good.all}`);
	});

	it(
		"a refusal is one line also when the name it gives, which comes out of the export, has a line break in it",
		async () => {
			const t = archive();
			await t.synced();
			const before = t.contents();
			const cases: [what: string, zip: Buffer, why: RegExp][] = [
				[
					"a record file that is not JSON",
					makeGarminExport({ uds: [{ calendarDate: "2026-11-20" }], extra: { "DI_CONNECT/DI-Connect-Metrics/Hill\nScore_1.json": "<html>maintenance</html>" } }),
					/^error: DI_CONNECT\/DI-Connect-Metrics\/Hill.*Score_1\.json in the export is not readable JSON$/,
				],
				[
					"a file that Strava's list names and the archive does not hold",
					makeStravaExport([{ id: 9001, date: stravaDateRu("2026-11-20T10:00:00Z"), file: "activities/1\n.gpx" }]),
					/^error: activities\.csv, row 2 names the file activities\/1.*\.gpx, which is not in the archive$/,
				],
			];
			for (const [what, bad, why] of cases) assertRefused(t, before, what, t.cli(["import", t.download("export.zip", bad)]), why);
		},
	);

	it("a command line that is refused as such makes no folder and no archive", () => {
		const t = archive();
		const good = t.download("export.zip", garminExport());
		for (const [what, args] of Object.entries({ "no file": ["import"], "a second word": ["import", good, "again"], "an unknown option": ["import", good, "--force"] })) {
			const r = t.cli(args);
			assert.equal(r.code, 1, `${what}\n${r.all}`);
			assert.ok(!existsSync(t.dir), `${what}: the folder is made only once the command line is understood`);
		}
	});

	it("a file that is not there, or a folder given for the file, is refused before the data folder, the archive or the lock are made", async () => {
		const t = archive();
		mkdirSync(join(t.downloads, "a folder.zip"));
		const cases = { "a file that is not there": join(t.downloads, "no-such.zip"), "a folder": join(t.downloads, "a folder.zip") };
		const refused = (what: string, path: string) => {
			const r = t.cli(["import", path]);
			assert.equal(r.code, 1, `${what}\n${r.all}`);
			assert.equal(r.out, "", what);
			assert.equal(r.err, `error: there is no file at ${path}\n`, what);
		};
		// No data folder yet: none is made, so no archive and no lock either.
		for (const [what, path] of Object.entries(cases)) {
			refused(what, path);
			assert.ok(!existsSync(t.dir), `${what}: the data folder is not made`);
		}
		// Typed as a bare name, it is looked for where the command was typed, and the line says where that is.
		const typed = t.cli(["import", "no-such.zip"], { cwd: t.downloads });
		assert.equal(typed.code, 1, typed.all);
		assert.equal(typed.err, `error: there is no file at ${join(realpathSync(t.downloads), "no-such.zip")}\n`);
		assert.ok(!existsSync(t.dir));

		// A data folder that is there and holds no archive: nothing is put into it.
		mkdirSync(t.dir);
		for (const [what, path] of Object.entries(cases)) {
			refused(what, path);
			assert.deepEqual(readdirSync(t.dir), [], `${what}: no archive, no lock, no folder for exports`);
		}

		// An archive: it is not so much as opened for writing, which would store its views anew.
		await t.synced();
		const file = readFileSync(t.file);
		const folder = readdirSync(t.dir).sort();
		for (const [what, path] of Object.entries(cases)) {
			refused(what, path);
			assert.ok(readFileSync(t.file).equals(file), `${what}: the archive file is byte for byte what it was`);
			assert.deepEqual(readdirSync(t.dir).sort(), folder, `${what}: nothing was made beside it`);
		}
	});
});

describe("import and sync take the same lock", () => {
	it("while a sync is running an import ends with exit code 1, says so and writes nothing; when the sync is over the import goes through and leaves no lock", async () => {
		const t = archive();
		const zip = t.download("export.zip", garminExport());
		// The fake exchanges the key and then answers no request: the sync sits there, lock held.
		const sync = t.started(["sync", "--interval-ms", "1"], fakeSync("stuck"));
		// The run is on record once the archive is open and complete; from then on it waits for Garmin.
		const underWay = () => {
			try {
				return existsSync(t.file) && t.count("SELECT count(*) AS n FROM run") === 1;
			} catch {
				return false; // the file is there and its tables are still being made
			}
		};
		await until(underWay, sync.child, "the sync got as far as starting its run", sync.all);
		const held = readFileSync(t.lock, "utf8");
		assert.match(held, new RegExp(`^${sync.child.pid} `), "the running sync holds the lock");

		const r = t.cli(["import", zip]);
		assert.equal(r.code, 1, r.all);
		assert.equal(r.all, "a sync or another import is running; try again when it has finished\n");
		assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 0);
		assert.equal(t.count("SELECT count(*) AS n FROM export_record"), 0);
		assert.deepEqual(t.kept(), [], "not even the copy");
		assert.equal(readFileSync(t.lock, "utf8"), held, "the lock is still the sync's");

		sync.child.kill("SIGTERM");
		assert.equal(await sync.ended, 130, sync.all());
		assert.ok(!existsSync(t.lock));
		const after = t.cli(["import", zip]);
		assert.equal(after.code, 0, after.all);
		assert.match(after.out, /^import 1: garmin export from export\.zip, /m);
		assert.ok(!existsSync(t.lock), "the import's own lock is gone when it ends");
	});

	it("while an import is at work a sync says another sync is running and a second import is turned away; neither writes anything, and the first import ends well", async () => {
		const t = archive();
		await t.synced();
		const zip = t.download("export.zip", garminExport());
		// A stand-in for an export large enough to take a while: the import is held up right after the
		// copy of the export is kept, before anything is written to the database.
		const slow = reachingIn(t, { holdAt: "kept" });
		const first = t.started(["import", zip], slow.options);
		await until(() => existsSync(slow.reached), first.child, "the import got as far as keeping its copy", first.all);
		const held = readFileSync(t.lock, "utf8");
		assert.match(held, new RegExp(`^${first.child.pid} `), "the import holds the lock, by its number and start time like a sync");
		const before = t.contents();

		// With a key and a Garmin that answers: only the lock keeps this sync from running.
		const sync = t.cli(["sync", "--interval-ms", "1"], fakeSync("healthy"));
		assert.equal(sync.code, 0, sync.all);
		assert.match(sync.out, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d another sync is running; nothing to do\n$/);
		const second = t.cli(["import", t.download("strava.zip", stravaExport())]);
		assert.equal(second.code, 1, second.all);
		assert.equal(second.all, "a sync or another import is running; try again when it has finished\n");
		assert.equal(t.contents(), before, "neither of them wrote a thing");
		assert.equal(t.count("SELECT count(*) AS n FROM run"), 1, "no second run");
		assert.equal(t.kept().length, 1, "the Strava archive was not kept");
		assert.equal(readFileSync(t.lock, "utf8"), held, "the lock is still the first import's");
		assert.match(t.cli(["status"]).out, /^a sync is running right now; the numbers below are still moving$/m, "status sees the archive being written");

		slow.letGo();
		assert.equal(await first.ended, 0, first.all());
		assert.match(first.said.out, /^import 1: garmin export from export\.zip, /m);
		assert.ok(!existsSync(t.lock), "and its lock is gone");
		assert.equal(t.count("SELECT count(*) AS n FROM import_run WHERE finished_at IS NOT NULL"), 1);
	});

	it("a lock left by a process that is gone does not stop an import: one that died half-way is made good by the next", async () => {
		const t = archive();
		await t.synced();
		const zip = t.download("export.zip", garminExport());
		// This process's number with another start time: whoever took that lock is gone.
		writeFileSync(t.lock, `${process.pid} Thu Jan 1 00:00:00 1970`);
		const past = t.cli(["import", zip]);
		assert.equal(past.code, 0, past.all);
		assert.match(past.out, /^import 1: /m);
		assert.ok(!existsSync(t.lock), "the dead lock was cleared, and its own removed");

		// An import that is killed after it kept the copy of a second export, before it wrote a row.
		const strava = t.download("strava.zip", stravaExport());
		const slow = reachingIn(t, { holdAt: "kept" });
		const dying = t.started(["import", strava], slow.options);
		await until(() => existsSync(slow.reached), dying.child, "the import got as far as keeping its copy", dying.all);
		dying.child.kill("SIGKILL");
		await dying.ended;
		assert.match(readFileSync(t.lock, "utf8"), new RegExp(`^${dying.child.pid} `), "it had no chance to remove its lock");
		assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 1, "and it wrote nothing");
		assert.equal(t.count("SELECT count(*) AS n FROM strava_activity"), 0);
		assert.doesNotMatch(t.cli(["status"]).out, /a sync is running/, "nobody holds that lock");

		const next = t.cli(["import", strava]);
		assert.equal(next.code, 0, next.all);
		assert.match(next.out, /^import 2: strava export from strava\.zip, /m);
		assert.ok(lines(next.out).includes("  activities: 3, 3 new, 0 changed"), next.all);
		assert.equal(t.kept().length, 2, "the copy the dead import left is the one that is kept: no second one beside it");
		assert.equal(t.kept().filter((name) => name.startsWith("strava-export-")).length, 1);
		assert.ok(!existsSync(t.lock));
	});
});

describe("the fence around an import", () => {
	it("with GARMIN_ARCHIVE_ONLY_UNDER set, an import into a folder outside it is refused before anything is read or made", () => {
		const base = tempDir();
		const fence = { env: { GARMIN_ARCHIVE_ONLY_UNDER: join(base, "inside") } };
		mkdirSync(join(base, "inside"));
		const outside = join(base, "outside");
		const zip = join(base, "export.zip");
		writeFileSync(zip, garminExport());
		const refused = /^error: refusing to work on an archive outside .*inside: .*outside$/;

		const r = cli(["import", zip, "--data", outside], fence);
		assert.equal(r.code, 1, r.all);
		assert.equal(r.out, "");
		assert.match(r.err.trimEnd(), refused);
		assert.ok(!existsSync(outside), "not even the folder");
		// The export is not looked at before the folder is: a file that is not there gets the same answer.
		const unread = cli(["import", join(base, "no-such.zip"), "--data", outside], fence);
		assert.equal(unread.code, 1, unread.all);
		assert.match(unread.err.trimEnd(), refused);
		assert.ok(!existsSync(outside));

		// An archive that exists outside the fence is left as it is.
		assert.equal(cli(["import", zip, "--data", outside]).code, 0, "under the wider fence every process here has, it is an archive like any other");
		const state = () => [sha256(readFileSync(join(outside, DB_FILE))), readdirSync(outside).sort(), readdirSync(join(outside, "export")).sort()];
		const before = state();
		const strava = join(base, "strava.zip");
		writeFileSync(strava, stravaExport());
		const again = cli(["import", strava, "--data", outside], fence);
		assert.equal(again.code, 1, again.all);
		assert.match(again.err.trimEnd(), refused);
		assert.deepEqual(state(), before, "the file, the folder and the kept copies are what they were: no lock, no second copy");

		// A link under the fence that leads out of it is outside.
		const link = join(base, "inside", "link");
		symlinkSync(outside, link);
		const linked = cli(["import", strava, "--data", link], fence);
		assert.equal(linked.code, 1, linked.all);
		assert.match(linked.err, /^error: refusing to work on an archive outside .*inside: .*link \(a link to .*outside\)$/m);
		assert.deepEqual(state(), before);

		// So is a folder under the fence whose folder for exports is a link that leads out of it:
		// the copy an import keeps would land outside.
		const leaky = join(base, "inside", "leaky");
		const elsewhere = join(base, "elsewhere");
		mkdirSync(leaky);
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, join(leaky, "export"));
		const leaking = cli(["import", strava, "--data", leaky], fence);
		assert.equal(leaking.code, 1, leaking.all);
		assert.equal(leaking.out, "");
		assert.match(leaking.err.trimEnd(), /^error: refusing to work on an archive outside .*inside: .*leaky\/export \(a link to .*elsewhere\)$/);
		assert.deepEqual(readdirSync(elsewhere), [], "nothing was kept through the link");
		assert.deepEqual(readdirSync(leaky), ["export"], "and no archive or lock was made beside it");

		// Inside the fence the import works as ever.
		const inside = cli(["import", strava, "--data", join(base, "inside", "archive")], fence);
		assert.equal(inside.code, 0, inside.all);
		assert.ok(existsSync(join(base, "inside", "archive", DB_FILE)));
	});
});

describe("status, schema and query after an import", () => {
	const imported = (r: Result) => lines(r.out).filter((line) => line.startsWith("imported "));

	it("status has one line for each kind of export, with what it brought and the day it was last imported, and none when nothing was imported", async () => {
		const t = archive();
		await t.synced();
		const none = t.cli(["status"]);
		assert.equal(none.code, 0, none.all);
		assert.deepEqual(imported(none), [], "nothing was imported: not a line about it");
		assert.doesNotMatch(none.out, /Strava|from the watch/);

		t.importedAt("2026-11-26T08:00:00Z", garminExport(), "garmin.zip");
		const garminLine = "imported garmin export: 10 records, 3 files from the watch (last import 2026-11-26)";
		const one = t.cli(["status"]);
		assert.equal(one.code, 0, one.all);
		assert.deepEqual(imported(one), [garminLine]);

		// Strava's archive brings records and files of its own (the header, the gear, three tracks):
		// they are not counted as Garmin's, and Garmin's line stays as it was.
		t.importedAt("2026-11-28T08:00:00Z", stravaExport(), "strava.zip");
		const stravaLine = "imported strava export: 3 activities, 1 of them only in Strava (last import 2026-11-28)";
		assert.deepEqual(imported(t.cli(["status"])), [garminLine, stravaLine]);

		// The same Garmin export a week later: the day moves on, the counts do not double.
		t.importedAt("2026-12-03T08:00:00Z", garminExport(), "garmin.zip");
		const later = t.cli(["status"]);
		assert.equal(later.code, 0, later.all);
		assert.deepEqual(imported(later), ["imported garmin export: 10 records, 3 files from the watch (last import 2026-12-03)", stravaLine]);
		const said = lines(later.out);
		assert.ok(said.findIndex((line) => line.startsWith("imported ")) > said.findIndex((line) => line.startsWith("still to fetch")), "after what the sync has to say about its own data");
		assert.ok(said.findIndex((line) => line.startsWith("imported strava")) < said.indexOf("last runs:"), later.all);
		assert.match(later.out, /^activities: 3 /m, "the line about the API's activities counts the API's: Strava's three are not among them");
	});

	it("the day of the last import reads the same whatever time zone the computer is in", async () => {
		const t = archive();
		await t.synced();
		// Late in the evening in UTC: already the next day in Tashkent, still the afternoon in Los Angeles.
		t.importedAt("2026-11-28T23:30:00Z", stravaExport(), "strava.zip");
		const seen = ["UTC", "Asia/Tashkent", "America/Los_Angeles"].map((TZ) => imported(t.cli(["status"], { env: { TZ } })));
		assert.match(seen[0]![0]!, /^imported strava export: 3 activities, 1 of them only in Strava \(last import 2026-11-2[89]\)$/);
		assert.deepEqual(seen, [seen[0], seen[0], seen[0]]);
	});

	it("schema lists the views over the imports after the API's, each with its rows and how many of them have each column", async () => {
		const t = archive();
		await t.synced();
		t.importedAt("2026-11-26T08:00:00Z", garminExport(), "garmin.zip");
		t.importedAt("2026-11-26T09:00:00Z", stravaExport(), "strava.zip");
		const r = t.cli(["schema"]);
		assert.equal(r.code, 0, r.all);
		const listed = viewsListed(r);
		assert.deepEqual([...listed].sort(), [...VIEW_NAMES].sort(), "every view");
		assert.equal(IMPORT_VIEW_NAMES.length, 15);
		assert.deepEqual(listed.slice(-15), IMPORT_VIEW_NAMES, "the views over imports come last");
		assert.equal(listed[0], "v_daily", "after the ones over the API's data");
		for (const name of IMPORT_VIEW_NAMES) assert.match(r.out, new RegExp(`^${name} \\(\\d+ rows\\)$`, "m"), name);
		const about = (view: string) => {
			const at = lines(r.out).findIndex((line) => line.startsWith(`${view} (`));
			return lines(r.out).slice(at, at + 2);
		};
		assert.deepEqual(about("v_training_status"), ["v_training_status (1 rows)", "  day 1, status 1, fitness_trend 0, load_trend 0, weekly_load 0, load_optimal_min 0, load_optimal_max 0, updated_gmt 1"]);
		assert.equal(about("v_training_readiness")[0], "v_training_readiness (0 rows)", "a kind the export did not have");
		// Four kinds of record from Garmin, two from Strava (the header of its list, the gear).
		assert.equal(about("v_export_coverage")[0], "v_export_coverage (6 rows)");
		assert.equal(about("v_strava_activities")[0], "v_strava_activities (3 rows)");
		assert.match(about("v_strava_activities")[1]!, /^  strava_id 3, start_gmt 3, start_local 3, day 3, type 3, sport 3, name 3, distance_km 3, .*file_path 3, garmin_activity_id 2, garmin_match 2$/);
		// Garmin's three and the one only Strava has.
		assert.equal(about("v_all_activities")[0], "v_all_activities (4 rows)");
		assert.match(about("v_all_activities")[1]!, /^  source 4, id 4, .* parent_id 0, strava_id 3$/);
		assert.equal(about("v_activities")[0], "v_activities (3 rows)", "the API's views are what they were");
	});
});

describe("an archive whose stored views over the imports are older than the program", () => {
	it("schema and query go by the program's own views, and reading leaves the stored ones to the next sync or import", async () => {
		const t = archive();
		await t.synced();
		t.importedAt("2026-11-26T08:00:00Z", garminExport(), "garmin.zip");
		t.importedAt("2026-11-26T09:00:00Z", stravaExport(), "strava.zip");
		// What an earlier version of the import left in the file: one view fewer, and another of an older shape.
		const OLDER = "CREATE VIEW v_all_activities AS SELECT strava_id AS id FROM strava_activity";
		const older = new DatabaseSync(t.file);
		older.exec(`DROP VIEW v_training_status; DROP VIEW v_all_activities; ${OLDER}`);
		older.close();
		const stored = () => t.rows("SELECT name, sql FROM sqlite_master WHERE name IN ('v_training_status', 'v_all_activities') ORDER BY name");
		assert.deepEqual(stored(), [{ name: "v_all_activities", sql: OLDER }]);
		const before = readFileSync(t.file);

		const schema = t.cli(["schema"]);
		assert.equal(schema.code, 0, schema.all);
		assert.deepEqual([...viewsListed(schema)].sort(), [...VIEW_NAMES].sort());
		assert.match(schema.out, /^v_training_status \(1 rows\)$/m);
		assert.match(schema.out, /^v_all_activities \(4 rows\)\n  source 4, id 4, /m);
		const q = t.cli(["query", "SELECT source, id FROM v_all_activities ORDER BY id"]);
		assert.equal(q.code, 0, q.all);
		assert.deepEqual(rowsOf(q), [{ source: "garmin", id: 101 }, { source: "garmin", id: 102 }, { source: "garmin", id: 103 }, { source: "strava", id: 9003 }]);
		assert.deepEqual(rowsOf(t.cli(["query", "SELECT day, status FROM v_training_status"])), [{ day: "2026-11-20", status: "PRODUCTIVE" }]);
		assert.equal(t.cli(["status"]).code, 0);
		assert.ok(readFileSync(t.file).equals(before), "a command that only reads rewrote the archive file");

		// The next import stores the views as the program has them now.
		assert.equal(t.cli(["import", join(t.downloads, "strava.zip")]).code, 0);
		assert.deepEqual(stored().map((r) => r.name), ["v_all_activities", "v_training_status"]);
		assert.notEqual(stored()[0]!.sql, OLDER);
	});
});

describe("an archive from before imports existed", () => {
	const API_VIEW_NAMES = VIEW_NAMES.filter((name) => !IMPORT_VIEW_NAMES.includes(name));
	const ALL = "SELECT source, id FROM v_all_activities ORDER BY id";

	it("status, schema and query still work on it and say nothing of imports; the first import brings the tables and views", async () => {
		const t = archive();
		await t.synced();
		t.forgetImports();
		const old = t.tables();
		assert.ok(old.includes("activity") && old.includes("v_activities") && !old.some((name) => IMPORT_TABLE_NAMES.includes(name) || IMPORT_VIEW_NAMES.includes(name)), old.join(" "));

		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, /^activities: 3 /m);
		assert.doesNotMatch(status.out, /^imported /m);
		const schema = t.cli(["schema"]);
		assert.equal(schema.code, 0, schema.all);
		assert.deepEqual(viewsListed(schema), API_VIEW_NAMES, "only the views that are there");
		for (const name of IMPORT_VIEW_NAMES) assert.ok(!schema.out.includes(name), `${name} is not listed`);
		const q = t.cli(["query", "SELECT activity_id, sport FROM v_activities ORDER BY activity_id"]);
		assert.equal(q.code, 0, q.all);
		assert.deepEqual(rowsOf(q), [{ activity_id: 101, sport: "cycling" }, { activity_id: 102, sport: "cycling" }, { activity_id: 103, sport: "running" }]);
		const missing = t.cli(["query", ALL]);
		assert.equal(missing.code, 1, missing.all);
		assert.equal(missing.out, "");
		assert.match(missing.err, /^error: no such table: v_all_activities$/m);
		assert.deepEqual(t.tables(), old, "reading made nothing");

		const r = t.cli(["import", t.download("export.zip", stravaExport())]);
		assert.equal(r.code, 0, r.all);
		assert.ok(lines(r.out).includes("  activities: 3, 3 new, 0 changed"), r.all);
		for (const name of [...IMPORT_TABLE_NAMES, ...IMPORT_VIEW_NAMES]) assert.ok(t.tables().includes(name), `${name} is there after the import`);
		const after = t.cli(["schema"]);
		assert.equal(after.code, 0, after.all);
		assert.deepEqual(viewsListed(after), VIEW_NAMES);
		assert.deepEqual(rowsOf(t.cli(["query", ALL])), [{ source: "garmin", id: 101 }, { source: "garmin", id: 102 }, { source: "garmin", id: 103 }, { source: "strava", id: 9003 }]);
		assert.match(t.cli(["status"]).out, /^imported strava export: 3 activities, 1 of them only in Strava /m);
	});

	it("the next sync brings them too, without an import", () => {
		const t = archive();
		const sync = () => t.cli(["sync", "--interval-ms", "1"], fakeSync("healthy"));
		assert.equal(sync().code, 0);
		t.forgetImports();
		const missing = t.cli(["query", ALL]);
		assert.equal(missing.code, 1, missing.all);
		assert.match(missing.err, /^error: no such table: v_all_activities$/m);

		const next = sync();
		assert.equal(next.code, 0, next.all);
		for (const name of [...IMPORT_TABLE_NAMES, ...IMPORT_VIEW_NAMES]) assert.ok(t.tables().includes(name), `${name} is there after the sync`);
		const q = t.cli(["query", ALL]);
		assert.equal(q.code, 0, q.all);
		assert.deepEqual(rowsOf(q), [{ source: "garmin", id: 101 }, { source: "garmin", id: 102 }], "with no export imported, every workout is Garmin's");
		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.doesNotMatch(status.out, /^imported /m, "the tables are there and empty: still not a line about imports");
		assert.deepEqual(viewsListed(t.cli(["schema"])), VIEW_NAMES);
	});
});

describe("the copy of the export that is kept", () => {
	/** Every file and folder under `dir`, with the folder itself. */
	const everything = (dir: string): string[] => [dir, ...readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? everything(join(dir, e.name)) : [join(dir, e.name)]))];

	it("is under data/export and the owner's alone, like the database and the folders, whatever the download's own mode and the caller's umask", () => {
		for (const umask of ["022", "000"]) {
			const t = archive();
			const zip = t.download("export.zip", garminExport());
			assert.equal(mode(zip), 0o644, "the download itself is readable by everyone");
			const r = t.cli(["import", zip], { umask });
			assert.equal(r.code, 0, r.all);
			const kept = join(t.dir, keptAs(r));
			assert.equal(dirname(kept), t.exportDir);
			assert.equal(mode(kept), 0o600, `the kept copy, umask ${umask}`);
			assert.equal(mode(t.exportDir), 0o700, `data/export, umask ${umask}`);
			assert.equal(mode(t.dir), 0o700, `the archive's folder, umask ${umask}`);
			assert.equal(mode(t.file), 0o600, `the database, umask ${umask}`);
			for (const path of everything(t.dir)) assert.equal(mode(path) & 0o077, 0, `${path.slice(t.dir.length)} is not for others to read (umask ${umask})`);
			assert.equal(mode(zip), 0o644, "the download is left as it was");
		}
	});

	it("is kept once, however often and under whatever name the same export is imported; another export is kept beside it", () => {
		const t = archive();
		const zip = garminExport();
		// The first time on a day long past, so that no import below can fall on the same day:
		// the copy carries the day in its name, and the same day would give the same name anyway.
		const kept = t.importedAt("2020-02-29T12:00:00Z", zip, "Garmin Export.zip").keptAs;
		assert.match(kept, /^export\/garmin-export-2020-02-29-[0-9a-f]{8}\.zip$/);

		// Under another name, given the way it is typed in the folder it lies in.
		t.download("экспорт ещё раз (1).zip", zip);
		const renamed = t.cli(["import", "экспорт ещё раз (1).zip"], { cwd: t.downloads });
		assert.equal(renamed.code, 0, renamed.all);
		assert.deepEqual((renamed.out.match(HEAD) ?? assert.fail(renamed.all)).slice(1), ["2", "garmin", "экспорт ещё раз (1).zip", kept]);
		// The kept copy itself.
		const itself = t.cli(["import", join(t.dir, kept)]);
		assert.equal(itself.code, 0, itself.all);
		assert.equal(keptAs(itself), kept);
		assert.deepEqual(t.kept(), [kept.slice("export/".length)]);
		assert.deepEqual(readFileSync(join(t.dir, kept)), zip, "and it is still the export, byte for byte");
		assert.deepEqual(t.rows("SELECT id, source, file_name, file_sha256, file_bytes FROM import_run ORDER BY id"), [1, 2, 3].map((id) => ({ id, source: "garmin_export", file_name: kept.slice("export/".length), file_sha256: sha256(zip), file_bytes: zip.length })), "every import names the one copy");

		const strava = t.cli(["import", t.download("strava.zip", stravaExport())]);
		assert.equal(strava.code, 0, strava.all);
		assert.deepEqual(t.kept(), [kept.slice("export/".length), keptAs(strava).slice("export/".length)].sort(), "each export once");
		// A newer export of the same kind is another export.
		const newer = t.cli(["import", t.download("newer.zip", makeGarminExport({ uds: [{ calendarDate: "2026-11-25", totalSteps: 1 }] }))]);
		assert.equal(newer.code, 0, newer.all);
		assert.equal(t.kept().length, 3);
		assert.notEqual(keptAs(newer), kept);
	});

	it("an export that already lies in data/export is kept where it is, not copied, and is the owner's alone afterwards", () => {
		const t = archive();
		const zip = garminExport();
		// Put there by hand, the way the owner's two downloads were.
		mkdirSync(t.exportDir, { recursive: true });
		const placed = join(t.exportDir, "garmin-account-export.zip");
		writeFileSync(placed, zip);
		const readableByAll = () => {
			chmodSync(placed, 0o644);
			chmodSync(t.exportDir, 0o755);
		};
		readableByAll();
		const r = t.cli(["import", placed]);
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, /^import 1: garmin export from garmin-account-export\.zip, kept as export\/garmin-account-export\.zip$/m);
		assert.deepEqual(t.kept(), ["garmin-account-export.zip"], "no second copy");
		assert.equal(mode(placed), 0o600, "the kept copy");
		assert.equal(mode(t.exportDir), 0o700, "data/export");

		// Given from somewhere else under another name, it is found there by what is in it; and the
		// copy and its folder are made the owner's alone every time, not only when they are made.
		readableByAll();
		const other = t.cli(["import", t.download("Garmin Export (2).zip", zip)]);
		assert.equal(other.code, 0, other.all);
		assert.match(other.out, /^import 2: garmin export from Garmin Export \(2\)\.zip, kept as export\/garmin-account-export\.zip$/m);
		assert.deepEqual(t.kept(), ["garmin-account-export.zip"], "still the one copy");
		assert.equal(mode(placed), 0o600, "the kept copy, found again");
		assert.equal(mode(t.exportDir), 0o700, "data/export, found again");
		assert.ok(readFileSync(placed).equals(zip), "and it is the export, as it was put there");
		assert.deepEqual(t.rows("SELECT id, file_name, file_sha256 FROM import_run ORDER BY id"), [1, 2].map((id) => ({ id, file_name: "garmin-account-export.zip", file_sha256: sha256(zip) })), "both imports name it");
	});

	it("is written from the bytes that were imported: a file swapped for another at its path while the import is at work is not what is kept", async () => {
		const t = archive();
		const zip = garminExport();
		const path = t.download("export.zip", zip);
		const held = reachingIn(t, { holdAt: "read", file: path });
		const first = t.started(["import", path], held.options);
		await until(() => existsSync(held.reached), first.child, "the import got as far as reading the export", first.all);
		// Another file takes its place under the same name, as a browser's next download may.
		const other = stravaExport();
		writeFileSync(`${path}.next`, other);
		renameSync(`${path}.next`, path);
		held.letGo();
		assert.equal(await first.ended, 0, first.all());
		const said = { out: first.said.out, all: first.all() };
		const head = said.out.match(HEAD) ?? assert.fail(said.all);
		assert.deepEqual(head.slice(1, 4), ["1", "garmin", "export.zip"], "what was read is what was imported");
		assert.ok(lines(said.out).includes("  records: 10 read, 10 new (UDSFile 4, summarizedActivities 3, sleepData 2, TrainingHistory 1)"), said.all);
		const kept = readFileSync(join(t.dir, head[4]!));
		assert.ok(kept.equals(zip), "the kept copy is the export that was imported, not the file that lies at the path by now");
		assert.deepEqual(
			t.rows("SELECT source, file_name, file_sha256, file_bytes FROM import_run"),
			[{ source: "garmin_export", file_name: nameOf(head[4]!), file_sha256: sha256(kept), file_bytes: kept.length }],
			"and the run names the copy by what is in it",
		);
		assert.deepEqual(t.kept(), [nameOf(head[4]!)]);
		assert.ok(readFileSync(path).equals(other), "the file at the path is left alone");
	});

	it("is called <name>.partial while it is being written, and has the name of a kept export only once it is whole", async () => {
		const t = archive();
		const zip = garminExport();
		const held = reachingIn(t, { holdAt: "half" });
		const first = t.started(["import", t.download("export.zip", zip)], held.options);
		await until(() => existsSync(held.reached), first.child, "the import got as far as writing its copy", first.all);
		// Half of the copy is on disk now.
		const half = t.kept();
		assert.equal(half.length, 1, `one file in data/export: ${half.join(", ")}`);
		assert.match(half[0]!, /^garmin-export-\d{4}-\d\d-\d\d-[0-9a-f]{8}\.zip\.partial$/, "half a copy does not carry the name of a kept export");
		const partial = join(t.exportDir, half[0]!);
		assert.ok(statSync(partial).size < zip.length, "it is not whole at this moment");
		assert.equal(mode(partial) & 0o077, 0, "and it is no more for others to read than the whole one");
		assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 0, "no import names a copy that is not whole");

		held.letGo();
		assert.equal(await first.ended, 0, first.all());
		const kept = keptAs({ out: first.said.out, all: first.all() });
		assert.equal(`${nameOf(kept)}.partial`, half[0], "whole, it has the name it was written under, without the ending");
		assert.deepEqual(t.kept(), [nameOf(kept)], "and nothing is left beside it");
		assert.ok(readFileSync(join(t.dir, kept)).equals(zip));
		assert.equal(mode(join(t.dir, kept)), 0o600);
	});

	it("an import killed while it writes its copy leaves only a .partial file behind, which the next import neither takes for the copy nor stumbles over", async () => {
		const t = archive();
		const zip = stravaExport();
		const path = t.download("strava.zip", zip);
		const held = reachingIn(t, { holdAt: "half" });
		const dying = t.started(["import", path], held.options);
		await until(() => existsSync(held.reached), dying.child, "the import got as far as writing its copy", dying.all);
		dying.child.kill("SIGKILL");
		await dying.ended;
		const debris = t.kept();
		assert.equal(debris.length, 1, debris.join(", "));
		assert.match(debris[0]!, /^strava-export-\d{4}-\d\d-\d\d-[0-9a-f]{8}\.zip\.partial$/, "what it leaves is not named like a kept export");
		assert.ok(statSync(join(t.exportDir, debris[0]!)).size < zip.length);
		// What an import killed a moment later leaves, here one of another day: the whole export, still under a .partial name.
		writeFileSync(join(t.exportDir, "strava-export-2020-02-29-0badc0de.zip.partial"), zip);

		const next = t.cli(["import", path]);
		assert.equal(next.code, 0, next.all);
		assert.equal(next.err, "");
		assert.doesNotMatch(next.out, /\.partial/, "a .partial file is not taken for the copy, whole or not");
		const kept = keptAs(next);
		assert.ok(readFileSync(join(t.dir, kept)).equals(zip), "the copy that is kept is whole");
		assert.deepEqual(t.rows("SELECT id, file_name FROM import_run"), [{ id: 1, file_name: nameOf(kept) }], "the killed import left no run behind, and this one names a copy of its own");
		const keptExports = () => t.kept().filter((name) => !name.endsWith(".partial"));
		assert.deepEqual(keptExports(), [nameOf(kept)], "one kept export");
		// That copy is found the next time; what was left over is still not it.
		const again = t.cli(["import", path]);
		assert.equal(again.code, 0, again.all);
		assert.equal(keptAs(again), kept);
		assert.deepEqual(keptExports(), [nameOf(kept)]);
	});

	it("a failure while the copy is written, or when it is given its name, leaves nothing in data/export, no import and no lock", () => {
		const t = archive();
		const zip = garminExport();
		const path = t.download("export.zip", zip);
		// What went wrong, and at which step: keeping the copy.
		const failures = { copy: `error: the export cannot be kept in ${t.exportDir} (ENOSPC: no space left on device, write)\n`, name: `error: the export cannot be kept in ${t.exportDir} (EIO: i/o error, rename)\n` } as const;
		for (const failAt of ["copy", "name"] as const) {
			const r = t.cli(["import", path], reachingIn(t, { failAt }).options);
			assert.equal(r.code, 1, `${failAt}\n${r.all}`);
			assert.equal(r.err, failures[failAt], `${failAt}: what went wrong is what is said`);
			assert.doesNotMatch(r.out, /^import \d+:/m, failAt);
			assert.deepEqual(t.kept(), [], `${failAt}: neither half a copy nor a whole one stays`);
			assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 0, failAt);
			assert.ok(!existsSync(t.lock), `${failAt}: no lock is left`);
		}
		// With the disk in order again the same import goes through.
		const r = t.cli(["import", path]);
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(t.kept(), [nameOf(keptAs(r))]);
		assert.ok(readFileSync(join(t.dir, keptAs(r))).equals(zip));
	});

	it("when the writes to the database fail, the copy this import made is taken away again and a copy that was there before stays; the failure reported is the first one", async () => {
		const t = archive();
		await t.synced();
		const strava = stravaExport();
		const earlier = t.cli(["import", t.download("strava.zip", strava)]);
		assert.equal(earlier.code, 0, earlier.all);
		const there = nameOf(keptAs(earlier));
		const garmin = t.download("garmin.zip", garminExport());
		/**
		 * Makes the last write of every import fail. With ABORT the transaction is left open for the
		 * import to roll back; with ROLLBACK SQLite has rolled it back by itself, as it does on a full disk.
		 */
		const failWrites = (how: "ABORT" | "ROLLBACK" | undefined) => {
			const db = new DatabaseSync(t.file);
			try {
				db.exec("DROP TRIGGER IF EXISTS the_test_fails_the_import");
				if (how) db.exec(`CREATE TRIGGER the_test_fails_the_import BEFORE UPDATE ON import_run BEGIN SELECT RAISE(${how}, 'the disk is full, says the test'); END`);
			} finally {
				db.close();
			}
		};
		for (const how of ["ABORT", "ROLLBACK"] as const) {
			failWrites(how);
			const before = t.contents();
			// An export the archive has no copy of: the copy is made, and taken away again.
			const fresh = t.cli(["import", garmin]);
			assert.equal(fresh.code, 1, `${how}\n${fresh.all}`);
			assert.equal(fresh.err, "error: the disk is full, says the test\n", `${how}: the failure itself, not what came of cleaning up after it`);
			assert.doesNotMatch(fresh.out, /^import \d+:/m, how);
			assert.deepEqual(t.kept(), [there], `${how}: the copy made for the import that failed is gone`);
			// The export whose copy an earlier import kept: found, not made, and so it stays.
			const known = t.cli(["import", join(t.downloads, "strava.zip")]);
			assert.equal(known.code, 1, `${how}\n${known.all}`);
			assert.equal(known.err, "error: the disk is full, says the test\n", how);
			assert.deepEqual(t.kept(), [there], `${how}: the copy of the earlier import stays`);
			assert.ok(readFileSync(join(t.exportDir, there)).equals(strava), how);
			assert.equal(t.contents(), before, `${how}: no row was written`);
			assert.ok(!existsSync(t.lock), `${how}: no lock is left`);
		}
		failWrites(undefined);
		const r = t.cli(["import", garmin]);
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, /^import 2: garmin export from garmin\.zip, /m, "the imports that failed left no run behind");
		assert.deepEqual(t.kept(), [nameOf(keptAs(r)), there].sort());
	});

	it("a symbolic link in data/export to the very export that is imported is not taken for the copy: a copy of its own is made beside it", () => {
		const t = archive();
		const zip = garminExport();
		const path = t.download("export.zip", zip);
		mkdirSync(t.exportDir, { recursive: true });
		const link = join(t.exportDir, "the download.zip");
		symlinkSync(path, link);
		const r = t.cli(["import", path]);
		assert.equal(r.code, 0, r.all);
		assert.doesNotMatch(r.out, /the download\.zip/, "the link is not what the import says it kept");
		const kept = keptAs(r);
		assert.ok(lstatSync(join(t.dir, kept)).isFile(), "the copy is a file of its own");
		assert.ok(readFileSync(join(t.dir, kept)).equals(zip));
		assert.deepEqual(t.kept(), [nameOf(kept), "the download.zip"].sort());
		assert.deepEqual(t.rows("SELECT file_name FROM import_run"), [{ file_name: nameOf(kept) }]);
		assert.ok(lstatSync(link).isSymbolicLink() && readlinkSync(link) === path, "the link is left as it was");
		assert.equal(mode(path), 0o644, "and so is the download it leads to");

		// The download goes, as downloads do, and what the link named goes with it. The archive's own copy does not.
		rmSync(path);
		const again = t.cli(["import", join(t.dir, kept)]);
		assert.equal(again.code, 0, again.all);
		assert.equal(keptAs(again), kept);
		assert.deepEqual(t.kept(), [nameOf(kept), "the download.zip"].sort(), "no further copy: the one that was made is found");
	});

	it("a link that leads nowhere, a folder and an unreadable file of the export's own size in data/export do no harm", () => {
		const t = archive();
		const zip = garminExport();
		const path = t.download("export.zip", zip);
		mkdirSync(join(t.exportDir, "a folder.zip"), { recursive: true });
		const dangling = join(t.exportDir, "gone.zip");
		symlinkSync(join(t.downloads, "moved-away.zip"), dangling);
		const unreadable = join(t.exportDir, "not for reading.zip");
		writeFileSync(unreadable, Buffer.alloc(zip.length, 1));
		chmodSync(unreadable, 0o000);
		const others = ["a folder.zip", "gone.zip", "not for reading.zip"];

		const r = t.cli(["import", path]);
		assert.equal(r.code, 0, r.all);
		assert.equal(r.err, "");
		const kept = keptAs(r);
		assert.ok(readFileSync(join(t.dir, kept)).equals(zip));
		assert.deepEqual(t.kept(), [...others, nameOf(kept)].sort(), "a copy of its own beside them");
		// Importing again finds that copy, with the three still lying there.
		const again = t.cli(["import", path]);
		assert.equal(again.code, 0, again.all);
		assert.equal(keptAs(again), kept);
		assert.deepEqual(t.kept(), [...others, nameOf(kept)].sort());
		assert.ok(lstatSync(dangling).isSymbolicLink(), "the link is still a link");
		assert.ok(lstatSync(join(t.exportDir, "a folder.zip")).isDirectory(), "the folder a folder");
		assert.equal(mode(unreadable), 0o000, "and what is not the copy keeps its mode");
		assert.equal(statSync(unreadable).size, zip.length);
	});
});

describe("the largest export that is read", () => {
	it("runImport refuses a file one byte over its maxBytes, naming both numbers, and writes and keeps nothing; a file of exactly maxBytes is imported", () => {
		const t = archive();
		const zip = garminExport();
		const path = t.download("export.zip", zip);
		const importing = (maxBytes: number) => {
			const db = openArchive(t.dir);
			try {
				return runImport({ db, dataDir: t.dir, file: path, now: () => new Date(NOW), maxBytes });
			} finally {
				db.close();
			}
		};
		assert.throws(
			() => importing(zip.length - 1),
			(err: unknown) => {
				assert.ok(err instanceof ImportRefused, String(err));
				assert.equal(err.message, `the file has ${zip.length} bytes, more than the ${zip.length - 1} this import reads at once`);
				return true;
			},
		);
		assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 0);
		assert.equal(t.count("SELECT count(*) AS n FROM export_record"), 0);
		assert.deepEqual(t.kept(), [], "no copy of a file that was not read");

		const s = importing(zip.length);
		assert.equal(s.runId, 1);
		assert.equal(s.fileSha256, sha256(zip));
		assert.deepEqual(t.kept(), [nameOf(s.keptAs)]);
		assert.equal(t.count("SELECT count(*) AS n FROM export_record"), 10);
	});

	it("the command reads an export of up to 1,500,000,000 bytes: a file one byte larger is refused by its size alone", (context) => {
		const t = archive();
		// A file of that size with nothing in it. Where the file system keeps such a file as a hole it
		// takes no room and no time, and the import has to refuse it without reading it.
		const path = t.download("huge.zip", "");
		try {
			truncateSync(path, 1_500_000_001);
			assert.ok(statSync(path).blocks * 512 < 16 * 1024 * 1024);
		} catch {
			rmSync(path, { force: true });
			context.skip("the temp folder's file system cannot hold a file of 1.5 GB as a hole");
			return;
		}
		const r = t.cli(["import", path]);
		assert.equal(r.code, 1, r.all);
		assert.equal(r.out, "");
		assert.equal(r.err, "error: the file has 1500000001 bytes, more than the 1500000000 this import reads at once\n");
		assert.equal(t.count("SELECT count(*) AS n FROM import_run"), 0);
		assert.deepEqual(t.kept(), []);
		assert.ok(!existsSync(t.lock));
	});
});

describe("the account's address", () => {
	it("is in nothing that import, status and schema say and in none of the names an import stores, though Garmin puts it in front of many names in its export", async () => {
		const t = archive();
		await t.synced();
		const zip = makeGarminExport({
			uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }],
			activities: [{ activityId: 101, startTimeLocal: RIDE_START }],
			personalRecords: [{ personalRecordId: 1, prStartTimeGMT: "Thu May 07 07:48:21 GMT 2026" }],
			uploaded: { "1.fit": RIDE, "2.fit": makeFit(32, RIDE_START), "notes.txt": Buffer.from("x") },
			extra: {
				// Named after an address of another shape: a file of records, and a file of the watch.
				[`DI_CONNECT/DI-Connect-Fitness/${OTHER_ADDRESS}_7_summarizedActivities.json`]: JSON.stringify([{ summarizedActivitiesExport: [{ activityId: 555, startTimeLocal: RIDE_START }] }]),
				"DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip": makeZip({ [`${OTHER_ADDRESS}_3.fit`]: makeFit(4, RIDE_START + 5000, 3) }),
				// Left in the zip, each under a name of its own: directly under DI_CONNECT, and at the top.
				[`DI_CONNECT/${ADDRESS}_notes.txt`]: "x",
				[`${ADDRESS}_readme.txt`]: "x",
			},
		});
		assert.equal(readZip(zip).filter((e) => e.name.includes("@")).length, 6, "six names of the export carry an address, and so do the three files of the watch inside its zips");

		const r = t.cli(["import", t.download("export.zip", zip)]);
		assert.equal(r.code, 0, r.all);
		const stored = t.cli(["query", "SELECT 'file' AS what, path AS name FROM export_file UNION ALL SELECT DISTINCT 'kind', kind FROM export_record ORDER BY 1, 2"]);
		const runs = t.cli(["query", "SELECT file_name, summary_json FROM import_run", "--full"]);
		const said = { "the import": r, "the same import again": t.cli(["import", join(t.downloads, "export.zip")]), status: t.cli(["status"]), schema: t.cli(["schema"]), "the names stored": stored, "the summaries stored": runs };
		for (const [what, output] of Object.entries(said)) {
			assert.equal(output.code, 0, `${what}\n${output.all}`);
			assertNoAddress(output.all, what);
		}
		// What the names say is all there, without it: the kinds of record, the files of the watch, what was left.
		assert.deepEqual(rowsOf(stored), [
			{ what: "file", name: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/1.fit" },
			{ what: "file", name: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip!/2.fit" },
			{ what: "file", name: "DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part2.zip!/3.fit" },
			{ what: "kind", name: "UDSFile" },
			{ what: "kind", name: "personalRecord" },
			{ what: "kind", name: "summarizedActivities" },
		]);
		assert.ok(lines(r.out).includes("  activities: 2 in the export, 3 from the API, 1 in both, 1 only in the export, 2 only from the API"), `the activities of both files, whichever address their names carry\n${r.all}`);
		const left = lines(r.out).find((line) => line.startsWith("  left in the zip, not imported: ")) ?? assert.fail(r.all);
		const leftNames = left.slice(left.indexOf(": ") + 2).split(", ");
		for (const name of ["DI_CONNECT/notes.txt", "readme.txt"]) assert.ok(leftNames.includes(name), `${name} is named among what was left\n${left}`);
		assert.match(said.status.out, /^imported garmin export: 4 records, 3 files from the watch /m);
	});
});

describe("a sync after a Strava archive was imported", () => {
	/**
	 * Strava's list beside the account of test/fake-network.ts, whose Garmin lists a run three days
	 * before the profile's today (at 18:15) and a ride the day before it (at 07:00): the run to the
	 * second, the ride as a phone beside the watch records it (ten minutes later, for fifty minutes),
	 * and a run from before the watch.
	 *
	 * That account goes by the day its sync is started on. Should midnight pass in the profile's zone
	 * between this moment and that one, its two activities are a day later than reckoned here. So the
	 * run and the ride are listed for both days: one of each pair is Garmin's, whichever day it is.
	 */
	function stravaBesideTheFake(): StravaRow[] {
		const today = todayIn(new FakeGarmin().timeZone);
		return [
			...[-3, -2].map((days, i) => ({ id: 9101 + i, date: stravaDateRu(`${addDays(today, days)}T18:15:00Z`), type: "Бег", elapsedSeconds: 3690 })),
			...[-1, 0].map((days, i) => ({ id: 9201 + i, date: stravaDateRu(`${addDays(today, days)}T07:10:00Z`), elapsedSeconds: 3000 })),
			{ id: 9301, date: stravaDateRu("2021-04-24T20:25:00Z"), type: "Бег", elapsedSeconds: 1800 },
		];
	}
	const REMATCHED = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d Strava's list: (\d+) activities matched again with Garmin's list as it is now$/gm;
	/** The numbers in the lines a sync printed about Strava's list: one line, or none. */
	const rematched = (r: Result) => [...r.out.matchAll(REMATCHED)].map((m) => Number(m[1]));
	const onlyInStrava = (alone: number) => new RegExp(`^imported strava export: 5 activities, ${alone} of them only in Strava \\(last import \\d{4}-\\d\\d-\\d\\d\\)$`, "m");

	function unsynced() {
		const t = archive();
		const sync = (...more: string[]) => {
			const r = t.cli(["sync", "--interval-ms", "1", ...more], fakeSync("healthy"));
			assert.equal(r.code, 0, r.all);
			return r;
		};
		/** What a sync says again for each activity of Strava's list. */
		const said = () => t.rows("SELECT strava_id, start_local, garmin_activity_id, garmin_match FROM strava_activity ORDER BY strava_id");
		/** How many of them read differently now. */
		const changedSince = (before: Record<string, unknown>[]) => {
			const now = said();
			return before.filter((row, i) => JSON.stringify(row) !== JSON.stringify(now[i])).length;
		};
		/** Everything else an import wrote, as one hash. */
		const rest = () =>
			sha256(
				JSON.stringify([
					t.rows("SELECT strava_id, start_gmt, type, sport, name, row_json, row_sha256, file_path, file_sha256, first_run, last_run FROM strava_activity ORDER BY strava_id"),
					...["import_run", "export_record", "export_file"].map((name) => t.rows(`SELECT * FROM ${name} ORDER BY 1, 2`)),
				]),
			);
		return { t, sync, said, changedSince, rest };
	}

	it("an archive that had not synced when Strava's list was imported: the first sync says anew which of its activities Garmin lists too, in one line, and status counts the ones only in Strava right without another import; a sync that changes nothing there has no such line", () => {
		const { t, sync, said, changedSince, rest } = unsynced();
		const r = t.cli(["import", t.download("strava.zip", makeStravaExport(stravaBesideTheFake()))]);
		assert.equal(r.code, 0, r.all);
		assert.ok(lines(r.out).includes("  Strava lists 5 activities: 0 are in Garmin's list too (same start), 0 overlap a Garmin activity (recorded twice), 5 are only in Strava"), r.all);
		assert.match(t.cli(["status"]).out, onlyInStrava(5), "with no list from Garmin, all five are only in Strava");
		const imported = said();
		const untouched = rest();

		// Garmin's list has the run and the ride now, and the profile's time zone is known: for every
		// activity the start on the profile's clock is said anew, and two of the five have a twin.
		const first = sync();
		assert.deepEqual(rematched(first), [5], first.all);
		assert.equal(changedSince(imported), 5);
		assert.deepEqual(said().map((row) => row.garmin_match).filter(Boolean).sort(), ["overlap", "same_start"]);
		assert.equal(rest(), untouched, "nothing else an import wrote is touched by the sync");
		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, onlyInStrava(3), "no second import was needed for it");
		assert.match(status.out, /^activities: 2 /m);
		assert.deepEqual(rowsOf(t.cli(["query", "SELECT source, count(*) AS n FROM v_all_activities GROUP BY source ORDER BY source"])), [{ source: "garmin", n: 2 }, { source: "strava", n: 3 }], "every workout once");

		// The next sync finds Garmin's list as it was: no row changes, and nothing is said of it.
		// (Unless midnight passed in the profile's zone since the sync before: then the fake account's
		// two activities have moved on by a day, and the line says how many rows that changed.)
		const settled = said();
		const second = sync();
		const moved = changedSince(settled);
		assert.deepEqual(rematched(second), moved ? [moved] : [], second.all);
		assert.match(t.cli(["status"]).out, onlyInStrava(3));
	});

	it("the line counts the activities whose answer changed: with the profile's time zone known when the list was imported, only the two that Garmin has listed since", () => {
		const { t, sync, said, changedSince } = unsynced();
		// A run limited to the profile's settings: the time zone is known from it, Garmin's activities are not.
		assert.deepEqual(rematched(sync("--only", "snapshots")), [], "no list of Strava's in the archive: nothing to say");
		const r = t.cli(["import", t.download("strava.zip", makeStravaExport(stravaBesideTheFake()))]);
		assert.equal(r.code, 0, r.all);
		const imported = said();
		assert.deepEqual(imported.map((row) => row.garmin_activity_id), [null, null, null, null, null]);
		assert.equal(imported[4]!.start_local, "2021-04-25 01:25:00", "the start on the profile's clock, five hours ahead of UTC, is right from the import on");

		const full = sync();
		assert.deepEqual(rematched(full), [2], full.all);
		assert.equal(changedSince(imported), 2);
		assert.match(t.cli(["status"]).out, onlyInStrava(3));
	});
});

describe("bin/archive import", () => {
	/**
	 * A throwaway copy of the project, as wrapper.test.ts builds one for bin/sync.sh:
	 *
	 *   <tmp>/proj/                        no .env in it
	 *   <tmp>/proj/archive/bin/            archive and find-node.sh, as they are
	 *   <tmp>/proj/archive/src/            the program, as it is
	 *   <tmp>/home/.nvm/versions/node/...  the Node that runs this test, where find-node.sh looks first
	 *   <tmp>/downloads/                   where the export lies
	 *
	 * The wrapper starts Node itself, so the block on the network reaches Node through NODE_OPTIONS.
	 */
	function project() {
		const tmp = tempDir();
		const root = join(tmp, "proj", "archive");
		const home = join(tmp, "home");
		const nodeDir = join(home, ".nvm", "versions", "node", "v24.0.0", "bin");
		const downloads = join(tmp, "downloads");
		for (const dir of [join(root, "bin"), nodeDir, downloads]) mkdirSync(dir, { recursive: true });
		symlinkSync(process.execPath, join(nodeDir, "node"));
		for (const name of ["archive", "find-node.sh"]) writeFileSync(join(root, "bin", name), readFileSync(join(ROOT, "bin", name)));
		cpSync(join(ROOT, "src"), join(root, "src"), { recursive: true });
		const env = { PATH: "/usr/bin:/bin", HOME: home, GARMIN_ARCHIVE_ONLY_UNDER: tmpdir(), NODE_OPTIONS: `--import "${NO_NETWORK}"` };
		const run = (args: string[], cwd = downloads): Result => {
			const p = spawnSync("/bin/sh", [join(root, "bin", "archive"), ...args], { encoding: "utf8", cwd, env, timeout: 60_000 });
			return { code: p.status, out: p.stdout ?? "", err: p.stderr ?? "", all: `${p.error ? `${p.error.message}\n` : ""}${p.stdout}${p.stderr}` };
		};
		return { tmp, root, downloads, data: join(root, "data"), run };
	}

	it("needs no key: with no .env to be found it imports into the project's own data folder, and the file is found from where the command was typed", () => {
		const p = project();
		assert.ok(!existsSync(join(p.tmp, "proj", ".env")) && !existsSync(join(p.root, ".env")), "there is no key file for the wrapper to find");
		writeFileSync(join(p.downloads, "export.zip"), garminExport());
		const r = p.run(["import", "export.zip"]);
		assert.equal(r.code, 0, r.all);
		assert.equal(r.err, "");
		assert.match(r.out, /^import 1: garmin export from export\.zip, kept as export\/garmin-export-/m);
		assert.ok(existsSync(join(p.data, DB_FILE)), "the archive is the project's: archive/data beside bin/ and src/");
		assert.equal(readdirSync(join(p.data, "export")).length, 1);
		assert.equal(mode(join(p.data, "export", readdirSync(join(p.data, "export"))[0]!)), 0o600);
		assert.ok(!existsSync(join(p.downloads, "data")) && !existsSync(join(p.downloads, DB_FILE)), "nothing is made where the command was typed");

		const status = p.run(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, /^imported garmin export: 10 records, 3 files from the watch /m);
		// The same wrapper does need the key file for a sync: this project really has none.
		const sync = p.run(["sync"]);
		assert.notEqual(sync.code, 0, sync.all);
		assert.match(sync.all, /\.env/);
	});
});

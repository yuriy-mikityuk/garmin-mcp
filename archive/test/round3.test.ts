// What the third round's rules still let through after the other test files were written:
// single changes to the sources that no test noticed. Each test here fails on one of them
// and passes on the sources as they are.
//
//   - the fitness age snapshot needs the field, not a value in it;
//   - the list of activity types needs keys and a parent that are text, not just the fields;
//   - a failure that only quotes the client's "too large" refusal is not that refusal;
//   - a bare carriage return is a line break too: such an argument is a statement;
//   - --full=false switches the long output off, as --full switches it on;
//   - status names a detail Garmin did not give also when no file is missing;
//   - the fence goes by where a folder is, however its path is written;
//   - a ps that was killed before it answered says nothing about the lock's holder.
//
// The same fake Garmin and the same clock as in the other files: time passes only when
// the code sleeps or a test moves the clock.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lockToken, parseArgs } from "../src/cli.ts";
import { SNAPSHOTS } from "../src/datasets.ts";
import { insideFence, openArchive } from "../src/db.ts";
import { runSync, type SyncOptions } from "../src/sync.ts";
import { addDays } from "../src/util.ts";
import { type Call, FakeGarmin } from "./fake-garmin.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NO_NETWORK = fileURLToPath(new URL("./no-network.mjs", import.meta.url));

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round3-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Local today in the fake's zone (Asia/Tashkent, UTC+5) at the clock every test starts with: 2026-11-26. */
const TODAY = "2026-11-26";
/** The day n days before TODAY. */
const ago = (n: number) => addDays(TODAY, -n);

/** A temp archive, a fake Garmin and a clock that only moves when the code sleeps; `when` gives the clock at each request. */
function setup() {
	const dir = tempDir();
	const db = openArchive(dir);
	cleanups.push(() => db.close());
	const clock = { t: Date.parse("2026-11-25T20:00:00Z") };
	const fake = new FakeGarmin();
	const at: number[] = [];
	const logs: string[] = [];
	const run = (extra: Partial<SyncOptions> = {}) =>
		runSync({
			db,
			client: {
				get: (path, params) => {
					at.push(clock.t);
					return fake.get(path, params);
				},
				getBytes: (path) => {
					at.push(clock.t);
					return fake.getBytes(path);
				},
			},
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
	/** The clock at each request whose path matches. */
	const when = (match: RegExp) => at.filter((_, i) => match.test(fake.calls[i]!.path));
	return { dir, db, clock, fake, logs, run, rows, one, when };
}

/** Ten days of data ending today and three activities. */
function smallAccount(fake: FakeGarmin) {
	for (let i = 0; i < 10; i++) fake.addDay(ago(i));
	fake.addActivity(101, `${ago(9)} 18:15:00`);
	fake.addActivity(102, `${ago(4)} 07:00:00`, { type: "road_biking", name: "Ride", distance: 40_000 });
	fake.addActivity(103, `${ago(1)} 19:00:00`, { type: "breathwork", name: "Когерентность", distance: 0 });
}

interface Result {
	code: number | null;
	out: string;
	err: string;
	/** Everything the process said, for the message of a failed assertion. */
	all: string;
}

/**
 * Runs the command line on the archive in `dir`, as a separate process. No key and no network,
 * and fenced into the temp folder like every CLI process the tests start. `preload` is a module
 * loaded into the process before the program.
 */
function cli(dir: string, args: string[], preload?: string): Result {
	const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: tmpdir() };
	const flags = ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK, ...(preload ? ["--import", preload] : [])];
	const r = spawnSync(process.execPath, [...flags, CLI, "--data", dir, ...args], { encoding: "utf8", env });
	const out = r.stdout ?? "";
	const err = r.stderr ?? "";
	return { code: r.status, out, err, all: `${r.error ? `${r.error.message}\n` : ""}${out}${err}` };
}

describe("the fitness age snapshot", () => {
	const FITNESS_AGE = /^\/fitnessage-service\/fitnessage\/v2\//;

	it("an answer that has the field with nothing in it is the endpoint's own: it is stored, with no error and no failed step", async () => {
		const t = setup();
		smallAccount(t.fake);
		// What an account Garmin has worked out no fitness age for may get: the endpoint's object, the number missing.
		const answer = { fitnessAge: null, chronologicalAge: 33 };
		t.fake.override = (c: Call) => (FITNESS_AGE.test(c.path) ? { value: answer } : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, []);
		assert.deepEqual([s.errors, s.steps.snapshots!.errors, s.steps.snapshots!.emptyAnswers, s.steps.snapshots!.note], [0, 0, undefined, undefined], "neither refused nor counted as an empty answer");
		assert.deepEqual(t.rows("SELECT payload FROM snapshot WHERE dataset = 'fitness_age'"), [{ payload: JSON.stringify(answer) }], "stored as it came");
		assert.equal(t.one("SELECT count(DISTINCT dataset) n FROM snapshot").n, SNAPSHOTS.length, "and so were the others");
	});

	it("the check itself goes by the field: there with any value, or not there", () => {
		const fitnessAge = SNAPSHOTS.find((s) => s.name === "fitness_age")!;
		for (const value of [31.5, 0, null, "31"]) assert.equal(fitnessAge.looksRight({ fitnessAge: value }), true, JSON.stringify(value));
		assert.equal(fitnessAge.looksRight({ chronologicalAge: 33 }), false, "an object without the field is not this endpoint's");
	});
});

describe("the list of activity types: the fields alone do not make it Garmin's list", () => {
	const TYPES = "/activity-service/activity/activityTypes/simple";
	/** Lists that have every field in place and still are not the list: a key or the parents hold something other than text. */
	const NEARLY: [string, unknown][] = [
		["a list whose parents are all null", [{ key: "cycling", parent: null }, { key: "road_biking", parent: null }]],
		["a list whose only parent is a number", [{ key: "cycling" }, { key: "road_biking", parent: 17 }]],
		["a list with one key that is null", [{ key: "cycling" }, { key: "road_biking", parent: "cycling" }, { key: null, parent: "cycling" }]],
		["a list with one key that is a number", [{ key: "cycling" }, { key: "road_biking", parent: "cycling" }, { key: 7, parent: "cycling" }]],
	];

	for (const [what, bad] of NEARLY) {
		it(`${what} is refused: no row, an error and a failed step that names it, and the list stored before stays the one in use`, async () => {
			const t = setup();
			smallAccount(t.fake);
			const good = await t.run();
			assert.deepEqual(good.failedSteps, []);
			const before = t.rows("SELECT fetched_at, payload FROM snapshot WHERE dataset = 'activity_types'");
			assert.equal(before.length, 1);

			t.fake.override = (c: Call) => (c.path === TYPES ? { value: bad } : undefined);
			t.clock.t += 3600_000;
			const s = await t.run();
			assert.deepEqual(s.failedSteps, ["snapshots"]);
			assert.equal(s.steps.snapshots!.note, "unexpected answer shape, nothing stored: activity_types");
			assert.deepEqual([s.errors, s.steps.snapshots!.errors, s.steps.snapshots!.emptyAnswers], [1, 1, undefined]);
			assert.deepEqual(t.rows("SELECT fetched_at, payload FROM snapshot WHERE dataset = 'activity_types'"), before, "no row was added");
			assert.deepEqual(t.one("SELECT family, sport FROM v_activities WHERE activity_id = 102"), { family: "cycling", sport: "cycling" }, "the ride is still filed by Garmin's list");
		});
	}

	it("the check itself: every key a text, and at least one parent that is a text", () => {
		const types = SNAPSHOTS.find((s) => s.name === "activity_types")!;
		assert.equal(types.looksRight([{ key: "cycling" }, { key: "road_biking", parent: "cycling" }]), true);
		assert.equal(types.looksRight([{ key: "cycling", parent: null }, { key: "road_biking", parent: "cycling" }]), true, "a top-level type may say that it has no parent");
		for (const [what, bad] of NEARLY) assert.equal(types.looksRight(bad), false, what);
	});
});

describe("a failure that quotes the client's size refusal without being it", () => {
	const THAT_FILE = /\/files\/activity\/102$/;
	/** The client's own words for a download over its size limit. Its refusal begins with them and carries no HTTP status. */
	const refusal = (path: string) => `Garmin's file for ${path} is too large to process (31457280 bytes).`;
	const ways: [string, (path: string) => Error][] = [
		["a network failure whose message ends with the refusal's words", (path) => new TypeError(`fetch failed: ${refusal(path)}`)],
		["a client error that wraps them, with no status", (path) => Object.assign(new Error(`Garmin request to ${path} failed: ${refusal(path)}`), { name: "GarminApiError" })],
	];

	for (const [way, failure] of ways) {
		it(`${way}: an outage, retried once after 5 s, not an answer about the file: no status 413, no look, still to fetch`, async () => {
			const t = setup();
			smallAccount(t.fake);
			t.fake.fail = (c) => (THAT_FILE.test(c.path) ? failure(c.path) : undefined);
			const s = await t.run();
			const tries = t.when(THAT_FILE);
			assert.equal(tries.length, 2, "tried once more, as for any request that got no answer");
			assert.equal(tries[1]! - tries[0]!, 5000, "five seconds later");
			assert.deepEqual(t.one("SELECT file_status, file_attempts, file_path FROM activity WHERE activity_id = 102"), { file_status: 0, file_attempts: 0, file_path: null }, "no answer was had: nothing Garmin said about this file");
			assert.deepEqual([s.errors, s.retriedAttempts, s.pending.activity_files], [1, 2, 1], "one failed request, both attempts counted as retried, the file still to fetch");
			assert.deepEqual(s.failedSteps, [], "an outage for one file is not a file Garmin did not give");
			assert.equal(s.steps.activity_files!.note, undefined);
			assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200").n, 2, "the other files came in");
			assert.ok(!t.logs.some((l) => /answer \d+ without the file/.test(l)), "and the log does not call it a look");
		});
	}

	it("the refusal itself, the same words at the beginning and no status, is still that answer", async () => {
		const t = setup();
		smallAccount(t.fake);
		t.fake.fail = (c) => (THAT_FILE.test(c.path) ? Object.assign(new Error(refusal(c.path)), { name: "GarminApiError" }) : undefined);
		const s = await t.run();
		assert.equal(t.when(THAT_FILE).length, 1, "asked once, no retry");
		assert.deepEqual(t.one("SELECT file_status, file_attempts FROM activity WHERE activity_id = 102"), { file_status: 413, file_attempts: 1 });
		assert.deepEqual([s.errors, s.retriedAttempts, s.pending.activity_files], [1, 0, 0]);
		assert.deepEqual(s.failedSteps, ["activity_files"]);
	});
});

describe("options on the command line", () => {
	it("an argument with a bare carriage return runs over several lines too: a statement, never an option", () => {
		// Written like an option up to the line break, known or not, with its value or as a switch with one.
		for (const sql of ["--max-rows=5\rSELECT 1", "--data=the last week\rSELECT 1", "--full=true\rSELECT 1", "--sport=cycling only\rSELECT 1", "--max-rows=\rSELECT 1"]) {
			assert.deepEqual(parseArgs(["query", sql, "--data", "/tmp/x"]), { flags: { data: "/tmp/x" }, rest: ["query", sql] }, JSON.stringify(sql));
		}
		// The same words on one line are the option, as before.
		assert.deepEqual(parseArgs(["query", "SELECT 1", "--max-rows=5"]), { flags: { "max-rows": "5" }, rest: ["query", "SELECT 1"] });
	});

	it("--full=false and --full false leave long cells cut, as without the switch; --full and --full=true show them whole", () => {
		const dir = tempDir();
		openArchive(dir).close();
		const LONG = "SELECT printf('%.*c', 5000, 'x') AS cell";
		const CUT = /^\{"cell":"x{2000}… \(5000 characters, cut; --full shows all\)"\}$/m;
		for (const off of [[], ["--full=false"], ["--full", "false"]]) {
			const r = cli(dir, ["query", LONG, ...off]);
			assert.equal(r.code, 0, r.all);
			assert.match(r.out, CUT, `${off.join(" ") || "no switch"}: the cell is cut`);
		}
		for (const on of [["--full"], ["--full=true"], ["--full", "true"]]) {
			const r = cli(dir, ["query", LONG, ...on]);
			assert.equal(r.code, 0, r.all);
			assert.equal(JSON.parse(r.out).cell.length, 5000, `${on.join(" ")}: the whole cell`);
		}
	});
});

describe("status keeps in sight what Garmin did not give", () => {
	it("a detail alone: the line is there with files 0, and it goes when the detail has come in", async () => {
		const t = setup();
		smallAccount(t.fake);
		const detail = t.fake.details.get(101)!;
		t.fake.details.delete(101); // Garmin lists the activity and gives its file, but answers 404 for its detail
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["activity_details"]);
		assert.equal(t.one("SELECT count(*) n FROM activity WHERE file_status = 200").n, 3, "every file was given");
		const missing = cli(t.dir, ["status"]);
		assert.equal(missing.code, 0, missing.all);
		assert.match(missing.out, /^Garmin did not give: files 0, details 1 \(asked again, in the end once a week; sync\.log names the activities\)$/m);
		assert.match(missing.out, /^activities: 3 .*, files 3 .*, details 2, /m);

		// A day later Garmin has the detail: that look stores it, and there is nothing left to say.
		t.fake.details.set(101, detail);
		t.clock.t += 24 * 3600_000;
		const later = await t.run();
		assert.deepEqual(later.failedSteps, []);
		const complete = cli(t.dir, ["status"]);
		assert.equal(complete.code, 0, complete.all);
		assert.doesNotMatch(complete.out, /Garmin did not give/);
		assert.match(complete.out, /^activities: 3 .*, files 3 .*, details 3, /m);
	});
});

describe("the fence goes by where a folder is, however its path is written", () => {
	it("a path that leads out through .. is refused, and a relative path that leads in is let in", () => {
		const base = tempDir();
		const fence = join(base, "fenced");
		const saved = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		try {
			process.env.GARMIN_ARCHIVE_ONLY_UNDER = fence;
			// Written so that the path begins with the fence and ends outside it.
			const out = `${fence}${sep}archive${sep}..${sep}..${sep}beside`;
			assert.throws(() => insideFence(out), (err: Error) => err.message === `refusing to work on an archive outside ${fence}: ${join(base, "beside")}`, "the message names the folder the path leads to");
			assert.throws(() => openArchive(out), /^Error: refusing to work on an archive outside /);
			assert.ok(!existsSync(join(base, "beside")), "and nothing was made there");
			// The same folder inside the fence, written from where this process stands and with a detour.
			const inside = join(fence, "archive");
			assert.doesNotThrow(() => insideFence(relative(process.cwd(), inside)));
			assert.doesNotThrow(() => insideFence(`${fence}${sep}other${sep}..${sep}archive`));
			assert.equal(resolve(relative(process.cwd(), inside)), inside, "the relative path does lead there");
		} finally {
			if (saved === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
			else process.env.GARMIN_ARCHIVE_ONLY_UNDER = saved;
		}
	});
});

describe("the lock, where ps is started and killed before it answers", () => {
	const RUNNING = /^a sync is running right now/m;

	/**
	 * A stand-in preloaded into a command: every start of ps ends the way Node reports a child that
	 * was killed by a signal, with no exit status, a signal and no error. cli.ts sees it because it
	 * takes spawnSync from the built-in module by name.
	 */
	function killedPs(): string {
		const file = join(tempDir(), "killed-ps.mjs");
		writeFileSync(
			file,
			`import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = childProcess.spawnSync;
childProcess.spawnSync = (command, ...rest) =>
	/(^|\\/)ps$/.test(command)
		? { pid: 4242, output: [null, "", ""], stdout: "", stderr: "", status: null, signal: "SIGKILL" }
		: real(command, ...rest);
syncBuiltinESMExports();
`,
		);
		return file;
	}

	it("that says nothing about the holder: a live process's lock is kept by status and by sync, as where ps cannot be run at all", () => {
		const dir = tempDir();
		openArchive(dir).close();
		const lock = join(dir, "sync.lock");
		const preload = killedPs();
		// Held by a live process, this one, and taken where ps works.
		const token = lockToken();
		assert.match(token, new RegExp(`^${process.pid} \\w{3} `), "this process's number and when it started");
		writeFileSync(lock, token);
		const status = cli(dir, ["status"], preload);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, RUNNING, "a live sync's lock was taken for an abandoned one");
		const busy = cli(dir, ["sync"], preload);
		assert.equal(busy.code, 0, busy.all);
		assert.match(busy.out, /another sync is running; nothing to do/);
		assert.equal(readFileSync(lock, "utf8"), token, "the live sync's lock is still its own");

		// The start time cannot be compared there, so the number alone decides: a lock that a reader
		// with ps knows to be nobody's is kept. (That also shows the stand-in is at work in the command.)
		writeFileSync(lock, `${process.pid} Thu Jan 1 00:00:00 1970`);
		assert.doesNotMatch(cli(dir, ["status"]).out, /a sync is running/);
		assert.match(cli(dir, ["status"], preload).out, RUNNING);
	});
});

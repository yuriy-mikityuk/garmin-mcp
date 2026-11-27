// More of the command line, run as a separate process the way a person or launchd runs it:
// what `query` lets through, what the read commands say while a sync is at work, how the
// program is found through a symlink or the bin/archive wrapper, what the exit codes say,
// the fence that keeps these processes out of the real archive, an archive whose stored views
// are older than the program, and which process a lock names.
// The basics are in cli.test.ts.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lockHolder, lockToken } from "../src/cli.ts";
import { DB_FILE, insideFence, openArchive, VIEW_NAMES } from "../src/db.ts";
import { runSync, type SyncOptions } from "../src/sync.ts";
import { addDays, todayIn } from "../src/util.ts";
import { apiError, FakeGarmin } from "./fake-garmin.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, "src", "cli.ts");
const NO_NETWORK = join(ROOT, "test", "no-network.mjs");
/** How every CLI process here is started: no build step, and no way out to the network. */
const NODE_FLAGS = ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK];

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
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
 * PATH, HOME and the fence, nothing else. The caller's own key never reaches a process started
 * here, and every such process is confined to the temp folder (a child has no TMPDIR of its own,
 * so it is told this process's): should a command ever work out its folder wrongly, it refuses
 * to start instead of working on the real archive.
 */
const bareEnv = (): Record<string, string> => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: tmpdir() });

function start(command: string, args: string[], o: { env?: Record<string, string>; cwd?: string } = {}): Result {
	const r = spawnSync(command, args, { encoding: "utf8", env: o.env ?? bareEnv(), cwd: o.cwd });
	const out = r.stdout ?? "";
	const err = r.stderr ?? "";
	return { code: r.status, out, err, all: `${r.error ? `${r.error.message}\n` : ""}${out}${err}` };
}

/**
 * Runs the CLI against the archive in `dir`. No process started here is ever given a key, so
 * `sync` can get no further than finding that out. --data goes first: an option at the end of
 * the line that lacks its value must find nothing to swallow, least of all the folder to work in.
 */
const cli = (dir: string, args: string[]): Result => start(process.execPath, [...NODE_FLAGS, CLI, "--data", dir, ...args]);

/** The same in an environment of the test's choosing: `extra` is added to PATH, HOME and the fence, or replaces them. */
const cliWith = (extra: Record<string, string>, dir: string, args: string[]): Result => start(process.execPath, [...NODE_FLAGS, CLI, "--data", dir, ...args], { env: { ...bareEnv(), ...extra } });

/** The same without waiting for the end, for a command that has to run while the test does something else. */
function cliStarted(dir: string, args: string[]): Promise<Result & { endedAt: number }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [...NODE_FLAGS, CLI, "--data", dir, ...args], { env: bareEnv(), stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, out, err, all: out + err, endedAt: performance.now() }));
	});
}

/** The rows `query` printed, one JSON object a line. */
const rows = (r: Result): Record<string, unknown>[] => r.out.split("\n").filter(Boolean).map((line) => JSON.parse(line));

/** A SQL string literal. */
const text = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * A temp archive, a fake Garmin and a clock that only moves when the code sleeps. The clock
 * starts at the real time, because the commands under test run in another process and read the
 * real one. The test keeps no connection open: each run opens the archive and closes it again,
 * the way a sync does, so nothing of the test's stands between the CLI and the file.
 */
function setup(dir: string = tempDir("garmin-archive-cli-more-")) {
	const clock = { t: Date.now() };
	const fake = new FakeGarmin();
	const today = todayIn(fake.timeZone, new Date(clock.t));
	const run = async (extra: Partial<SyncOptions> = {}) => {
		const db = openArchive(dir);
		try {
			return await runSync({
				db,
				client: fake,
				dataDir: dir,
				now: () => new Date(clock.t),
				sleep: async (ms) => {
					clock.t += ms;
				},
				minIntervalMs: 0,
				budget: 5000,
				...extra,
			});
		} finally {
			db.close();
		}
	};
	/** Changes the archive by hand, on a connection that is closed again at once. */
	const edit = (sql: string, ...args: (string | number)[]) => {
		const db = openArchive(dir);
		try {
			db.prepare(sql).run(...args);
		} finally {
			db.close();
		}
	};
	/** One row read straight from the file, past the CLI. */
	const one = (sql: string) => {
		const db = new DatabaseSync(join(dir, DB_FILE), { readOnly: true });
		try {
			return { ...(db.prepare(sql).get() as Record<string, any>) };
		} finally {
			db.close();
		}
	};
	return { dir, fake, today, run, edit, one, cli: (args: string[]) => cli(dir, args) };
}

/** Ten days of data ending today and two activities, the older one three days ago. */
function smallAccount(fake: FakeGarmin, today: string) {
	for (let i = 0; i < 10; i++) fake.addDay(addDays(today, -i));
	fake.addActivity(101, `${addDays(today, -3)} 18:15:00`);
	fake.addActivity(102, `${addDays(today, -1)} 07:00:00`, { type: "road_biking", name: "Ride", distance: 40_000 });
}

/** An archive as one complete sync of the small account leaves it. */
async function synced(dir?: string) {
	const t = setup(dir);
	smallAccount(t.fake, t.today);
	const s = await t.run();
	assert.equal(s.errors, 0);
	assert.deepEqual(s.failedSteps, []);
	return t;
}

describe("query lets through only statements that read", () => {
	const REFUSED = /the archive is read-only here: give a statement that starts with SELECT, WITH, VALUES or EXPLAIN/;

	it("refuses VACUUM INTO, ATTACH, PRAGMA, DELETE, INSERT and CREATE before SQLite sees them, and no file appears", async () => {
		const t = await synced();
		const copy = join(tempDir("garmin-archive-elsewhere-"), "copy.sqlite");
		const statements = [
			// The read-only connection does not stop this one: it writes the whole archive to the path it names.
			`VACUUM INTO ${text(copy)}`,
			// Nor this one, as long as the file is there to be opened.
			`ATTACH DATABASE ${text(join(t.dir, DB_FILE))} AS other`,
			"PRAGMA journal_mode = DELETE",
			"DELETE FROM activity",
			"INSERT INTO meta (key, value) VALUES ('x', 'y')",
			"CREATE TABLE note (body TEXT)",
		];
		for (const sql of statements) {
			const r = t.cli(["query", sql]);
			assert.equal(r.code, 1, `${sql}\n${r.all}`);
			assert.match(r.err, REFUSED, sql);
			assert.equal(r.out, "", sql);
		}
		assert.ok(!existsSync(copy), "VACUUM INTO wrote a copy of the archive");
		assert.deepEqual(
			t.one("SELECT (SELECT count(*) FROM activity) AS activities, (SELECT count(*) FROM meta WHERE key = 'x') AS added, (SELECT count(*) FROM sqlite_master WHERE name = 'note') AS created"),
			{ activities: 2, added: 0, created: 0 },
		);
	});

	it("a writing statement behind WITH or EXPLAIN changes nothing: the connection itself is read-only", async () => {
		const t = await synced();
		// Both start with a word that is let through, so only the connection can stop them.
		const removal = t.cli(["query", "WITH gone(id) AS (SELECT 101) DELETE FROM activity WHERE activity_id IN (SELECT id FROM gone)"]);
		assert.equal(removal.code, 1, removal.all);
		assert.match(removal.err, /readonly/i);
		const addition = t.cli(["query", "WITH new(k) AS (VALUES ('x')) INSERT INTO meta (key, value) SELECT k, k FROM new"]);
		assert.equal(addition.code, 1, addition.all);
		assert.match(addition.err, /readonly/i);
		// EXPLAIN says how a statement would run and runs none of it.
		const plan = t.cli(["query", "EXPLAIN DELETE FROM activity"]);
		assert.equal(plan.code, 0, plan.all);
		assert.deepEqual(t.one("SELECT (SELECT count(*) FROM activity) AS activities, (SELECT count(*) FROM meta WHERE key = 'x') AS added"), { activities: 2, added: 0 });
	});

	it("runs SELECT, WITH, VALUES and EXPLAIN, in lower case too, after white space or a comment", async () => {
		const t = await synced();
		const answers: [string, Record<string, unknown>[]][] = [
			["SELECT count(*) AS n FROM activity", [{ n: 2 }]],
			["WITH t(x) AS (SELECT 3) SELECT x FROM t", [{ x: 3 }]],
			["VALUES (1, 'a'), (2, 'b')", [{ column1: 1, column2: "a" }, { column1: 2, column2: "b" }]],
			["select count(*) as n from activity", [{ n: 2 }]],
			["\n\t  SELECT 2 AS two", [{ two: 2 }]],
			["/* how many */ SELECT count(*) AS n FROM activity", [{ n: 2 }]],
			// A statement typed over several lines, its first line a comment.
			["\n-- how many\nSELECT count(*) AS n FROM activity", [{ n: 2 }]],
		];
		for (const [sql, expected] of answers) {
			const r = t.cli(["query", sql]);
			assert.equal(r.code, 0, `${sql}\n${r.all}`);
			assert.deepEqual(rows(r), expected, sql);
		}
		const plan = t.cli(["query", "EXPLAIN QUERY PLAN SELECT * FROM activity WHERE activity_id = 101"]);
		assert.equal(plan.code, 0, plan.all);
		assert.match(String(rows(plan)[0]?.detail), /activity/, "EXPLAIN answers with the plan");
	});

	it("a statement may begin with a -- comment", async () => {
		const t = await synced();
		const r = t.cli(["query", "-- how many\nSELECT count(*) AS n FROM activity"]);
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(rows(r), [{ n: 2 }]);
	});

	it("a statement whose first line is a comment that reads like an option is run as a statement, not taken for the option", async () => {
		const t = await synced();
		const answers: [string, Record<string, unknown>[]][] = [
			// No option of the program's: on one line this is refused as an unknown option.
			["--sport=cycling only\nSELECT count(*) AS n FROM v_activities WHERE sport = 'cycling'", [{ n: 1 }]],
			// An option the program does have: on one line this names the folder to work in.
			["--data=the last week\nSELECT count(*) AS n FROM activity", [{ n: 2 }]],
			["--max-rows=1 would do\r\nSELECT activity_id FROM activity ORDER BY 1", [{ activity_id: 101 }, { activity_id: 102 }]],
		];
		for (const [sql, expected] of answers) {
			const r = t.cli(["query", sql]);
			assert.equal(r.code, 0, `${sql}\n${r.all}`);
			assert.deepEqual(rows(r), expected, sql);
		}
		// The same words on one line are still an option, and an unknown one is still refused.
		const oneLine = t.cli(["query", "--sport=cycling only"]);
		assert.equal(oneLine.code, 1, oneLine.all);
		assert.match(oneLine.err, /unknown option --sport/);
	});

	it("a quote inside a comment hides nothing from the check", async () => {
		const t = await synced();
		const elsewhere = tempDir("garmin-archive-elsewhere-");
		// What the check takes for a string here runs from the quote in one comment to the next
		// quote it meets, and so on: all it has left to judge is the SELECT at the end.
		const hidden = [(file: string) => `\n-- '\nVACUUM INTO ${text(file)}; -- '\nSELECT 1`, (file: string) => `/* " */ VACUUM INTO ${text(file)}; /* " */ SELECT 1`];
		for (const [i, sql] of hidden.entries()) {
			const copy = join(elsewhere, `copy-${i}.sqlite`);
			const r = t.cli(["query", sql(copy)]);
			assert.ok(!existsSync(copy), `VACUUM INTO ran and wrote a copy of the archive:\n${sql(copy)}`);
			assert.equal(r.code, 1, `${sql(copy)}\n${r.all}`);
		}
	});

	it("an apostrophe in a comment or in a quoted name does not get a reading statement refused", async () => {
		const t = await synced();
		const answers: [string, Record<string, unknown>[]][] = [
			["/* what's there? */ SELECT count(*) AS n FROM activity WHERE type_key = 'running'", [{ n: 1 }]],
			[`SELECT 1 AS "it's", 'a; b' AS s`, [{ "it's": 1, s: "a; b" }]],
		];
		for (const [sql, expected] of answers) {
			const r = t.cli(["query", sql]);
			assert.equal(r.code, 0, `${sql}\n${r.all}`);
			assert.deepEqual(rows(r), expected, sql);
		}
	});
});

describe("one statement at a time is judged on the statement itself", () => {
	it("a semicolon inside a string, a quoted name or a comment does not make it two", async () => {
		const t = await synced();
		const answers: [string, Record<string, unknown>[]][] = [
			["SELECT 'a; b' AS s", [{ s: "a; b" }]],
			['SELECT 1 AS "a; b"', [{ "a; b": 1 }]],
			["SELECT 1 AS one -- first; then the rest\n, 2 AS two", [{ one: 1, two: 2 }]],
			["SELECT /* a; b */ 1 AS one", [{ one: 1 }]],
		];
		for (const [sql, expected] of answers) {
			const r = t.cli(["query", sql]);
			assert.equal(r.code, 0, `${sql}\n${r.all}`);
			assert.deepEqual(rows(r), expected, sql);
		}
	});

	it("a semicolon that ends the statement is fine, with white space or a comment after it", async () => {
		const t = await synced();
		for (const sql of ["SELECT 1 AS one;", "SELECT 1 AS one;  \n", "SELECT 1 AS one; -- that is all"]) {
			const r = t.cli(["query", sql]);
			assert.equal(r.code, 0, `${sql}\n${r.all}`);
			assert.deepEqual(rows(r), [{ one: 1 }], sql);
		}
	});

	it("two statements are refused and neither is run", async () => {
		const t = await synced();
		for (const sql of ["SELECT 1 AS one; SELECT 2 AS two", "SELECT 1 AS one;\nSELECT 2 AS two", "SELECT 'a' AS s; /* then */ SELECT 'b' AS t", "SELECT 1 AS one; DELETE FROM activity"]) {
			const r = t.cli(["query", sql]);
			assert.equal(r.code, 1, `${sql}\n${r.all}`);
			assert.match(r.err, /one statement at a time/, sql);
			assert.equal(r.out, "", `${sql}: the first of the two was run`);
		}
		assert.equal(t.one("SELECT count(*) AS n FROM activity").n, 2);
	});
});

describe("while a sync is running", () => {
	/** What query says beside its answer, on stderr, while a sync holds the lock. */
	const MOVING = "(a sync is running right now; the numbers may still be moving)";

	/** An archive in which a second run has started and not ended: at work, or dead. */
	async function runUnderWay() {
		const t = await synced();
		t.edit("INSERT INTO run (started_at) VALUES (?)", new Date().toISOString());
		return { ...t, lock: join(t.dir, "sync.lock") };
	}

	it("status and query say so and do not warn about the run that has not ended yet", async () => {
		const t = await runUnderWay();
		writeFileSync(t.lock, lockToken()); // held by a live process: this one will do
		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.doesNotMatch(status.all, /WARNING/);
		assert.match(status.out.split("\n")[0]!, /^a sync is running right now/);
		assert.match(status.out, /^  #2 .*\(running now\)$/m);
		assert.doesNotMatch(status.out, /did not finish/);
		const q = t.cli(["query", "SELECT 1 AS one"]);
		assert.equal(q.code, 0, q.all);
		assert.equal(q.err, `${MOVING}\n`, "that one line beside the answer, and no warning");
		assert.deepEqual(rows(q), [{ one: 1 }], "the answer itself is on stdout, with nothing added");
	});

	it("query says nothing beside its answer when no sync is running and the archive is fresh", async () => {
		const t = await synced();
		const q = t.cli(["query", "SELECT 1 AS one"]);
		assert.equal(q.code, 0, q.all);
		assert.equal(q.err, "");
		assert.deepEqual(rows(q), [{ one: 1 }]);
	});

	it("the same run row with no lock is a run that died: both warn that the newest run did not finish", async () => {
		const t = await runUnderWay();
		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out.split("\n")[0]!, /^WARNING: the archive may be out of date: .*; the newest run: did not finish\.$/);
		assert.doesNotMatch(status.out, /a sync is running/);
		assert.match(status.out, /^  #2 .*\(did not finish\)$/m);
		const q = t.cli(["query", "SELECT 1 AS one"]);
		assert.equal(q.code, 0, q.all);
		assert.match(q.err, /^WARNING: the archive may be out of date: .*; the newest run: did not finish\.$/m);
		assert.doesNotMatch(q.err, /a sync is running/);
		assert.deepEqual(rows(q), [{ one: 1 }], "the answer still comes, on stdout");
	});

	it("a lock left behind by a process that is gone does not pass for a running sync", async () => {
		const t = await runUnderWay();
		// This process's number with another start time: whoever took the lock is gone.
		writeFileSync(t.lock, `${process.pid} Thu Jan 1 00:00:00 1970`);
		const status = t.cli(["status"]);
		assert.match(status.out.split("\n")[0]!, /^WARNING: .*the newest run: did not finish\.$/, status.all);
		assert.doesNotMatch(status.out, /a sync is running|running now/);
		const q = t.cli(["query", "SELECT 1 AS one"]);
		assert.match(q.err, /^WARNING: .*the newest run: did not finish\.$/m);
		assert.doesNotMatch(q.err, /a sync is running/);
	});
});

describe("status keeps in sight what Garmin did not give", () => {
	const NOT_GIVEN = /^Garmin did not give: /m;

	it("counts the activities whose file or detail Garmin answered without the thing, apart from what is still to fetch", async () => {
		const t = setup();
		smallAccount(t.fake, t.today);
		// Two activities whose file Garmin answers with 404, and one whose detail it answers with 404.
		t.fake.addActivity(103, `${addDays(t.today, -2)} 12:00:00`, { file: null });
		t.fake.addActivity(104, `${addDays(t.today, -2)} 19:00:00`, { file: null });
		t.fake.details.delete(101);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["activity_files", "activity_details"]);
		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, /^Garmin did not give: files 2, details 1 \(/m);
		assert.doesNotMatch(status.out, /^still to fetch: .*activity_(files|details)/m, "they were answered: they are not waiting for a first answer");
		assert.match(status.out, /^activities: 4 .*, files 2 .*, details 3, /m);
	});

	it("says nothing of the kind when everything was given, or when a request only met an outage", async () => {
		const whole = await synced();
		const fine = whole.cli(["status"]);
		assert.equal(fine.code, 0, fine.all);
		assert.doesNotMatch(fine.all, NOT_GIVEN);

		// A file whose request met a server error got no answer at all: it is still to fetch.
		const t = setup();
		smallAccount(t.fake, t.today);
		t.fake.fail = (call) => (call.path.endsWith("/files/activity/101") ? apiError(503, call.path) : undefined);
		await t.run();
		assert.equal(t.one("SELECT file_status FROM activity WHERE activity_id = 101").file_status, 503);
		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.doesNotMatch(status.all, NOT_GIVEN);
		assert.match(status.out, /^still to fetch: .*\bactivity_files 1\b/m);
	});
});

describe("an archive whose stored views are older than the program", () => {
	it("schema lists every view, query answers on v_naps and on family, and none of the read commands changes the file", async () => {
		const t = setup();
		smallAccount(t.fake, t.today);
		Object.assign(t.fake.sleep.get(t.today)!, { napTimeSeconds: 1800, dailyNapDTOS: [{ napTimeSec: 1800 }] });
		assert.equal((await t.run()).errors, 0);
		// What a sync by an older version left in the file: no v_naps, and a v_activities without family.
		const file = join(t.dir, DB_FILE);
		const older = new DatabaseSync(file);
		older.exec("DROP VIEW v_naps; DROP VIEW v_activities; CREATE VIEW v_activities AS SELECT activity_id, type_key AS type, name FROM activity");
		older.close();
		const stored = () => t.one("SELECT (SELECT count(*) FROM sqlite_master WHERE name = 'v_naps') AS naps, (SELECT sql FROM sqlite_master WHERE name = 'v_activities') AS activities");
		assert.deepEqual(stored(), { naps: 0, activities: "CREATE VIEW v_activities AS SELECT activity_id, type_key AS type, name FROM activity" });
		const before = readFileSync(file);

		const schema = t.cli(["schema"]);
		assert.equal(schema.code, 0, schema.all);
		for (const view of VIEW_NAMES) assert.ok(schema.out.includes(`\n${view} (`), `${view} is not listed\n${schema.all}`);
		assert.match(schema.out, /^v_naps \(1 rows\)\n\s+day 1, nap_h 1, naps 1, has_night 1$/m);
		assert.match(schema.out, /^v_activities \(2 rows\)\n.*\bfamily 2, sport 2\b/m);

		const naps = t.cli(["query", "SELECT day, nap_h, naps, has_night FROM v_naps"]);
		assert.equal(naps.code, 0, naps.all);
		assert.deepEqual(rows(naps), [{ day: t.today, nap_h: 0.5, naps: 1, has_night: 1 }]);
		const family = t.cli(["query", "SELECT activity_id, type, family, sport FROM v_activities ORDER BY activity_id"]);
		assert.equal(family.code, 0, family.all);
		assert.deepEqual(rows(family), [
			{ activity_id: 101, type: "running", family: "running", sport: "running" },
			{ activity_id: 102, type: "road_biking", family: "cycling", sport: "cycling" },
		]);
		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, /^rows to query: v_activities 2, /m);

		assert.ok(readFileSync(file).equals(before), "a command that only reads rewrote the archive file");
		assert.deepEqual(stored(), { naps: 0, activities: "CREATE VIEW v_activities AS SELECT activity_id, type_key AS type, name FROM activity" }, "the stored views are left to the next sync");
	});
});

describe("status says where day data starts", () => {
	it("names the first day of history, and says so when it was pinned with --history-start", async () => {
		const t = await synced();
		const derived = addDays(t.today, -3 - 30); // the earliest activity is three days old
		const first = t.cli(["status"]);
		assert.ok(first.out.split("\n").includes(`day data from ${derived} (30 days before the earliest activity):`), first.all);
		assert.match(first.out, /^still to fetch: (nothing|\w+ \d+)/m, "with a first day known, what is left can be counted");

		// What `sync --history-start <day>` hands to the run.
		const pin = addDays(t.today, -5);
		await t.run({ historyStart: pin });
		const pinned = t.cli(["status"]);
		assert.ok(pinned.out.split("\n").includes(`day data from ${pin} (pinned with --history-start):`), pinned.all);

		await t.run({ historyStart: "auto" });
		const lifted = t.cli(["status"]);
		assert.ok(lifted.out.split("\n").includes(`day data from ${derived} (30 days before the earliest activity):`), `--history-start auto lifts the pin\n${lifted.all}`);
	});

	it("says the amount still to fetch is not known before a run has found the first day, instead of 'nothing'", async () => {
		// A first run for which the key was refused: there is a run, and no first day of history yet.
		const t = setup();
		smallAccount(t.fake, t.today);
		t.fake.fail = (call) => apiError(401, call.path);
		assert.equal((await t.run()).stoppedReason, "auth");
		// And an archive no sync has touched at all.
		const untouched = setup();
		openArchive(untouched.dir).close();
		for (const status of [t.cli(["status"]), untouched.cli(["status"])]) {
			assert.equal(status.code, 0, status.all);
			assert.ok(status.out.split("\n").includes("day data:"), `no first day is named\n${status.all}`);
			assert.match(status.out, /^still to fetch: not known yet/m);
			assert.doesNotMatch(status.out, /still to fetch: nothing/, "nothing has been counted, so 'nothing' would be a guess");
		}
	});
});

describe("however the program is started", () => {
	it("through a symlink to its folder it does its job instead of silently doing nothing", async () => {
		const t = await synced();
		const link = join(tempDir("garmin-archive-link-"), "archive");
		symlinkSync(ROOT, link);
		cleanups.push(() => unlinkSync(link)); // the link itself, before its folder is removed
		const r = start(process.execPath, [...NODE_FLAGS, join(link, "src", "cli.ts"), "status", "--data", t.dir]);
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, /^activities: 2 /m, "the path it was started by and the file it is are told to be the same");
	});

	it("bin/archive started by a relative path finds its own folder when CDPATH is exported", async () => {
		const t = await synced();
		// With CDPATH set, `cd` prints where it went, and the wrapper used to take that for part of its own path.
		// The wrapper starts Node itself, so the block on the network has to reach Node through the environment.
		const env = { ...bareEnv(), CDPATH: `.:${tmpdir()}`, NODE_OPTIONS: `--import "${NO_NETWORK}"` };
		const r = start("bin/archive", ["status", "--data", t.dir], { cwd: ROOT, env });
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, /^activities: 2 /m);
	});

	it("GARMIN_ARCHIVE_DIR names the folder when --data does not, and an empty one counts as not set", async () => {
		const t = await synced();
		const nothingThere = tempDir("garmin-archive-none-");
		// Started in the folder of an archive, so "the current folder" would be found if that were how an empty name is read.
		const status = (env: Record<string, string>, ...more: string[]) => start(process.execPath, [...NODE_FLAGS, CLI, "status", ...more], { env: { ...bareEnv(), ...env }, cwd: t.dir });
		const named = status({ GARMIN_ARCHIVE_DIR: t.dir });
		assert.equal(named.code, 0, named.all);
		assert.match(named.out, /^activities: 2 /m);
		const both = status({ GARMIN_ARCHIVE_DIR: nothingThere }, "--data", t.dir);
		assert.equal(both.code, 0, `--data comes first\n${both.all}`);
		const other = status({ GARMIN_ARCHIVE_DIR: nothingThere });
		assert.equal(other.code, 1, other.all);
		assert.match(other.err, /^error: There is no archive at /);
		// Not set means the program's own folder, the real archive: the fence refuses it before anything
		// is opened, and names the folder the program had worked out.
		const empty = status({ GARMIN_ARCHIVE_DIR: "" });
		assert.equal(empty.code, 1, empty.all);
		assert.equal(empty.out, "");
		assert.equal(empty.err.trim(), `error: refusing to work on an archive outside ${resolve(tmpdir())}: ${join(ROOT, "data")}`);
	});
});

describe("the fence: with GARMIN_ARCHIVE_ONLY_UNDER set, only an archive under that folder is worked on", () => {
	/** The CLI with a fence of the test's choosing: a folder inside the temp folder, narrower than the one every other test sets. */
	const fenced = (fence: string, args: string[]): Result => start(process.execPath, [...NODE_FLAGS, CLI, ...args], { env: { ...bareEnv(), GARMIN_ARCHIVE_ONLY_UNDER: fence } });
	/** The commands that read, each with what it says of an archive of two activities. */
	const ANSWERS: [string[], RegExp][] = [
		[["status"], /^activities: 2 /m],
		[["schema"], /^v_activities \(2 rows\)$/m],
		[["query", "SELECT count(*) AS n FROM activity"], /^\{"n":2\}$/m],
	];
	const READING = ANSWERS.map(([command]) => command);

	it("status, schema, query and sync refuse a folder outside it with exit code 1, and nothing is created there", async () => {
		const base = tempDir("garmin-archive-fence-");
		const fence = join(base, "fenced");
		// Folders that do not exist: one elsewhere, one whose name only begins like the fence, one reached through the fence and out again.
		const outside = [join(base, "elsewhere", "archive"), join(base, "fenced-off"), `${fence}${sep}..${sep}beside`];
		for (const dir of outside) {
			for (const command of [...READING, ["sync"]]) {
				const r = fenced(fence, [...command, "--data", dir]);
				assert.equal(r.code, 1, `${command[0]} on ${dir}\n${r.all}`);
				assert.equal(r.err.trim(), `error: refusing to work on an archive outside ${fence}: ${resolve(dir)}`, command[0]);
				assert.equal(r.out, "", command[0]);
			}
		}
		assert.deepEqual(readdirSync(base), [], "no folder, no database and no lock were made");

		// An archive that is there, outside the fence, is refused all the same and stays as it is. The lock
		// in it was left by a process that is gone: a sync that got as far as the lock would have cleared it.
		const t = await synced();
		const lock = join(t.dir, "sync.lock");
		const left = `${process.pid} Thu Jan 1 00:00:00 1970`;
		writeFileSync(lock, left);
		for (const command of [...READING, ["sync"]]) {
			const r = fenced(fence, ["--data", t.dir, ...command]);
			assert.equal(r.code, 1, `${command[0]}\n${r.all}`);
			assert.equal(r.err.trim(), `error: refusing to work on an archive outside ${fence}: ${t.dir}`, command[0]);
			assert.equal(r.out, "", command[0]);
		}
		assert.equal(readFileSync(lock, "utf8"), left, "sync wrote no lock file");
		assert.equal(t.one("SELECT count(*) AS n FROM run").n, 1, "no run was started");
	});

	it("inside the fence every command works as before", async () => {
		const fence = tempDir("garmin-archive-fence-");
		const t = await synced(join(fence, "archive"));
		for (const [command, answer] of ANSWERS) {
			const r = fenced(fence, [...command, "--data", t.dir]);
			assert.equal(r.code, 0, `${command[0]}\n${r.all}`);
			assert.match(r.out, answer, command[0]);
		}
		// sync, with no key: it makes the folder it is to work in, takes the lock, stops at the key and tidies up.
		for (const dir of [t.dir, join(fence, "a", "new", "one")]) {
			const sync = fenced(fence, ["sync", "--data", dir]);
			assert.equal(sync.code, 2, sync.all);
			assert.match(sync.err, /GARMIN_API_KEY is not set/);
			assert.deepEqual(readdirSync(dir).filter((name) => name === "sync.lock"), [], "the folder is there and the lock is released");
		}
	});

	it("without the variable nothing is refused", async () => {
		const t = await synced();
		// The one place where a command runs without a fence, the way the daily job runs it. So it is
		// not the program in this folder that is started but a copy of it in the temp folder, whose own
		// data folder is there too: whatever such a process takes for its folder, it is not the real archive.
		const program = join(tempDir("garmin-archive-program-"), "archive");
		cpSync(join(ROOT, "src"), join(program, "src"), { recursive: true });
		const unfenced = (args: string[]): Result => start(process.execPath, [...NODE_FLAGS, join(program, "src", "cli.ts"), ...args], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
		for (const [command, answer] of ANSWERS) {
			const r = unfenced([...command, "--data", t.dir]);
			assert.equal(r.code, 0, `${command[0]}\n${r.all}`);
			assert.match(r.out, answer, command[0]);
		}
		// sync, with no key, in the archive and in a folder that is not there yet.
		for (const dir of [t.dir, join(tempDir("garmin-archive-new-"), "not-yet")]) {
			const sync = unfenced(["sync", "--data", dir]);
			assert.equal(sync.code, 2, `it works in the folder and stops at the missing key\n${sync.all}`);
			assert.match(sync.err, /GARMIN_API_KEY is not set/);
			assert.deepEqual(readdirSync(dir).filter((name) => name === "sync.lock"), [], "the folder is there and the lock is released");
		}
		assert.deepEqual(readdirSync(program), ["src"], "the copy's own data folder was never made: every command worked where --data said");

		// The question itself, asked in this process.
		const saved = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		try {
			delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
			assert.doesNotThrow(() => insideFence(t.dir));
			assert.doesNotThrow(() => insideFence(join(sep, "anywhere", "at", "all")));
			process.env.GARMIN_ARCHIVE_ONLY_UNDER = t.dir;
			assert.doesNotThrow(() => insideFence(join(t.dir, "deeper")));
			assert.throws(() => insideFence(dirname(t.dir)), /refusing to work on an archive outside /);
		} finally {
			if (saved === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
			else process.env.GARMIN_ARCHIVE_ONLY_UNDER = saved;
		}
	});
});

describe("exit codes", () => {
	it("an unknown command prints the usage and exits 1", () => {
		const t = setup();
		const r = t.cli(["frobnicate"]);
		assert.equal(r.code, 1, r.all);
		assert.match(r.out, /^usage /);
		assert.match(r.out, /bin\/archive query/);
		assert.equal(r.err, "");
	});

	it("an unknown option, an option without its value and a --history-start that is no date exit 1, and the command does not run", async () => {
		const t = await synced();
		// The sync lines have no key. Had the option been let through, the command would have
		// gone on to the key and ended with 2.
		const refused: [string[], RegExp][] = [
			[["status", "--verbose"], /unknown option --verbose/],
			[["status", "--max-rows"], /--max-rows needs a value/], // the line ends where the value should be
			[["query", "SELECT 1 AS one", "--max-rows", "--full"], /--max-rows needs a value/], // another option stands there
			[["query", "SELECT 1 AS one", "--full=no"], /--full is a switch: it takes no value but true or false/], // a switch is on or off
			[["sync", "--history-start", "yesterday"], /--history-start must be YYYY-MM-DD or auto/],
			[["sync", "--history-start", "2026-02-30"], /--history-start must be YYYY-MM-DD or auto/], // written like a date, and none
		];
		for (const [args, why] of refused) {
			const r = t.cli(args);
			assert.equal(r.code, 1, `${args.join(" ")}\n${r.all}`);
			assert.match(r.err, why);
			assert.equal(r.out, "", `${args.join(" ")}: the command ran all the same`);
		}
		assert.ok(!existsSync(join(t.dir, "sync.lock")));
		assert.equal(t.one("SELECT count(*) AS n FROM run").n, 1, "no run was started");
	});

	it("exit code 2 is kept for the key: a command line refused for any other reason exits 1, also when there is no key", async () => {
		const t = await synced();
		const noArchive = tempDir("garmin-archive-none-");
		const wrong: [string, Result][] = [
			["an unknown step", t.cli(["sync", "--only", "weights"])],
			["a budget of nothing", t.cli(["sync", "--budget", "0"])],
			["an interval that is no number", t.cli(["sync", "--interval-ms", "soon"])],
			["query without a statement", t.cli(["query"])],
			["a statement SQLite cannot read", t.cli(["query", "SELECT FROM WHERE"])],
			["a row limit of nothing", t.cli(["query", "SELECT 1", "--max-rows", "0"])],
			["a folder with no archive in it", cli(noArchive, ["status"])],
		];
		for (const [what, r] of wrong) {
			assert.equal(r.code, 1, `${what}\n${r.all}`);
			assert.match(r.err, /^error: /, what);
		}
		// Nothing wrong with this line but the missing key: `auto` is a value --history-start takes.
		const noKey = t.cli(["sync", "--history-start", "auto", "--budget", "5"]);
		assert.equal(noKey.code, 2, noKey.all);
		assert.match(noKey.err, /GARMIN_API_KEY is not set/);
	});

	it("a sync line that is refused makes no folder: --only that names no step, an unknown step, a number or date that is none", () => {
		const base = tempDir("garmin-archive-none-");
		const dir = join(base, "not-yet");
		// No key on any of these lines: had the line been let through, the run would have gone on to the key and ended with 2.
		const refused: [string[], RegExp][] = [
			[["sync", "--only", " "], /--only names no step\. Steps: snapshots, /],
			[["sync", "--only", ","], /--only names no step\. Steps: snapshots, /],
			[["sync", "--only", " , ,"], /--only names no step/],
			[["sync", "--only", "weights"], /unknown step "weights"/],
			[["sync", "--budget", "0"], /--budget must be a positive whole number/],
			[["sync", "--interval-ms", "soon"], /--interval-ms must be a positive whole number/],
			[["sync", "--history-start", "yesterday"], /--history-start must be YYYY-MM-DD or auto/],
		];
		for (const [args, why] of refused) {
			const r = cli(dir, args);
			assert.equal(r.code, 1, `${JSON.stringify(args)}\n${r.all}`);
			assert.match(r.err, why);
			assert.equal(r.out, "", JSON.stringify(args));
			assert.deepEqual(readdirSync(base), [], `${JSON.stringify(args)}: the folder was made for a line that was refused`);
		}
		// A line with nothing wrong in it, steps named with a space after the comma: now the folder is made.
		const fine = cli(dir, ["sync", "--only", "sleep, hrv_summary"]);
		assert.equal(fine.code, 2, fine.all);
		assert.match(fine.err, /GARMIN_API_KEY is not set/);
		assert.ok(existsSync(dir));
	});

	it("an option written as --name= with nothing after the = is refused like one without its value", async () => {
		const t = await synced();
		// No key here either: exit code 2 would mean the run was on its way, with every step.
		const r = t.cli(["sync", "--only="]);
		assert.equal(r.code, 1, r.all);
		assert.match(r.err, /--only/);
	});
});

describe("a database that is locked for a moment", () => {
	it("makes query and status wait instead of failing", async () => {
		const t = await synced();
		// In WAL mode a writer is never in a reader's way, so an ordinary write transaction held open
		// would show nothing. What does shut readers out is the exclusive lock SQLite takes on the
		// file for a moment when a sync opens, checkpoints or closes the database. Exclusive locking
		// mode holds that very lock for as long as this transaction stays open.
		const holder = new DatabaseSync(join(t.dir, DB_FILE));
		try {
			holder.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; UPDATE meta SET value = value;");
			const query = cliStarted(t.dir, ["query", "SELECT count(*) AS n FROM activity"]);
			const status = cliStarted(t.dir, ["status"]);
			await pause(1000);
			const released = performance.now();
			holder.exec("COMMIT");
			holder.close();
			const [q, s] = await Promise.all([query, status]);
			assert.equal(q.code, 0, q.all);
			assert.deepEqual(rows(q), [{ n: 2 }]);
			assert.equal(s.code, 0, s.all);
			assert.match(s.out, /^activities: 2 /m);
			assert.ok(q.endedAt >= released && s.endedAt >= released, "an answer came while the lock was held: the lock was in nobody's way and this test showed nothing");
		} finally {
			if (holder.isOpen) holder.close();
		}
	});
});

describe("the lock names one process: its number and when it started", () => {
	const RUNNING = /^a sync is running right now/m;

	/** A process that is neither this test nor a command of the archive. It lives until `end` is called, or the test is over. */
	function bystander() {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		const gone = once(child, "exit");
		cleanups.push(() => child.kill("SIGKILL"));
		return {
			pid: child.pid!,
			end: async () => {
				child.kill("SIGKILL");
				await gone;
			},
		};
	}

	/**
	 * A stand-in for a computer on which ps cannot be started at all. Preloaded into a command (or
	 * imported here), it makes every start of ps fail the way Node reports a program that is not
	 * there; cli.ts sees it because it takes spawnSync from the built-in module by name.
	 */
	function noPs(): string {
		const file = join(tempDir("garmin-archive-no-ps-"), "no-ps.mjs");
		writeFileSync(
			file,
			`import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = childProcess.spawnSync;
childProcess.spawnSync = (command, ...rest) =>
	/(^|\\/)ps$/.test(command)
		? { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null, error: Object.assign(new Error("spawnSync " + command + " ENOENT"), { code: "ENOENT" }) }
		: real(command, ...rest);
syncBuiltinESMExports();
export function restore() {
	childProcess.spawnSync = real;
	syncBuiltinESMExports();
}
`,
		);
		return file;
	}

	it("another live process's lock is honoured for as long as that process lives, and not a moment longer", async () => {
		const t = await synced();
		const lock = join(t.dir, "sync.lock");
		const other = bystander();
		const token = lockToken(other.pid);
		assert.match(token, new RegExp(`^${other.pid} [A-Z][a-z]{2} [A-Z][a-z]{2} \\d{1,2} \\d\\d:\\d\\d:\\d\\d \\d{4}$`), "the number, then when that process started, as ps prints it");
		assert.equal(lockToken(other.pid), token, "the same text every time it is asked");
		assert.match(lockToken(), new RegExp(`^${process.pid} [A-Z][a-z]{2} [A-Z][a-z]{2} \\d{1,2} \\d\\d:\\d\\d:\\d\\d \\d{4}$`), "by default, the process that asks");

		writeFileSync(lock, token);
		assert.equal(lockHolder(lock), other.pid);
		assert.match(t.cli(["status"]).out, RUNNING);
		const busy = t.cli(["sync"]);
		assert.equal(busy.code, 0, busy.all);
		assert.match(busy.out, /another sync is running; nothing to do/);
		assert.equal(readFileSync(lock, "utf8"), token, "the lock is its holder's");

		await other.end();
		assert.equal(lockHolder(lock), undefined);
		assert.doesNotMatch(t.cli(["status"]).out, /a sync is running/);
		const next = t.cli(["sync"]);
		assert.equal(next.code, 2, `it got past the dead lock and stopped at the missing key\n${next.all}`);
		assert.ok(!existsSync(lock), "and removed its own lock on the way out");
	});

	it("a lock reads the same to every reader, whatever its time zone, its language or its PATH", async () => {
		const t = await synced();
		const lock = join(t.dir, "sync.lock");
		const held = lockToken(); // written by this process, in whatever environment the tests run
		// This process's number with another start time: whoever took that lock is gone.
		const left = `${process.pid} Thu Jan 1 00:00:00 1970`;
		const readers: Record<string, string>[] = [
			{ TZ: "America/Los_Angeles" },
			{ TZ: "Asia/Tashkent", LC_ALL: "ru_RU.UTF-8" },
			{ TZ: "UTC", LANG: "de_DE.UTF-8", LC_TIME: "de_DE.UTF-8" },
			{ PATH: tempDir("garmin-archive-empty-path-") }, // no ps to be found on it
		];
		for (const env of readers) {
			writeFileSync(lock, held);
			assert.match(cliWith(env, t.dir, ["status"]).out, RUNNING, `a live sync's lock was not recognised with ${JSON.stringify(env)}`);
			writeFileSync(lock, left);
			assert.doesNotMatch(cliWith(env, t.dir, ["status"]).out, /a sync is running/, `a dead lock passed for a live one with ${JSON.stringify(env)}`);
		}
	});

	it("where ps cannot be run at all, a lock is held for as long as a process with its number is alive", async () => {
		const t = await synced();
		const lock = join(t.dir, "sync.lock");
		const preload = noPs();
		const blind = (args: string[]): Result => start(process.execPath, [...NODE_FLAGS, "--import", preload, CLI, "--data", t.dir, ...args]);
		const other = bystander();
		const token = lockToken(other.pid); // taken where ps works

		writeFileSync(lock, token);
		assert.match(blind(["status"]).out, RUNNING, "a live sync's lock was taken for an abandoned one");
		const busy = blind(["sync"]);
		assert.equal(busy.code, 0, busy.all);
		assert.match(busy.out, /another sync is running; nothing to do/);
		assert.equal(readFileSync(lock, "utf8"), token, "the live sync's lock was cleared");

		// The start time cannot be compared there, so the number alone decides: a lock that readers
		// with ps know to be nobody's is kept. (That also shows the stand-in is at work in the command.)
		writeFileSync(lock, `${other.pid} Thu Jan 1 00:00:00 1970`);
		assert.doesNotMatch(t.cli(["status"]).out, /a sync is running/);
		assert.match(blind(["status"]).out, RUNNING);

		await other.end();
		writeFileSync(lock, token);
		assert.doesNotMatch(blind(["status"]).out, /a sync is running/);
		const next = blind(["sync"]);
		assert.equal(next.code, 2, `it got past the dead lock and stopped at the missing key\n${next.all}`);
		assert.ok(!existsSync(lock));
	});

	it("a process that cannot read its own start time writes its number and a question mark, and that lock is held while the process lives", async () => {
		const t = await synced();
		const lock = join(t.dir, "sync.lock");
		const { restore } = (await import(pathToFileURL(noPs()).href)) as { restore: () => void };
		try {
			assert.equal(lockToken(), `${process.pid} ?`);
		} finally {
			restore();
		}
		assert.match(lockToken(), new RegExp(`^${process.pid} \\w{3} `), "ps is back for the rest of the tests");

		const other = bystander();
		writeFileSync(lock, `${other.pid} ?`);
		assert.equal(lockHolder(lock), other.pid);
		assert.match(t.cli(["status"]).out, RUNNING);
		const busy = t.cli(["sync"]);
		assert.equal(busy.code, 0, busy.all);
		assert.match(busy.out, /another sync is running; nothing to do/);
		await other.end();
		assert.equal(lockHolder(lock), undefined);
		assert.doesNotMatch(t.cli(["status"]).out, /a sync is running/);
	});
});

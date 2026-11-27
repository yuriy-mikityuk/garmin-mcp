// The command line, run as a separate process the way a person or launchd runs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { exitCodeOf, lockHolder, lockToken, parseArgs } from "../src/cli.ts";
import { openArchive } from "../src/db.ts";
import { runSync } from "../src/sync.ts";
import { addDays, todayIn } from "../src/util.ts";
import { FakeGarmin } from "./fake-garmin.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NO_NETWORK = fileURLToPath(new URL("./no-network.mjs", import.meta.url));
const SECRET = "GCDC_bad key-with a space";

let dir: string;
/** The day, in the profile's time zone, on which before() synced the archive. */
let syncedOn: string;
let zone: string;

/**
 * Runs the CLI against the temp archive. The key comes only from `key`; the caller's own is never passed on.
 * Every process is fenced into the temp folder (the child has no TMPDIR of its own, so it is told
 * this process's): should the folder to work in ever be worked out wrongly, the command refuses
 * to start instead of working on the real archive.
 */
function cli(args: string[], key?: string) {
	const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: tmpdir() };
	if (key !== undefined) env.GARMIN_API_KEY = key;
	const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK, CLI, ...args, "--data", dir], { encoding: "utf8", env });
	return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
}

before(async () => {
	dir = mkdtempSync(join(tmpdir(), "garmin-archive-cli-"));
	const db = openArchive(dir);
	const fake = new FakeGarmin();
	// One clock for the account and for the run, started at the real time (the commands under test
	// run in another process and read the real one) and moved only by the run's own pauses: the
	// account's "today" and the run's are the same day whenever this happens to run.
	const clock = { t: Date.now() };
	zone = fake.timeZone;
	const today = todayIn(zone, new Date(clock.t));
	for (let i = 0; i < 10; i++) fake.addDay(addDays(today, -i));
	fake.addActivity(101, `${addDays(today, -3)} 18:15:00`);
	fake.addActivity(102, `${addDays(today, -1)} 07:00:00`, { type: "road_biking", distance: 40_000 });
	const s = await runSync({
		db,
		client: fake,
		dataDir: dir,
		minIntervalMs: 0,
		budget: 5000,
		now: () => new Date(clock.t),
		sleep: async (ms) => {
			clock.t += ms;
		},
	});
	assert.equal(s.errors, 0);
	assert.equal(s.today, today);
	syncedOn = today;
	db.close();
});

after(() => rmSync(dir, { recursive: true, force: true }));

describe("reading commands", () => {
	it("status says what is there and that it is fresh", () => {
		const r = cli(["status"]);
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, /activities: 2 /);
		assert.match(r.out, /rows to query: v_activities 2, v_daily 10, v_sleep 10/);
		assert.match(r.out, /last good sync 0(\.\d)? h ago/);
		// status counts up to its own today. If it is still the day of the sync now that the command
		// has ended, it was that day for the command too: time only moves forward.
		if (todayIn(zone) === syncedOn) {
			assert.match(r.out, /^still to fetch: nothing$/m);
		} else {
			// Midnight in the profile's zone passed since before(), before the command looked at the clock
			// or after. If before, there is one day more, which no sync has asked about, and it is counted
			// for exactly the datasets that are asked by range.
			assert.match(r.out, /^still to fetch: (nothing|daily_summary 1, sleep 1, hrv_summary 1, vo2max 1, body_battery 1)$/m);
		}
		assert.doesNotMatch(r.all, /WARNING/);
	});

	it("schema lists every view with how many rows have a value in each column", () => {
		const r = cli(["schema"]);
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, /v_daily \(10 rows\)\n\s+day 10, steps 10, /);
		assert.match(r.out, /v_activities \(2 rows\)/);
		assert.match(r.out, /avg_power_w 0/, "a column Garmin sent nothing for shows as 0");
		assert.match(r.out, /v_heart_rate_samples \(one row per reading\)\n\s+day, ts_gmt, ts_local, bpm/);
	});

	it("query prints rows as JSON lines and refuses more than one statement", () => {
		const r = cli(["query", "SELECT sport, round(distance_km) km FROM v_activities ORDER BY activity_id"]);
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(r.out.trim().split("\n").map((l) => JSON.parse(l)), [{ sport: "running", km: 8 }, { sport: "cycling", km: 40 }]);
		const two = cli(["query", "SELECT 1; SELECT 2"]);
		assert.equal(two.code, 1);
		assert.match(two.err, /one statement at a time/);
		assert.equal(cli(["query", "SELECT 1 WHERE 0"]).err.trim(), "(no rows)");
	});

	it("query cannot change the archive", () => {
		for (const sql of ["DELETE FROM activity", "UPDATE day_data SET payload = NULL", "DROP VIEW v_daily", "INSERT INTO meta (key, value) VALUES ('x', 'y')"]) {
			const r = cli(["query", sql]);
			assert.equal(r.code, 1, sql);
			assert.match(r.err, /readonly|read-only/i, sql);
		}
		assert.deepEqual(JSON.parse(cli(["query", "SELECT count(*) n FROM activity"]).out), { n: 2 });
	});

	it("query cuts long cells and caps the output unless told otherwise", () => {
		const cut = cli(["query", "SELECT payload FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL LIMIT 1"]);
		assert.equal(cut.code, 0);
		assert.ok(cut.out.length > 100, "a stored payload comes back");
		const big = cli(["query", "SELECT printf('%.*c', 5000, 'x') AS cell"]);
		assert.match(big.out, /x{2000}… \(5000 characters, cut; --full shows all\)/);
		assert.equal(JSON.parse(cli(["query", "SELECT printf('%.*c', 5000, 'x') AS cell", "--full", "true"]).out).cell.length, 5000);
		assert.equal(JSON.parse(cli(["query", "SELECT printf('%.*c', 5000, 'x') AS cell", "--full"]).out).cell.length, 5000, "the switch works without a value too");
		const many = cli(["query", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) SELECT i, printf('%.*c', 1000, 'y') AS pad FROM n", "--max-rows", "400"]);
		assert.match(many.err, /stopped after \d+ rows at about 100 KB/);
		assert.ok(many.out.length <= 101_000);
		const rows = cli(["query", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) SELECT i FROM n"]);
		assert.match(rows.err, /stopped at 200 rows/);
	});

	it("says so, first thing, when the archive has not been synced for days", () => {
		const db = openArchive(dir);
		db.prepare("UPDATE run SET finished_at = ?").run(new Date(Date.now() - 4 * 86_400_000).toISOString());
		db.close();
		try {
			const status = cli(["status"]);
			assert.match(status.out.split("\n")[0]!, /^WARNING: the archive may be out of date: last good sync .* \(4 days ago\)/);
			const q = cli(["query", "SELECT 1 AS one"]);
			assert.match(q.err, /^WARNING: the archive may be out of date/);
			assert.deepEqual(JSON.parse(q.out), { one: 1 }, "the answer still comes, on stdout");
		} finally {
			const again = openArchive(dir);
			again.prepare("UPDATE run SET finished_at = ?").run(new Date().toISOString());
			again.close();
		}
	});
});

describe("sync, as far as it gets without Garmin", () => {
	it("a missing or malformed key ends with exit code 2 and is never echoed", () => {
		const missing = cli(["sync"]);
		assert.equal(missing.code, 2, missing.all);
		assert.match(missing.err, /GARMIN_API_KEY is not set/);
		const bad = cli(["sync"], SECRET);
		assert.equal(bad.code, 2, bad.all);
		assert.match(bad.err, /characters a key cannot have/);
		assert.ok(!bad.all.includes("GCDC_") && !bad.all.includes("key-with"));
		assert.ok(!existsSync(join(dir, "sync.lock")), "the lock is released on the way out");
	});

	it("does nothing while a live sync holds the lock, however old the lock is; takes over one whose process is gone", () => {
		const lock = join(dir, "sync.lock");
		const held = lockToken(); // this test process: alive
		writeFileSync(lock, held);
		try {
			assert.equal(lockHolder(lock), process.pid);
			const old = new Date(Date.now() - 4 * 3600_000);
			utimesSync(lock, old, old);
			const busy = cli(["sync"], "GCDC_looks-fine");
			assert.equal(busy.code, 0, busy.all);
			assert.match(busy.out, /another sync is running/);
			assert.equal(readFileSync(lock, "utf8"), held, "a run of many hours, or one that slept, keeps its lock");

			// The same PID with another start time is another process: the one that took the lock is gone.
			writeFileSync(lock, `${process.pid} Thu Jan  1 00:00:00 1970`.replace(/\s+/g, " "));
			assert.equal(lockHolder(lock), undefined);
			const stale = cli(["sync"]);
			assert.equal(stale.code, 2, "it got past the dead lock and stopped at the missing key");
			assert.ok(!existsSync(lock), "and removed its own lock on the way out");

			// A lock with nothing in it yet is another start in the middle of writing it; left for long, it is debris.
			writeFileSync(lock, "");
			assert.equal(lockHolder(lock), "someone");
			utimesSync(lock, old, old);
			assert.equal(lockHolder(lock), undefined);
		} finally {
			rmSync(lock, { force: true });
		}
	});

	it("the exit code tells the daily job what happened", () => {
		assert.equal(exitCodeOf({ failedSteps: [] }), 0);
		assert.equal(exitCodeOf({ stoppedReason: "budget", failedSteps: [] }), 0, "a spent budget is a normal end");
		assert.equal(exitCodeOf({ stoppedReason: "auth", failedSteps: [] }), 2);
		assert.equal(exitCodeOf({ stoppedReason: "auth", failedSteps: ["sleep"] }), 2, "the key comes first");
		assert.equal(exitCodeOf({ stoppedReason: "rate_limited", failedSteps: [] }), 1);
		assert.equal(exitCodeOf({ stoppedReason: "too_many_failures", failedSteps: ["sleep"] }), 1);
		assert.equal(exitCodeOf({ failedSteps: ["activity_list"] }), 1);
		assert.equal(exitCodeOf({ stoppedReason: "budget", failedSteps: ["spo2"] }), 1);
	});

	it("options: both spellings work, and what cannot be understood is refused instead of guessed", () => {
		assert.deepEqual(parseArgs(["sync", "--budget=50", "--data", "/tmp/x"]), { flags: { budget: "50", data: "/tmp/x" }, rest: ["sync"] });
		assert.deepEqual(parseArgs(["query", "SELECT 1", "--full"]), { flags: { full: "true" }, rest: ["query", "SELECT 1"] });
		assert.deepEqual(parseArgs(["query", "--full", "false", "SELECT 1"]).flags, { full: "false" });
		assert.throws(() => parseArgs(["sync", "--bugdet", "50"]), /unknown option --bugdet/);
		assert.throws(() => parseArgs(["sync", "--budget"]), /--budget needs a value/);
		assert.throws(() => parseArgs(["sync", "--budget", "--data", "/tmp/x"]), /--budget needs a value/);
		// A switch is on or off: any other value was meant for something else.
		assert.deepEqual(parseArgs(["query", "SELECT 1", "--full=true"]).flags, { full: "true" });
		assert.deepEqual(parseArgs(["query", "SELECT 1", "--full=false"]).flags, { full: "false" });
		assert.throws(() => parseArgs(["query", "SELECT 1", "--full=no"]), /--full is a switch: it takes no value but true or false/);
		assert.throws(() => parseArgs(["query", "SELECT 1", "--full=1"]), /--full is a switch/);
		assert.deepEqual(parseArgs(["query", "--full", "SELECT 1"]), { flags: { full: "true" }, rest: ["query", "SELECT 1"] }, "the word after a switch is not its value");
		const r = cli(["sync", "--budget=50", "--only=weights"], "GCDC_looks-fine");
		assert.equal(r.code, 1);
		assert.match(r.err, /unknown step "weights"/, "--name=value reached the command");
		assert.equal(cli(["status", "--verbose"]).code, 1);
	});

	it("an argument that runs over several lines is a statement, never an option, however its first line is written", () => {
		// A statement whose first line is a "--" comment that happens to read like an option, known or not.
		for (const sql of ["--sport=cycling only\nSELECT 1", "--data=the last week\nSELECT 1", "--full\nSELECT 1", "--max-rows=5\r\nSELECT 1", "--budget\rSELECT 1"]) {
			assert.deepEqual(parseArgs(["query", sql, "--data", "/tmp/x"]), { flags: { data: "/tmp/x" }, rest: ["query", sql] }, JSON.stringify(sql));
		}
		// After an option that has its value it is a statement all the same.
		assert.deepEqual(parseArgs(["query", "--max-rows", "5", "--why=because\nSELECT 1"]), { flags: { "max-rows": "5" }, rest: ["query", "--why=because\nSELECT 1"] });
		// On one line the same words are an option, as before.
		assert.throws(() => parseArgs(["query", "--sport=cycling only"]), /unknown option --sport/);
		assert.deepEqual(parseArgs(["query", "--data=the last week"]).flags, { data: "the last week" });
	});

	it("an unknown step or a bad flag is refused before anything is asked", () => {
		const r = cli(["sync", "--only", "weights"], "GCDC_looks-fine");
		assert.equal(r.code, 1);
		assert.match(r.err, /unknown step "weights"/);
		assert.equal(cli(["sync", "--budget", "-5"], "GCDC_looks-fine").code, 1);
		assert.equal(cli(["sync", "--history-start", "yesterday"], "GCDC_looks-fine").code, 1);
	});

	it("no command prints the usage", () => {
		const r = cli([]);
		assert.equal(r.code, 0);
		assert.match(r.out, /bin\/archive sync/);
	});

	it("--help, -h and help print the usage with exit code 0 and start nothing", () => {
		const usage = cli([]).out;
		assert.match(usage, /^usage /);
		const runs = () => JSON.parse(cli(["query", "SELECT count(*) AS n FROM run"]).out).n;
		const before = runs();
		// The last lines would each do something, or be refused, without the word that asks for help.
		const lines = [["--help"], ["-h"], ["help"], ["sync", "--help"], ["sync", "-h"], ["status", "-h"], ["query", "SELECT 1 AS one", "--help"], ["sync", "--only", "weights", "--help"], ["frobnicate", "-h"]];
		for (const args of lines) {
			const r = cli(args);
			assert.equal(r.code, 0, `${args.join(" ")}\n${r.all}`);
			assert.equal(r.out, usage, `${args.join(" ")}: the usage and nothing else`);
			assert.equal(r.err, "", args.join(" "));
		}
		assert.equal(runs(), before, "no sync was started");
		assert.ok(!existsSync(join(dir, "sync.lock")));
	});
});

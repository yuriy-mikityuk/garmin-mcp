// The `sync` command from end to end, the way the daily job runs it: a separate
// process, the real Garmin client, the lock, the summary, the exit code. The
// network is replaced by test/fake-network.ts, preloaded into that process.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ALL_STEPS } from "../src/datasets.ts";
import { addDays, todayIn } from "../src/util.ts";
import { FakeGarmin } from "./fake-garmin.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const FAKE_NETWORK = fileURLToPath(new URL("./fake-network.ts", import.meta.url));
const KEY = "GCDC_a-key-for-the-fake-only";
/** The zone of the fake account's profile: its "today" is what the program goes by. */
const ZONE = new FakeGarmin().timeZone;
const profileDay = () => todayIn(ZONE);

/**
 * What every CLI process started here is given. Left without a folder the program works in
 * archive/data, the owner's archive, and these tests sync a made-up account. The fence makes the
 * program refuse any folder outside the temp folder, so a mistake in how it works out its folder
 * ends in an error instead of in that archive.
 */
const env = (scenario: string) => ({
	PATH: process.env.PATH ?? "",
	HOME: process.env.HOME ?? "",
	GARMIN_API_KEY: KEY,
	FAKE_GARMIN: scenario,
	GARMIN_ARCHIVE_ONLY_UNDER: tmpdir(),
});
const NODE_FLAGS = ["--experimental-strip-types", "--no-warnings", "--import", FAKE_NETWORK];

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-clisync-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Runs the program to its end. `extraEnv` is laid over what every process gets. */
function run(args: string[], scenario = "healthy", extraEnv: Record<string, string> = {}) {
	const r = spawnSync(process.execPath, [...NODE_FLAGS, CLI, ...args], { encoding: "utf8", env: { ...env(scenario), ...extraEnv } });
	return {
		code: r.status,
		out: r.stdout,
		err: r.stderr,
		all: r.stdout + r.stderr,
		/** The steps the run's summary lists, in its order. */
		steps: [...r.stdout.matchAll(/^  (\w+) +requests /gm)].map((m) => m[1]!),
	};
}

function archive() {
	const dir = tempDir();
	const argv = (args: string[]) => [...NODE_FLAGS, CLI, ...args, "--data", dir];
	const cli = (args: string[], scenario = "healthy") => run([...args, "--data", dir], scenario);
	// No pause between requests: the fake does not mind, and the pacing has its own tests.
	const sync = (scenario?: string, ...more: string[]) => cli(["sync", "--interval-ms", "1", ...more], scenario);
	/** The rows of one SELECT. */
	const query = (sql: string) => {
		const r = cli(["query", sql]);
		assert.equal(r.code, 0, r.all);
		return r.out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
	};
	return { dir, lock: join(dir, "sync.lock"), argv, cli, sync, query };
}

describe("sync through the command line", () => {
	it("a healthy run archives everything, says so, exits 0 and leaves the folder tidy", () => {
		const t = archive();
		const day = profileDay();
		const r = t.sync();
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, /run 1: today \d{4}-\d\d-\d\d, history from \d{4}-\d\d-\d\d, \d+ requests, 0 errors/);
		assert.match(r.out, /activity_files +requests +2 +written +2/);
		assert.match(r.out, /nothing left to fetch/);
		assert.doesNotMatch(r.all, /FAILED|stopped early|GCDC_/, "no failure, and the key is never printed");
		assert.ok(!existsSync(t.lock), "the lock is released");
		assert.equal(statSync(join(t.dir, "garmin.sqlite")).mode & 0o777, 0o600);
		const wal = join(t.dir, "garmin.sqlite-wal");
		assert.ok(!existsSync(wal) || statSync(wal).size === 0, "the write-ahead log is folded back into the one file");

		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, /activities: 2 .*files 2 .*details 2/);
		// status counts the days up to today in the profile's zone. On a night when midnight there
		// passes while this test runs, a day may have begun that the sync was not asked for yet:
		// one day of each range dataset, and nothing else.
		if (profileDay() === day) assert.match(status.out, /^still to fetch: nothing$/m);
		else assert.match(status.out, /^still to fetch: (nothing|daily_summary 1, sleep 1, hrv_summary 1, vo2max 1, body_battery 1)$/m);
		assert.doesNotMatch(status.all, /WARNING|Garmin did not give/);

		// The next run finds nothing new and is a good run too.
		const again = t.sync();
		assert.equal(again.code, 0, again.all);
		assert.match(again.out, /run 2: /);
		assert.equal(t.query("SELECT count(*) AS n FROM run WHERE finished_at IS NOT NULL")[0]!.n, 2);
	});

	it("a refused key ends the run with exit code 2, and status warns from then on", () => {
		const t = archive();
		const r = t.sync("refused-key");
		assert.equal(r.code, 2, r.all);
		assert.match(r.out, /stopped early: auth/);
		assert.ok(!r.all.includes(KEY));
		assert.ok(!existsSync(t.lock));
		assert.match(t.cli(["status"]).out, /^WARNING: .*Garmin refused the API key/);
	});

	it("a step that failed ends the run with exit code 1, while the other steps did their work", () => {
		const t = archive();
		const r = t.sync("broken-endpoint");
		assert.equal(r.code, 1, r.all);
		assert.match(r.out, /FAILED steps: hrv_summary/);
		assert.match(r.out, /activity_files +requests +2 +written +2/, "the steps after the broken one still ran");
		assert.match(t.cli(["status"]).out, /^WARNING: .*these steps failed: hrv_summary/);

		// The endpoint is back: one good run clears the warning.
		const healed = t.sync("healthy");
		assert.equal(healed.code, 0, healed.all);
		assert.doesNotMatch(t.cli(["status"]).all, /WARNING/);
	});

	it("a word the command does not take stops it before anything happens", () => {
		const t = archive();
		// A mistyped option does not look like one, so it arrives as a stray word. Passing it over
		// would run the sync with the default budget instead of the one that was meant.
		const typo = t.sync("healthy", "--budget50");
		assert.equal(typo.code, 1, typo.all);
		assert.match(typo.err, /unexpected argument: --budget50/);
		assert.ok(!existsSync(join(t.dir, "garmin.sqlite")), "no run was started");
		const stray = t.cli(["sync", "now"]);
		assert.equal(stray.code, 1, stray.all);
		assert.match(stray.err, /unexpected argument: now/);

		assert.equal(t.sync().code, 0);
		for (const args of [["status", "please"], ["schema", "v_daily"], ["query", "SELECT 1", "SELECT 2"]]) {
			const r = t.cli(args);
			assert.equal(r.code, 1, `${args.join(" ")}\n${r.all}`);
			assert.match(r.err, /unexpected argument/, args.join(" "));
		}
		assert.equal(t.cli(["query", "SELECT 1 AS one"]).code, 0, "one statement is what query takes");
	});

	it("a budget that runs out is a normal end: exit code 0, and the next run goes on", () => {
		const t = archive();
		const first = t.sync("healthy", "--budget", "10");
		assert.equal(first.code, 0, first.all);
		assert.match(first.out, /stopped early: budget/);
		assert.match(first.out, /still to fetch: /);
		const second = t.sync();
		assert.equal(second.code, 0, second.all);
		assert.match(second.out, /nothing left to fetch/);
	});
});

describe("sync through the command line: what Garmin does not give", () => {
	/**
	 * Moves the time of the last look at one activity's file back, as if the days had passed.
	 * The program reads the real clock, so its "a day later" cannot be waited for here.
	 */
	const fileLookedAtEarlier = (dir: string, id: number, hours: number) => {
		const db = new DatabaseSync(join(dir, "garmin.sqlite"));
		try {
			const row = db.prepare("SELECT file_fetched_at AS at FROM activity WHERE activity_id = ?").get(id) as { at: string };
			db.prepare("UPDATE activity SET file_fetched_at = ? WHERE activity_id = ?").run(new Date(Date.parse(row.at) - hours * 3600_000).toISOString(), id);
		} finally {
			db.close();
		}
	};
	const fileOf = (t: ReturnType<typeof archive>, id: number) => t.query(`SELECT file_status AS status, file_attempts AS looks, file_path AS path FROM activity WHERE activity_id = ${id}`)[0]!;

	it("a file Garmin answers HTTP 404 for fails the step: exit code 1, the note names the activity, and status keeps it in sight", () => {
		const t = archive();
		const r = t.sync("no-file");
		assert.equal(r.code, 1, r.all);
		assert.match(r.out, /^  FAILED steps: activity_files$/m, "that step and no other");
		assert.match(r.out, /^  activity_files +requests +2 +written +1 +changed +1 +errors 1 +\(Garmin did not give the file of activity 102; asked again later\)$/m, "the other file was fetched");
		assert.match(r.out, /activity file 102: Garmin has no file for it \(HTTP 404\); answer 1 without the file, asked again on a later day/);
		assert.doesNotMatch(r.out, /stopped early/, "one such answer does not end the run");
		assert.match(r.out, /^  activity_details +requests +2 +written +2 /m, "the steps after it ran");
		assert.match(r.out, /nothing left to fetch/, "an answer without the file is an answer: not counted as never fetched");
		assert.deepEqual(fileOf(t, 102), { status: 404, looks: 1, path: null });
		assert.ok(existsSync(join(t.dir, "files", "activities", "101.zip")) && !existsSync(join(t.dir, "files", "activities", "102.zip")));

		const status = t.cli(["status"]);
		assert.equal(status.code, 0, status.all);
		assert.match(status.out, /^WARNING: .*the newest run: these steps failed: activity_files\.$/m);
		assert.match(status.out, /^activities: 2 .*files 1 .*details 2/m);
		assert.match(status.out, /^Garmin did not give: files 1, details 0 /m);

		// The same day it is not asked again, so that run is a good one and the warning goes.
		// The line about the file stays for as long as Garmin has not given it.
		const sameDay = t.sync("no-file");
		assert.equal(sameDay.code, 0, sameDay.all);
		assert.match(sameDay.out, /^  activity_files +requests +0 /m);
		const later = t.cli(["status"]);
		assert.doesNotMatch(later.all, /WARNING/);
		assert.match(later.out, /^Garmin did not give: files 1, details 0 /m);
	});

	it("the file is asked for again a day later: the same answer fails that run too, and once Garmin has the file that look stores it", () => {
		const t = archive();
		assert.equal(t.sync("no-file").code, 1);
		fileLookedAtEarlier(t.dir, 102, 21);
		const second = t.sync("no-file");
		assert.equal(second.code, 1, second.all);
		assert.match(second.out, /^  activity_files +requests +1 .*\(Garmin did not give the file of activity 102; asked again later\)$/m);
		assert.match(second.out, /^  FAILED steps: activity_files$/m);
		assert.deepEqual(fileOf(t, 102), { status: 404, looks: 2, path: null });

		fileLookedAtEarlier(t.dir, 102, 21);
		const third = t.sync("healthy");
		assert.equal(third.code, 0, third.all);
		assert.match(third.out, /^  activity_files +requests +1 +written +1 +changed +1 +errors 0$/m);
		assert.deepEqual(fileOf(t, 102), { status: 200, looks: 2, path: join("files", "activities", "102.zip") });
		assert.ok(existsSync(join(t.dir, "files", "activities", "102.zip")));
		const status = t.cli(["status"]);
		assert.match(status.out, /^activities: 2 .*files 2 .*details 2/m);
		assert.doesNotMatch(status.all, /WARNING|Garmin did not give/);
	});

	it("an error object in place of the list of activity types fails the snapshots step, and the list stored before stays the one in use", () => {
		const t = archive();
		assert.equal(t.sync().code, 0);
		const families = () => t.query("SELECT activity_id AS id, type, family, sport FROM v_activities ORDER BY activity_id");
		const before = families();
		assert.deepEqual(before, [
			{ id: 101, type: "running", family: "running", sport: "running" },
			{ id: 102, type: "road_biking", family: "cycling", sport: "cycling" },
		]);

		const r = t.sync("types-error");
		assert.equal(r.code, 1, r.all);
		assert.match(r.out, /^  FAILED steps: snapshots$/m);
		assert.match(r.out, /^  snapshots +requests +4 +written +3 +changed +\d+ +errors 1 +\(unexpected answer shape, nothing stored: activity_types\)$/m, "the other three snapshots were taken");
		assert.match(r.out, /snapshots\/activity_types: unexpected answer shape \(.*\), nothing stored/);
		assert.doesNotMatch(r.out, /stopped early/);
		assert.match(r.out, /^  activity_list +requests +\d+ +written +2 /m, "the steps after it ran");
		assert.deepEqual(families(), before, "a ride is still cycling: the family comes from the list of the healthy run");
		assert.deepEqual(t.query("SELECT count(*) AS n, sum(payload LIKE '%ServiceUnavailable%') AS errors FROM snapshot WHERE dataset = 'activity_types'"), [{ n: 1, errors: 0 }]);
		assert.match(t.cli(["status"]).out, /^WARNING: .*the newest run: these steps failed: snapshots\.$/m);
	});
});

describe("sync through the command line: flags and interrupts", () => {
	it("--only runs the steps named and no other, and such a run is not the complete sync status waits for", () => {
		const t = archive();
		const r = t.sync("healthy", "--only", "snapshots,sleep");
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(r.steps, ["snapshots", "sleep"]);
		assert.match(t.cli(["status"]).out, /^WARNING: the archive has had no complete sync yet, only runs limited with --only\.$/m);

		const whole = t.sync();
		assert.equal(whole.code, 0, whole.all);
		assert.deepEqual(whole.steps, ALL_STEPS, "left to itself a run goes through every step");
		assert.doesNotMatch(t.cli(["status"]).all, /WARNING/);
	});

	it("--only that names no step is refused, and a command line that is refused leaves no folder behind", () => {
		const dir = join(tempDir(), "not-there-yet");
		// Taken as "no steps", such a run would ask nothing, end well and pass for a sync.
		for (const only of [",", " , "]) {
			const r = run(["sync", "--interval-ms", "1", "--only", only, "--data", dir]);
			assert.equal(r.code, 1, r.all);
			assert.match(r.err, /^error: --only names no step\. Steps: snapshots, activity_list, /);
		}
		for (const bad of [["--only", "sleep,naps"], ["--budget", "0"], ["--history-start", "yesterday"]]) {
			const r = run(["sync", "--interval-ms", "1", ...bad, "--data", dir]);
			assert.equal(r.code, 1, `${bad.join(" ")}\n${r.all}`);
		}
		assert.ok(!existsSync(dir), "the folder is made only once the command line is understood");
		assert.equal(run(["sync", "--interval-ms", "1", "--only", "snapshots", "--data", dir]).code, 0);
		assert.ok(existsSync(join(dir, "garmin.sqlite")));
	});

	it("a run with --only that goes well after a run that failed does not clear the warning: status still names the failed run", () => {
		const t = archive();
		assert.equal(t.sync("broken-endpoint").code, 1);
		const warning = /^WARNING: .*no good sync yet; the newest run: these steps failed: hrv_summary\.$/m;
		assert.match(t.cli(["status"]).out, warning);

		const partial = t.sync("healthy", "--only", "snapshots,activity_list");
		assert.equal(partial.code, 0, partial.all);
		assert.deepEqual(partial.steps, ["snapshots", "activity_list"]);
		const status = t.cli(["status"]);
		// The failed run is no longer the newest one, and the warning says so.
		const still = /^WARNING: .*no good sync yet; the last run before those limited with --only \(a complete sync clears this\): these steps failed: hrv_summary\.$/m;
		assert.match(status.out, still);
		assert.doesNotMatch(status.out, /last good sync/, "the partial run is not a good sync of the archive either");
		assert.match(t.cli(["query", "SELECT 1 AS one"]).err, still, "query warns the same way");

		assert.equal(t.sync().code, 0);
		assert.doesNotMatch(t.cli(["status"]).all, /WARNING/, "a complete good run clears it");
	});

	it("a run with --only that fails counts like any failed run: status warns after it, until its steps have gone well again", () => {
		const t = archive();
		assert.equal(t.sync().code, 0);
		const failed = t.sync("broken-endpoint", "--only", "hrv_summary");
		assert.equal(failed.code, 1, failed.all);
		assert.deepEqual(failed.steps, ["hrv_summary"]);
		assert.match(t.cli(["status"]).out, /^WARNING: .*last good sync .*; the newest run: these steps failed: hrv_summary\.$/m);

		// A run of another step does not mend it; the same step, going well, does: it was the whole of that run.
		assert.equal(t.sync("healthy", "--only", "sleep").code, 0);
		assert.match(t.cli(["status"]).out, /^WARNING: .*; the last run before those limited with --only \(a complete sync clears this\): these steps failed: hrv_summary\.$/m);
		assert.equal(t.sync("healthy", "--only", "hrv_summary").code, 0);
		assert.doesNotMatch(t.cli(["status"]).all, /WARNING/);
	});

	it("--once-a-day does nothing once a complete run has done its job today, and runs when there was none: none at all, only a limited one, or one that failed", () => {
		const fresh = archive();
		assert.match(fresh.sync("healthy", "--once-a-day").out, /run 1: today/, "an archive that does not exist yet");
		const again = fresh.sync("healthy", "--once-a-day");
		assert.equal(again.code, 0, again.all);
		assert.match(again.out, /run 1 already did today's complete sync; nothing to do/);
		assert.deepEqual(fresh.query("SELECT count(*) AS n FROM run"), [{ n: 1 }], "and no run row for it");
		assert.ok(!existsSync(fresh.lock), "the lock is released");
		assert.match(fresh.sync().out, /run 2: today/, "without the switch a run is a run");

		const limited = archive();
		assert.equal(limited.sync("healthy", "--only", "activity_list").code, 0);
		assert.match(limited.sync("healthy", "--once-a-day").out, /run 2: today/, "a limited run is not today's complete sync");

		const failed = archive();
		assert.equal(failed.sync("broken-endpoint", "--once-a-day").code, 1);
		const retry = failed.sync("healthy", "--once-a-day");
		assert.equal(retry.code, 0, retry.all);
		assert.match(retry.out, /run 2: today/, "the morning's failed run is tried again");

		const both = failed.sync("healthy", "--once-a-day", "--only", "sleep");
		assert.equal(both.code, 1);
		assert.match(both.err, /--once-a-day is for the complete daily sync: it does not go with --only/);
	});

	it("--history-start pins the first day, an ordinary run keeps the pin, and auto lifts it", () => {
		const t = archive();
		// Earlier than the 30 days before the earliest activity that the program works out by itself.
		const pin = addDays(profileDay(), -60);
		const pinned = t.sync("healthy", "--history-start", pin);
		assert.equal(pinned.code, 0, pinned.all);
		assert.ok(pinned.out.includes(`history from ${pin} (pinned)`), pinned.all);
		const kept = t.sync();
		assert.ok(kept.out.includes(`history from ${pin} (pinned)`), `an ordinary run keeps the pin\n${kept.all}`);

		const lifted = t.sync("healthy", "--history-start", "auto");
		assert.equal(lifted.code, 0, lifted.all);
		const earliest = String(t.query("SELECT min(substr(start_local, 1, 10)) AS day FROM activity")[0]!.day);
		assert.match(lifted.out, new RegExp(`history from ${addDays(earliest, -30)}, `), "back to 30 days before the earliest activity");
		assert.doesNotMatch(lifted.out, /pinned/);
		assert.doesNotMatch(t.sync().out, /pinned/, "and it stays lifted");
	});

	for (const whose of ["its own", "no longer its own"]) {
		it(`an interrupt ends the run with exit code 130 and leaves a lock that is ${whose} ${whose === "its own" ? "removed" : "alone"}`, async () => {
			const t = archive();
			const child = spawn(process.execPath, t.argv(["sync", "--interval-ms", "1"]), { env: env("stuck"), stdio: ["ignore", "pipe", "pipe"] });
			cleanups.push(() => child.kill("SIGKILL")); // whatever happens below, it does not outlive the test
			let out = "";
			child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
			child.stderr.setEncoding("utf8").on("data", (chunk) => (out += chunk));
			const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
			// The database is opened after the lock is taken and the handlers are in place, and the
			// first data request never comes back: from then on the run sits there until it is told to stop.
			for (let i = 0; i < 800 && !existsSync(join(t.dir, "garmin.sqlite")) && child.exitCode === null; i++) await pause(25);
			assert.ok(existsSync(join(t.dir, "garmin.sqlite")), `the run got as far as opening the archive\n${out}`);
			const mine = readFileSync(t.lock, "utf8");
			assert.match(mine, new RegExp(`^${child.pid} `), "the running sync holds the lock");
			const foreign = "1 Thu Jan 1 00:00:00 1970";
			if (whose !== "its own") writeFileSync(t.lock, foreign);
			child.kill("SIGTERM");
			assert.equal(await ended, 130, out);
			assert.match(out, /interrupted by SIGTERM; the next run continues from here/);
			if (whose === "its own") assert.ok(!existsSync(t.lock), "its own lock is removed");
			else assert.equal(readFileSync(t.lock, "utf8"), foreign, "a lock that has become another's is left alone");
			if (whose === "its own") {
				// What the message promises: the next run starts without being told anything.
				const next = t.sync();
				assert.equal(next.code, 0, next.all);
				assert.match(next.out, /run 2: /);
				assert.match(next.out, /nothing left to fetch/);
			}
		});
	}
});

describe("the fence around the tests", () => {
	it("with GARMIN_ARCHIVE_ONLY_UNDER set, no command works on a folder outside it, and sync creates nothing there", () => {
		const base = tempDir();
		const fence = { GARMIN_ARCHIVE_ONLY_UNDER: join(base, "inside") };
		const outside = join(base, "outside");
		const refused = new RegExp(`^error: refusing to work on an archive outside .*inside: .*outside$`, "m");
		const sync = run(["sync", "--interval-ms", "1", "--data", outside], "healthy", fence);
		assert.equal(sync.code, 1, sync.all);
		assert.match(sync.err, refused);
		assert.ok(!existsSync(outside), "not even the folder");

		// An archive that exists outside the fence is not read either.
		assert.equal(run(["sync", "--interval-ms", "1", "--data", outside]).code, 0);
		for (const args of [["status"], ["schema"], ["query", "SELECT 1 AS one"], ["sync", "--interval-ms", "1"]]) {
			const r = run([...args, "--data", outside], "healthy", fence);
			assert.equal(r.code, 1, `${args.join(" ")}\n${r.all}`);
			assert.match(r.err, refused, args.join(" "));
			assert.equal(r.out, "", args.join(" "));
		}
		// A folder whose name only begins like the fence is outside it.
		const beside = run(["status", "--data", join(base, "inside-too")], "healthy", fence);
		assert.match(beside.err, /refusing to work on an archive outside/);
		// Inside the fence the program works as ever.
		const inside = run(["sync", "--interval-ms", "1", "--data", join(base, "inside", "archive")], "healthy", fence);
		assert.equal(inside.code, 0, inside.all);
	});
});

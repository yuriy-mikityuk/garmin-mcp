// Command line for the archive. Use it through bin/archive, which finds a Node
// new enough to run it:
//
//   bin/archive sync
//   bin/archive status
//   bin/archive schema
//   bin/archive query "SELECT ..."
//   bin/archive backup [<folder>]
//
// Only `sync` talks to Garmin and needs GARMIN_API_KEY in the environment.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBackup, STALE_AFTER_DAYS } from "./backup.ts";
import { collectDashboard, fetchPlans, readEeg, readExclusions, renderDashboard } from "./dashboard.ts";
import { readWakeGoals } from "./sleep-regime.ts";
import { type Group, IcuStop, runUpload } from "./intervals-upload.ts";
import { ALL_STEPS } from "./datasets.ts";
import { DB_FILE, freshness, getMeta, goodCompleteRunOn, insideFence, openArchive, viewsOf } from "./db.ts";
import { type ImportSummary, runImport } from "./imports.ts";
import type { GarminLike } from "./pacer.ts";
import { notGivenCounts, pendingCounts, type RunSummary, runSync } from "./sync.ts";
import { bigIntsWhole, isDay, oneLine, todayIn } from "./util.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA = resolve(HERE, "..", "data");

const USAGE = `usage (through bin/archive, which finds a Node new enough to run this):
  bin/archive sync   [--budget N] [--interval-ms N] [--only step,step] [--history-start YYYY-MM-DD|auto] [--wait SECONDS] [--once-a-day]
  bin/archive status
  bin/archive schema
  bin/archive query "<one SELECT statement>" [--max-rows N] [--full]
  bin/archive import <zip>     a Garmin account export or a Strava archive, as downloaded
  bin/archive backup [<folder>]   a copy on another disk: give the folder once, then the daily job keeps it
  bin/archive upload-intervals [--skip breathing,yoga] [--source garmin|strava] [--limit N] [--keys k,k] [--except k,k] [--go]
                               the archive's history to intervals.icu; without --go only the plan
  bin/archive dashboard [--offline] [--open]
                               one page with charts, written as dashboard.html into the data folder;
                               asks intervals.icu for the next 7 days' plan unless --offline
every command also takes --data DIR

steps: ${ALL_STEPS.join(", ")}`;

/** Options that take a value, and switches that do not. Anything else is refused. */
const VALUE_OPTIONS = ["data", "wait", "budget", "interval-ms", "only", "history-start", "max-rows", "skip", "source", "limit", "keys", "except"];
const SWITCHES = ["full", "go", "offline", "open", "once-a-day"];

/**
 * Splits the command line into options and the rest. Both `--name value` and `--name=value` work.
 * An unknown option, or one without its value, is an error: guessing would run the command with
 * something other than what was typed (the default archive instead of --data, say).
 */
export function parseArgs(argv: string[]) {
	const flags: Record<string, string> = {};
	const rest: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		// Only what is written like an option is one. A SQL statement may begin with a "--" comment,
		// and whatever runs over several lines is a statement, never an option.
		if (!/^--[a-z][a-z-]*(=|$)/.test(a) || /[\r\n]/.test(a)) {
			rest.push(a);
			continue;
		}
		const eq = a.indexOf("=");
		const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
		let value = eq === -1 ? undefined : a.slice(eq + 1);
		if (SWITCHES.includes(name)) {
			if (value === undefined && (argv[i + 1] === "true" || argv[i + 1] === "false")) value = argv[++i];
			if (value !== undefined && value !== "true" && value !== "false") throw new Error(`--${name} is a switch: it takes no value but true or false`);
			flags[name] = value ?? "true";
		} else if (VALUE_OPTIONS.includes(name)) {
			if (value === undefined) value = argv[++i];
			if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`--${name} needs a value`);
			flags[name] = value;
		} else {
			throw new Error(`unknown option --${name}`);
		}
	}
	return { flags, rest };
}

function positiveInt(v: string | undefined, name: string): number | undefined {
	if (v === undefined) return undefined;
	const n = Number(v);
	if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`--${name} must be a positive whole number`);
	return n;
}

/** Local wall-clock time for log lines, as YYYY-MM-DD HH:MM:SS. */
const stamp = () => new Date().toLocaleString("sv-SE");

/** The key is missing or malformed: reported like a refused key (exit code 2). */
class KeyProblem extends Error {}

/**
 * What the exit code of `sync` says, for the wrapper that turns it into a notification.
 * 2: the key was refused or is missing. 1: something needs a look (requests kept failing, a step
 * failed, Garmin throttled the key). 0: the run did its job; a spent budget is a normal end.
 */
export function exitCodeOf(s: Pick<RunSummary, "stoppedReason" | "failedSteps">): number {
	if (s.stoppedReason === "auth") return 2;
	return s.stoppedReason === "too_many_failures" || s.stoppedReason === "rate_limited" || s.failedSteps.length ? 1 : 0;
}

// ---- one sync at a time ---------------------------------------------------

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * When the process with this PID started, as `ps` prints it; "" when there is no such process,
 * undefined when `ps` could not be run at all (which says nothing about the process).
 */
function startedAt(pid: number): string | undefined {
	// By its full path, and with one locale and one time zone, so the daily job and a terminal read
	// the same text for the same process whatever their own environment is. `ps` gets nothing else of it.
	const r = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" } });
	if (r.error || r.status === null) return undefined;
	return r.status === 0 ? r.stdout.trim().replace(/\s+/g, " ") : "";
}

/**
 * What a lock file holds: the PID and when that process started. A PID alone is not enough,
 * because the system hands the same number to another process later; the pair names one process
 * for as long as it lives, however long a run takes or the computer sleeps.
 */
export const lockToken = (pid: number = process.pid) => `${pid} ${startedAt(pid) || "?"}`;

/** Who holds the lock: a PID, "someone" (a lock being written this moment), or undefined when nobody does. */
export function lockHolder(file: string): number | "someone" | undefined {
	let text: string;
	let ageMs: number;
	try {
		text = readFileSync(file, "utf8").trim();
		ageMs = Date.now() - statSync(file).mtimeMs;
	} catch {
		return undefined; // no lock
	}
	const m = text.match(/^(\d+) (.+)$/);
	// Not a complete lock: either another start is writing it right now, or it is debris.
	if (!m) return ageMs < 10_000 ? "someone" : undefined;
	const pid = Number(m[1]);
	// The start time tells the holder from a later process with the same number. Where it cannot be
	// read, by the holder then or by this process now, a live process with that number keeps the lock.
	const started = m[2] === "?" ? undefined : startedAt(pid);
	if (started === undefined) return alive(pid) ? pid : undefined;
	return started === m[2] ? pid : undefined;
}

/**
 * Takes the lock, or returns undefined when a live sync holds it. A lock left by a process that is
 * gone is cleared. (Two starts clearing the same dead lock in the same instant could both get
 * through; the database stays correct then, only Garmin would see two runs at once.)
 */
function takeLock(file: string): string | undefined {
	const mine = lockToken();
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
			return mine;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		if (lockHolder(file) !== undefined) return undefined;
		rmSync(file, { force: true });
	}
	return undefined;
}

/** takeLock, tried again every 5 s for up to `seconds` while another process holds the lock. */
async function takeLockWithin(file: string, seconds: number, onWait: () => void): Promise<string | undefined> {
	const until = Date.now() + seconds * 1000;
	let mine = takeLock(file);
	if (!mine && seconds > 0) onWait();
	while (!mine && Date.now() < until) {
		await new Promise((r) => setTimeout(r, 5000));
		mine = takeLock(file);
	}
	return mine;
}

/** Removes the lock only while it is still this process's own. */
function releaseLock(file: string, mine: string): void {
	try {
		if (readFileSync(file, "utf8").trim() === mine) rmSync(file, { force: true });
	} catch {
		// Already gone.
	}
}

// ---- commands -------------------------------------------------------------

async function makeClient(): Promise<GarminLike> {
	const key = process.env.GARMIN_API_KEY?.trim();
	if (!key) throw new KeyProblem("GARMIN_API_KEY is not set. bin/archive takes it from .env when sync is the first word after it; otherwise run with --env-file pointing at that file.");
	// A key goes into an HTTP header: refuse anything that is not plain printable ASCII, without showing it.
	if (!/^[\x21-\x7e]+$/.test(key)) throw new KeyProblem("GARMIN_API_KEY contains spaces or characters a key cannot have. Check the line in .env (no quotes, nothing after the key).");
	// A pinned copy of the audited client (see src/vendor): the key is only ever sent to Garmin.
	const { GarminClient } = await import("./vendor/garmin.ts");
	const { MemoryKV } = await import("./vendor/memory-kv.ts");
	// The bearer token lives in memory for this run only; nothing is cached by the client.
	return new GarminClient({ apiKey: key, kv: new MemoryKV() }) as GarminLike;
}

async function sync(flags: Record<string, string>, dataDir: string): Promise<number> {
	insideFence(dataDir);
	process.umask(0o077);
	const only = flags.only ? flags.only.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
	if (only && !only.length) throw new Error(`--only names no step. Steps: ${ALL_STEPS.join(", ")}`);
	for (const s of only ?? []) if (!ALL_STEPS.includes(s)) throw new Error(`unknown step "${s}". Steps: ${ALL_STEPS.join(", ")}`);
	const historyStart = flags["history-start"];
	if (historyStart !== undefined && historyStart !== "auto" && !isDay(historyStart)) throw new Error("--history-start must be YYYY-MM-DD or auto");
	const budget = positiveInt(flags.budget, "budget");
	const minIntervalMs = positiveInt(flags["interval-ms"], "interval-ms");
	// --wait N (the daily job): a short run that holds the lock (the hourly one, both started at once
	// after a wake) is waited for, up to N seconds, instead of the day's run being given up.
	const wait = positiveInt(flags.wait, "wait") ?? 0;
	// --once-a-day (the daily job, started at more than one time of day and at login): nothing to do
	// once a complete run has done its job today, so a morning run that failed is tried again later
	// and one that went well is not repeated.
	const onceADay = flags["once-a-day"] !== undefined && flags["once-a-day"] !== "false";
	if (onceADay && only) throw new Error("--once-a-day is for the complete daily sync: it does not go with --only");

	mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	const lock = join(dataDir, "sync.lock");
	const mine = await takeLockWithin(lock, wait, () => console.log(`${stamp()} another sync is running; waiting up to ${wait} s for it`));
	if (!mine) {
		console.log(`${stamp()} another sync is running; nothing to do`);
		return 0;
	}
	const release = () => releaseLock(lock, mine);
	// Asked under the lock: a run that was still going when this one started has finished by now.
	if (onceADay && existsSync(join(dataDir, DB_FILE))) {
		let done: number | undefined;
		try {
			const ro = openArchive(dataDir, { readOnly: true });
			try {
				done = goodCompleteRunOn(ro, todayIn(getMeta(ro, "time_zone"), new Date()));
			} finally {
				ro.close();
			}
		} catch (err) {
			release();
			throw err;
		}
		if (done !== undefined) {
			release();
			console.log(`${stamp()} run ${done} already did today's complete sync; nothing to do`);
			return 0;
		}
	}
	let openDb: ReturnType<typeof openArchive> | undefined;
	const onSignal = (sig: NodeJS.Signals) => {
		// Signals arrive between requests, never inside a transaction: closing here is safe and
		// leaves the database file complete.
		try {
			openDb?.close();
		} catch {
			// Already closed.
		}
		release();
		console.log(`${stamp()} interrupted by ${sig}; the next run continues from here`);
		process.exit(130);
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		const client = await makeClient();
		const db = openArchive(dataDir);
		openDb = db;
		try {
			const summary = await runSync({ db, client, dataDir, budget, minIntervalMs, only, historyStart, log: (line) => console.log(`${stamp()} ${line}`) });
			const retried = summary.retriedAttempts ? ` (${summary.retriedAttempts} attempts met a server error or timeout and were retried)` : "";
			console.log(
				`${stamp()} run ${summary.runId}: today ${summary.today}, history from ${summary.historyStart}${summary.historyStartPinned ? " (pinned)" : ""}, ${summary.requests} requests, ${summary.errors} errors${retried}`,
			);
			for (const [name, s] of Object.entries(summary.steps)) {
				const empty = s.emptyAnswers ? `  empty answers ${s.emptyAnswers}` : "";
				console.log(`  ${name.padEnd(18)} requests ${String(s.requests).padStart(4)}  written ${String(s.written).padStart(5)}  changed ${String(s.changed).padStart(5)}  errors ${s.errors}${empty}${s.note ? `  (${s.note})` : ""}`);
			}
			const left = Object.entries(summary.pending).filter(([, n]) => n > 0);
			console.log(left.length ? `  still to fetch: ${left.map(([k, n]) => `${k} ${n}`).join(", ")}` : "  nothing left to fetch");
			if (summary.stoppedReason) console.log(`  stopped early: ${summary.stoppedReason}. ${summary.stopMessage ?? ""}`);
			if (summary.failedSteps.length) console.log(`  FAILED steps: ${summary.failedSteps.join(", ")}`);
			return exitCodeOf(summary);
		} finally {
			// Fold the write-ahead log back in, so the one database file is complete between runs.
			try {
				db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			} catch {
				// A reader had it open: the next run does it.
			}
			openDb = undefined;
			db.close();
		}
	} finally {
		release();
	}
}

/** One line per kind of export that was imported: when, and how much it brought. */
function importLines(db: ReturnType<typeof openArchive>): string[] {
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'import_run'").get()) return [];
	const runs = db.prepare("SELECT source, max(finished_at) AS at, count(*) AS n FROM import_run WHERE finished_at IS NOT NULL GROUP BY source ORDER BY source").all() as { source: string; at: string; n: number }[];
	const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
	return runs.map((r) => {
		const what =
			r.source === "strava_export"
				? `${count("SELECT count(*) AS n FROM strava_activity")} activities, ${count("SELECT count(*) AS n FROM strava_activity WHERE garmin_activity_id IS NULL")} of them only in Strava`
				: `${count("SELECT count(*) AS n FROM export_record WHERE source = 'garmin_export'")} records, ${count("SELECT count(*) AS n FROM export_file WHERE source = 'garmin_export'")} files from the watch`;
		return `imported ${r.source.replace("_", " ")}: ${what} (last import ${r.at.slice(0, 10)})`;
	});
}

/**
 * Imports an account export (Garmin's or Strava's zip). It writes to the database, so it takes
 * the same lock as the sync: the two never run at once.
 */
function importExport(file: string | undefined, dataDir: string): number {
	if (!file) throw new Error("give the export as it was downloaded: bin/archive import ~/Downloads/export.zip");
	insideFence(dataDir);
	// Before anything is created: a mistyped path must not leave a new, empty archive behind.
	if (!existsSync(resolve(file)) || !statSync(resolve(file)).isFile()) throw new Error(`there is no file at ${resolve(file)}`);
	process.umask(0o077);
	mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	const lock = join(dataDir, "sync.lock");
	const mine = takeLock(lock);
	if (!mine) {
		console.log("a sync or another import is running; try again when it has finished");
		return 1;
	}
	try {
		const db = openArchive(dataDir);
		try {
			printImport(runImport({ db, dataDir, file: resolve(file), log: (line) => console.log(line) }));
			return 0;
		} finally {
			try {
				db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			} catch {
				// A reader had it open: the next run does it.
			}
			db.close();
		}
	} finally {
		releaseLock(lock, mine);
	}
}

/**
 * Makes the copy on another disk (src/backup.ts). It reads the whole database and writes the
 * archive's meta, so it takes the lock like the sync and the import. Exit code 1 when it fails, and
 * when the disk has been away for a week or more: the daily job turns that into a notification.
 * The daily call has no folder: with no archive yet, or while the lock is held, it says so and
 * exits 0. A folder given then is refused instead, since it would not be remembered.
 */
function backup(folder: string | undefined, dataDir: string): number {
	// An empty word (a variable that was empty) is no folder, not the current one.
	if (folder !== undefined && !folder.trim()) throw new Error("give the folder of the copy: bin/archive backup /Volumes/Disk/garmin-archive");
	insideFence(dataDir);
	const file = join(dataDir, DB_FILE);
	if (!existsSync(file)) {
		// The daily job after a sync that stopped before it made the archive: nothing to copy, and no
		// failed copy to tell of (that sync has its own notification).
		if (folder === undefined) {
			console.log(`${stamp()} there is no archive at ${file} yet; nothing to copy`);
			return 0;
		}
		throw new Error(`There is no archive at ${file} yet. Run the sync first.`);
	}
	process.umask(0o077);
	const lock = join(dataDir, "sync.lock");
	const mine = takeLock(lock);
	if (!mine) {
		if (folder !== undefined) throw new Error("a sync or an import is running; nothing was done. Give the folder again when it has finished");
		console.log(`${stamp()} a sync or an import is running; the copy waits for the next run`);
		return 0;
	}
	try {
		const db = openArchive(dataDir);
		try {
			const s = runBackup({ db, dataDir, dir: folder });
			const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
			if (s.outcome === "unset") {
				console.log(`${stamp()} no copy on another disk is set up (bin/archive backup <folder> sets one)`);
			} else if (s.outcome === "away") {
				const last = s.lastAt ? `the last copy was made ${s.lastAt}` : "no copy has been made yet";
				console.log(`${stamp()} copy skipped: ${s.dir} is not there (is the disk connected?); ${last}`);
				if (s.stale) console.log(s.lastAt ? `  that is ${STALE_AFTER_DAYS} days or more ago: connect the disk so the copy can catch up` : "  connect the disk so the first copy can be made");
			} else {
				console.log(`${stamp()} copy in ${s.dir}: database ${mb(s.databaseBytes)} MB, checked; files ${s.files.copied} new or changed (${mb(s.files.bytes)} MB), ${s.files.there} already there`);
			}
			return s.stale ? 1 : 0;
		} finally {
			try {
				db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			} catch {
				// A reader had it open: the next run does it.
			}
			db.close();
		}
	} finally {
		releaseLock(lock, mine);
	}
}

/**
 * The archive's history to intervals.icu (src/intervals-upload.ts). Without --go it only shows what
 * would be sent, after asking intervals.icu what it has. It takes the lock, so it never runs while a
 * sync or an import changes the archive.
 */
async function uploadIntervals(flags: Record<string, string>, dataDir: string): Promise<number> {
	const groups: Group[] = ["training", "yoga", "breathing"];
	const skip = (flags.skip ?? "").split(",").map((g) => g.trim()).filter(Boolean) as Group[];
	for (const g of skip) if (!groups.includes(g)) throw new Error(`--skip takes ${groups.join(", ")}`);
	const source = flags.source as "garmin" | "strava" | undefined;
	if (source !== undefined && source !== "garmin" && source !== "strava") throw new Error("--source takes garmin or strava");
	const limit = positiveInt(flags.limit, "limit");
	const keyList = (name: "keys" | "except") => {
		const list = flags[name]?.split(",").map((k) => k.trim()).filter(Boolean);
		if (list) for (const k of list) if (!/^(garmin|strava):\d+$/.test(k)) throw new Error(`--${name} takes garmin:<id> or strava:<id>, not ${k.slice(0, 40)}`);
		return list;
	};
	const keys = keyList("keys");
	const except = keyList("except");
	const go = flags.go !== undefined && flags.go !== "false";
	insideFence(dataDir);
	if (!existsSync(join(dataDir, DB_FILE))) throw new Error(`There is no archive at ${join(dataDir, DB_FILE)} yet. Run the sync first.`);
	process.umask(0o077);
	const lock = join(dataDir, "sync.lock");
	const mine = takeLock(lock);
	if (!mine) throw new Error("a sync or an import is running; try again when it has finished");
	try {
		const db = openArchive(dataDir, { readOnly: true });
		// Ctrl-C (or TERM) stops between two uploads, so the one under way still gets its log line. A
		// second one stops at once.
		let stopReason: string | undefined;
		const onSignal = (sig: NodeJS.Signals) => {
			if (stopReason) {
				console.log(`${stamp()} ${sig} again: stopped at once; the upload under way may be missing from the log, the next run finds it in intervals.icu`);
				db.close();
				releaseLock(lock, mine);
				process.exit(130);
			}
			stopReason = `interrupted by ${sig}`;
			console.log(`${stamp()} ${sig}: stopping after the upload under way (send it again to stop at once)`);
		};
		if (go) {
			process.on("SIGINT", onSignal);
			process.on("SIGTERM", onSignal);
		}
		try {
			const s = await runUpload({
				db,
				dataDir,
				apiKey: process.env.INTERVALS_API_KEY ?? "",
				athleteId: process.env.INTERVALS_ATHLETE_ID ?? "",
				go,
				skip,
				source,
				limit,
				keys,
				except,
				log: (line) => console.log(`${stamp()} ${oneLine(line)}`),
				stopNow: () => stopReason,
			});
			const todo = limit !== undefined ? s.todo.slice(0, limit) : s.todo;
			// With --go: what was really sent, which is less than the plan when the run stopped early.
			const shown = go ? todo.slice(0, s.sent) : todo;
			const count = (src: string) => shown.filter((i) => i.source === src).length;
			console.log(`in the archive: ${Object.entries(s.byGroup).map(([k, n]) => `${k} ${n}`).join(", ")}`);
			console.log(`passed over: ${s.skipped.logged} uploaded before (log), ${s.skipped.present} already in intervals.icu, ${s.skipped.excluded} left out by --skip/--source/--keys, ${s.skipped.leftOut} left out for good (--except), ${s.skipped.noTrack} with no track in the file`);
			console.log(`${go ? "sent" : "to send"}: ${shown.length}${shown.length < todo.length ? ` of ${todo.length}` : ""} (garmin ${count("garmin")}, strava ${count("strava")})${shown.length ? `, from ${shown[0]!.start.slice(0, 10)} to ${shown.at(-1)!.start.slice(0, 10)}` : ""}`);
			if (!go) {
				const asFit = todo.filter((i) => i.payload().pauses).length;
				if (asFit) console.log(`  ${asFit} GPX files from the Strava app go as FIT with their pauses cut`);
				for (const i of todo.slice(0, 5)) console.log(oneLine(`  ${i.start} ${i.key} ${i.sourceType}${i.icuType ? ` -> ${i.icuType}` : ""} "${i.name}" ${i.payload().fileName}`));
				if (todo.length > 5) console.log(`  ... and ${todo.length - 5} more`);
				console.log("nothing was sent; add --go to upload");
				return 0;
			}
			console.log(`uploaded ${s.uploaded} new, ${s.duplicates} intervals.icu had already, ${s.failed} failed, types set ${s.typesSet}${s.typesMissed ? `, types not set ${s.typesMissed}` : ""}${s.stoppedBy ? `; stopped: ${s.stoppedBy}` : ""}`);
			return s.stoppedBy || s.failed || s.typesMissed ? 1 : 0;
		} catch (err) {
			if (err instanceof IcuStop) throw new Error(err.message);
			throw err;
		} finally {
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
			db.close();
		}
	} finally {
		releaseLock(lock, mine);
	}
}

/**
 * The dashboard (src/dashboard.ts), written as dashboard.html into the data folder. It only reads the
 * archive. The one request it makes is to intervals.icu for the planned workouts, and only with the key.
 */
async function dashboard(flags: Record<string, string>, dataDir: string): Promise<number> {
	const offline = flags.offline !== undefined && flags.offline !== "false";
	const open = flags.open !== undefined && flags.open !== "false";
	const db = openArchive(dataDir, { readOnly: true });
	let data: ReturnType<typeof collectDashboard>;
	try {
		// Activities the owner does not count (a flight, a second record of one ride), one key per line.
		const exclude = readExclusions(join(dataDir, "dashboard-exclude"));
		// The wake-up goals, one "YYYY-MM-DD HH:MM" per line: from that day on, up by that time.
		const wakeGoals = readWakeGoals(join(dataDir, "wake-goals"));
		data = collectDashboard(db, { syncRunning: lockHolder(join(dataDir, "sync.lock")) !== undefined, exclude, wakeGoals });
	} finally {
		db.close();
	}
	data.plans = offline
		? { state: "off", note: "планы не запрашивались (--offline)", items: [] }
		: await fetchPlans({ apiKey: process.env.INTERVALS_API_KEY, athleteId: process.env.INTERVALS_ATHLETE_ID, today: data.today });
	// The Muse headband's recordings made with REMind (remind-eeg), when .env names its data folder.
	data.eeg = readEeg(process.env.REMIND_DATA_DIR || undefined, data.timeZone, data.today);
	const html = renderDashboard(data);
	// Health data: the page is the owner's alone, and never half written.
	process.umask(0o077);
	const out = join(dataDir, "dashboard.html");
	const tmp = `${out}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, html, { mode: 0o600 });
		renameSync(tmp, out);
		chmodSync(out, 0o600);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
	// A run killed between the write and the rename leaves its half page behind: clear those of runs that are gone.
	for (const name of readdirSync(dataDir)) {
		const pid = Number(/^dashboard\.html\.(\d+)\.tmp$/.exec(name)?.[1]);
		if (pid && pid !== process.pid && !alive(pid)) rmSync(join(dataDir, name), { force: true });
	}
	const plans = data.plans.state === "ok" ? `${data.plans.items.length} from intervals.icu` : data.plans.state === "off" ? "not asked" : `not received (${data.plans.note})`;
	console.log(`dashboard: ${out}`);
	console.log(oneLine(`  last night ${data.night?.day ?? "none"}, planned workouts ${plans}${data.warning ? `; ${data.warning}` : ""}`));
	if (open && spawnSync("/usr/bin/open", [out], { stdio: "ignore" }).status !== 0) console.log("  could not open it; open the file in a browser");
	return 0;
}

function printImport(s: ImportSummary): void {
	// Names out of the zip are printed; a line break or an escape in one must not reach the terminal.
	const say = (line: string) => console.log(oneLine(line));
	say(`import ${s.runId}: ${s.source.replace("_", " ")} from ${s.fileName}, kept as ${s.keptAs}`);
	const kinds = Object.entries(s.records).sort((a, b) => b[1].seen - a[1].seen);
	const seen = kinds.reduce((n, [, c]) => n + c.seen, 0);
	const added = kinds.reduce((n, [, c]) => n + c.added, 0);
	say(`  records: ${seen} read, ${added} new (${kinds.map(([k, c]) => `${k} ${c.seen}`).join(", ")})`);
	say(`  files indexed: ${s.files.seen}, ${s.files.added} new (${Object.entries(s.files.byKind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(", ")})`);
	if (s.strava) say(`  activities: ${s.strava.activities}, ${s.strava.added} new, ${s.strava.changed} changed`);
	for (const c of s.checks) say(`  ${c}`);
	const left = Object.entries(s.leftInZip);
	if (left.length) say(`  left in the zip, not imported: ${left.map(([k, n]) => (n > 1 ? `${k} (${n})` : k)).join(", ")}`);
}

/** Freshness of the archive, knowing whether a sync is at work this very moment. */
function freshNow(db: ReturnType<typeof openArchive>, dataDir: string) {
	const running = lockHolder(join(dataDir, "sync.lock")) !== undefined;
	return { running, fresh: freshness(db, new Date(), 36, running) };
}

function status(dataDir: string): number {
	const db = openArchive(dataDir, { readOnly: true });
	try {
		const file = join(dataDir, DB_FILE);
		const { running, fresh } = freshNow(db, dataDir);
		if (fresh.warning) console.log(fresh.warning);
		if (running) console.log("a sync is running right now; the numbers below are still moving");
		console.log(`archive: ${file} (${(statSync(file).size / 1024 / 1024).toFixed(1)} MB)${fresh.lastGoodRun ? `, last good sync ${fresh.hoursSinceGoodRun} h ago` : ""}`);
		const a = db
			.prepare(
				"SELECT count(*) AS n, min(substr(start_local,1,10)) AS first, max(substr(start_local,1,10)) AS last, sum(file_status = 200) AS files, sum(detail_status = 200) AS details, sum(missing_since IS NOT NULL) AS missing, coalesce(sum(file_bytes),0) AS bytes FROM activity",
			)
			.get() as Record<string, number | string | null>;
		console.log(`activities: ${a.n} (${a.first ?? "-"} .. ${a.last ?? "-"}), files ${a.files ?? 0} (${(Number(a.bytes) / 1024 / 1024).toFixed(1)} MB), details ${a.details ?? 0}, gone from Garmin ${a.missing ?? 0}`);
		const historyStart = getMeta(db, "history_start") ?? "";
		const pinned = getMeta(db, "history_start_pinned") === "1";
		console.log(isDay(historyStart) ? `day data from ${historyStart}${pinned ? " (pinned with --history-start)" : " (30 days before the earliest activity)"}:` : "day data:");
		for (const r of db.prepare("SELECT * FROM v_coverage ORDER BY dataset").all() as Record<string, unknown>[]) {
			console.log(`  ${String(r.dataset).padEnd(14)} ${r.first_day_with_data ?? "-"} .. ${r.last_day_with_data ?? "-"}  days with data ${String(r.days_with_data).padStart(5)} of ${String(r.days_asked).padStart(5)} asked`);
		}
		console.log(`rows to query: ${["v_activities", "v_daily", "v_sleep", "v_hrv", "v_vo2max", "v_body_battery", "v_daily_extra"].map((v) => `${v} ${(db.prepare(`SELECT count(*) AS n FROM ${v}`).get() as { n: number }).n}`).join(", ")}`);
		if (isDay(historyStart)) {
			const today = todayIn(getMeta(db, "time_zone"));
			const left = Object.entries(pendingCounts(db, today, historyStart)).filter(([, n]) => n > 0);
			console.log(left.length ? `still to fetch: ${left.map(([k, n]) => `${k} ${n}`).join(", ")}` : "still to fetch: nothing");
		} else {
			console.log("still to fetch: not known yet (no run has listed the activities)");
		}
		for (const line of importLines(db)) console.log(line);
		const copyDir = getMeta(db, "backup_dir");
		if (copyDir) {
			const at = getMeta(db, "backup_at");
			const days = at ? Math.floor((Date.now() - Date.parse(at)) / (24 * 3600 * 1000)) : 0;
			console.log(`copy on another disk: ${copyDir}, ${at ? `last made ${at} (${days} days ago)` : "not made yet"}${existsSync(copyDir) ? "" : "; the folder is not there now"}`);
		}
		const notGiven = notGivenCounts(db);
		if (notGiven.files || notGiven.details) {
			console.log(`Garmin did not give: files ${notGiven.files}, details ${notGiven.details} (asked again, in the end once a week; sync.log names the activities)`);
		}
		console.log("last runs:");
		const lastRuns = db.prepare("SELECT id, started_at, finished_at, requests, errors, stopped_reason FROM run ORDER BY id DESC LIMIT 5").all() as Record<string, unknown>[];
		for (const [i, r] of lastRuns.entries()) {
			const unfinished = r.finished_at ? "" : running && i === 0 ? " (running now)" : " (did not finish)";
			console.log(`  #${r.id} ${r.started_at} requests ${r.requests ?? "?"} errors ${r.errors ?? "?"}${r.stopped_reason ? ` stopped: ${r.stopped_reason}` : ""}${unfinished}`);
		}
		return 0;
	} finally {
		db.close();
	}
}

function schema(dataDir: string): number {
	const db = openArchive(dataDir, { readOnly: true });
	try {
		console.log("Views to query (column names carry units):");
		for (const v of viewsOf(db)) {
			const cols = (db.prepare(`PRAGMA table_info(${v})`).all() as { name: string }[]).map((c) => c.name);
			if (/_samples$|_readings$/.test(v)) {
				// Views that unpack every reading of every day: counting them takes a while, so only the columns.
				console.log(`\n${v} (one row per reading)\n  ${cols.join(", ")}`);
				continue;
			}
			// How many rows have a value in each column: a column that is always empty means the
			// view reads a field Garmin does not send (any more).
			const counts = db.prepare(`SELECT count(*) AS "*", ${cols.map((c) => `count("${c}") AS "${c}"`).join(", ")} FROM ${v}`).get() as Record<string, number>;
			console.log(`\n${v} (${counts["*"]} rows)\n  ${cols.map((c) => `${c} ${counts[c]}`).join(", ")}`);
		}
		console.log("\nBase tables hold Garmin's answers verbatim as JSON: day_data(dataset, day, payload), activity(list_json, detail_json), snapshot(dataset, payload).");
		console.log(`Datasets in day_data: ${(db.prepare("SELECT DISTINCT dataset FROM day_data ORDER BY 1").all() as { dataset: string }[]).map((r) => r.dataset).join(", ")}`);
		return 0;
	} finally {
		db.close();
	}
}

/**
 * The statement without the contents of its string literals, quoted names and comments, to judge
 * its structure. Read in one pass from the left, the way SQLite reads it: whichever of them opens
 * first is taken whole, so a quote inside a comment opens nothing and a "--" inside a string
 * comments nothing out. A comment that is never closed runs to the end, as it does for SQLite.
 */
const bare = (sql: string) =>
	sql
		.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (m) =>
			m[0] === "-" || m[0] === "/" ? " " : m[0] === "[" ? "[]" : m[0]! + m[0]!,
		)
		.trim();

/** Runs one reading statement and prints the rows as JSON lines. A local convenience, not a security boundary. */
function query(sql: string | undefined, flags: Record<string, string>, dataDir: string): number {
	if (!sql?.trim()) throw new Error("give one SELECT statement in quotes");
	const shape = bare(sql);
	if (/;\s*\S/.test(shape)) throw new Error("one statement at a time");
	// The connection is read-only, but SQLite lets a few statements write elsewhere all the same
	// (VACUUM INTO copies the whole archive to any path). Only statements that read are let through.
	if (!/^(SELECT|WITH|VALUES|EXPLAIN)\b/i.test(shape)) throw new Error("the archive is read-only here: give a statement that starts with SELECT, WITH, VALUES or EXPLAIN");
	const max = positiveInt(flags["max-rows"], "max-rows") ?? 200;
	// Raw payload columns are large; by default a long text cell is cut and the output is capped,
	// so an answer does not flood whoever (or whatever) reads it. --full lifts both.
	const full = flags.full !== undefined && flags.full !== "false";
	const MAX_CELL = 2000;
	const MAX_OUTPUT = 100_000;
	const db = openArchive(dataDir, { readOnly: true });
	try {
		// Whoever reads the answer should know when it rests on stale data, or on data that is being written.
		const { running, fresh } = freshNow(db, dataDir);
		if (fresh.warning) console.error(fresh.warning);
		if (running) console.error("(a sync is running right now; the numbers may still be moving)");
		let n = 0;
		let printed = 0;
		const statement = db.prepare(sql);
		// Whole numbers beyond 2^53 (the two halves of an activity's uuid) come out with all their digits.
		statement.setReadBigInts(true);
		for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
			if (n >= max) {
				console.error(`(stopped at ${max} rows; pass --max-rows to see more)`);
				break;
			}
			if (!full) {
				for (const [k, v] of Object.entries(row)) {
					if (typeof v === "string" && v.length > MAX_CELL) row[k] = `${v.slice(0, MAX_CELL)}… (${v.length} characters, cut; --full shows all)`;
				}
			}
			const line = JSON.stringify(row, bigIntsWhole);
			if (!full && printed + line.length > MAX_OUTPUT) {
				console.error(`(stopped after ${n} rows at about ${Math.round(MAX_OUTPUT / 1000)} KB of output; narrow the query or pass --full)`);
				break;
			}
			console.log(line);
			printed += line.length;
			n++;
		}
		if (n === 0) console.error("(no rows)");
		return 0;
	} finally {
		db.close();
	}
}

async function main(): Promise<number> {
	const argv = process.argv.slice(2);
	if (argv.some((a) => a === "--help" || a === "-h")) {
		console.log(USAGE);
		return 0;
	}
	const { flags, rest } = parseArgs(argv);
	if (rest[0] === "help") {
		console.log(USAGE);
		return 0;
	}
	// An empty GARMIN_ARCHIVE_DIR is no folder at all, not the current one.
	const dataDir = resolve(flags.data ?? (process.env.GARMIN_ARCHIVE_DIR || DEFAULT_DATA));
	// A word the command does not take is a mistake (a mistyped option, say), not something to pass over.
	const extra = rest.slice(rest[0] === "query" || rest[0] === "import" || rest[0] === "backup" ? 2 : 1);
	if (rest[0] && ["sync", "status", "schema", "query", "import", "backup", "upload-intervals", "dashboard"].includes(rest[0]) && extra.length) throw new Error(`unexpected argument: ${extra[0]!.slice(0, 60)}`);
	switch (rest[0]) {
		case "sync":
			return sync(flags, dataDir);
		case "status":
			return status(dataDir);
		case "schema":
			return schema(dataDir);
		case "query":
			return query(rest[1], flags, dataDir);
		case "import":
			return importExport(rest[1], dataDir);
		case "backup":
			return backup(rest[1], dataDir);
		case "upload-intervals":
			return uploadIntervals(flags, dataDir);
		case "dashboard":
			return dashboard(flags, dataDir);
		default:
			console.log(USAGE);
			// Exit code 2 is kept for a refused or missing key.
			return rest[0] ? 1 : 0;
	}
}

// Run only when started as the program, not when imported. Real paths on both sides, so it
// also works when the folder is reached through a symlink.
const invoked = process.argv[1];
if (invoked && existsSync(invoked) && realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))) {
	main().then(
		(code) => {
			process.exitCode = code;
		},
		(err) => {
			console.error(`error: ${oneLine(err instanceof Error ? err.message : String(err))}`);
			process.exitCode = err instanceof KeyProblem ? 2 : 1;
		},
	);
}

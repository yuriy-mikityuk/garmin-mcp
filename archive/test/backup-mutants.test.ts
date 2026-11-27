// The copy on another disk: the edges that mutation testing of src/backup.ts, the backup and status
// parts of src/cli.ts and bin/sync.sh found open. Which files of data/ are taken, what of the copy is
// left alone, when a file counts as there and how it is written, how the database copy is judged,
// which folder is used, made and remembered, and what the command line says. The bench is the one of
// test/backup.test.ts: an archive synced from test/fake-garmin.ts into a temp folder, "the disk" a
// folder next to it. Everything, in this process and in the command lines it starts, is fenced into
// the temp folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runBackup } from "../src/backup.ts";
import { DB_FILE, getMeta, openArchive, setMeta } from "../src/db.ts";
import { runSync } from "../src/sync.ts";
import { addDays, todayIn } from "../src/util.ts";
import { FakeGarmin } from "./fake-garmin.ts";

process.env.GARMIN_ARCHIVE_ONLY_UNDER = tmpdir();
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DAY = 24 * 3600 * 1000;
const FIRST = "2026-11-20T09:00:00.000Z";
const SECOND = "2026-11-21T09:00:00.000Z";
const at = (iso: string) => () => new Date(iso);

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** The regular files under a folder, as paths relative to it, sorted. */
function filesIn(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((e) => e.isFile())
		.map((e) => relative(dir, join(e.parentPath, e.name)))
		.sort();
}

/** Whether anything at all, a link that leads nowhere too, lies at the path. */
function lies(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/** An archive synced from the fake Garmin (activity files 101.zip and 102.zip) and a kept export. */
async function bench() {
	const base = mkdtempSync(join(tmpdir(), "garmin-archive-backup-m-"));
	cleanups.push(() => rmSync(base, { recursive: true, force: true }));
	const dataDir = join(base, "data");
	const db = openArchive(dataDir);
	cleanups.push(() => {
		try {
			db.close();
		} catch {
			// Closed by the test.
		}
	});
	const fake = new FakeGarmin();
	const clock = { t: Date.parse("2026-11-20T08:00:00Z") };
	const today = todayIn(fake.timeZone, new Date(clock.t));
	for (let i = 0; i < 3; i++) fake.addDay(addDays(today, -i));
	fake.addActivity(101, `${addDays(today, -2)} 18:15:00`);
	fake.addActivity(102, `${addDays(today, -1)} 07:00:00`, { type: "road_biking", distance: 40_000 });
	const s = await runSync({ db, client: fake, dataDir, minIntervalMs: 0, budget: 5000, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms) });
	assert.equal(s.errors, 0);
	mkdirSync(join(dataDir, "export"), { recursive: true });
	writeFileSync(join(dataDir, "export", "garmin-export-2026-11-20-deadbeef.zip"), "PK the export");
	const disk = join(base, "disk");
	mkdirSync(disk);
	return { base, dataDir, db, disk, copy: join(disk, "garmin-archive"), activities: join(dataDir, "files", "activities") };
}

/**
 * A row against a NOT NULL constraint, put there behind SQLite's back: damage of the kind PRAGMA
 * quick_check reports, and that VACUUM INTO carries into the snapshot as it is.
 */
function damage(db: DatabaseSync) {
	// node:sqlite keeps SQLite's defensive flag on, which forbids writing the schema by hand.
	(db as DatabaseSync & { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
	db.exec("CREATE TABLE test_damage (x INTEGER); INSERT INTO test_damage VALUES (NULL)");
	const { schema_version: version } = db.prepare("PRAGMA schema_version").get() as { schema_version: number };
	db.exec("PRAGMA writable_schema = ON");
	db.prepare("UPDATE sqlite_schema SET sql = ? WHERE name = 'test_damage'").run("CREATE TABLE test_damage (x INTEGER NOT NULL)");
	db.exec(`PRAGMA schema_version = ${version + 1}; PRAGMA writable_schema = OFF`);
	(db as DatabaseSync & { enableDefensive?: (on: boolean) => void }).enableDefensive?.(true);
	assert.deepEqual(
		db.prepare("PRAGMA quick_check").all().map((r) => ({ ...(r as object) })),
		[{ quick_check: "NULL value in test_damage.x" }],
	);
}

describe("the copy on another disk: what is taken, and what of the copy is left alone", () => {
	it("a file of data/ is judged by the end of its name and by its kind: a .backup-tmp is left out like a .partial or .tmp, a name with .tmp or .partial inside it is a whole file, and a link is passed over", async () => {
		const t = await bench();
		writeFileSync(join(t.activities, "103.zip.backup-tmp"), "half a file of a copy");
		writeFileSync(join(t.activities, "104.zip.tmp"), "half a file of a sync");
		writeFileSync(join(t.dataDir, "export", "strava-export-2026-11-21-0badf00d.zip.partial"), "half an export");
		writeFileSync(join(t.activities, "105.tmp.fit"), "a whole file");
		writeFileSync(join(t.dataDir, "export", "list.partial.json"), "a whole file");
		symlinkSync(join(t.activities, "101.zip"), join(t.activities, "106.zip"));
		const s = runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		assert.deepEqual(
			filesIn(t.copy),
			[DB_FILE, "export/garmin-export-2026-11-20-deadbeef.zip", "export/list.partial.json", "files/activities/101.zip", "files/activities/102.zip", "files/activities/105.tmp.fit"].sort(),
		);
		assert.ok(!lies(join(t.copy, "files", "activities", "106.zip")), "the link is not in the copy, as a link or as a file");
		assert.equal(s.files.copied, 5);
	});

	it("nothing in the copy is removed but this program's own leftovers under files/ and export/: the owner's files of such names elsewhere in the folder, and of other half-written names under files/ and export/, stay as they were", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		const mine: Record<string, string> = {
			"notes.backup-tmp": "the owner's notes",
			"photos/trip.jpg.backup-tmp": "the owner's photo",
			"files/activities/107.fit.tmp": "the owner's draft",
			"export/list.partial": "the owner's list",
		};
		for (const [f, text] of Object.entries(mine)) {
			mkdirSync(dirname(join(t.copy, f)), { recursive: true });
			writeFileSync(join(t.copy, f), text);
		}
		// What a copy cut off half way left: this program's own name, under files/. It goes.
		writeFileSync(join(t.copy, "files", "activities", "108.zip.backup-tmp"), "half a file");
		// A new file of the archive whose name, with .tmp added, is the owner's draft: it is written under this program's own name only.
		writeFileSync(join(t.activities, "107.fit"), "a new activity file");
		const s = runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) });
		assert.equal(s.outcome, "copied");
		for (const [f, text] of Object.entries(mine)) assert.equal(existsSync(join(t.copy, f)) && readFileSync(join(t.copy, f), "utf8"), text, f);
		assert.ok(!existsSync(join(t.copy, "files", "activities", "108.zip.backup-tmp")));
		assert.equal(readFileSync(join(t.copy, "files", "activities", "107.fit"), "utf8"), "a new activity file");
	});

	it("the leftovers are cleared at the start: also when the copy then stops at a file that cannot take its place (a folder of that name in the copy), which leaves nothing half written; the database copy and backup_at stay as they were", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		const before = readFileSync(join(t.copy, DB_FILE));
		writeFileSync(join(t.copy, `${DB_FILE}.backup-tmp`), "half a database");
		writeFileSync(join(t.copy, "export", "garmin-export-2026-11-21-cafebabe.zip.backup-tmp"), "half an export");
		mkdirSync(join(t.copy, "files", "activities", "109.zip"));
		writeFileSync(join(t.copy, "files", "activities", "109.zip", "owner.txt"), "in the way");
		writeFileSync(join(t.activities, "109.zip"), "PK a new file");
		setMeta(t.db, "test_mark", "not in the copy");
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) }), (err: NodeJS.ErrnoException) => err.code === "EISDIR");
		assert.deepEqual(filesIn(t.copy).filter((f) => f.endsWith(".backup-tmp")), [], "the leftovers are gone, and the file that could not take its place left nothing");
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before), "the database copy is the previous one");
		assert.equal(getMeta(t.db, "backup_at"), FIRST);
		assert.equal(readFileSync(join(t.copy, "files", "activities", "109.zip", "owner.txt"), "utf8"), "in the way");
	});
});

describe("the copy on another disk: when a file counts as there, and how it is written", () => {
	it("a file counts as there by its size and its time within 2 s either way: 1999 ms off it is left as it is, 2000 ms off, later or earlier, it is copied again", async () => {
		const t = await bench();
		const T = Date.parse("2026-11-19T10:00:00.000Z");
		utimesSync(join(t.activities, "101.zip"), new Date(T), new Date(T));
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		const copied = join(t.copy, "files", "activities", "101.zip");
		assert.equal(statSync(copied).mtimeMs, T);
		/** Moves the time of the copy's file, makes the next copy, and says what became of the file. */
		const off = (ms: number) => {
			utimesSync(copied, new Date(T), new Date(T + ms));
			const s = runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) });
			return { copied: s.files.copied, off: Math.round(statSync(copied).mtimeMs - T) };
		};
		assert.deepEqual(off(1999), { copied: 0, off: 1999 });
		assert.deepEqual(off(-1999), { copied: 0, off: -1999 });
		assert.deepEqual(off(2000), { copied: 1, off: 0 }, "the copy's file 2 s later than the archive's");
		assert.deepEqual(off(-2000), { copied: 1, off: 0 }, "the copy's file 2 s earlier than the archive's");
	});

	it("a link in the copy where the archive has a file is not that file: a link to the archive's own file, and a link as long as the file with the file's times, are both replaced by the file", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		const inCopy = (f: string) => join(t.copy, "files", "activities", f);
		// Through this one, the same size and the same time as the archive's file.
		rmSync(inCopy("101.zip"));
		symlinkSync(join(t.activities, "101.zip"), inCopy("101.zip"));
		// This one leads nowhere; its own size (the length of what it names) and its times are the archive's file's.
		const was = statSync(join(t.activities, "102.zip"));
		rmSync(inCopy("102.zip"));
		symlinkSync("x".repeat(was.size), inCopy("102.zip"));
		lutimesSync(inCopy("102.zip"), was.atime, was.mtime);
		assert.equal(lstatSync(inCopy("102.zip")).size, was.size);
		const s = runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) });
		assert.equal(s.files.copied, 2);
		for (const f of ["101.zip", "102.zip"]) {
			assert.ok(lstatSync(inCopy(f)).isFile(), `${f} is a file of the copy's own`);
			assert.ok(readFileSync(inCopy(f)).equals(readFileSync(join(t.activities, f))), f);
		}
	});

	it("a file is written under another name and then renamed into place: a file of the copy that is read-only is still replaced by the archive's newer one", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		const inCopy = join(t.copy, "files", "activities", "101.zip");
		chmodSync(inCopy, 0o400);
		writeFileSync(join(t.activities, "101.zip"), "PK\x03\x04 written again, longer");
		const s = runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) });
		assert.equal(s.files.copied, 1);
		assert.equal(readFileSync(inCopy, "utf8"), "PK\x03\x04 written again, longer");
	});

	it("a copied file has the archive's file's own times, its atime as well as its mtime", async () => {
		const t = await bench();
		const file = join(t.activities, "110.fit");
		writeFileSync(file, "an activity file");
		const atime = new Date("2001-01-01T00:00:00.000Z");
		const mtime = new Date("2002-02-02T00:00:00.000Z");
		utimesSync(file, atime, mtime);
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		// Looked at before anything reads the copy's file, which would move its atime.
		const copied = lstatSync(join(t.copy, "files", "activities", "110.fit"));
		assert.deepEqual([copied.atimeMs, copied.mtimeMs], [atime.getTime(), mtime.getTime()]);
	});
});

describe("the copy on another disk: the database copy", () => {
	it("an archive that SQLite finds damaged does not take the place of the copy: its snapshot fails the check, nothing half written is left, and backup_at stays", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		const before = readFileSync(join(t.copy, DB_FILE));
		damage(t.db);
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) }), /the new copy of the database failed SQLite's check \(.*NULL value in test_damage\.x.*\); the previous copy is kept/);
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before), "the previous database copy is as it was");
		assert.ok(!existsSync(join(t.copy, `${DB_FILE}.backup-tmp`)), "nothing of the snapshot is left");
		assert.equal(getMeta(t.db, "backup_at"), FIRST);
	});

	it("SQLite's check is the new file's own: when the file written to the disk is found damaged (a disk that wrote it wrong), the previous copy stays", async (ctx) => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		const before = readFileSync(join(t.copy, DB_FILE));
		// A disk that writes the snapshot wrong cannot be had in a test: SQLite's answer about the file it wrote stands in for it.
		const prepare = DatabaseSync.prototype.prepare;
		ctx.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string, ...rest: unknown[]) {
			if (sql === "PRAGMA quick_check" && this.location()?.endsWith(`${DB_FILE}.backup-tmp`)) {
				return { all: () => [{ quick_check: "*** in database main ***\nPage 5: btreeInitPage() returns error code 11" }] };
			}
			return (prepare as (...a: unknown[]) => unknown).call(this, sql, ...rest);
		});
		try {
			assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) }), /the new copy of the database failed SQLite's check \(.*btreeInitPage/);
		} finally {
			ctx.mock.restoreAll();
		}
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before), "the previous database copy is as it was");
		assert.ok(!existsSync(join(t.copy, `${DB_FILE}.backup-tmp`)));
		assert.equal(getMeta(t.db, "backup_at"), FIRST);
	});

	it("the copy's own meta has the folder it lies in and the backup_at of the copy before it; the archive's has the new one", async () => {
		const t = await bench();
		const inCopy = () => {
			const copy = new DatabaseSync(join(t.copy, DB_FILE), { readOnly: true });
			try {
				return [getMeta(copy, "backup_dir"), getMeta(copy, "backup_at")];
			} finally {
				copy.close();
			}
		};
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		assert.deepEqual(inCopy(), [t.copy, undefined]);
		runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) });
		assert.deepEqual(inCopy(), [t.copy, FIRST]);
		assert.equal(getMeta(t.db, "backup_at"), SECOND);
	});
});

describe("the copy on another disk: the folder", () => {
	it("a folder given anew takes the place of the one remembered: the copy goes there, and the first folder is left as it was", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		const first = readFileSync(join(t.copy, DB_FILE));
		const other = join(t.disk, "garmin-archive-2");
		const s = runBackup({ db: t.db, dataDir: t.dataDir, dir: other, now: at(SECOND) });
		assert.deepEqual([s.outcome, s.dir, s.files.copied], ["copied", other, 3]);
		assert.deepEqual(filesIn(other), filesIn(t.copy));
		assert.equal(getMeta(t.db, "backup_dir"), other);
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(first));
	});

	it("a folder that is there already may be given, and given again: the owner's own files in it stay", async () => {
		const t = await bench();
		mkdirSync(t.copy);
		writeFileSync(join(t.copy, "readme.txt"), "the owner's");
		assert.equal(runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) }).outcome, "copied");
		const again = runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(SECOND) });
		assert.deepEqual([again.outcome, again.files], ["copied", { copied: 0, bytes: 0, there: 3 }]);
		assert.equal(readFileSync(join(t.copy, "readme.txt"), "utf8"), "the owner's");
	});

	it("the folder is made for the owner only, mode 700 whatever the umask, and so are the folders made in it", async () => {
		const t = await bench();
		const umask = process.umask(0o022);
		cleanups.push(() => void process.umask(umask));
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		for (const d of ["", "files", "files/activities", "export"]) assert.equal(statSync(join(t.copy, d)).mode & 0o777, 0o700, d || "the folder");
	});

	it("a file given as the folder is refused: it is not a folder, and it is left as it was", async () => {
		const t = await bench();
		const file = join(t.disk, "notes.txt");
		writeFileSync(file, "a file");
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, dir: file }), (err: Error) => err.message === `${file} is not a folder`);
		assert.equal(readFileSync(file, "utf8"), "a file");
	});

	it("away is judged by the folder itself: the folder gone from a disk that is there, and a disk's own folder given as the copy's and then unplugged, are away and are not made", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: at(FIRST) });
		rmSync(t.copy, { recursive: true });
		const s = runBackup({ db: t.db, dataDir: t.dataDir, now: at(SECOND) });
		assert.deepEqual([s.outcome, s.stale], ["away", false]);
		assert.ok(!existsSync(t.copy));

		// The disk's own folder (a volume's root) as the copy's: unplugged, the folder it lies in is still there.
		const u = await bench();
		assert.equal(runBackup({ db: u.db, dataDir: u.dataDir, dir: u.disk, now: at(FIRST) }).outcome, "copied");
		renameSync(u.disk, join(u.base, "disk-on-the-shelf"));
		assert.equal(runBackup({ db: u.db, dataDir: u.dataDir, now: at(SECOND) }).outcome, "away");
		assert.ok(!existsSync(u.disk));
	});

	it("a folder beside the archive's whose name only begins like the archive folder's, or is the start of it, is apart from it", async () => {
		const t = await bench();
		for (const dir of [join(t.base, "data-copy"), join(t.base, "dat")]) {
			assert.equal(runBackup({ db: t.db, dataDir: t.dataDir, dir, now: at(FIRST) }).outcome, "copied", dir);
			assert.ok(existsSync(join(dir, DB_FILE)), dir);
		}
	});

	it("the archive's own folder is refused also through a link that is there, or spelled in another case on a disk that does not tell cases apart; nothing is made or remembered", async () => {
		const t = await bench();
		symlinkSync(t.dataDir, join(t.base, "link"));
		const refused = [join(t.base, "link")];
		// Only on a disk that does not tell cases apart is DATA the archive's folder (macOS's own disk, as a rule).
		if (existsSync(join(t.base, "DATA"))) refused.push(join(t.base, "DATA"), join(t.base, "DATA", "copy"));
		for (const dir of refused) assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, dir }), /the copy must lie apart from the archive's own folder/, dir);
		assert.ok(!existsSync(join(t.dataDir, "copy")) && !existsSync(join(t.dataDir, `${DB_FILE}.backup-tmp`)), "nothing made in the archive's folder");
		assert.equal(getMeta(t.db, "backup_dir"), undefined);
	});
});

describe("bin/archive backup and status: the edges", () => {
	/** The command line, started with umask 022 (not the one this process has) and the fence given, or the temp folder. */
	function cli(args: string[], o: { cwd?: string; fence?: string } = {}) {
		const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: o.fence ?? tmpdir() };
		const r = spawnSync("/bin/sh", ["-c", 'umask 022 && exec "$0" "$@"', process.execPath, "--experimental-strip-types", "--no-warnings", CLI, ...args], { encoding: "utf8", env, cwd: o.cwd });
		return { code: r.status, out: r.stdout, all: r.stdout + r.stderr };
	}
	const LINE = /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /;
	/** A path as it stands inside a regular expression. */
	const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	/** The meta of the archive, read the way status reads it. */
	const metaOf = (dataDir: string, key: string) => {
		const db = openArchive(dataDir, { readOnly: true });
		try {
			return getMeta(db, key);
		} finally {
			db.close();
		}
	};

	it("the database copy is for the owner only (0600), also in a folder the owner made with looser rights, and the folders made in it are 700", async () => {
		const t = await bench();
		t.db.close();
		mkdirSync(t.copy, { mode: 0o755 });
		chmodSync(t.copy, 0o755);
		const r = cli(["backup", t.copy, "--data", t.dataDir]);
		assert.equal(r.code, 0, r.all);
		assert.equal(statSync(join(t.copy, DB_FILE)).mode & 0o777, 0o600);
		for (const d of ["files", "files/activities", "export"]) assert.equal(statSync(join(t.copy, d)).mode & 0o777, 0o700, d);
	});

	it("a folder given by a path relative to where the command was started is remembered as a whole path, so a run started elsewhere finds it", async () => {
		const t = await bench();
		t.db.close();
		const first = cli(["backup", "garmin-archive", "--data", t.dataDir], { cwd: t.disk });
		assert.equal(first.code, 0, first.all);
		const dir = metaOf(t.dataDir, "backup_dir");
		assert.ok(dir !== undefined && isAbsolute(dir), String(dir));
		assert.equal(realpathSync(dir), realpathSync(t.copy));
		const next = cli(["backup", "--data", t.dataDir], { cwd: t.base });
		assert.equal(next.code, 0, next.all);
		assert.match(next.out, /files 0 new or changed \(0\.0 MB\), 3 already there\n$/);
	});

	it("set up but never made, and the disk away: two lines and exit code 1, the second asking for the disk for the first copy; status says it was not made yet", async () => {
		const t = await bench();
		setMeta(t.db, "backup_dir", t.copy);
		t.db.close();
		rmSync(t.disk, { recursive: true });
		const r = cli(["backup", "--data", t.dataDir]);
		assert.equal(r.code, 1, r.all);
		assert.match(r.out, new RegExp(`^${LINE.source}copy skipped: ${esc(t.copy)} is not there \\(is the disk connected\\?\\); no copy has been made yet\\n  connect the disk so the first copy can be made\\n$`));
		assert.match(cli(["status", "--data", t.dataDir]).out, new RegExp(`^copy on another disk: ${esc(t.copy)}, not made yet; the folder is not there now$`, "m"));
	});

	it("status counts whole days: a copy made six and a half days ago was made 6 days ago", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy });
		setMeta(t.db, "backup_at", new Date(Date.now() - 6.6 * DAY).toISOString());
		t.db.close();
		assert.match(cli(["status", "--data", t.dataDir]).out, new RegExp(`^copy on another disk: ${esc(t.copy)}, last made \\S+ \\(6 days ago\\)$`, "m"));
	});

	it("the fence judges the archive's folder before anything is looked at, and the copy's folder before anything is made, whether it is given or remembered, there or not", async () => {
		const t = await bench();
		t.db.close();
		const elsewhere = mkdtempSync(join(tmpdir(), "garmin-archive-elsewhere-"));
		cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }));
		const refused = (path: string) => new RegExp(`^error: refusing to work on an archive outside ${esc(t.base)}: ${esc(path)}$`, "m");

		// An archive's folder outside the fence, with no archive in it: the fence speaks, not the missing archive.
		const data = cli(["backup", "--data", join(elsewhere, "data")], { fence: t.base });
		assert.equal(data.code, 1, data.all);
		assert.match(data.all, refused(join(elsewhere, "data")));

		// A copy's folder outside the fence, in a folder that is there: not made, not remembered.
		const given = cli(["backup", join(elsewhere, "garmin-archive"), "--data", t.dataDir], { fence: t.base });
		assert.equal(given.code, 1, given.all);
		assert.match(given.all, refused(join(elsewhere, "garmin-archive")));
		assert.deepEqual(readdirSync(elsewhere), []);
		assert.equal(metaOf(t.dataDir, "backup_dir"), undefined);

		// Remembered and not there: refused as well, not taken for a disk that is away.
		const db = openArchive(t.dataDir);
		setMeta(db, "backup_dir", join(elsewhere, "gone"));
		db.close();
		const remembered = cli(["backup", "--data", t.dataDir], { fence: t.base });
		assert.equal(remembered.code, 1, remembered.all);
		assert.match(remembered.all, refused(join(elsewhere, "gone")));
		assert.deepEqual(readdirSync(elsewhere), []);
	});
});

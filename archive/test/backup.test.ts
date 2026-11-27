// The copy on another disk: src/backup.ts and `bin/archive backup`. The archive is synced from
// test/fake-garmin.ts into a temp folder, and "the disk" is a folder next to it; unplugging the disk
// is moving that folder away. Everything here, in this process and in the command lines it starts,
// is fenced into the temp folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { runBackup, STALE_AFTER_DAYS } from "../src/backup.ts";
import { lockToken } from "../src/cli.ts";
import { DB_FILE, getMeta, openArchive, setMeta } from "../src/db.ts";
import { runSync } from "../src/sync.ts";
import { addDays, todayIn } from "../src/util.ts";
import { FakeGarmin } from "./fake-garmin.ts";

process.env.GARMIN_ARCHIVE_ONLY_UNDER = tmpdir();
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DAY = 24 * 3600 * 1000;
const FIRST = "2026-11-20T09:00:00.000Z";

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

/**
 * An archive synced from the fake Garmin (two activities, so two activity files), a kept export, and
 * what an import and a sync leave while they write: neither belongs in a copy.
 */
async function bench() {
	const base = mkdtempSync(join(tmpdir(), "garmin-archive-backup-"));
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
	writeFileSync(join(dataDir, "export", "garmin-export-2026-11-21-cafebabe.zip.partial"), "half an export");
	writeFileSync(join(dataDir, "files", "activities", "103.zip.4242.tmp"), "half a file");
	const disk = join(base, "disk");
	mkdirSync(disk);
	return { base, dataDir, db, disk, copy: join(disk, "garmin-archive") };
}
type Bench = Awaited<ReturnType<typeof bench>>;

/** What the copy should hold besides the database: the archive's files and exports, half-written ones left out. */
const wholeFiles = (t: Bench) => [...filesIn(join(t.dataDir, "files")).map((f) => join("files", f)), ...filesIn(join(t.dataDir, "export")).map((f) => join("export", f))].filter((f) => !/\.(partial|tmp)$/.test(f)).sort();

function sameBytes(t: Bench, files: string[]) {
	for (const f of files) assert.ok(readFileSync(join(t.copy, f)).equals(readFileSync(join(t.dataDir, f))), `${f} byte for byte`);
}

const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("the copy on another disk", () => {
	it("the first copy, to a folder given once: the folder is made, the database is one file SQLite has checked, with the archive's rows, the activity files and kept exports are there byte for byte and half-written ones are not; the folder is remembered", async () => {
		const t = await bench();
		const s = runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const files = wholeFiles(t);
		assert.deepEqual(files, ["export/garmin-export-2026-11-20-deadbeef.zip", "files/activities/101.zip", "files/activities/102.zip"]);
		assert.deepEqual(
			{ outcome: s.outcome, dir: s.dir, files: s.files, lastAt: s.lastAt, stale: s.stale },
			{ outcome: "copied", dir: t.copy, files: { copied: 3, bytes: files.reduce((n, f) => n + statSync(join(t.dataDir, f)).size, 0), there: 0 }, lastAt: FIRST, stale: false },
		);
		assert.deepEqual(readdirSync(t.copy).sort(), ["export", "files", DB_FILE], "no journal, no -wal or -shm, nothing half written");
		assert.deepEqual(filesIn(t.copy), [DB_FILE, ...files].sort());
		sameBytes(t, files);
		assert.equal(s.databaseBytes, statSync(join(t.copy, DB_FILE)).size);

		const copy = new DatabaseSync(join(t.copy, DB_FILE), { readOnly: true });
		try {
			assert.deepEqual({ ...(copy.prepare("PRAGMA journal_mode").get() as object) }, { journal_mode: "delete" }, "a plain file that opens anywhere, read-only too");
			assert.deepEqual(copy.prepare("PRAGMA integrity_check").all().map((r) => ({ ...(r as object) })), [{ integrity_check: "ok" }]);
			for (const table of ["activity", "day_data", "snapshot", "run"]) assert.equal(count(copy, table), count(t.db, table), table);
			assert.equal(getMeta(copy, "backup_dir"), t.copy, "the copy knows where it lies; when it was made is written after it");
		} finally {
			copy.close();
		}
		assert.deepEqual([getMeta(t.db, "backup_dir"), getMeta(t.db, "backup_at")], [t.copy, FIRST]);
	});

	it("the next copy, with no folder given, goes where the first did: what is new or changed is copied, what is there is left, the database is replaced, and nothing in the copy is removed", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const activities = join(t.dataDir, "files", "activities");
		// A new file; an export of another length; a file of the same length whose time moved (written
		// again); a file gone from the archive; and a file of the owner's own in the copy.
		writeFileSync(join(activities, "104.fit"), "a new file");
		writeFileSync(join(t.dataDir, "export", "garmin-export-2026-11-20-deadbeef.zip"), "PK the export, longer now");
		writeFileSync(join(activities, "102.zip"), "PK\x03\x04Z");
		const later = new Date(Date.now() + 3600_000);
		utimesSync(join(activities, "102.zip"), later, later);
		rmSync(join(activities, "101.zip"));
		writeFileSync(join(t.copy, "notes.txt"), "mine");
		setMeta(t.db, "test_mark", "after the first copy");

		const s = runBackup({ db: t.db, dataDir: t.dataDir });
		assert.equal(s.outcome, "copied");
		assert.equal(s.dir, t.copy);
		assert.deepEqual(s.files, { copied: 3, bytes: "a new file".length + "PK the export, longer now".length + 5, there: 0 });
		sameBytes(t, ["files/activities/104.fit", "files/activities/102.zip", "export/garmin-export-2026-11-20-deadbeef.zip"]);
		assert.ok(existsSync(join(t.copy, "files", "activities", "101.zip")), "a file gone from the archive stays in the copy");
		assert.equal(readFileSync(join(t.copy, "notes.txt"), "utf8"), "mine");
		const copy = new DatabaseSync(join(t.copy, DB_FILE), { readOnly: true });
		try {
			assert.equal(getMeta(copy, "test_mark"), "after the first copy", "the database copy is the archive as it is now");
		} finally {
			copy.close();
		}

		// Nothing new: nothing is copied but the database.
		const again = runBackup({ db: t.db, dataDir: t.dataDir });
		assert.deepEqual(again.files, { copied: 0, bytes: 0, there: 3 });
	});

	it("the disk not connected: nothing is made or written, and the copy counts as stale once the last one is a week old, or when none was ever made", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		renameSync(t.disk, join(t.base, "disk-on-the-shelf"));
		const at = (ms: number) => () => new Date(Date.parse(FIRST) + ms);
		const away = (ms: number) => {
			const s = runBackup({ db: t.db, dataDir: t.dataDir, now: at(ms) });
			return { outcome: s.outcome, dir: s.dir, lastAt: s.lastAt, stale: s.stale };
		};
		assert.deepEqual(away(STALE_AFTER_DAYS * DAY - 1), { outcome: "away", dir: t.copy, lastAt: FIRST, stale: false });
		assert.deepEqual(away(STALE_AFTER_DAYS * DAY), { outcome: "away", dir: t.copy, lastAt: FIRST, stale: true });
		assert.ok(!existsSync(t.disk), "the disk's folder is not made on this one");
		assert.equal(getMeta(t.db, "backup_at"), FIRST);

		// Plugged in again: the copy catches up.
		renameSync(join(t.base, "disk-on-the-shelf"), t.disk);
		assert.equal(runBackup({ db: t.db, dataDir: t.dataDir, now: at(STALE_AFTER_DAYS * DAY) }).outcome, "copied");

		// A folder that was set up but never got a copy (the first one failed): stale while the disk is away.
		const u = await bench();
		setMeta(u.db, "backup_dir", u.copy);
		rmSync(u.disk, { recursive: true });
		const s = runBackup({ db: u.db, dataDir: u.dataDir });
		assert.deepEqual([s.outcome, s.lastAt, s.stale], ["away", undefined, true]);
	});

	it("with no folder ever given there is nothing to do, and nothing is written", async () => {
		const t = await bench();
		const s = runBackup({ db: t.db, dataDir: t.dataDir });
		assert.deepEqual([s.outcome, s.dir, s.stale], ["unset", undefined, false]);
		assert.deepEqual([getMeta(t.db, "backup_dir"), getMeta(t.db, "backup_at")], [undefined, undefined]);
		assert.deepEqual(readdirSync(t.disk), []);
	});

	it("a folder given in a folder that is not there (a disk not connected) is refused: nothing is made, nothing remembered", async () => {
		const t = await bench();
		const missing = join(t.base, "no-disk");
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, dir: join(missing, "garmin-archive") }), (err: Error) => err.message.startsWith(`there is no folder ${missing}: connect the disk`));
		assert.ok(!existsSync(missing));
		assert.equal(getMeta(t.db, "backup_dir"), undefined);
	});

	it("the copy may not lie in the archive's own folder or around it, also where a link leads there; nothing is made or remembered", async () => {
		const t = await bench();
		symlinkSync(t.dataDir, join(t.base, "link"));
		for (const dir of [t.dataDir, join(t.dataDir, "copy"), join(t.dataDir, "files", "copy"), t.base, join(t.base, "link", "copy")]) {
			assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, dir }), /the copy must lie apart from the archive's own folder/, dir);
		}
		assert.ok(!existsSync(join(t.dataDir, "copy")) && !existsSync(join(t.dataDir, "files", "copy")));
		assert.equal(getMeta(t.db, "backup_dir"), undefined);
	});

	it("something given that is not a folder (a file, the copy's own database, a link to a file) is refused and nothing is remembered; the next daily copy still goes to the good folder", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		writeFileSync(join(t.disk, "notes.txt"), "mine");
		symlinkSync(join(t.disk, "notes.txt"), join(t.disk, "notes-link"));
		for (const wrong of [join(t.disk, "notes.txt"), join(t.copy, DB_FILE), join(t.disk, "notes-link")]) {
			assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, dir: wrong }), (err: Error) => err.message === `${wrong} is not a folder`, wrong);
			assert.deepEqual([getMeta(t.db, "backup_dir"), getMeta(t.db, "backup_at")], [t.copy, FIRST], wrong);
		}
		assert.equal(readFileSync(join(t.disk, "notes.txt"), "utf8"), "mine");
		const next = runBackup({ db: t.db, dataDir: t.dataDir, now: () => new Date(Date.parse(FIRST) + DAY) });
		assert.deepEqual([next.outcome, next.dir], ["copied", t.copy]);

		const u = await bench();
		writeFileSync(join(u.disk, "notes.txt"), "mine");
		assert.throws(() => runBackup({ db: u.db, dataDir: u.dataDir, dir: join(u.disk, "notes.txt") }), /is not a folder/);
		assert.equal(getMeta(u.db, "backup_dir"), undefined);
		assert.equal(runBackup({ db: u.db, dataDir: u.dataDir }).outcome, "unset", "the daily job stays quiet");
	});

	it("the time of the last copy belongs to its folder: a new folder starts with none, so its first copy failing and its disk away is stale at once", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const other = join(t.base, "disk2");
		mkdirSync(join(other, "garmin-archive"), { recursive: true });
		chmodSync(join(other, "garmin-archive"), 0o500);
		cleanups.push(() => chmodSync(join(other, "garmin-archive"), 0o700));
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, dir: join(other, "garmin-archive") }), /EACCES|permission denied/i);
		assert.deepEqual([getMeta(t.db, "backup_dir"), getMeta(t.db, "backup_at")], [join(other, "garmin-archive"), undefined]);
		chmodSync(join(other, "garmin-archive"), 0o700);
		renameSync(other, join(t.base, "disk2-away"));
		const s = runBackup({ db: t.db, dataDir: t.dataDir });
		assert.deepEqual([s.outcome, s.lastAt, s.stale], ["away", undefined, true]);
		renameSync(join(t.base, "disk2-away"), other);
	});

	it("the same folder given again, also spelled with a trailing slash, keeps the time of its last copy when this copy fails", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const activities = join(t.copy, "files", "activities");
		cleanups.push(() => chmodSync(activities, 0o700));
		writeFileSync(join(t.dataDir, "files", "activities", "106.zip"), "new");
		chmodSync(activities, 0o500);
		for (const dir of [t.copy, `${t.copy}/`]) {
			assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, dir }), /EACCES|permission denied/i);
			assert.deepEqual([getMeta(t.db, "backup_dir"), getMeta(t.db, "backup_at")], [t.copy, FIRST], dir);
		}
	});

	it("a copy that is not this archive's past (a new archive set up before the old one was restored) is kept: nothing is written into it or remembered; moved away, a new copy can start", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const before = readFileSync(join(t.copy, DB_FILE));
		const filesBefore = filesIn(t.copy);
		const young = join(t.base, "young");
		const y = openArchive(young);
		cleanups.push(() => y.close());
		mkdirSync(join(young, "files", "activities"), { recursive: true });
		writeFileSync(join(young, "files", "activities", "999.zip"), "the new archive's");
		assert.throws(
			() => runBackup({ db: y, dataDir: young, dir: t.copy }),
			/the copy in .* holds a sync of 2026-11-20T08:00:00\.000Z that this archive has not made, so it is kept: restore the archive from it first, or move it away to start a new copy/,
		);
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before), "the whole database stays");
		assert.deepEqual(filesIn(t.copy), filesBefore, "nothing of the new archive is written into the copy");
		assert.equal(getMeta(y, "backup_dir"), undefined, "the folder is not remembered");
		renameSync(t.copy, `${t.copy}-old`);
		assert.equal(runBackup({ db: y, dataDir: young, dir: t.copy }).outcome, "copied");
	});

	it("a new archive with as many rows as the copy but syncs of its own is refused all the same", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const before = readFileSync(join(t.copy, DB_FILE));
		const other = join(t.base, "other");
		mkdirSync(other);
		t.db.prepare("VACUUM INTO ?").run(join(other, DB_FILE));
		const o = openArchive(other);
		cleanups.push(() => o.close());
		o.prepare("UPDATE run SET started_at = '2026-12-01T08:00:00.000Z'").run();
		o.prepare("DELETE FROM meta WHERE key LIKE 'backup_%'").run();
		for (const table of ["activity", "day_data", "snapshot"]) assert.equal(count(o, table), count(t.db, table), table);
		assert.throws(() => runBackup({ db: o, dataDir: other, dir: t.copy }), /holds a sync of 2026-11-20T08:00:00\.000Z that this archive has not made/);
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before));
	});

	it("an archive set back to before its last import does not replace a copy that has the import: the daily call is refused and the copy stays", async () => {
		const t = await bench();
		t.db.prepare("INSERT INTO import_run (source, file_name, file_sha256, file_bytes, started_at, finished_at) VALUES ('garmin_export', 'x.zip', 'ab', 1, '2026-11-20T10:00:00.000Z', '2026-11-20T10:01:00.000Z')").run();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const before = readFileSync(join(t.copy, DB_FILE));
		t.db.prepare("DELETE FROM import_run").run();
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir }), /holds an import of 2026-11-20T10:00:00\.000Z that this archive has not made/);
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before));
		assert.equal(getMeta(t.db, "backup_at"), FIRST);
	});

	it("a database in the copy that cannot be read is replaced by a whole one, and so is one made before the archive had imports", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const copied = () => {
			const copy = new DatabaseSync(join(t.copy, DB_FILE), { readOnly: true });
			try {
				return count(copy, "activity") === count(t.db, "activity");
			} finally {
				copy.close();
			}
		};
		writeFileSync(join(t.copy, DB_FILE), "not a database");
		assert.equal(runBackup({ db: t.db, dataDir: t.dataDir }).outcome, "copied");
		assert.ok(copied());
		const old = new DatabaseSync(join(t.copy, DB_FILE));
		old.exec("DROP TABLE import_run");
		old.close();
		assert.equal(runBackup({ db: t.db, dataDir: t.dataDir }).outcome, "copied");
		assert.ok(copied());
	});

	/**
	 * Runs a copy during which the disk is pulled right after the first new file is in place. The folder
	 * it was mounted on stays behind on this disk, empty and writable (a disk image or a share mounted at
	 * a folder of the owner's), with a folder of the copy's name in it when `spill` says so (left there
	 * by an earlier run, or made by hand). Unplugging is moving the disk's folder to the shelf.
	 */
	function pullDuringCopy(t: Bench, spill: boolean) {
		for (const name of ["201.fit", "202.fit", "203.fit"]) writeFileSync(join(t.dataDir, "files", "activities", name), `new ${name}`);
		const shelf = join(t.base, "disk-on-the-shelf");
		const rename = fs.renameSync;
		let pulled = false;
		mock.method(fs, "renameSync", (from: string, to: string) => {
			rename(from, to);
			if (!pulled && to.startsWith(t.copy + sep)) {
				pulled = true;
				rename(t.disk, shelf);
				fs.mkdirSync(spill ? t.copy : t.disk, { recursive: true });
			}
		});
		syncBuiltinESMExports();
		try {
			assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir, now: () => new Date(Date.parse(FIRST) + DAY) }), /went away during the copy \(was the disk disconnected\?\)/);
		} finally {
			mock.restoreAll();
			syncBuiltinESMExports();
			assert.ok(pulled, "the disk was pulled during the copy");
		}
	}

	it("a disk pulled during a copy, its mount point left behind as an empty folder the owner can write in: the copy stops, nothing is made there, and from then on the copy is away", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		pullDuringCopy(t, false);
		assert.deepEqual(readdirSync(t.disk), [], "no copy folder, database or file on this disk");
		assert.equal(getMeta(t.db, "backup_at"), FIRST);
		const s = runBackup({ db: t.db, dataDir: t.dataDir, now: () => new Date(Date.parse(FIRST) + STALE_AFTER_DAYS * DAY) });
		assert.deepEqual([s.outcome, s.stale], ["away", true], "the next run says the disk is away, and after a week that it is stale");
	});

	it("a folder of the copy's name already under the mount point when the disk is pulled is not written into", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		pullDuringCopy(t, true);
		assert.deepEqual(filesIn(t.copy), []);
		assert.equal(getMeta(t.db, "backup_at"), FIRST);
	});

	it("a copy cut off half way leaves the previous copy whole: the database copy is replaced only by a whole, checked one; the next copy clears what was left and catches up", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy, now: () => new Date(FIRST) });
		const before = readFileSync(join(t.copy, DB_FILE));
		const activities = join(t.copy, "files", "activities");
		cleanups.push(() => {
			chmodSync(activities, 0o700);
			chmodSync(t.copy, 0o700);
		});

		// A new activity file that cannot be written to the copy: the copy stops before the database.
		writeFileSync(join(t.dataDir, "files", "activities", "106.zip"), "new");
		setMeta(t.db, "test_mark", "not in the copy yet");
		chmodSync(activities, 0o500);
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir }), /EACCES|permission denied/i);
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before), "the previous database copy is as it was");
		assert.equal(getMeta(t.db, "backup_at"), FIRST);
		chmodSync(activities, 0o700);

		// The database copy that cannot be written: nothing of it is left, the previous one stays.
		chmodSync(t.copy, 0o500);
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir }), /unable to open|cannot open|readonly|permission/i);
		chmodSync(t.copy, 0o700);
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before));
		assert.ok(!filesIn(t.copy).some((f) => f.endsWith(".backup-tmp")), "nothing half written is left");

		// What a copy cut off by an unplugged disk leaves: this program's own unfinished names. The next copy clears them.
		writeFileSync(join(t.copy, `${DB_FILE}.backup-tmp`), "half a database");
		writeFileSync(join(activities, "105.zip.backup-tmp"), "half a file");
		const s = runBackup({ db: t.db, dataDir: t.dataDir });
		assert.equal(s.outcome, "copied");
		assert.ok(!filesIn(t.copy).some((f) => f.endsWith(".backup-tmp")));
		sameBytes(t, ["files/activities/106.zip"]);
		const copy = new DatabaseSync(join(t.copy, DB_FILE), { readOnly: true });
		try {
			assert.equal(getMeta(copy, "test_mark"), "not in the copy yet");
		} finally {
			copy.close();
		}
	});
});

describe("links in the archive and in the copy", () => {
	it("nothing behind a link to a folder in the archive is copied (a loop included)", async () => {
		const t = await bench();
		const outside = join(t.base, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "a.fit"), "behind a link");
		symlinkSync(outside, join(t.dataDir, "files", "via-link"));
		symlinkSync("..", join(t.dataDir, "files", "activities", "up"));
		const s = runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy });
		assert.deepEqual(filesIn(join(t.copy, "files")), ["activities/101.zip", "activities/102.zip"]);
		assert.equal(s.files.copied, 3);
	});

	it("the sweep of leftovers does not go behind a link in the copy, and a copy whose files/ is a link, or that has a link where a folder of it belongs, is refused with nothing written there", async () => {
		const t = await bench();
		runBackup({ db: t.db, dataDir: t.dataDir, dir: t.copy });
		const elsewhere = join(t.base, "elsewhere");
		mkdirSync(join(elsewhere, "mine"), { recursive: true });
		writeFileSync(join(elsewhere, "mine", "letter.backup-tmp"), "the owner's");
		symlinkSync(elsewhere, join(t.copy, "files", "my-stuff"));
		assert.equal(runBackup({ db: t.db, dataDir: t.dataDir }).outcome, "copied");
		assert.equal(readFileSync(join(elsewhere, "mine", "letter.backup-tmp"), "utf8"), "the owner's");

		// A new folder of files in the archive, and a link of that name in the copy.
		mkdirSync(join(t.dataDir, "files", "fit"));
		writeFileSync(join(t.dataDir, "files", "fit", "7.fit"), "seven");
		symlinkSync(elsewhere, join(t.copy, "files", "fit"));
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir }), /files\/fit is in the way: it is not a folder of the copy's own \(a link\?\)/);
		assert.deepEqual(readdirSync(elsewhere), ["mine"], "nothing written there");

		rmSync(join(t.copy, "files"), { recursive: true });
		symlinkSync(elsewhere, join(t.copy, "files"));
		assert.throws(() => runBackup({ db: t.db, dataDir: t.dataDir }), /files is not a folder of the copy's own \(a link\?\); nothing was copied/);
		assert.deepEqual(readdirSync(elsewhere), ["mine"], "nothing written there");
		assert.equal(readFileSync(join(elsewhere, "mine", "letter.backup-tmp"), "utf8"), "the owner's");
	});
});

describe("bin/archive backup", () => {
	/** The command line on the bench's archive, fenced into the temp folder. */
	function cli(t: Bench, args: string[], cwd?: string) {
		const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: tmpdir() };
		const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, ...args, "--data", t.dataDir], { encoding: "utf8", env, cwd });
		return { code: r.status, out: r.stdout, all: r.stdout + r.stderr };
	}
	/** The archive's own record of the copy: its folder and the time of its last copy. */
	const copyMeta = (t: Bench) => {
		const db = openArchive(t.dataDir, { readOnly: true });
		try {
			return [getMeta(db, "backup_dir"), getMeta(db, "backup_at")];
		} finally {
			db.close();
		}
	};
	const LINE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /;
	/** A path as it stands inside a regular expression. */
	const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

	it("the folder once, then without it: one line each, exit code 0, and status says where the copy is and when it was made", async () => {
		const t = await bench();
		t.db.close();
		const first = cli(t, ["backup", t.copy]);
		assert.equal(first.code, 0, first.all);
		assert.match(first.out, new RegExp(`${LINE.source}copy in ${esc(t.copy)}: database \\d+\\.\\d MB, checked; files 3 new or changed \\(0\\.0 MB\\), 0 already there\\n$`));
		const next = cli(t, ["backup"]);
		assert.equal(next.code, 0, next.all);
		assert.match(next.out, /files 0 new or changed \(0\.0 MB\), 3 already there\n$/);
		const status = cli(t, ["status"]);
		assert.match(status.out, new RegExp(`^copy on another disk: ${esc(t.copy)}, last made \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\(0 days ago\\)$`, "m"));
		assert.ok(!existsSync(join(t.dataDir, "sync.lock")), "the lock is given back");
	});

	it("the disk away: exit code 0 with a line, until the last copy is a week old; then exit code 1, which the daily job turns into a notification", async () => {
		const t = await bench();
		t.db.close();
		assert.equal(cli(t, ["backup", t.copy]).code, 0);
		renameSync(t.disk, join(t.base, "disk-on-the-shelf"));
		const away = cli(t, ["backup"]);
		assert.equal(away.code, 0, away.all);
		assert.match(away.out, new RegExp(`${LINE.source}copy skipped: ${esc(t.copy)} is not there \\(is the disk connected\\?\\); the last copy was made \\d{4}-[\\d-]+T[\\d:.]+Z\\n$`));
		assert.match(cli(t, ["status"]).out, /; the folder is not there now$/m);

		const db = openArchive(t.dataDir);
		setMeta(db, "backup_at", new Date(Date.now() - STALE_AFTER_DAYS * DAY - 60_000).toISOString());
		db.close();
		const stale = cli(t, ["backup"]);
		assert.equal(stale.code, 1, stale.all);
		assert.match(stale.out, /\n {2}that is 7 days or more ago: connect the disk so the copy can catch up\n$/);
		assert.match(cli(t, ["status"]).out, /^copy on another disk: .*\((7|8) days ago\); the folder is not there now$/m);
	});

	it("never set up: one line in the log and exit code 0, so the daily job stays quiet", async () => {
		const t = await bench();
		t.db.close();
		const r = cli(t, ["backup"]);
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, new RegExp(`${LINE.source}no copy on another disk is set up \\(bin/archive backup <folder> sets one\\)\\n$`));
		assert.doesNotMatch(cli(t, ["status"]).out, /copy on another disk/);
	});

	it("while a sync or an import holds the lock the daily copy waits; a folder given then is refused with exit code 1, and nothing is made or remembered", async () => {
		const t = await bench();
		t.db.close();
		const lock = join(t.dataDir, "sync.lock");
		writeFileSync(lock, lockToken(), { mode: 0o600 });
		// Set up for the first time while a sync runs: refused, so the owner knows to give it again.
		const first = cli(t, ["backup", t.copy]);
		assert.equal(first.code, 1, first.all);
		assert.match(first.all, /^error: a sync or an import is running; nothing was done\. Give the folder again when it has finished\n$/);
		assert.ok(!existsSync(t.copy));
		assert.deepEqual(copyMeta(t), [undefined, undefined], "nothing remembered");
		// The daily call: it waits, exit code 0.
		const daily = cli(t, ["backup"]);
		assert.equal(daily.code, 0, daily.all);
		assert.match(daily.out, /a sync or an import is running; the copy waits for the next run\n$/);
		assert.equal(readFileSync(lock, "utf8"), lockToken(), "the lock is not this command's to take away");
		rmSync(lock);
		// Given again once the lock is free: made and remembered.
		assert.equal(cli(t, ["backup", t.copy]).code, 0);
		const set = copyMeta(t);
		assert.equal(set[0], t.copy);
		// A move to another disk while a sync runs: refused too, and the folder in use stays as it was.
		writeFileSync(lock, lockToken(), { mode: 0o600 });
		const other = join(t.base, "disk2-copy");
		const move = cli(t, ["backup", other]);
		assert.equal(move.code, 1, move.all);
		assert.ok(!existsSync(other));
		assert.deepEqual(copyMeta(t), set);
		rmSync(lock);
	});

	it("a copy that is not this archive's past: exit code 1, one line saying what to do, and the copy as it was", async () => {
		const t = await bench();
		t.db.close();
		assert.equal(cli(t, ["backup", t.copy]).code, 0);
		const before = readFileSync(join(t.copy, DB_FILE));
		const young = { ...t, dataDir: join(t.base, "young") };
		openArchive(young.dataDir).close();
		const r = cli(young, ["backup", t.copy]);
		assert.equal(r.code, 1, r.all);
		assert.match(r.all, new RegExp(`^error: the copy in ${esc(t.copy)} holds a sync of \\S+ that this archive has not made, so it is kept: restore the archive from it first, or move it away to start a new copy\\n$`));
		assert.ok(readFileSync(join(t.copy, DB_FILE)).equals(before));
		assert.match(cli(young, ["backup"]).out, /no copy on another disk is set up/, "nothing was remembered");
	});

	it("a new disk whose first copy failed, then away: status says not made yet, and the daily call exits 1 asking for the disk", async () => {
		const t = await bench();
		t.db.close();
		assert.equal(cli(t, ["backup", t.copy]).code, 0);
		const disk2 = join(t.base, "disk2");
		mkdirSync(join(disk2, "garmin-archive"), { recursive: true });
		chmodSync(join(disk2, "garmin-archive"), 0o500);
		cleanups.push(() => existsSync(join(disk2, "garmin-archive")) && chmodSync(join(disk2, "garmin-archive"), 0o700));
		const failed = cli(t, ["backup", join(disk2, "garmin-archive")]);
		assert.equal(failed.code, 1, failed.all);
		chmodSync(join(disk2, "garmin-archive"), 0o700);
		renameSync(disk2, join(t.base, "disk2-on-the-shelf"));
		assert.match(cli(t, ["status"]).out, new RegExp(`^copy on another disk: ${esc(join(disk2, "garmin-archive"))}, not made yet; the folder is not there now$`, "m"));
		const away = cli(t, ["backup"]);
		assert.equal(away.code, 1, away.all);
		assert.match(away.out, /no copy has been made yet\n {2}connect the disk so the first copy can be made\n$/);
	});

	it("an empty word for the folder (a variable that was empty), or one of spaces, is refused: nothing lands in the current folder, nothing is remembered", async () => {
		const t = await bench();
		t.db.close();
		// Run from a folder the copy could go to (apart from the archive, inside the fence), as a Desktop would be.
		for (const word of ["", "  "]) {
			const r = cli(t, ["backup", word], t.disk);
			assert.equal(r.code, 1, r.all);
			assert.match(r.all, /^error: give the folder of the copy: bin\/archive backup /m);
		}
		assert.deepEqual(readdirSync(t.disk), [], "nothing in the current folder");
		assert.doesNotMatch(cli(t, ["status"]).out, /copy on another disk/, "nothing remembered");
	});

	it("the daily call with no archive yet (a sync that stopped before making one) says so and exits 0, making nothing", async () => {
		const t = await bench();
		t.db.close();
		const r = cli({ ...t, dataDir: join(t.base, "no-archive") }, ["backup"]);
		assert.equal(r.code, 0, r.all);
		assert.match(r.out, new RegExp(`${LINE.source}there is no archive at .*no-archive/garmin\\.sqlite yet; nothing to copy\\n$`));
		assert.ok(!existsSync(join(t.base, "no-archive")));
	});

	it("refused, exit code 1, with nothing made: no archive yet, a folder outside the fence, a word too many", async () => {
		const t = await bench();
		t.db.close();
		const empty = { ...t, dataDir: join(t.base, "no-archive") };
		const none = cli(empty, ["backup", t.copy]);
		assert.equal(none.code, 1, none.all);
		assert.match(none.all, /error: There is no archive at .*no-archive\/garmin\.sqlite yet/);
		assert.ok(!existsSync(join(t.base, "no-archive")) && !existsSync(t.copy));

		const outside = cli(t, ["backup", "/no-such-disk-garmin-test/garmin-archive"]);
		assert.equal(outside.code, 1, outside.all);
		assert.match(outside.all, /error: refusing to work on an archive outside .*: \/no-such-disk-garmin-test\/garmin-archive/);

		const extra = cli(t, ["backup", t.copy, "again"]);
		assert.equal(extra.code, 1, extra.all);
		assert.match(extra.all, /error: unexpected argument: again/);
		assert.ok(!existsSync(t.copy));
	});
});

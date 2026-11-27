// A copy of the archive on another disk, in data/'s own layout: the database as one file that
// SQLite has checked, and the activity files and kept exports beside it. So the copy is an archive
// itself: `bin/archive status --data <copy>` reads it as it is, and the whole folder copied in place of
// data/ (the old data/ moved aside, times kept with cp -Rp) restores everything. Not the database
// alone over the old one: a garmin.sqlite-wal left by a cut-off run would be laid over the copy.
//
// The folder is given once (bin/archive backup <folder>) and remembered in the archive; the daily
// job then makes the copy after every sync while the disk is connected. Nothing in the copy is ever
// removed: a file is only replaced by a newer whole one, written under another name first. A copy
// that is not this archive's own past (made from another archive) is never replaced.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_FILE, getMeta, insideFence, setMeta } from "./db.ts";

/** The folders of data/ the copy takes besides the database. */
const FOLDERS = ["files", "export"];
/** The name a file has in the copy while it is being written. */
const UNFINISHED = ".backup-tmp";
/** What the sync and the import leave while they write (and this program here): not a file to copy. */
const HALF_WRITTEN = /\.(partial|tmp|backup-tmp)$/;
/** A copy older than this while the disk is away is worth telling the owner about. */
export const STALE_AFTER_DAYS = 7;
const DAY_MS = 24 * 3600 * 1000;

export interface BackupSummary {
	/** copied: made now; away: the folder is not there (the disk is not connected); unset: no folder was ever given. */
	outcome: "copied" | "away" | "unset";
	dir?: string;
	databaseBytes: number;
	files: { copied: number; bytes: number; there: number };
	/** When the last whole copy was made (before this run, when the disk is away). */
	lastAt?: string;
	/** Away for a week or more, or away without a copy ever made: the owner should hear of it. */
	stale: boolean;
}

/**
 * The regular files under `dir`, at any depth. Links and anything else are passed over, and so is
 * whatever lies behind a link to a folder (a recursive readdirSync would go in there).
 */
function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const found: string[] = [];
	const walk = (folder: string) => {
		for (const e of readdirSync(folder, { withFileTypes: true })) {
			const path = join(folder, e.name);
			if (e.isDirectory()) walk(path);
			else if (e.isFile()) found.push(path);
		}
	};
	walk(dir);
	return found;
}

/** Where a path really is, its last part allowed not to be there yet. */
const placeOf = (path: string) => (existsSync(path) ? realpathSync.native(path) : join(realpathSync.native(dirname(path)), basename(path)));

/**
 * The copy's newest sync or import that this archive has not made, or undefined. Both lists only
 * grow, so a copy of this archive's own past holds none: one that does was made from another archive
 * (a new one, started before the old one was restored) or from this one at a later point. A copy
 * that cannot be read is no one's past and gets replaced by a whole one.
 */
function notMadeHere(db: DatabaseSync, file: string): string | undefined {
	let copy: DatabaseSync | undefined;
	try {
		copy = new DatabaseSync(file, { readOnly: true });
		const tables = new Set((copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
		for (const [table, what] of [["run", "a sync"], ["import_run", "an import"]] as const) {
			// A copy made before the archive had imports has no import_run: nothing to compare there.
			if (!tables.has(table)) continue;
			const last = copy.prepare(`SELECT id, started_at FROM ${table} ORDER BY id DESC LIMIT 1`).get() as { id: number; started_at: string } | undefined;
			if (last && !db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND started_at = ?`).get(last.id, last.started_at)) return `${what} of ${last.started_at}`;
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		copy?.close();
	}
}

/**
 * Makes the copy. `dir` given: that folder becomes the copy's (made if missing, but never the folder
 * it lies in, so a disk that is not connected cannot turn into an empty folder on this one).
 * Otherwise the folder given before; when it is not there now, nothing is done. Whatever refuses a
 * folder does so before anything is written or remembered.
 */
export function runBackup(o: { db: DatabaseSync; dataDir: string; dir?: string; now?: () => Date }): BackupSummary {
	const now = o.now ?? (() => new Date());
	const dataDir = resolve(o.dataDir);
	const given = o.dir === undefined ? undefined : resolve(o.dir);
	const dir = given ?? getMeta(o.db, "backup_dir");
	const s: BackupSummary = { outcome: "unset", databaseBytes: 0, files: { copied: 0, bytes: 0, there: 0 }, lastAt: getMeta(o.db, "backup_at"), stale: false };
	if (!dir) return s;
	s.dir = dir;
	// The copy is laid out as an archive, so the fence that keeps the tests in their temp folders
	// judges it as one.
	insideFence(dir);
	if (given === undefined && !existsSync(dir)) {
		s.outcome = "away";
		s.stale = s.lastAt === undefined || now().getTime() - Date.parse(s.lastAt) >= STALE_AFTER_DAYS * DAY_MS;
		return s;
	}
	if (given !== undefined && !existsSync(dirname(dir))) throw new Error(`there is no folder ${dirname(dir)}: connect the disk, or give a folder in one that is there`);
	const [at, here] = [placeOf(dir), realpathSync.native(dataDir)];
	if (at === here || at.startsWith(here + sep) || here.startsWith(at + sep)) throw new Error(`the copy must lie apart from the archive's own folder ${dataDir}`);
	// A copy that is not this archive's past may be the only whole database left (a new Mac, set up
	// before the archive was restored): it stays as it is.
	const foreign = existsSync(join(dir, DB_FILE)) ? notMadeHere(o.db, join(dir, DB_FILE)) : undefined;
	if (foreign) throw new Error(`the copy in ${dir} holds ${foreign} that this archive has not made, so it is kept: restore the archive from it first, or move it away to start a new copy`);
	if (given !== undefined && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
	if (!statSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
	// files/ and export/ of the copy are its own folders: one that is a link would take the sweep below,
	// and the files, into a folder somewhere else.
	for (const folder of FOLDERS) {
		const st = lstatSync(join(dir, folder), { throwIfNoEntry: false });
		if (st && !st.isDirectory()) throw new Error(`${join(dir, folder)} is not a folder of the copy's own (a link?); nothing was copied`);
	}
	if (given !== undefined) {
		if (getMeta(o.db, "backup_dir") !== dir) {
			// The time of the last copy belongs to the folder it was made in.
			o.db.prepare("DELETE FROM meta WHERE key = 'backup_at'").run();
			s.lastAt = undefined;
		}
		setMeta(o.db, "backup_dir", dir);
	}

	// The folder as it is now. A disk pulled half way can leave the folder it was mounted on behind,
	// empty, on this disk: nothing is written once the copy's folder is gone or is another folder.
	const { dev, ino } = statSync(dir, { bigint: true });
	const stillThere = () => {
		const st = statSync(dir, { bigint: true, throwIfNoEntry: false });
		if (!st?.isDirectory() || st.dev !== dev || st.ino !== ino) throw new Error(`${dir} went away during the copy (was the disk disconnected?); the next run catches up`);
	};
	/** The folders below the copy's own, one at a time: never the copy's folder or one above it. */
	const made = new Set<string>();
	const makeBelow = (folder: string) => {
		let path = dir;
		for (const part of relative(dir, folder).split(sep).filter(Boolean)) {
			path = join(path, part);
			if (made.has(path)) continue;
			try {
				mkdirSync(path, { mode: 0o700 });
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				if (!lstatSync(path).isDirectory()) throw new Error(`${path} is in the way: it is not a folder of the copy's own (a link?)`);
			}
			made.add(path);
		}
	};

	// What a copy cut off half way left behind (the disk pulled out, say): this program's own names, and
	// only where it writes, so a folder given on a full disk is not searched from top to bottom.
	for (const f of [join(dir, DB_FILE + UNFINISHED), ...FOLDERS.flatMap((folder) => filesUnder(join(dir, folder)))]) {
		if (f.endsWith(UNFINISHED)) rmSync(f, { force: true });
	}

	// The files first: the database copied after them never names a file the copy does not have.
	for (const folder of FOLDERS) {
		const from = join(dataDir, folder);
		for (const src of filesUnder(from)) {
			if (HALF_WRITTEN.test(src)) continue;
			const dest = join(dir, folder, relative(from, src));
			const was = statSync(src);
			let there: ReturnType<typeof lstatSync> | undefined;
			try {
				there = lstatSync(dest);
			} catch {
				// Not in the copy yet.
			}
			// Same size and time as here: the same file (two seconds of slack for disks that keep coarse times).
			if (there?.isFile() && there.size === was.size && Math.abs(there.mtimeMs - was.mtimeMs) < 2000) {
				s.files.there++;
				continue;
			}
			stillThere();
			makeBelow(dirname(dest));
			const part = dest + UNFINISHED;
			try {
				copyFileSync(src, part);
				utimesSync(part, was.atime, was.mtime);
				renameSync(part, dest);
			} catch (err) {
				rmSync(part, { force: true });
				throw err;
			}
			s.files.copied++;
			s.files.bytes += was.size;
		}
	}

	// The database as one consistent snapshot (SQLite's own, safe while the archive is open), and only
	// once SQLite has checked it does it take the place of the previous copy.
	stillThere();
	const part = join(dir, DB_FILE + UNFINISHED);
	try {
		o.db.prepare("VACUUM INTO ?").run(part);
		const copy = new DatabaseSync(part, { readOnly: true });
		let check: unknown[];
		try {
			check = copy.prepare("PRAGMA quick_check").all();
		} finally {
			copy.close();
		}
		if (check.length !== 1 || (check[0] as { quick_check?: unknown }).quick_check !== "ok") {
			throw new Error(`the new copy of the database failed SQLite's check (${JSON.stringify(check).slice(0, 200)}); the previous copy is kept`);
		}
		s.databaseBytes = statSync(part).size;
		stillThere();
		renameSync(part, join(dir, DB_FILE));
	} catch (err) {
		rmSync(part, { force: true });
		throw err;
	}
	s.lastAt = now().toISOString();
	setMeta(o.db, "backup_at", s.lastAt);
	s.outcome = "copied";
	return s;
}

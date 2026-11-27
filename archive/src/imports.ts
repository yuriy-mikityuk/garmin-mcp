// Imports the two account exports a person can ask for: Garmin's ("Export Your Data") and
// Strava's ("Download your account"). Each arrives as one zip file.
//
// What the API side of the archive keeps to holds here too:
// - Records are stored verbatim, and views turn them into columns.
// - Importing the same export again changes nothing. A newer export adds what is new; what an
//   older one had and the newer one lacks stays.
// - An export that does not look as expected is refused as a whole: nothing is written.
// - Nothing here touches what the sync stores (day_data, activity, snapshot).
// - What is worked out from a record or file (its day, a file's type and time) is worked out
//   again on every import, so importing once more after this code has changed brings those up
//   to date. One thing stays once it was found: which activity a file of the watch belongs to.
// - Which Garmin activity a Strava activity is goes by Garmin's list, which grows with every
//   sync. So that is said again after every import and after every sync (rematchStrava).
// The zip is read in memory and never unpacked to disk.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { getMeta, insideFence } from "./db.ts";
import { canonical, depthOf, isDay, isObj, isRawNumber, type Json, type Obj, oneLine, parseExact, sha256 } from "./util.ts";
import { readZip, type ZipEntry } from "./zip.ts";

export type ExportSource = "garmin_export" | "strava_export";

/** The export cannot be imported as it is. Nothing was written. */
export class ImportRefused extends Error {
	constructor(message: string) {
		// Names out of the zip are part of the message; a line break or an escape in one must not reach the terminal.
		super(oneLine(message));
		this.name = "ImportRefused";
	}
}

export interface ImportOptions {
	db: DatabaseSync;
	/** Folder that holds the database; the export is kept in its `export` folder. */
	dataDir: string;
	/** The export as it was downloaded: a zip file. */
	file: string;
	now?: () => Date;
	log?: (line: string) => void;
	/** The largest export that is read, in bytes. The whole zip is held in memory. */
	maxBytes?: number;
}

/** No export of one person is near this; one that is would not fit in memory at once. */
const MAX_EXPORT_BYTES = 1_500_000_000;

export interface ImportSummary {
	runId: number;
	source: ExportSource;
	fileName: string;
	fileSha256: string;
	/** Where the export is kept, relative to the data folder. */
	keptAs: string;
	/** Records per kind: how many the export has, and how many of them were not in the archive yet. */
	records: Record<string, { seen: number; added: number }>;
	/** Files (FIT, GPX, TCX) indexed: how many the export has, how many were new, and how many of each kind. */
	files: { seen: number; added: number; byKind: Record<string, number> };
	/** Strava only: the activities of its list and how they relate to Garmin's. */
	strava?: { activities: number; added: number; changed: number; sameAsGarmin: number; overlapGarmin: number; onlyInStrava: number };
	/** Entries of the zip that were left alone, counted by folder. */
	leftInZip: Record<string, number>;
	/** Plain sentences that compare the export with what the archive holds from the API. */
	checks: string[];
}

// ---- small readers ---------------------------------------------------------

/** CSV as Strava writes it: quoted cells, doubled quotes, line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
		const c = text[i]!;
		if (quoted) {
			if (c !== '"') cell += c;
			else if (text[i + 1] === '"') {
				cell += '"';
				i++;
			} else quoted = false;
		} else if (c === '"') quoted = true;
		else if (c === ",") {
			row.push(cell);
			cell = "";
		} else if (c === "\n" || c === "\r") {
			if (c === "\r" && text[i + 1] === "\n") i++;
			row.push(cell);
			cell = "";
			if (row.length > 1 || row[0] !== "") rows.push(row);
			row = [];
		} else cell += c;
	}
	if (cell !== "" || row.length) {
		row.push(cell);
		rows.push(row);
	}
	return rows;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** "YYYY-MM-DD HH:MM:SS" in UTC, the form Garmin's list uses for start times. */
const gmtText = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** The same moment on the clock of `timeZone`, as "YYYY-MM-DD HH:MM:SS". Falls back to UTC for an unknown zone. */
export function localText(ms: number, timeZone: string | undefined): string {
	try {
		const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
		const p = (type: string) => parts.find((x) => x.type === type)!.value;
		return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")}:${p("second")}`;
	} catch {
		return gmtText(ms);
	}
}

const RU_MONTHS: Record<string, number> = { янв: 1, февр: 2, фев: 2, мар: 3, апр: 4, мая: 5, май: 5, июн: 6, июл: 7, авг: 8, сент: 9, сен: 9, окт: 10, нояб: 11, ноя: 11, дек: 12 };
const EN_MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/**
 * The date of an activity in Strava's list, which is UTC and written in the language of the
 * account: "24 апр. 2021 г., 08:25:00" or "Apr 24, 2021, 8:25:00 AM". Milliseconds, or undefined
 * for a wording this does not know.
 */
export function parseStravaDate(text: string): number | undefined {
	// A date or a time of day that does not exist is not read as the next one that does.
	const moment = (year: number, month: number, day: number, hour: number, minute: number, second: number): number | undefined => {
		if (hour > 23 || minute > 59 || second > 59) return undefined;
		const ms = Date.UTC(year, month - 1, day, hour, minute, second);
		const d = new Date(ms);
		return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? ms : undefined;
	};
	const s = text.replace(/[\s  ]+/g, " ").trim();
	const ru = s.match(/^(\d{1,2}) ([а-яё]+)\.? (\d{4}) г\., (\d{1,2}):(\d{2}):(\d{2})$/i);
	if (ru) {
		const month = RU_MONTHS[ru[2]!.toLowerCase()];
		return month ? moment(+ru[3]!, month, +ru[1]!, +ru[4]!, +ru[5]!, +ru[6]!) : undefined;
	}
	const en = s.match(/^([a-z]{3})[a-z]*\.? (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2}):(\d{2}) ?(am|pm)?$/i);
	if (en) {
		const month = EN_MONTHS[en[1]!.toLowerCase()];
		if (!month) return undefined;
		let hour = +en[4]!;
		if (en[7]) {
			if (hour < 1 || hour > 12) return undefined;
			hour = (hour % 12) + (en[7].toLowerCase() === "pm" ? 12 : 0);
		}
		return moment(+en[3]!, month, +en[2]!, hour, +en[5]!, +en[6]!);
	}
	return undefined;
}

/** Strava's activity types, in English and in Russian, folded into the groups v_activities uses. */
const STRAVA_SPORT: [RegExp, string][] = [
	[/^(ride|virtual ride|e-bike ride|gravel ride|mountain bike ride|handcycle|velomobile|велосипед|заезд|виртуальный заезд|заезд на электровелосипеде|гравийный заезд|заезд на горном велосипеде)$/i, "cycling"],
	[/^(run|trail run|virtual run|бег|забег|трейлраннинг|виртуальный забег)$/i, "running"],
	[/^(walk|hike|ходьба|хайкинг|прогулка|поход)$/i, "walking_hiking"],
	[/^(swim|плавание|заплыв)$/i, "swimming"],
	[/^(weight training|crossfit|workout with weights|силовая тренировка|кроссфит)$/i, "gym"],
	[/^(yoga|pilates|йога|пилатес)$/i, "mind_body"],
];
export const stravaSport = (type: string): string => STRAVA_SPORT.find(([re]) => re.test(type.trim()))?.[1] ?? "other";

/** The type and creation time in a FIT file's first message (file_id). Empty for anything that is not a FIT file. */
export function fitFileId(b: Buffer): { type?: number; createdMs?: number } {
	try {
		const headerSize = b[0]!;
		if (b.length < headerSize + 6 || b.toString("latin1", 8, 12) !== ".FIT") return {};
		let o = headerSize;
		const header = b[o++]!;
		if (!(header & 0x40) || header & 0x80) return {}; // the first record has to be a definition
		o++; // reserved
		const big = b[o++] === 1;
		const global = big ? b.readUInt16BE(o) : b.readUInt16LE(o);
		o += 2;
		const count = b[o++]!;
		const fields: [number, number][] = [];
		for (let i = 0; i < count; i++, o += 3) fields.push([b[o]!, b[o + 1]!]);
		if (header & 0x20) o += 1 + b[o]! * 3; // developer fields
		if (global !== 0) return {};
		o++; // the header of the data record that follows
		const out: { type?: number; createdMs?: number } = {};
		for (const [number, size] of fields) {
			if (number === 0 && size === 1) out.type = b[o];
			if (number === 4 && size === 4) {
				const seconds = big ? b.readUInt32BE(o) : b.readUInt32LE(o);
				// FIT counts seconds from the last day of 1989.
				if (seconds !== 0xffffffff && seconds > 0x10000000) out.createdMs = (seconds + 631065600) * 1000;
			}
			o += size;
		}
		return out;
	} catch {
		return {};
	}
}

/** The first time stamp in a GPX or TCX file. */
function firstTimeInXml(b: Buffer): number | undefined {
	const m = b.toString("utf8", 0, 20000).match(/<time>([^<]+)<\/time>|<Id>([^<]+)<\/Id>/);
	const ms = m ? Date.parse((m[1] ?? m[2])!.trim()) : Number.NaN;
	return Number.isNaN(ms) ? undefined : ms;
}

// ---- the import ------------------------------------------------------------

/**
 * Garmin puts the account's e-mail address in front of many names
 * ("name@host_1_summarizedActivities.json", "name@host_123.fit"). This is the text without it:
 * the word that holds the @, up to and with the underscore after the host. Nothing the import
 * stores or prints carries the address.
 */
export const withoutAddress = (text: string): string => text.replace(/[^\s/!()]*@[^\s_/!()]*_?/g, "");

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** What was put under a name that comes out of the zip, never what every object has ("constructor", "valueOf"). */
const own = <T>(o: Record<string, T>, key: string, otherwise: T): T => (Object.hasOwn(o, key) ? o[key]! : otherwise);
/** Puts a value under a name that comes out of the zip: the object's own field, also for "__proto__". */
const put = <T>(o: Record<string, T>, key: string, value: T): T => {
	Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
	return value;
};

/**
 * Bounds on what one import unpacks, in bytes. The largest part of a real export unpacks to 40 MB,
 * all the parts an import reads to a few hundred MB; a zip may declare far more than it holds.
 */
const MAX_PART_BYTES = 256 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;

interface Unpack {
	/** Unpacks an entry of the export. Damage in it refuses the import and names the part. */
	(e: ZipEntry, where?: string): Buffer;
	/** Counts bytes that are about to be unpacked against the bounds; refuses the import beyond them. */
	count(bytes: number, where: string): void;
}

/** Unpacks the entries of one export, within the bounds. Both are checked on the size the zip declares, before anything is unpacked. */
function unpacker(): Unpack {
	let left = MAX_UNPACKED_BYTES;
	const count = (bytes: number, where: string) => {
		if (bytes > MAX_PART_BYTES) throw new ImportRefused(withoutAddress(`${where} in the export unpacks to ${bytes} bytes, more than the ${MAX_PART_BYTES} this import takes from one part`));
		left -= bytes;
		if (left < 0) throw new ImportRefused(`the parts of the export this import reads unpack to more than ${MAX_UNPACKED_BYTES} bytes, more than it takes at once`);
	};
	const unpack = (e: ZipEntry, where = e.name): Buffer => {
		count(e.size, where);
		try {
			return e.read();
		} catch (err) {
			throw new ImportRefused(withoutAddress(`${where} in the export cannot be read (${messageOf(err)})`));
		}
	};
	return Object.assign(unpack, { count });
}

/** A part of the copy of an export that an import stopped while writing it. */
const PARTIAL = /^(?:garmin|strava)-export-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.zip\.partial$/;
/** True when anything at all is at the path, a link that leads nowhere too. */
const lexists = (path: string) => {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
};
/**
 * Where the path really is, links followed; nothing for a path that leads nowhere. The system's own
 * answer: on a disk that ignores case (macOS) it spells each folder as the disk has it, not as the
 * path was typed, so two spellings of one file give the same text.
 */
const realOrNot = (path: string): string | undefined => {
	try {
		return realpathSync.native(path);
	} catch {
		return undefined;
	}
};

export function runImport(o: ImportOptions): ImportSummary {
	insideFence(o.dataDir);
	const { db } = o;
	const now = o.now ?? (() => new Date());
	const log = o.log ?? (() => {});
	if (!existsSync(o.file) || !statSync(o.file).isFile()) throw new ImportRefused(`there is no file at ${o.file}`);
	const limit = o.maxBytes ?? MAX_EXPORT_BYTES;
	if (statSync(o.file).size > limit) throw new ImportRefused(`the file has ${statSync(o.file).size} bytes, more than the ${limit} this import reads at once`);
	const zip = readFileSync(o.file);
	const bytes = zip.length;
	const fileSha256 = sha256(zip);
	let entries: ZipEntry[];
	try {
		entries = readZip(zip);
	} catch (err) {
		throw new ImportRefused(`${basename(o.file)} cannot be read as a zip file (${messageOf(err)})`);
	}
	const unpack = unpacker();
	const names = new Set(entries.map((e) => e.name));
	const source: ExportSource | undefined = entries.some((e) => e.name.startsWith("DI_CONNECT/")) ? "garmin_export" : names.has("activities.csv") ? "strava_export" : undefined;
	if (!source) throw new ImportRefused(`${basename(o.file)} is neither a Garmin account export (no DI_CONNECT folder) nor a Strava archive (no activities.csv)`);

	const summary: ImportSummary = {
		runId: 0,
		source,
		fileName: basename(o.file),
		fileSha256,
		keptAs: "",
		records: {},
		files: { seen: 0, added: 0, byKind: {} },
		leftInZip: {},
		checks: [],
	};
	const left = (name: string) => {
		const parts = name.split("/");
		const depth = name.startsWith("DI_CONNECT/") ? 2 : 1;
		const key = withoutAddress(parts.length > depth ? `${parts.slice(0, depth).join("/")}/` : name);
		put(summary.leftInZip, key, own(summary.leftInZip, key, 0) + 1);
	};

	// Everything is read and checked first; the database is written in one transaction at the end.
	const writes: (() => void)[] = [];
	const at = now().toISOString();
	let runId = 0;

	const upsertRecord = db.prepare(
		`INSERT INTO export_record (source, kind, sha256, day, payload, first_run, last_run) VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(source, kind, sha256) DO UPDATE SET last_run = excluded.last_run, day = excluded.day`,
	);
	const hasRecord = db.prepare("SELECT 1 FROM export_record WHERE source = ? AND kind = ? AND sha256 = ?");
	const addRecord = (kind: string, record: Json, day: string | null) => {
		const payload = JSON.stringify(record);
		const hash = sha256(canonical(record));
		const count = Object.hasOwn(summary.records, kind) ? summary.records[kind]! : put(summary.records, kind, { seen: 0, added: 0 });
		count.seen++;
		writes.push(() => {
			if (!hasRecord.get(source, kind, hash)) count.added++;
			upsertRecord.run(source, kind, hash, day, payload, runId, runId);
		});
	};

	// Which activity a file belongs to is known by its content, which never changes: an id found
	// once stays, also when a later import cannot work it out (the API's file is no longer on disk).
	const upsertFile = db.prepare(
		`INSERT INTO export_file (source, sha256, path, bytes, format, fit_type, created_gmt, activity_id, first_run, last_run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(source, sha256) DO UPDATE SET path = excluded.path, last_run = excluded.last_run, activity_id = coalesce(excluded.activity_id, activity_id),
			format = excluded.format, fit_type = excluded.fit_type, created_gmt = excluded.created_gmt`,
	);
	const hasFile = db.prepare("SELECT 1 FROM export_file WHERE source = ? AND sha256 = ?");
	const seenFiles = new Set<string>();
	/** Indexes one file of the export. Returns its content hash. */
	const addFile = (path: string, content: Buffer, format: string, activityId: number | null = null, hash = sha256(content)): string => {
		const fit = format === "fit" ? fitFileId(content) : {};
		const created = format === "fit" ? fit.createdMs : firstTimeInXml(content);
		const kind = format === "fit" ? `fit type ${fit.type ?? "?"}` : format;
		if (!seenFiles.has(hash)) {
			seenFiles.add(hash);
			summary.files.seen++;
			put(summary.files.byKind, kind, own(summary.files.byKind, kind, 0) + 1);
		}
		const size = content.length;
		writes.push(() => {
			if (!hasFile.get(source, hash)) summary.files.added++;
			upsertFile.run(source, hash, path, size, format, fit.type ?? null, created === undefined ? null : gmtText(created), activityId, runId, runId);
		});
		return hash;
	};

	if (source === "garmin_export") importGarmin(db, o.dataDir, entries, unpack, summary, addRecord, addFile, left, log);
	else importStrava(db, entries, unpack, summary, addRecord, addFile, left, writes, () => runId);

	// Keep the export itself: the index of files points into it. It is the owner's alone, also when
	// it already lay there, as far as its mode can be changed: a locked file is still the copy.
	// A link is never taken for the copy: what it points to may go away.
	const exportDir = join(o.dataDir, "export");
	const tighten = (path: string, mode: number) => {
		try {
			if ((statSync(path).mode & 0o777) !== mode) chmodSync(path, mode);
		} catch {
			// The mode is a nicety, not a reason to refuse a sound export.
		}
	};
	/** The copy this run made, to take it away again when the writes fail. */
	let made: string | undefined;
	let kept: string | undefined;
	try {
		mkdirSync(exportDir, { recursive: true, mode: 0o700 });
		tighten(exportDir, 0o700);
		const there = readdirSync(exportDir);
		kept = there.find((name) => {
			if (name.endsWith(".partial")) return false;
			const p = join(exportDir, name);
			try {
				return lstatSync(p).isFile() && lstatSync(p).size === bytes && sha256(readFileSync(p)) === fileSha256;
			} catch {
				return false; // something that cannot be looked at or read is not the copy
			}
		});
		if (kept) tighten(join(exportDir, kept), 0o600);
		else {
			// What an import that was stopped left half written: this program's own names only, and never
			// the file being imported, which may lie here under such a name and then be its only copy.
			const given = realOrNot(o.file);
			for (const name of there) {
				if (!PARTIAL.test(name) || (given !== undefined && realOrNot(join(exportDir, name)) === given)) continue;
				try {
					rmSync(join(exportDir, name), { force: true });
				} catch {
					// A folder of that name, say: the write below then says what is in the way.
				}
			}
			kept = `${source.replace("_", "-")}-${at.slice(0, 10)}-${fileSha256.slice(0, 8)}.zip`;
			const final = join(exportDir, kept);
			const partial = `${final}.partial`;
			// What lies under the final name is replaced by a whole copy, and stays if the writes fail.
			const free = !lexists(final);
			try {
				// The bytes that were read and imported, not whatever is at the path by now; under another
				// name until it is whole; and made new, so nothing is written through a link.
				writeFileSync(partial, zip, { mode: 0o600, flag: "wx" });
				renameSync(partial, final);
			} catch (err) {
				// EEXIST: something lay under that name before this run, and it is not this run's to remove.
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
					try {
						if (lexists(partial) && lstatSync(partial).isFile()) rmSync(partial, { force: true });
					} catch {
						// The first error is the one to report.
					}
				}
				throw err;
			}
			if (free) made = final;
		}
	} catch (err) {
		throw new ImportRefused(`the export cannot be kept in ${exportDir} (${messageOf(err)})`);
	}
	summary.keptAs = join("export", kept);

	db.exec("BEGIN");
	try {
		runId = Number(db.prepare("INSERT INTO import_run (source, file_name, file_sha256, file_bytes, started_at) VALUES (?, ?, ?, ?, ?)").run(source, kept, fileSha256, bytes, at).lastInsertRowid);
		summary.runId = runId;
		for (const write of writes) write();
		db.prepare("UPDATE import_run SET finished_at = ?, summary_json = ? WHERE id = ?").run(now().toISOString(), JSON.stringify(summary), runId);
		db.exec("COMMIT");
	} catch (err) {
		// SQLite may have rolled back by itself (a full disk): the first error is the one to report.
		if (db.isTransaction) db.exec("ROLLBACK");
		if (made) rmSync(made, { force: true });
		throw err;
	}
	return summary;
}

// ---- Garmin's account export -----------------------------------------------

/** Folders with training and health data. The rest (account, contacts, consents, backups) stays in the zip. */
const GARMIN_TAKEN = /^DI_CONNECT\/(?:(?:DI-ATP|DI-Connect-Aggregator|DI-Connect-Fitness|DI-Connect-Health-ECG|DI-Connect-Metrics|DI-Connect-Routing|DI-Connect-Wellness)\/[^/]+\.json|DI-Connect-User\/(?:UserGoal_[^/]*|CalendarItems)\.json)$/;
/** Zips inside the export that hold the files the watch uploaded. */
const GARMIN_UPLOADS = /^DI_CONNECT\/(?:DI-Connect-Uploaded-Files|DI-Connect-Health-Uploaded-Files)\/[^/]+\.zip$/;

/** "TrainingHistory_20220413_20220722_123456789.json" -> "TrainingHistory": the name without dates, ids and the address. */
export function garminKind(path: string): string {
	const name = basename(path).replace(/\.json$/i, "");
	const kept = withoutAddress(name).split("_").filter((part) => part !== "" && !/^\d[\d-]*$/.test(part));
	return kept.join("_") || withoutAddress(name) || "unnamed";
}

/** A record of the export: an object. A number kept as its digits (see parseExact) is not one. */
const isRecord = (v: unknown): v is Obj => isObj(v) && !isRawNumber(v);

/** Where a record's calendar date is, for the kinds that do not simply call it calendarDate. */
const GARMIN_DAY: Record<string, (r: Obj) => unknown> = {
	summarizedActivities: (r) => r.startTimeLocal,
	fitnessAgeData: (r) => r.asOfDateGmt,
	userBioMetrics: (r) => (isObj(r.metaData) ? r.metaData.calendarDate : undefined),
	Health_Uploaded_ECG_Details: (r) => (isObj(r.summary) ? r.summary.startTimeLocal : undefined),
	personalRecord: (r) => r.prStartTimeGMT,
	// A sleep record that holds naps and no night has its date on the naps only.
	sleepData: (r) => r.calendarDate ?? (Array.isArray(r.napList) && isObj(r.napList[0]) ? r.napList[0].calendarDate : undefined),
};

const JAVA_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** How deep SQLite's JSON functions read: a record nested deeper would make every query on its kind fail. */
const MAX_JSON_DEPTH = 1000;

/**
 * A date as YYYY-MM-DD. Garmin writes dates as text, as milliseconds, and in places the way Java
 * prints a moment ("Thu May 07 07:48:21 GMT 2026"). Such a moment is in GMT. A personal record of a
 * day is written at the local midnight that began it, the evening before in GMT for a zone east of
 * it: when the sync has a daily summary that began at that moment, its day is the one, on whatever
 * clock the owner lived by then (`midnights`, from GMT moment to day). Otherwise the day on the clock
 * of the profile's time zone. (A personal record about an activity takes the activity's own day
 * instead: the owner may have recorded it in another time zone.)
 */
function dayOfValue(v: unknown, timeZone: string | undefined, midnights: Map<string, string>): string | null {
	if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
	const java = typeof v === "string" ? v.match(/^[A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) GMT (\d{4})$/) : null;
	if (java) {
		const day = `${java[6]}-${pad(JAVA_MONTHS.indexOf(java[1]!) + 1)}-${pad(+java[2]!)}`;
		if (!isDay(day) || +java[3]! > 23 || +java[4]! > 59 || +java[5]! > 59) return null;
		const at = `${day}T${java[3]}:${java[4]}:${java[5]}`;
		return midnights.get(at) ?? localText(Date.parse(`${at}Z`), timeZone).slice(0, 10);
	}
	if (typeof v === "number" && v > 946_684_800_000 && v < 4_102_444_800_000) return new Date(v).toISOString().slice(0, 10);
	return null;
}

/**
 * The records in one JSON file of the export. Most files are a list of records. Some wrap their one
 * list in an object ([{"personalRecords": [...]}]); anything else is one record as it stands.
 */
export function garminRecords(json: Json): Json[] {
	if (Array.isArray(json) && json.length === 1 && isRecord(json[0])) {
		const values = Object.values(json[0]);
		if (values.length === 1 && Array.isArray(values[0]) && values[0].every(isRecord)) return values[0];
	}
	if (Array.isArray(json) && json.every(isRecord)) return json;
	return [json];
}

function importGarmin(
	db: DatabaseSync,
	dataDir: string,
	entries: ZipEntry[],
	unpack: Unpack,
	summary: ImportSummary,
	addRecord: (kind: string, record: Json, day: string | null) => void,
	addFile: (path: string, content: Buffer, format: string, activityId?: number | null, hash?: string) => string,
	left: (name: string) => void,
	log: (line: string) => void,
) {
	const exportActivityIds = new Set<number>();
	const exportDays: Record<string, Set<string>> = { UDSFile: new Set(), sleepData: new Set() };
	const timeZone = getMeta(db, "time_zone");
	// A personal record about an activity belongs to that activity's day, on the clock it was recorded by.
	const activityDay = new Map((db.prepare("SELECT activity_id, substr(start_local, 1, 10) AS day FROM activity WHERE start_local IS NOT NULL").all() as { activity_id: number; day: string }[]).map((a) => [a.activity_id, a.day]));
	// The moment in GMT each day of the sync's daily summaries began ("2026-02-07T15:00:00"): a record
	// written at that moment is of that day, also on a trip to another time zone.
	const began = db.prepare("SELECT day, json_extract(payload, '$.wellnessChronology.startTimestampGmt') AS at FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL").all() as { day: string; at: unknown }[];
	const midnights = new Map(began.filter((r) => typeof r.at === "string").map((r) => [(r.at as string).slice(0, 19), r.day]));
	for (const e of entries) {
		if (GARMIN_UPLOADS.test(e.name)) continue;
		if (!GARMIN_TAKEN.test(e.name)) {
			left(e.name);
			continue;
		}
		const text = unpack(e).toString("utf8");
		const tooDeep = () => new ImportRefused(`${withoutAddress(e.name)} in the export is nested deeper than this import can store`);
		let json: Json;
		try {
			// Numbers are kept as written: the halves of an activity's uuid do not fit a JavaScript number.
			json = parseExact(text);
		} catch (err) {
			if (err instanceof RangeError) throw tooDeep();
			// The parser's own words quote the text it stumbled on, which is the owner's data: they stay out.
			throw new ImportRefused(`${withoutAddress(e.name)} in the export is not readable JSON`);
		}
		const kind = garminKind(e.name);
		const dayOf = own(GARMIN_DAY, kind, (r: Obj) => r.calendarDate);
		try {
			for (const record of garminRecords(json)) {
				// A record deeper than SQLite reads JSON would make every query on its kind fail.
				if (depthOf(record) > MAX_JSON_DEPTH) throw tooDeep();
				const ofActivity = kind === "personalRecord" && isRecord(record) && typeof record.activityId === "number" ? activityDay.get(record.activityId) : undefined;
				const day = ofActivity ?? (isRecord(record) ? dayOfValue(dayOf(record), timeZone, midnights) : null);
				addRecord(kind, record, day);
				if (kind === "summarizedActivities" && isRecord(record) && typeof record.activityId === "number") exportActivityIds.add(record.activityId);
				if (day && Object.hasOwn(exportDays, kind)) {
					// A sleep record without a night (naps only, or an empty shell) is not a night.
					if (kind !== "sleepData" || (isRecord(record) && record.sleepStartTimestampGMT != null)) exportDays[kind]!.add(day);
				}
			}
		} catch (err) {
			if (err instanceof RangeError) throw new ImportRefused(`${withoutAddress(e.name)} in the export is nested deeper than this import can store`);
			throw err;
		}
	}

	// The files the watch uploaded. An activity's file is the same file the API hands out inside
	// <activityId>.zip, so its content says which activity it belongs to.
	// A multisport activity and its legs share one file: the first id listed (the parent) keeps it.
	const byContent = new Map<string, number>();
	const stored = db.prepare("SELECT activity_id, file_path FROM activity WHERE file_status = 200 AND file_path IS NOT NULL ORDER BY activity_id").all() as { activity_id: number; file_path: string }[];
	for (const a of stored) {
		const path = join(dataDir, a.file_path);
		if (!existsSync(path)) continue;
		try {
			const raw = readFileSync(path);
			const contents = a.file_path.endsWith(".zip") ? readZip(raw).map((inner) => inner.read()) : [raw];
			for (const content of contents) {
				const hash = sha256(content);
				if (!byContent.has(hash)) byContent.set(hash, a.activity_id);
			}
		} catch {
			// A stored file that cannot be read says nothing here; the sync's own checks cover it.
		}
	}
	// Counted by content: the same file under two names is one file.
	const activityFiles = new Set<string>();
	const sameAsApi = new Set<string>();
	for (const e of entries) {
		if (!GARMIN_UPLOADS.test(e.name)) continue;
		let inner: ZipEntry[];
		try {
			inner = readZip(unpack(e));
		} catch (err) {
			if (err instanceof ImportRefused) throw err;
			throw new ImportRefused(`${withoutAddress(e.name)} in the export cannot be read as a zip file (${messageOf(err)})`);
		}
		for (const f of inner) {
			if (!/\.fit$/i.test(f.name)) {
				left(`${e.name}!/${f.name}`);
				continue;
			}
			const content = unpack(f, `${e.name}!/${f.name}`);
			const hash = sha256(content);
			const isActivity = fitFileId(content).type === 4;
			const activityId = isActivity ? (byContent.get(hash) ?? null) : null;
			if (isActivity) activityFiles.add(hash);
			if (activityId !== null) sameAsApi.add(hash);
			// Garmin names each file with the account's address in front; the path is kept without it.
			addFile(`${e.name}!/${withoutAddress(f.name)}`, content, "fit", activityId, hash);
		}
	}
	log(`${summary.files.seen} files from the watch indexed`);

	// How the export compares with what the API gave.
	const apiIds = new Set((db.prepare("SELECT activity_id FROM activity").all() as { activity_id: number }[]).map((a) => a.activity_id));
	if (exportActivityIds.size || apiIds.size) {
		const both = [...exportActivityIds].filter((id) => apiIds.has(id)).length;
		summary.checks.push(`activities: ${exportActivityIds.size} in the export, ${apiIds.size} from the API, ${both} in both, ${exportActivityIds.size - both} only in the export, ${apiIds.size - both} only from the API`);
	}
	if (activityFiles.size) summary.checks.push(`activity files: ${activityFiles.size} in the export, ${sameAsApi.size} of them byte for byte the file the API gave`);
	const apiDays = (dataset: string, extra = "") => new Set((db.prepare(`SELECT day FROM day_data WHERE dataset = ? AND payload IS NOT NULL ${extra}`).all(dataset) as { day: string }[]).map((r) => r.day));
	// Each is told when either side has something to compare.
	const compareDays = (what: string, exportSet: Set<string>, apiSet: Set<string>) => {
		if (!exportSet.size && !apiSet.size) return;
		const both = [...exportSet].filter((d) => apiSet.has(d)).length;
		summary.checks.push(`${what}: ${exportSet.size} in the export, ${apiSet.size} from the API, ${both} in both`);
	};
	compareDays("days with a daily summary", exportDays.UDSFile!, apiDays("daily_summary"));
	compareDays("nights of sleep", exportDays.sleepData!, apiDays("sleep", "AND json_extract(payload, '$.sleepTimeSeconds') IS NOT NULL"));
}

// ---- Strava's archive --------------------------------------------------------

/** Where Strava's list keeps what the import itself needs. The views read the other cells, also by position. */
const STRAVA = { id: 0, date: 1, name: 2, type: 3, file: 12, elapsed: 15, columns: 80 } as const;
/**
 * What the header says at the places the import and the views read: in Russian (from the owner's
 * archive) and in English. Strava names the columns in the account's language and the cells are
 * read by position, so this is what tells a list laid out differently from one that is not.
 * The dates are read in these two languages only, so no other header gets this far anyway.
 */
const STRAVA_HEADER: Record<number, [russian: string, english: string]> = {
	0: ["ID физической активности", "Activity ID"],
	1: ["Дата тренировки", "Activity Date"],
	2: ["Название тренировки", "Activity Name"],
	3: ["Тип активности", "Activity Type"],
	7: ["Макс. пульс", "Max Heart Rate"],
	11: ["Снаряжение для физической активности", "Activity Gear"],
	12: ["Название файла", "Filename"],
	15: ["Общее время", "Elapsed Time"],
	16: ["Время в движении", "Moving Time"],
	17: ["Дистанция", "Distance"],
	19: ["Средняя скорость", "Average Speed"],
	20: ["Набор высоты", "Elevation Gain"],
	30: ["Макс. пульс", "Max Heart Rate"],
	31: ["Средний пульс", "Average Heart Rate"],
	33: ["Средняя мощность (Ватт)", "Average Watts"],
	34: ["Калории", "Calories"],
};
/** An activity file of Strava's unpacks to a few megabytes; nothing near this. */
const MAX_ACTIVITY_FILE = 256 * 1024 * 1024;

/** A Garmin activity, with what the two rules for "the same workout" go by. */
interface GarminSpan {
	id: number;
	/** Milliseconds. */
	start: number;
	/** From start to end on the clock, pauses included. */
	seconds: number;
	/** The group v_activities puts it in. */
	sport: string;
}

const msOfGmt = (text: string) => Date.parse(`${text.replace(" ", "T")}Z`);

function garminSpans(db: DatabaseSync): GarminSpan[] {
	const rows = db
		.prepare(
			`SELECT a.activity_id, a.start_gmt, v.sport,
				max(coalesce(json_extract(a.list_json, '$.elapsedDuration'), 0), coalesce(json_extract(a.list_json, '$.duration'), 0)) AS seconds
			 FROM activity a JOIN v_activities v USING (activity_id)
			 WHERE a.start_gmt IS NOT NULL ORDER BY a.activity_id`,
		)
		.all() as { activity_id: number; start_gmt: string; sport: string; seconds: unknown }[];
	return rows.map((a) => ({ id: a.activity_id, start: msOfGmt(a.start_gmt), seconds: typeof a.seconds === "number" ? a.seconds : 0, sport: a.sport }));
}

/**
 * The same workout in Garmin's list.
 *
 * It starts in the same second there (5 seconds are allowed). Of several that do, a multisport
 * activity and its first leg, the one nearest in length.
 *
 * Failing that, a workout recorded twice (by the watch and the phone, or cut afterwards): the two
 * overlap for at least half of the shorter one. Garmin's side is measured from start to end on the
 * clock, pauses included, as Strava's elapsed time is. Two sports that are named have to be the
 * same, so a short session of something else that fell inside a long recording is not its twin.
 * The catch-all group 'other' (Strava's plain "Workout", which is what most of Garmin's breathing
 * sessions are at Strava) names no sport: with it on either side the two have to overlap for at
 * least half of the longer one as well. Of several, the larger share, counted as the threshold is:
 * of the shorter one for two named sports, of the longer one with 'other' on a side. So a leg of the
 * right sport comes before the multisport activity around it, and a recording of the whole before
 * one of its legs. Of equal shares, the one nearest in length.
 */
export function twinOf(s: { start: number; elapsed: number; sport: string }, garmin: GarminSpan[]): { id: number; match: "same_start" | "overlap" } | undefined {
	let same: GarminSpan | undefined;
	for (const g of garmin) {
		if (!(Math.abs(g.start - s.start) <= 5000)) continue;
		if (!same || Math.abs(g.seconds - s.elapsed) < Math.abs(same.seconds - s.elapsed)) same = g;
	}
	if (same) return { id: same.id, match: "same_start" };
	if (!(s.elapsed > 0)) return undefined;
	let best: GarminSpan | undefined;
	let bestShare = 0;
	for (const g of garmin) {
		if (!(g.seconds > 0)) continue;
		const named = g.sport !== "other" && s.sport !== "other";
		if (named && g.sport !== s.sport) continue;
		const overlap = (Math.min(s.start + s.elapsed * 1000, g.start + g.seconds * 1000) - Math.max(s.start, g.start)) / 1000;
		const ofShorter = overlap / Math.min(s.elapsed, g.seconds);
		const ofLonger = overlap / Math.max(s.elapsed, g.seconds);
		if (!(ofShorter >= 0.5) || (!named && !(ofLonger >= 0.5))) continue;
		const share = named ? ofShorter : ofLonger;
		if (!best || share > bestShare || (share === bestShare && Math.abs(g.seconds - s.elapsed) < Math.abs(best.seconds - s.elapsed))) {
			bestShare = share;
			best = g;
		}
	}
	return best ? { id: best.id, match: "overlap" } : undefined;
}

/**
 * Says again, for every activity of Strava's list in the archive, which Garmin activity is the
 * same workout, and what its start is on the profile's clock. Both go by what the sync stores
 * (Garmin's list, the profile's time zone), so this runs after every import and after every sync.
 * Returns how many rows changed.
 */
export function rematchStrava(db: DatabaseSync): number {
	const rows = db.prepare(`SELECT strava_id, start_gmt, start_local, sport, json_extract(row_json, '$[${STRAVA.elapsed}]') AS elapsed, garmin_activity_id, garmin_match FROM strava_activity`).all() as {
		strava_id: number;
		start_gmt: string;
		start_local: string;
		sport: string;
		elapsed: unknown;
		garmin_activity_id: number | null;
		garmin_match: string | null;
	}[];
	if (!rows.length) return 0;
	const garmin = garminSpans(db);
	const timeZone = getMeta(db, "time_zone");
	const update = db.prepare("UPDATE strava_activity SET start_local = ?, garmin_activity_id = ?, garmin_match = ? WHERE strava_id = ?");
	let changed = 0;
	const inOne = !db.isTransaction;
	if (inOne) db.exec("BEGIN");
	try {
		for (const r of rows) {
			const start = msOfGmt(r.start_gmt);
			const twin = twinOf({ start, elapsed: Number(r.elapsed) || 0, sport: r.sport }, garmin);
			const local = localText(start, timeZone);
			if (local === r.start_local && (twin?.id ?? null) === r.garmin_activity_id && (twin?.match ?? null) === r.garmin_match) continue;
			update.run(local, twin?.id ?? null, twin?.match ?? null, r.strava_id);
			changed++;
		}
		if (inOne) db.exec("COMMIT");
	} catch (err) {
		if (inOne && db.isTransaction) db.exec("ROLLBACK");
		throw err;
	}
	return changed;
}

function importStrava(
	db: DatabaseSync,
	entries: ZipEntry[],
	unpack: Unpack,
	summary: ImportSummary,
	addRecord: (kind: string, record: Json, day: string | null) => void,
	addFile: (path: string, content: Buffer, format: string, activityId?: number | null, hash?: string) => string,
	left: (name: string) => void,
	writes: (() => void)[],
	runId: () => number,
) {
	const byName = new Map(entries.map((e) => [e.name, e]));
	const table = parseCsv(unpack(byName.get("activities.csv")!).toString("utf8"));
	const header = table[0] ?? [];
	const rows = table.slice(1);
	// A list laid out differently is refused as a whole: the cells are read by position.
	if (header.length < STRAVA.columns) throw new ImportRefused(`activities.csv has ${header.length} columns, fewer than the ${STRAVA.columns} this import knows the places of`);
	for (const [place, names] of Object.entries(STRAVA_HEADER)) {
		const says = header[Number(place)]!.trim();
		if (!names.includes(says)) throw new ImportRefused(`activities.csv is laid out differently from what this import knows: column ${Number(place) + 1} is "${says}", not "${names[1]}" (or its Russian name)`);
	}
	const timeZone = getMeta(db, "time_zone");
	// The twin at Garmin is not set here: rematchStrava says it for all rows once they are written.
	const upsert = db.prepare(
		`INSERT INTO strava_activity (strava_id, start_gmt, start_local, type, sport, name, row_json, row_sha256, file_path, file_sha256, first_run, last_run)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(strava_id) DO UPDATE SET start_gmt = excluded.start_gmt, start_local = excluded.start_local, type = excluded.type, sport = excluded.sport, name = excluded.name,
			row_json = excluded.row_json, row_sha256 = excluded.row_sha256, file_path = excluded.file_path, file_sha256 = excluded.file_sha256, last_run = excluded.last_run`,
	);
	const known = db.prepare("SELECT row_sha256 FROM strava_activity WHERE strava_id = ?");
	const stats = { activities: 0, added: 0, changed: 0, sameAsGarmin: 0, overlapGarmin: 0, onlyInStrava: 0 };
	const ids = new Set<number>();
	const used = new Set<string>(["activities.csv"]);
	for (const [n, row] of rows.entries()) {
		const where = `activities.csv, row ${n + 2}`;
		if (row.length !== header.length) throw new ImportRefused(`${where} has ${row.length} cells, the header has ${header.length}`);
		const id = Number(row[STRAVA.id]);
		if (!/^\d+$/.test(row[STRAVA.id]!) || !Number.isSafeInteger(id)) throw new ImportRefused(`${where}: the first cell is not an activity id`);
		if (ids.has(id)) throw new ImportRefused(`${where}: activity ${id} is listed twice`);
		ids.add(id);
		const start = parseStravaDate(row[STRAVA.date]!);
		if (start === undefined) throw new ImportRefused(`${where}: the date is written in a way this import does not know (it reads Strava's English and Russian)`);
		const elapsed = Number(row[STRAVA.elapsed]);
		if (row[STRAVA.elapsed] !== "" && !Number.isFinite(elapsed)) throw new ImportRefused(`${where}: the elapsed time is not a number`);

		// The activity's file, when it has one.
		const fileName = row[STRAVA.file]!;
		let fileHash: string | null = null;
		if (fileName) {
			const entry = byName.get(fileName);
			if (!entry) throw new ImportRefused(`${where} names the file ${fileName}, which is not in the archive`);
			used.add(fileName);
			const format = fileName.replace(/\.gz$/i, "").split(".").pop()!.toLowerCase();
			let content: Buffer;
			try {
				unpack.count(entry.size, fileName);
				content = entry.read();
				if (/\.gz$/i.test(fileName)) {
					content = gunzipSync(content, { maxOutputLength: MAX_ACTIVITY_FILE });
					unpack.count(content.length, fileName);
				}
			} catch (err) {
				const why = (err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? `it unpacks to more than ${MAX_ACTIVITY_FILE / 1024 / 1024} MB` : messageOf(err);
				throw new ImportRefused(`${where} names the file ${fileName}, which cannot be read (${why})`);
			}
			fileHash = addFile(fileName, content, format);
		}
		stats.activities++;

		const type = row[STRAVA.type]!;
		const rowJson = JSON.stringify(row);
		const rowHash = sha256(rowJson);
		const startGmt = gmtText(start);
		const startLocal = localText(start, timeZone);
		writes.push(() => {
			const old = known.get(id) as { row_sha256: string } | undefined;
			if (!old) stats.added++;
			else if (old.row_sha256 !== rowHash) stats.changed++;
			upsert.run(id, startGmt, startLocal, type, stravaSport(type), row[STRAVA.name] || null, rowJson, rowHash, fileName || null, fileHash, runId(), runId());
		});
	}
	summary.strava = stats;
	summary.records.activities = { seen: stats.activities, added: 0 };

	// The header as Strava wrote it, and the gear lists: small, and they say what the cells mean.
	addRecord("activities.csv header", header, null);
	for (const name of ["bikes.csv", "shoes.csv"]) {
		const entry = byName.get(name);
		if (!entry) continue;
		used.add(name);
		addRecord(name, parseCsv(unpack(entry).toString("utf8")), null);
	}
	for (const e of entries) if (!used.has(e.name)) left(e.name);

	// Last of the writes: which of these Garmin has too, by Garmin's list as it is now.
	writes.push(() => {
		summary.records.activities!.added = stats.added;
		rematchStrava(db);
		const twins = db
			.prepare("SELECT coalesce(sum(garmin_match = 'same_start'), 0) AS same, coalesce(sum(garmin_match = 'overlap'), 0) AS overlap, coalesce(sum(garmin_activity_id IS NULL), 0) AS alone FROM strava_activity WHERE last_run = ?")
			.get(runId()) as { same: number; overlap: number; alone: number };
		stats.sameAsGarmin = Number(twins.same);
		stats.overlapGarmin = Number(twins.overlap);
		stats.onlyInStrava = Number(twins.alone);
		summary.checks.push(
			`Strava lists ${stats.activities} activities: ${stats.sameAsGarmin} are in Garmin's list too (same start), ${stats.overlapGarmin} overlap a Garmin activity (recorded twice), ${stats.onlyInStrava} are only in Strava`,
		);
	});
}

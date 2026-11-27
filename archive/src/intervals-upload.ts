// A one-off backfill of intervals.icu with the history this archive holds. intervals.icu's own Garmin
// connection only brings activities made after it was set up, and Strava is not connected there.
// Uploaded: the original file of each Garmin activity (the FIT inside Garmin's download zip; a
// multisport file once, intervals.icu splits it into legs), and the file of each activity only
// Strava has (from the Strava export kept in data/export).
//
// Nothing is sent without `go`. Every upload is logged (data/logs/intervals-upload.jsonl); a run
// passes over what the log has, and what intervals.icu already has (the same external_id, or the
// same start to the second), so it can be stopped and started again. intervals.icu itself dedupes
// uploads by a hash of the file. The key goes only to intervals.icu and is never printed.
// A GPX with no track point is passed over too: intervals.icu refuses it ("No tracks found", seen on
// the first real upload). Strava's export has such files for sessions recorded without GPS, a
// strength session say: they hold the start time and nothing else. And so is what the owner left out
// for good with --except (a "left out" line in the log): one of two Strava records of one ride.
// A GPX the Strava app wrote that crosses pauses goes as a FIT with the pauses cut (src/gpx-fit.ts).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { FIT_SPORT, stravaAppFit } from "./gpx-fit.ts";
import { readZip } from "./zip.ts";

const BASE = "https://intervals.icu/api/v1";
export const LOG_FILE = join("logs", "intervals-upload.jsonl");

export type Group = "training" | "yoga" | "breathing";

export interface UploadItem {
	/** "garmin:<activity id>" or "strava:<activity id>". */
	key: string;
	source: "garmin" | "strava";
	/** Sent as external_id: Garmin's activity id (as intervals.icu's own Garmin sync sets it), "strava:<id>" for Strava. */
	externalId: string;
	/** Local start, YYYY-MM-DDTHH:MM:SS. */
	start: string;
	/** The type as the source names it. */
	sourceType: string;
	group: Group;
	name: string;
	/** Sent as the description: what the owner wrote in Strava (activities.csv, column 4). Garmin's list has none. */
	description?: string;
	/** The name the file is sent under: its extension tells intervals.icu the format. */
	fileName: string;
	/** The file as the archive has it. */
	read(): Buffer;
	/** What is sent: the file, or for a GPX the Strava app wrote that crosses pauses, a FIT made from it (src/gpx-fit.ts). */
	payload(): { bytes: Buffer; fileName: string; pauses?: number };
	/** The intervals.icu type to set after the upload: for Strava the type the owner gave there, for Garmin's meditation "Other". */
	icuType?: string;
}

/** Strava's activity types, as its export names them in English or Russian, and intervals.icu's names for them. */
const STRAVA_TYPES: Record<string, string> = {
	Ride: "Ride",
	Велосипед: "Ride",
	Run: "Run",
	Бег: "Run",
	"Weight Training": "WeightTraining",
	"Силовая тренировка": "WeightTraining",
	Hike: "Hike",
	Хайкинг: "Hike",
	Walk: "Walk",
	Ходьба: "Walk",
	Yoga: "Yoga",
	Йога: "Yoga",
	Swim: "Swim",
	Плавание: "Swim",
};

const groupOfGarmin = (typeKey: string): Group => (typeKey === "breathwork" || typeKey === "meditation" ? "breathing" : typeKey === "yoga" ? "yoga" : "training");
const groupOfStrava = (type: string): Group => (STRAVA_TYPES[type] === "Yoga" ? "yoga" : "training");

/** What the archive has to upload, oldest first. */
export function uploadPlan(db: DatabaseSync, dataDir: string): UploadItem[] {
	const items: UploadItem[] = [];
	const garmin = db
		.prepare(
			`SELECT a.activity_id AS id, json_extract(a.list_json, '$.activityType.typeKey') AS type, json_extract(a.list_json, '$.activityName') AS name,
			        json_extract(a.list_json, '$.startTimeLocal') AS start, a.file_path AS file
			 FROM activity a JOIN v_activities v ON v.activity_id = a.activity_id
			 WHERE v.parent_id IS NULL AND a.missing_since IS NULL AND a.file_status = 200 AND a.file_path IS NOT NULL`,
		)
		.all() as { id: number; type: string | null; name: string | null; start: string; file: string }[];
	for (const g of garmin) {
		items.push({
			key: `garmin:${g.id}`,
			source: "garmin",
			externalId: String(g.id),
			start: g.start.replace(" ", "T"),
			sourceType: g.type ?? "",
			group: groupOfGarmin(g.type ?? ""),
			name: (g.name ?? "").trim(),
			fileName: `${g.id}.fit`,
			// intervals.icu reads Garmin's meditation as a walk; breathwork arrives as a workout, which is fine.
			icuType: g.type === "meditation" ? "Other" : undefined,
			read: () => {
				const bytes = readFileSync(join(dataDir, g.file));
				if (!g.file.endsWith(".zip")) return bytes;
				const fits = readZip(bytes).filter((e) => /\.fit$/i.test(e.name));
				if (fits.length !== 1) throw new Error(`${g.file} holds ${fits.length} FIT files, not one`);
				return fits[0]!.read();
			},
			payload() {
				return { bytes: this.read(), fileName: this.fileName };
			},
		});
	}

	const kept = db.prepare("SELECT file_name FROM import_run WHERE source = 'strava_export' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { file_name: string } | undefined;
	const strava = db
		.prepare(
			`SELECT strava_id AS id, type, name, start_local AS start, file_path AS file, json_extract(row_json, '$[17]') AS distance,
			        json_extract(row_json, '$[4]') AS description
			 FROM strava_activity WHERE garmin_activity_id IS NULL AND file_path IS NOT NULL`,
		)
		.all() as { id: number; type: string; name: string | null; start: string; file: string; distance: string | null; description: string | null }[];
	if (strava.length && !kept) throw new Error("the Strava export this archive imported is not in data/export");
	let entries: Map<string, ReturnType<typeof readZip>[number]> | undefined;
	const entry = (name: string) => {
		entries ??= new Map(readZip(readFileSync(join(dataDir, "export", kept!.file_name))).map((e) => [e.name, e]));
		const e = entries.get(name);
		if (!e) throw new Error(`${name} is not in ${kept!.file_name}`);
		return e;
	};
	for (const s of strava) {
		items.push({
			key: `strava:${s.id}`,
			source: "strava",
			externalId: `strava:${s.id}`,
			start: s.start.replace(" ", "T"),
			sourceType: s.type,
			group: groupOfStrava(s.type),
			name: (s.name ?? "").trim(),
			description: (s.description ?? "").trim() || undefined,
			fileName: basename(s.file),
			read: () => entry(s.file).read(),
			payload() {
				const bytes = this.read();
				const fit = /\.gpx$/i.test(s.file) ? stravaAppFit(bytes.toString("utf8"), Number(s.distance), FIT_SPORT[STRAVA_TYPES[s.type] ?? ""] ?? 0) : undefined;
				return fit ? { bytes: fit.fit, fileName: `${basename(s.file).replace(/\.gpx$/i, "")}.fit`, pauses: fit.pauses } : { bytes, fileName: this.fileName };
			},
			icuType: STRAVA_TYPES[s.type],
		});
	}
	return items.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.key < b.key ? -1 : 1));
}

/**
 * A GPX without a single track point that has a position, which intervals.icu cannot read: "No tracks
 * found" for a file with none, "No points found" for a pool swim whose points have only a time. A file
 * that cannot be read here is left to the upload to report.
 */
function hasNoTrack(item: UploadItem): boolean {
	if (!/\.gpx(\.gz)?$/i.test(item.fileName)) return false;
	try {
		const bytes = item.read();
		return !/<trkpt\b[^>]*\blat="/.test((/\.gz$/i.test(item.fileName) ? gunzipSync(bytes) : bytes).toString("utf8"));
	} catch {
		return false;
	}
}

function readLog(dataDir: string): { key: string; status: string; icu_ids?: string[] }[] {
	const file = join(dataDir, LOG_FILE);
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line));
}

/** What the log says was uploaded: key to the activities intervals.icu made (empty for a file it already had). */
export function uploadedBefore(dataDir: string): Map<string, string[]> {
	const done = new Map<string, string[]>();
	for (const r of readLog(dataDir)) if (r.status === "new" || r.status === "dup") done.set(r.key, r.icu_ids ?? []);
	return done;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class IcuStop extends Error {}

export interface UploadOptions {
	db: DatabaseSync;
	dataDir: string;
	apiKey: string;
	athleteId: string;
	/** Without it nothing is sent: the plan is made and checked against intervals.icu only. */
	go?: boolean;
	skip?: Group[];
	source?: "garmin" | "strava";
	/** Upload at most this many (a trial run). */
	limit?: number;
	/** Upload only these items (a trial run of chosen ones). */
	keys?: string[];
	/**
	 * Leave these items out for good: with `go` each gets a "left out" line in the log, which later runs
	 * honour without being told again. For a workout Strava holds twice, the one copy the owner does not want.
	 */
	except?: string[];
	fetch?: FetchLike;
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
	log?: (line: string) => void;
	/** Pause between two requests. */
	pauseMs?: number;
	/** Asked before each upload: a reason to stop there (a signal, say), or nothing to go on. */
	stopNow?: () => string | undefined;
}

export interface UploadSummary {
	planned: number;
	byGroup: Record<string, number>;
	skipped: { logged: number; present: number; excluded: number; leftOut: number; noTrack: number };
	todo: UploadItem[];
	/** Uploads tried in this run, the refused and failed ones too: the first so many of todo. */
	sent: number;
	uploaded: number;
	duplicates: number;
	failed: number;
	typesSet: number;
	/** Fresh uploads that should have got a type and did not. */
	typesMissed: number;
	stoppedBy?: string;
}

export async function runUpload(o: UploadOptions): Promise<UploadSummary> {
	const key = o.apiKey.trim();
	if (!key) throw new IcuStop("INTERVALS_API_KEY is not set");
	if (!/^i?\d{1,12}$/.test(o.athleteId.trim())) throw new IcuStop("INTERVALS_ATHLETE_ID must look like i123456");
	const athlete = o.athleteId.trim();
	const auth = `Basic ${btoa(`API_KEY:${key}`)}`;
	const doFetch = o.fetch ?? ((url, init) => fetch(url, init));
	const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
	const log = o.log ?? (() => {});
	const pause = o.pauseMs ?? 1000;

	/** One request, with one more try after a server error or a 429. 401/403 and a second 429 stop the run. */
	const call = async (method: string, path: string, init: { query?: Record<string, string>; body?: BodyInit; json?: unknown } = {}): Promise<Response> => {
		const url = new URL(`${BASE}${path}`);
		for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
		const headers: Record<string, string> = { Authorization: auth, Accept: "application/json" };
		const body = init.json !== undefined ? JSON.stringify(init.json) : init.body;
		if (init.json !== undefined) headers["Content-Type"] = "application/json";
		for (let attempt = 0; ; attempt++) {
			let res: Response | undefined;
			let problem: string;
			try {
				res = await doFetch(url.toString(), { method, headers, body, signal: AbortSignal.timeout(60_000) });
				if (res.status === 401 || res.status === 403) throw new IcuStop(`intervals.icu refused the key (HTTP ${res.status})`);
				if (res.status !== 429 && res.status < 500) return res;
				problem = `HTTP ${res.status}`;
			} catch (err) {
				if (err instanceof IcuStop) throw err;
				problem = err instanceof Error ? err.message : String(err);
			}
			if (attempt >= 1) {
				if (res?.status === 429) throw new IcuStop("intervals.icu asked to slow down twice (HTTP 429)");
				throw new Error(`${method} ${url.pathname}: ${problem}`);
			}
			await sleep(res?.status === 429 ? 60_000 : 5000);
		}
	};

	const all = uploadPlan(o.db, o.dataDir);
	const summary: UploadSummary = { planned: all.length, byGroup: {}, skipped: { logged: 0, present: 0, excluded: 0, leftOut: 0, noTrack: 0 }, todo: [], sent: 0, uploaded: 0, duplicates: 0, failed: 0, typesSet: 0, typesMissed: 0 };
	const logged = uploadedBefore(o.dataDir);
	const leftOut = new Set(readLog(o.dataDir).filter((r) => r.status === "left out").map((r) => r.key));
	const toLeaveOut: UploadItem[] = [];

	// What intervals.icu has now: by external_id, and by start to the second.
	const res = await call("GET", `/athlete/${athlete}/activities`, { query: { oldest: "2000-01-01", newest: "2100-01-01", fields: "id,start_date_local,external_id" } });
	if (!res.ok) throw new Error(`listing the activities in intervals.icu: HTTP ${res.status}`);
	const there = (await res.json()) as { external_id?: string | null; start_date_local?: string }[];
	const externalIds = new Set(there.map((a) => a.external_id).filter((v): v is string => typeof v === "string" && v !== ""));
	const starts = new Set(there.map((a) => a.start_date_local?.slice(0, 19)).filter((v): v is string => typeof v === "string"));

	for (const item of all) {
		summary.byGroup[`${item.source} ${item.group}`] = (summary.byGroup[`${item.source} ${item.group}`] ?? 0) + 1;
		if ((o.skip ?? []).includes(item.group) || (o.source && item.source !== o.source) || (o.keys && !o.keys.includes(item.key))) summary.skipped.excluded++;
		else if (logged.has(item.key)) {
			summary.skipped.logged++;
			if (o.except?.includes(item.key)) log(`${item.key} was uploaded before; --except does not take it out of intervals.icu`);
		} else if (leftOut.has(item.key) || o.except?.includes(item.key)) {
			summary.skipped.leftOut++;
			if (!leftOut.has(item.key)) toLeaveOut.push(item);
		} else if (externalIds.has(item.externalId) || starts.has(item.start)) summary.skipped.present++;
		else if (hasNoTrack(item)) summary.skipped.noTrack++;
		else summary.todo.push(item);
	}
	if (!o.go) return summary;

	const logFile = join(o.dataDir, LOG_FILE);
	mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
	const note = (r: Record<string, unknown>) => appendFileSync(logFile, `${JSON.stringify({ at: (o.now ?? (() => new Date()))().toISOString(), ...r })}\n`, { mode: 0o600 });
	for (const item of toLeaveOut) note({ key: item.key, start: item.start, status: "left out", note: "--except" });
	let failedInARow = 0;
	const todo = o.limit !== undefined ? summary.todo.slice(0, o.limit) : summary.todo;
	for (const [i, item] of todo.entries()) {
		if (i > 0) await sleep(pause);
		// Only here, between two uploads: one under way always ends with its log line.
		const reason = o.stopNow?.();
		if (reason) {
			summary.stoppedBy = reason;
			break;
		}
		summary.sent++;
		const sent = item.payload();
		const form = new FormData();
		form.set("file", new Blob([new Uint8Array(sent.bytes)]), sent.fileName);
		const query: Record<string, string> = { external_id: item.externalId };
		if (item.name) query.name = item.name;
		if (item.description) query.description = item.description;
		let up: Response;
		try {
			up = await call("POST", `/athlete/${athlete}/activities`, { query, body: form });
		} catch (err) {
			if (err instanceof IcuStop) {
				summary.stoppedBy = err.message;
				break;
			}
			summary.failed++;
			note({ key: item.key, start: item.start, status: "failed", note: err instanceof Error ? err.message : String(err) });
			log(`${item.key} ${item.start}: ${err instanceof Error ? err.message : String(err)}`);
			if (++failedInARow >= 3) {
				summary.stoppedBy = "three uploads in a row failed";
				break;
			}
			continue;
		}
		if (!up.ok) {
			// The file was refused (one intervals.icu cannot read, say): logged, and the run goes on.
			const text = (await up.text()).slice(0, 200).replace(/\s+/g, " ");
			summary.failed++;
			note({ key: item.key, start: item.start, status: "failed", http: up.status, note: text });
			log(`${item.key} ${item.start}: HTTP ${up.status} ${text}`);
			if (summary.failed > 10) {
				summary.stoppedBy = "more than ten uploads were refused";
				break;
			}
			continue;
		}
		failedInARow = 0;
		const body = (await up.json()) as { activities?: { id?: string }[] };
		const ids = (body.activities ?? []).map((a) => a.id).filter((v): v is string => typeof v === "string");
		const fresh = up.status === 201;
		if (fresh) summary.uploaded++;
		else summary.duplicates++;
		const asFit = sent.pauses ? { sent_as: sent.fileName, pauses: sent.pauses } : {};
		// Strava's type is the one the owner chose; a GPX may say little more than "cycling".
		let typeSet: string | undefined;
		if (fresh && item.icuType && ids.length === 1) {
			await sleep(pause);
			try {
				const put = await call("PUT", `/activity/${ids[0]}`, { json: { type: item.icuType } });
				if (put.ok) {
					typeSet = item.icuType;
					summary.typesSet++;
				} else log(`${item.key}: the type ${item.icuType} was not set (HTTP ${put.status})`);
			} catch (err) {
				if (err instanceof IcuStop) {
					note({ key: item.key, start: item.start, status: "new", http: up.status, icu_ids: ids, ...asFit });
					summary.typesMissed++;
					summary.stoppedBy = err.message;
					break;
				}
				log(`${item.key}: the type ${item.icuType} was not set (${err instanceof Error ? err.message : String(err)})`);
			}
		}
		if (fresh && item.icuType && !typeSet) summary.typesMissed++;
		note({ key: item.key, start: item.start, status: fresh ? "new" : "dup", http: up.status, icu_ids: ids, ...(typeSet ? { type: typeSet } : {}), ...asFit });
		log(`${item.key} ${item.start} ${item.sourceType}: ${fresh ? `made ${ids.join(", ")}` : "intervals.icu had this file already"}${typeSet ? `, type ${typeSet}` : ""}${sent.pauses ? `, sent as FIT with ${sent.pauses} pauses cut` : ""}`);
	}
	return summary;
}

// The archive database: Garmin's answers kept verbatim as JSON, plus views
// that turn them into plain columns. Views can be changed at any time; the
// stored answers never need to be downloaded again.
import { chmodSync, existsSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { IMPORT_TABLES, IMPORT_VIEWS } from "./imports-schema.ts";

export const SCHEMA_VERSION = 1;
export const DB_FILE = "garmin.sqlite";

const TABLES = `
CREATE TABLE IF NOT EXISTS day_data (
	dataset          TEXT NOT NULL,
	day              TEXT NOT NULL,
	payload          TEXT,
	sha256           TEXT,
	asked_count      INTEGER NOT NULL DEFAULT 1,
	first_fetched_at TEXT NOT NULL,
	fetched_at       TEXT NOT NULL,
	changed_at       TEXT,
	PRIMARY KEY (dataset, day)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS activity (
	activity_id       INTEGER PRIMARY KEY,
	start_local       TEXT,
	start_gmt         TEXT,
	type_key          TEXT,
	name              TEXT,
	list_json         TEXT NOT NULL,
	list_sha256       TEXT NOT NULL,
	first_seen_at     TEXT NOT NULL,
	last_seen_at      TEXT NOT NULL,
	missing_since     TEXT,
	detail_json       TEXT,
	detail_status     INTEGER,
	detail_fetched_at TEXT,
	detail_attempts   INTEGER NOT NULL DEFAULT 0,
	file_path         TEXT,
	file_bytes        INTEGER,
	file_sha256       TEXT,
	file_status       INTEGER,
	file_fetched_at   TEXT,
	file_attempts     INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS activity_start ON activity (start_local);

CREATE TABLE IF NOT EXISTS snapshot (
	dataset    TEXT NOT NULL,
	fetched_at TEXT NOT NULL,
	sha256     TEXT NOT NULL,
	payload    TEXT NOT NULL,
	PRIMARY KEY (dataset, fetched_at)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS run (
	id             INTEGER PRIMARY KEY,
	started_at     TEXT NOT NULL,
	finished_at    TEXT,
	requests       INTEGER,
	errors         INTEGER,
	stopped_reason TEXT,
	summary_json   TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS meta (
	key   TEXT PRIMARY KEY,
	value TEXT
) STRICT, WITHOUT ROWID;
`;

/**
 * Everything a question is asked against. Column names carry their units.
 * Garmin's field names are visible with json_extract on the base tables.
 */
const API_VIEWS: Record<string, string> = {
	v_daily: `
SELECT day,
	json_extract(payload, '$.movement.steps.value')                               AS steps,
	json_extract(payload, '$.movement.steps.goal')                                AS step_goal,
	round(json_extract(payload, '$.movement.steps.distanceInMeters') / 1000.0, 2) AS distance_km,
	json_extract(payload, '$.movement.floorsAscended.value')                      AS floors_up,
	json_extract(payload, '$.calories.burnedTotal')                               AS calories_total,
	json_extract(payload, '$.calories.burnedActive')                              AS calories_active,
	json_extract(payload, '$.heartRate.restingValue')                             AS resting_hr,
	json_extract(payload, '$.heartRate.minValue')                                 AS hr_min,
	json_extract(payload, '$.heartRate.maxValue')                                 AS hr_max,
	json_extract(payload, '$.intensityMinutes.moderate')                          AS intensity_moderate_min,
	json_extract(payload, '$.intensityMinutes.vigorous')                          AS intensity_vigorous_min,
	CASE WHEN json_extract(payload, '$.stress.avgLevel') >= 0 THEN json_extract(payload, '$.stress.avgLevel') END AS stress_avg,
	CASE WHEN json_extract(payload, '$.stress.maxLevel') >= 0 THEN json_extract(payload, '$.stress.maxLevel') END AS stress_max,
	json_extract(payload, '$.stress.qualifier')                                   AS stress_qualifier,
	json_extract(payload, '$.bodyBattery.maxValue')                               AS body_battery_max,
	json_extract(payload, '$.bodyBattery.minValue')                               AS body_battery_min,
	json_extract(payload, '$.bodyBattery.chargedValue')                           AS body_battery_charged,
	json_extract(payload, '$.bodyBattery.drainedValue')                           AS body_battery_drained,
	json_extract(payload, '$.respiration.avgValue')                               AS respiration_avg,
	json_extract(payload, '$.pulseOx.avgValue')                                   AS spo2_avg,
	round(json_extract(payload, '$.wellnessChronology.totalDurationInMillis') / 3600000.0, 1) AS hours_recorded
FROM day_data
WHERE dataset = 'daily_summary' AND payload IS NOT NULL`,

	// One row per recorded night; Garmin files a night under the day the person woke up.
	// nap_h is the naps of that same day. A day with a nap but no recorded night is in v_naps only.
	v_sleep: `
SELECT day,
	datetime(json_extract(payload, '$.sleepStartTimestampLocal') / 1000, 'unixepoch') AS start_local,
	datetime(json_extract(payload, '$.sleepEndTimestampLocal') / 1000, 'unixepoch')   AS end_local,
	datetime(json_extract(payload, '$.sleepStartTimestampGMT') / 1000, 'unixepoch')   AS start_gmt,
	datetime(json_extract(payload, '$.sleepEndTimestampGMT') / 1000, 'unixepoch')     AS end_gmt,
	round(json_extract(payload, '$.sleepTimeSeconds') / 3600.0, 2)                    AS sleep_h,
	round(json_extract(payload, '$.deepSleepSeconds') / 3600.0, 2)                    AS deep_h,
	round(json_extract(payload, '$.lightSleepSeconds') / 3600.0, 2)                   AS light_h,
	round(json_extract(payload, '$.remSleepSeconds') / 3600.0, 2)                     AS rem_h,
	round(json_extract(payload, '$.awakeSleepSeconds') / 3600.0, 2)                   AS awake_h,
	round(json_extract(payload, '$.napTimeSeconds') / 3600.0, 2)                      AS nap_h,
	json_extract(payload, '$.sleepScores.overall.value')                              AS score,
	json_extract(payload, '$.sleepScores.overall.qualifierKey')                       AS score_quality,
	json_extract(payload, '$.awakeCount')                                             AS awake_count,
	json_extract(payload, '$.avgHeartRate')                                           AS avg_hr,
	json_extract(payload, '$.avgSleepStress')                                         AS avg_stress,
	json_extract(payload, '$.averageRespirationValue')                                AS respiration_avg,
	json_extract(payload, '$.averageSpO2Value')                                       AS spo2_avg,
	json_extract(payload, '$.lowestSpO2Value')                                        AS spo2_lowest,
	json_extract(payload, '$.sleepNeed.actual')                                       AS sleep_need_min
FROM day_data
WHERE dataset = 'sleep' AND payload IS NOT NULL AND json_extract(payload, '$.sleepTimeSeconds') IS NOT NULL`,

	// Every day with a nap, whether or not a night was recorded for it.
	v_naps: `
SELECT day,
	round(json_extract(payload, '$.napTimeSeconds') / 3600.0, 2)   AS nap_h,
	json_array_length(payload, '$.dailyNapDTOS')                    AS naps,
	json_extract(payload, '$.sleepTimeSeconds') IS NOT NULL         AS has_night
FROM day_data
WHERE dataset = 'sleep' AND payload IS NOT NULL AND json_extract(payload, '$.napTimeSeconds') > 0`,

	v_hrv: `
SELECT day,
	json_extract(payload, '$.lastNightAvg')            AS last_night_avg_ms,
	json_extract(payload, '$.lastNight5MinHigh')       AS last_night_5min_high_ms,
	json_extract(payload, '$.weeklyAvg')               AS weekly_avg_ms,
	json_extract(payload, '$.status')                  AS status,
	json_extract(payload, '$.baseline.lowUpper')       AS baseline_low_upper_ms,
	json_extract(payload, '$.baseline.balancedLow')    AS baseline_balanced_low_ms,
	json_extract(payload, '$.baseline.balancedUpper')  AS baseline_balanced_upper_ms
FROM day_data
WHERE dataset = 'hrv_summary' AND payload IS NOT NULL`,

	v_vo2max: `
SELECT day,
	coalesce(json_extract(payload, '$.generic.vo2MaxPreciseValue'), json_extract(payload, '$.generic.vo2MaxValue')) AS vo2max,
	coalesce(json_extract(payload, '$.cycling.vo2MaxPreciseValue'), json_extract(payload, '$.cycling.vo2MaxValue')) AS vo2max_cycling
FROM day_data
WHERE dataset = 'vo2max' AND payload IS NOT NULL`,

	v_body_battery: `
SELECT day,
	json_extract(payload, '$.charged')                                AS charged,
	json_extract(payload, '$.drained')                                AS drained,
	(SELECT count(DISTINCT json_extract(v.value, '$[0]')) FROM json_each(payload, '$.bodyBatteryValuesArray') v
		WHERE json_extract(v.value, '$[1]') IS NOT NULL)              AS readings
FROM day_data
WHERE dataset = 'body_battery' AND payload IS NOT NULL`,

	// Readings inside a day. Local time is Garmin's own: the day's local start minus its GMT start
	// gives the offset; the computer's time zone is never used. With chunks = 480 Garmin answers
	// every interval with its lowest and its highest reading, and an interval holds one reading, so
	// each reading arrives twice (all 61,703 of the real archive did): DISTINCT makes it one row.
	v_body_battery_samples: `
SELECT DISTINCT d.day,
	datetime(json_extract(v.value, '$[0]') / 1000, 'unixepoch') AS ts_gmt,
	datetime(json_extract(v.value, '$[0]') / 1000
		+ CAST(round((julianday(json_extract(d.payload, '$.startTimestampLocal')) - julianday(json_extract(d.payload, '$.startTimestampGMT'))) * 86400) AS INTEGER),
		'unixepoch')                                            AS ts_local,
	json_extract(v.value, '$[1]')                               AS level
FROM day_data d, json_each(d.payload, '$.bodyBatteryValuesArray') v
WHERE d.dataset = 'body_battery' AND d.payload IS NOT NULL AND json_extract(v.value, '$[1]') IS NOT NULL`,

	v_heart_rate_samples: `
SELECT d.day,
	datetime(json_extract(v.value, '$[0]') / 1000, 'unixepoch') AS ts_gmt,
	datetime(json_extract(v.value, '$[0]') / 1000
		+ CAST(round((julianday(json_extract(d.payload, '$.startTimestampLocal')) - julianday(json_extract(d.payload, '$.startTimestampGMT'))) * 86400) AS INTEGER),
		'unixepoch')                                            AS ts_local,
	json_extract(v.value, '$[1]')                               AS bpm
FROM day_data d, json_each(d.payload, '$.heartRateValues') v
WHERE d.dataset = 'heart_rate' AND d.payload IS NOT NULL AND json_extract(v.value, '$[1]') IS NOT NULL`,

	v_hrv_readings: `
SELECT d.day,
	datetime(json_extract(v.value, '$.readingTimeGMT'))   AS ts_gmt,
	datetime(json_extract(v.value, '$.readingTimeLocal')) AS ts_local,
	json_extract(v.value, '$.hrvValue')                   AS hrv_ms
FROM day_data d, json_each(d.payload, '$.hrvReadings') v
WHERE d.dataset = 'hrv_readings' AND d.payload IS NOT NULL`,

	// From the single-day summary: what the range summary does not carry.
	v_daily_extra: `
SELECT day,
	json_extract(payload, '$.bodyBatteryAtWakeTime')                         AS body_battery_at_wake,
	json_extract(payload, '$.bodyBatteryDuringSleep')                        AS body_battery_gained_in_sleep,
	json_extract(payload, '$.lastSevenDaysAvgRestingHeartRate')              AS resting_hr_7d_avg,
	round(json_extract(payload, '$.sedentarySeconds') / 3600.0, 2)           AS sedentary_h,
	round(json_extract(payload, '$.activeSeconds') / 3600.0, 2)              AS active_h,
	round(json_extract(payload, '$.highlyActiveSeconds') / 3600.0, 2)        AS highly_active_h,
	round(json_extract(payload, '$.sleepingSeconds') / 3600.0, 2)            AS sleeping_h,
	round(json_extract(payload, '$.measurableAwakeDuration') / 3600.0, 2)    AS measured_awake_h,
	round(json_extract(payload, '$.measurableAsleepDuration') / 3600.0, 2)   AS measured_asleep_h
FROM day_data
WHERE dataset = 'daily_extra' AND payload IS NOT NULL`,

	// family is Garmin's own group for the type, read from its list of activity types (the newest
	// activity_types snapshot that is such a list: every type names its parent, e.g. virtual_ride ->
	// cycling). sport folds the families into the few groups used for totals. A type Garmin's list
	// does not know counts as its own family.
	// A multisport activity is one parent row (is_parent = 1) plus one row per leg (parent_id set).
	// For overall totals use WHERE parent_id IS NULL, or the legs would be counted on top of their
	// parent. For totals per sport use WHERE is_parent = 0, so each leg counts under its own sport.
	v_activities: `
SELECT a.activity_id,
	a.start_local,
	substr(a.start_local, 1, 10) AS day,
	a.start_gmt,
	a.type_key AS type,
	coalesce(ty.parent, a.type_key) AS family,
	CASE
		WHEN a.type_key IN ('breathwork', 'meditation', 'yoga', 'pilates', 'mobility') THEN 'mind_body'
		WHEN coalesce(ty.parent, a.type_key) = 'running' THEN 'running'
		WHEN coalesce(ty.parent, a.type_key) = 'cycling' THEN 'cycling'
		WHEN coalesce(ty.parent, a.type_key) = 'swimming' THEN 'swimming'
		WHEN coalesce(ty.parent, a.type_key) IN ('walking', 'hiking') THEN 'walking_hiking'
		WHEN coalesce(ty.parent, a.type_key) = 'fitness_equipment' THEN 'gym'
		ELSE 'other'
	END AS sport,
	a.name,
	round(json_extract(list_json, '$.distance') / 1000.0, 3)        AS distance_km,
	round(json_extract(list_json, '$.duration') / 60.0, 1)          AS duration_min,
	round(json_extract(list_json, '$.elapsedDuration') / 60.0, 1)   AS elapsed_min,
	round(json_extract(list_json, '$.movingDuration') / 60.0, 1)    AS moving_min,
	json_extract(list_json, '$.averageHR')                          AS avg_hr,
	json_extract(list_json, '$.maxHR')                              AS max_hr,
	json_extract(list_json, '$.elevationGain')                      AS elevation_gain_m,
	round(json_extract(list_json, '$.averageSpeed') * 3.6, 2)       AS avg_speed_kmh,
	CASE WHEN json_extract(list_json, '$.averageSpeed') > 0
		THEN round(1000.0 / json_extract(list_json, '$.averageSpeed') / 60.0, 2) END AS pace_min_per_km,
	json_extract(list_json, '$.calories')                           AS calories,
	round(json_extract(list_json, '$.activityTrainingLoad'), 1)     AS training_load,
	json_extract(list_json, '$.aerobicTrainingEffect')              AS aerobic_effect,
	json_extract(list_json, '$.anaerobicTrainingEffect')            AS anaerobic_effect,
	json_extract(list_json, '$.avgPower')                           AS avg_power_w,
	json_extract(list_json, '$.normPower')                          AS norm_power_w,
	json_extract(list_json, '$.averageRunningCadenceInStepsPerMinute') AS run_cadence_spm,
	round(json_extract(list_json, '$.hrTimeInZone_1') / 60.0, 1)    AS hr_zone1_min,
	round(json_extract(list_json, '$.hrTimeInZone_2') / 60.0, 1)    AS hr_zone2_min,
	round(json_extract(list_json, '$.hrTimeInZone_3') / 60.0, 1)    AS hr_zone3_min,
	round(json_extract(list_json, '$.hrTimeInZone_4') / 60.0, 1)    AS hr_zone4_min,
	round(json_extract(list_json, '$.hrTimeInZone_5') / 60.0, 1)    AS hr_zone5_min,
	coalesce(json_extract(list_json, '$.manualActivity'), 0)        AS is_manual,
	coalesce(json_extract(list_json, '$.isParent'), 0)              AS is_parent,
	json_extract(list_json, '$.parentId')                           AS parent_id,
	CASE WHEN file_status = 200 THEN 1 ELSE 0 END                   AS has_file,
	file_path,
	CASE WHEN detail_status = 200 THEN 1 ELSE 0 END                 AS has_detail,
	missing_since
FROM activity a
LEFT JOIN (
	-- Read by path from the whole list, never from an item's own text: an item that is not an
	-- object then simply has no key, where json_extract on its text would fail the whole view.
	-- One row per key whatever the list holds, so a key named twice cannot double an activity.
	SELECT json_extract(s.payload, t.fullkey || '.key') AS key, min(json_extract(s.payload, t.fullkey || '.parent')) AS parent
	FROM snapshot s, json_each(s.payload) t
	WHERE s.dataset = 'activity_types'
	  AND s.fetched_at = (
		-- The newest snapshot that is Garmin's list (keys, and parents for some of them), not the newest
		-- row of any shape: a stored answer that is something else must not take the list's place.
		SELECT max(c.fetched_at) FROM snapshot c
		WHERE c.dataset = 'activity_types' AND json_type(c.payload) = 'array'
		  AND EXISTS (SELECT 1 FROM json_each(c.payload) e
		              WHERE json_type(c.payload, e.fullkey || '.key') = 'text' AND json_type(c.payload, e.fullkey || '.parent') = 'text'))
	GROUP BY 1
) ty ON ty.key = a.type_key`,

	v_coverage: `
SELECT dataset,
	min(CASE WHEN payload IS NOT NULL THEN day END) AS first_day_with_data,
	max(CASE WHEN payload IS NOT NULL THEN day END) AS last_day_with_data,
	sum(payload IS NOT NULL)                        AS days_with_data,
	count(*)                                        AS days_asked,
	max(fetched_at)                                 AS last_fetched_at
FROM day_data
GROUP BY dataset`,
};

/** The views over the API's data first: the views over imported exports build on them. */
const VIEWS: Record<string, string> = { ...API_VIEWS, ...IMPORT_VIEWS };

export interface OpenOptions {
	readOnly?: boolean;
}

/**
 * A fence for the test suite, which starts this program many times: with GARMIN_ARCHIVE_ONLY_UNDER
 * set, an archive anywhere but under that folder is refused. The tests set it to the temp folder,
 * so a mistake in how the archive's folder is worked out cannot send a test into the real one.
 */
export function insideFence(dataDir: string): void {
	const fence = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
	if (!fence) return;
	// By place, not by name: links are followed as far as the path exists, so a link under the
	// fence that leads out is outside, and the fence may be named through a link itself.
	// Each path may follow 40 links. One that needs more leads nowhere this check can name, so it is
	// outside: SQLite would follow up to 100 links to the database file by itself.
	const nowhere = new Error("more than 40 links");
	const place = (path: string, hops = { n: 0 }): string => {
		const full = resolve(path);
		try {
			return realpathSync(full);
		} catch {
			const parent = dirname(full);
			if (parent === full) return full;
			// A link whose target is not there yet leads where it says, not where it lies.
			let target: string | undefined;
			try {
				target = readlinkSync(full);
			} catch {
				// Not a link (or not there at all): placed below its parent.
			}
			if (target === undefined) return join(place(parent, hops), full.slice(parent.length).replace(/^[\\/]+/, ""));
			if (++hops.n > 40) throw nowhere;
			return place(resolve(place(parent, hops), target), hops);
		}
	};
	const placed = (path: string): string | undefined => {
		try {
			return place(path);
		} catch (err) {
			if (err === nowhere) return undefined;
			throw err;
		}
	};
	const fenceAt = placed(fence);
	// The folder, and what the program writes in it: any of these may be a link that leads out.
	for (const path of [dataDir, ...[DB_FILE, "files", "export", "sync.lock"].map((name) => join(dataDir, name))]) {
		const at = placed(path);
		if (at !== undefined && fenceAt !== undefined && at.startsWith(fenceAt + sep)) continue;
		// Named as it was given; where a link is what leads out, the place it leads to is named too.
		const named = resolve(path);
		const through = named.startsWith(resolve(fence) + sep) ? ` (a link to ${at ?? "nowhere: more than 40 links"})` : "";
		throw new Error(`refusing to work on an archive outside ${resolve(fence)}: ${named}${through}`);
	}
}

/** Opens (and, unless read-only, creates or upgrades) the archive in `dataDir`. */
export function openArchive(dataDir: string, opts: OpenOptions = {}): DatabaseSync {
	insideFence(dataDir);
	const file = join(dataDir, DB_FILE);
	if (opts.readOnly) {
		if (!existsSync(file)) throw new Error(`There is no archive at ${file} yet. Run the sync first.`);
		// Wait a little when the sync has the file locked for a moment, as the writing side does.
		const ro = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
		// Readers see this program's views, not the ones the last sync happened to store: a temporary
		// view of the same name comes first, lives in this connection only and writes nothing.
		ro.exec("PRAGMA temp_store = MEMORY");
		// An archive last written before the import tables existed has none of them yet: the views
		// over them come with its next sync or import.
		const hasImports = ro.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'import_run'").get() !== undefined;
		for (const [name, select] of Object.entries(hasImports ? VIEWS : API_VIEWS)) ro.exec(`CREATE TEMP VIEW ${name} AS ${select}`);
		return ro;
	}
	// The folder the fence judged and `file` lies in, by name: "a-link/../d" is not where the link leads.
	mkdirSync(resolve(dataDir), { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(file);
	db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
	db.exec(TABLES + IMPORT_TABLES);
	db.exec("BEGIN");
	for (const [name, select] of Object.entries(VIEWS)) {
		db.exec(`DROP VIEW IF EXISTS ${name}; CREATE VIEW ${name} AS ${select};`);
	}
	db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(SCHEMA_VERSION));
	db.exec("COMMIT");
	// Health data: readable by the owner only, whatever the umask was.
	for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
	return db;
}

export function getMeta(db: DatabaseSync, key: string): string | undefined {
	const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: string } | undefined;
	return row?.value ?? undefined;
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
	db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export const VIEW_NAMES = Object.keys(VIEWS);

/** This program's views that the connection has: all of them, or only the API's on an archive without the import tables. */
export function viewsOf(db: DatabaseSync): string[] {
	const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' UNION SELECT name FROM sqlite_temp_master WHERE type = 'view'").all() as { name: string }[]).map((r) => r.name));
	return VIEW_NAMES.filter((name) => present.has(name));
}

export interface Freshness {
	/** When the last complete run that did its job finished, UTC ISO-8601. */
	lastGoodRun?: string;
	/** When the last run of any kind that did its job finished, one limited with --only included. */
	lastFineRun?: string;
	hoursSinceGoodRun?: number;
	/** Why the newest run was not a good one, if it wasn't. */
	lastRunProblem?: string;
	/** One line to show before any answer when the archive is stale or the last run failed. */
	warning?: string;
}

/**
 * Whether the archive is being kept up to date. A good run finished, was not stopped by a
 * refused key, by Garmin throttling the key or by failing requests, and had no step that ended
 * on a failure of its own: the same runs that end with exit code 0. A spent budget is a good run.
 * This is the one check that still works when the daily job never starts at all.
 *
 * `syncRunning`: a sync holds the lock right now, so its unfinished run row is work in progress,
 * not a run that died.
 */
interface RunRow {
	id: number;
	started_at: string;
	finished_at: string | null;
	stopped_reason: string | null;
	summary_json: string | null;
}

/** The runs, newest first. One row per run and a few runs an hour: reading them all stays cheap for years. */
const runRows = (db: DatabaseSync) => db.prepare("SELECT id, started_at, finished_at, stopped_reason, summary_json FROM run ORDER BY id DESC").all() as unknown as RunRow[];
const summaryOf = (r: RunRow) => JSON.parse(r.summary_json ?? "{}") as { failedSteps?: string[]; only?: string[] | null; today?: string };

/** Why a run did not do its job, or nothing when it did: the runs that end with exit code 0. */
function problemOf(r: RunRow): string | undefined {
	if (!r.finished_at) return "did not finish";
	if (r.stopped_reason === "auth") return "Garmin refused the API key";
	if (r.stopped_reason === "rate_limited") return "Garmin throttled the key (HTTP 429)";
	if (r.stopped_reason === "too_many_failures") return "requests kept failing";
	try {
		const failed = summaryOf(r).failedSteps ?? [];
		if (failed.length) return `these steps failed: ${failed.join(", ")}`;
	} catch {
		return "its summary is unreadable";
	}
	return undefined;
}

/**
 * The complete run (not limited with --only) that did its job on `today`, the day as the run
 * itself counted it, if there was one: the daily job runs again only when there was none.
 */
export function goodCompleteRunOn(db: DatabaseSync, today: string): number | undefined {
	for (const r of runRows(db)) {
		let s: ReturnType<typeof summaryOf>;
		try {
			s = summaryOf(r);
		} catch {
			continue;
		}
		if (s.today === today && !Array.isArray(s.only) && !problemOf(r)) return r.id;
	}
	return undefined;
}

export function freshness(db: DatabaseSync, now: Date = new Date(), staleAfterHours = 36, syncRunning = false): Freshness {
	const runs = runRows(db);
	if (syncRunning && runs.length && !runs[0]!.finished_at) runs.shift();
	const onlyOf = (r: (typeof runs)[number]): string[] | null => {
		try {
			const only = summaryOf(r).only;
			return Array.isArray(only) ? only : null;
		} catch {
			return null;
		}
	};
	const fine = runs.find((r) => !problemOf(r));
	// A run limited with --only that went well says nothing about the archive as a whole: it is
	// neither the good sync the warning waits for, nor a reason to warn. One that failed counts until
	// the runs after it that went well have, between them, run every step it was limited to: then
	// its trouble is over (an hour without the network is no warning for days). A complete run that
	// failed is cleared only by a complete one that goes well.
	const covered = new Set<string>();
	let allCovered = false;
	const mended = new Set<(typeof runs)[number]>();
	for (const r of runs) {
		const only = onlyOf(r);
		if (!problemOf(r)) {
			if (only) for (const step of only) covered.add(step);
			else allCovered = true;
		} else if (only && (allCovered || only.every((step) => covered.has(step)))) mended.add(r);
	}
	const partialAndFine = (r: (typeof runs)[number]) => !problemOf(r) && onlyOf(r) !== null;
	const everRun = runs.length > 0;
	const newest = runs[0];
	for (let i = runs.length - 1; i >= 0; i--) if (partialAndFine(runs[i]!) || mended.has(runs[i]!)) runs.splice(i, 1);
	const out: Freshness = {};
	if (fine?.finished_at) out.lastFineRun = fine.finished_at;
	if (!runs.length) {
		if (everRun) return { ...out, warning: "WARNING: the archive has had no complete sync yet, only runs limited with --only." };
		return syncRunning ? {} : { warning: "The archive has never been synced." };
	}
	out.lastRunProblem = problemOf(runs[0]!);
	const good = runs.find((r) => !problemOf(r));
	if (good?.finished_at) {
		out.lastGoodRun = good.finished_at;
		out.hoursSinceGoodRun = Math.round((now.getTime() - Date.parse(good.finished_at)) / 360_000) / 10;
	}
	const stale = out.hoursSinceGoodRun === undefined || out.hoursSinceGoodRun > staleAfterHours;
	if (stale || out.lastRunProblem) {
		const age = out.lastGoodRun ? `last good sync ${out.lastGoodRun.slice(0, 16).replace("T", " ")} UTC (${Math.round(out.hoursSinceGoodRun! / 24)} days ago)` : "no good sync yet";
		// After limited runs that went well the run with the problem is no longer the newest one.
		const which = runs[0] === newest ? "the newest run" : "the last run before those limited with --only (a complete sync clears this)";
		out.warning = `WARNING: the archive may be out of date: ${age}${out.lastRunProblem ? `; ${which}: ${out.lastRunProblem}` : ""}.`;
	}
	return out;
}

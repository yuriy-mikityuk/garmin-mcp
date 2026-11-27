// Tables and views for what comes from account exports instead of Garmin's API: Garmin's own
// "export your data" archive and Strava's "download your account" archive. The API side of the
// archive never writes to these tables, and an import never writes to the API side's.

export const IMPORT_TABLES = `
CREATE TABLE IF NOT EXISTS import_run (
	id           INTEGER PRIMARY KEY,
	source       TEXT NOT NULL,
	file_name    TEXT NOT NULL,
	file_sha256  TEXT NOT NULL,
	file_bytes   INTEGER NOT NULL,
	started_at   TEXT NOT NULL,
	finished_at  TEXT,
	summary_json TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS export_record (
	source    TEXT NOT NULL,
	kind      TEXT NOT NULL,
	sha256    TEXT NOT NULL,
	day       TEXT,
	payload   TEXT NOT NULL,
	first_run INTEGER NOT NULL,
	last_run  INTEGER NOT NULL,
	PRIMARY KEY (source, kind, sha256)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS export_record_day ON export_record (kind, day);

CREATE TABLE IF NOT EXISTS export_file (
	source      TEXT NOT NULL,
	sha256      TEXT NOT NULL,
	path        TEXT NOT NULL,
	bytes       INTEGER NOT NULL,
	format      TEXT NOT NULL,
	fit_type    INTEGER,
	created_gmt TEXT,
	activity_id INTEGER,
	first_run   INTEGER NOT NULL,
	last_run    INTEGER NOT NULL,
	PRIMARY KEY (source, sha256)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS strava_activity (
	strava_id          INTEGER PRIMARY KEY,
	start_gmt          TEXT NOT NULL,
	start_local        TEXT NOT NULL,
	type               TEXT NOT NULL,
	sport              TEXT NOT NULL,
	name               TEXT,
	row_json           TEXT NOT NULL,
	row_sha256         TEXT NOT NULL,
	file_path          TEXT,
	file_sha256        TEXT,
	garmin_activity_id INTEGER,
	garmin_match       TEXT,
	first_run          INTEGER NOT NULL,
	last_run           INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS strava_activity_garmin ON strava_activity (garmin_activity_id);
`;

/**
 * One record of the Garmin export per day: the one written last that day (Garmin recalculates
 * through the day), from the last import that has it. A column is [name, JSON path] or
 * [name, JSON path, decimals to round to].
 */
const latestPerDay = (kind: string, at: string, columns: [name: string, path: string, decimals?: number][]) => `
SELECT day, ${columns.map(([name]) => name).join(", ")}
FROM (
	SELECT day,
		${columns.map(([name, path, decimals]) => `${decimals === undefined ? `json_extract(payload, '${path}')` : `round(json_extract(payload, '${path}'), ${decimals})`} AS ${name}`).join(",\n\t\t")},
		row_number() OVER (PARTITION BY day ORDER BY json_extract(payload, '${at}') DESC, last_run DESC, sha256) AS n
	FROM export_record
	WHERE source = 'garmin_export' AND kind = '${kind}' AND day IS NOT NULL
)
WHERE n = 1`;

/**
 * One row for each thing a record is about, named by `key` (SQL expressions over the record).
 * Records are stored by content, so a later export that writes an old record differently (one
 * more field, a recalculated number) adds a second version of it: the view shows the one from
 * the last import. A key part written as a number in one export and as text in another is the
 * same key. A record that lacks a part of its key stands for itself.
 * `columns` is "<expression> AS <name>, ..." and has to give `day`.
 */
const onePerKey = (kind: string, key: string[], columns: string, where = "day IS NOT NULL") => `
SELECT ${[...columns.matchAll(/\bAS\s+(\w+)/g)].map((m) => m[1]).join(", ")}
FROM (
	SELECT ${columns},
		row_number() OVER (PARTITION BY ${key.map((k) => `CAST(${k} AS TEXT)`).join(", ")}, CASE WHEN ${key.map((k) => `${k} IS NULL`).join(" OR ")} THEN sha256 END ORDER BY last_run DESC, sha256) AS n
	FROM export_record
	WHERE source = 'garmin_export' AND kind = '${kind}' AND ${where}
)
WHERE n = 1`;

/** A cell of Strava's list by its position; an empty cell is NULL, not zero. */
const cell = (i: number) => `nullif(json_extract(row_json, '$[${i}]'), '')`;

export const IMPORT_VIEWS: Record<string, string> = {
	// Garmin's Training Status as it stood at the end of each day: the day's last record, whatever
	// it says (NO_STATUS on most days). Older records (until the watch changed in spring 2026)
	// carry the weekly load and its optimal range; newer ones do not.
	v_training_status: latestPerDay("TrainingHistory", "$.timestamp", [
		["status", "$.trainingStatus"],
		["fitness_trend", "$.fitnessLevelTrend"],
		["load_trend", "$.loadLevelTrend"],
		["weekly_load", "$.weeklyTrainingLoadSum"],
		["load_optimal_min", "$.loadTunnelMin"],
		["load_optimal_max", "$.loadTunnelMax"],
		["updated_gmt", "$.timestamp"],
	]),

	// Training Readiness is recalculated through the day: one row per calculation. context says what
	// caused it. The value after waking up has context = 'AFTER_WAKEUP_RESET'; most days have one
	// such row, some have two or three, a few none.
	v_training_readiness: onePerKey(
		"TrainingReadinessDTO",
		["day", "json_extract(payload, '$.timestampLocal')", "json_extract(payload, '$.inputContext')"],
		`day AS day,
	replace(json_extract(payload, '$.timestampLocal'), 'T', ' ') AS at_local,
	json_extract(payload, '$.inputContext')               AS context,
	json_extract(payload, '$.score')                      AS score,
	json_extract(payload, '$.level')                      AS level,
	json_extract(payload, '$.sleepScore')                 AS sleep_score,
	round(json_extract(payload, '$.recoveryTime') / 60.0, 1) AS recovery_time_h,
	json_extract(payload, '$.acuteLoad')                  AS acute_load,
	json_extract(payload, '$.hrvWeeklyAverage')           AS hrv_weekly_avg_ms,
	json_extract(payload, '$.sleepScoreFactorPercent')    AS sleep_factor_pct,
	json_extract(payload, '$.recoveryTimeFactorPercent')  AS recovery_factor_pct,
	json_extract(payload, '$.acwrFactorPercent')          AS load_factor_pct,
	json_extract(payload, '$.hrvFactorPercent')           AS hrv_factor_pct,
	json_extract(payload, '$.stressHistoryFactorPercent') AS stress_factor_pct,
	json_extract(payload, '$.sleepHistoryFactorPercent')  AS sleep_history_factor_pct,
	json_extract(payload, '$.feedbackShort')              AS feedback`,
	),

	v_training_load: latestPerDay("MetricsAcuteTrainingLoad", "$.timestamp", [
		["acute_load", "$.dailyTrainingLoadAcute"],
		["chronic_load", "$.dailyTrainingLoadChronic"],
		["load_ratio", "$.dailyAcuteChronicWorkloadRatio"],
		["load_ratio_status", "$.acwrStatus"],
	]),

	v_race_predictions: latestPerDay("RunRacePredictions", "$.timestamp", [
		["race_5k_s", "$.raceTime5K"],
		["race_10k_s", "$.raceTime10K"],
		["race_half_s", "$.raceTimeHalf"],
		["race_marathon_s", "$.raceTimeMarathon"],
	]),

	v_endurance_score: latestPerDay("EnduranceScore", "$.timestamp", [
		["endurance_score", "$.overallScore"],
		["classification", "$.classification"],
	]),

	v_hill_score: latestPerDay("HillScore", "$.timestamp", [
		["hill_score", "$.overallScore"],
		["strength_score", "$.strengthScore"],
		["endurance_score", "$.enduranceScore"],
	]),

	v_acclimation: latestPerDay("MetricsHeatAltitudeAcclimation", "$.timestamp", [
		["heat_acclimation_pct", "$.heatAcclimationPercentage"],
		["heat_trend", "$.heatTrend"],
		["altitude_acclimation_m", "$.altitudeAcclimation"],
		["altitude_trend", "$.altitudeTrend"],
		["current_altitude_m", "$.currentAltitude"],
	]),

	// The history of fitness age, which the API only gives for one date at a time.
	v_fitness_age: latestPerDay("fitnessAgeData", "$.createTimestamp", [
		["chronological_age", "$.chronologicalAge"],
		["fitness_age", "$.currentBioAge", 1],
		["achievable_fitness_age", "$.healthyAllBioAge", 1],
		["bmi", "$.bmi", 1],
		["resting_hr", "$.rhr"],
		// Totals over the last vigorous_weeks weeks. Garmin changed the window from 4 to 6 weeks.
		["vigorous_days", "$.totalVigorousDays"],
		["vigorous_minutes", "$.totalVigorousIMs"],
		["vigorous_weeks", "$.numOfWeeksForIM"],
		["vo2max", "$.biometricVo2Max", 1],
	]),

	// Health Status: for each day and metric, last night's value against the personal baseline.
	v_health_status: `
SELECT r.day,
	json_extract(m.value, '$.type')               AS metric,
	json_extract(m.value, '$.value')              AS value,
	json_extract(m.value, '$.baselineLowerLimit') AS baseline_low,
	json_extract(m.value, '$.baselineUpperLimit') AS baseline_high,
	json_extract(m.value, '$.status')             AS status
FROM (
	SELECT day, payload, row_number() OVER (PARTITION BY day ORDER BY json_extract(payload, '$.updateTimestampUTC') DESC, last_run DESC, sha256) AS n
	FROM export_record WHERE source = 'garmin_export' AND kind = 'healthStatusData' AND day IS NOT NULL
) r, json_each(r.payload, '$.metrics') m
WHERE r.n = 1`,

	// VO2 max as the export has it: one row per day and sport, also for days the API's list lacks.
	v_vo2max_history: `
SELECT day, sport, vo2max, max_met
FROM (
	SELECT day,
		coalesce(json_extract(payload, '$.sport'), 'GENERIC') AS sport,
		json_extract(payload, '$.vo2MaxValue') AS vo2max,
		round(json_extract(payload, '$.maxMet'), 2) AS max_met,
		row_number() OVER (PARTITION BY day, coalesce(json_extract(payload, '$.sport'), 'GENERIC') ORDER BY json_extract(payload, '$.updateTimestamp') DESC, last_run DESC, sha256) AS n
	FROM export_record WHERE source = 'garmin_export' AND kind = 'MetricsMaxMetData' AND day IS NOT NULL
)
WHERE n = 1`,

	// Changes of the body numbers Garmin keeps: weight, thresholds, VO2 max. One row per change.
	// A threshold power belongs to one sport (running power is about twice cycling power), named
	// in ftp_sport. lactate_threshold_speed is Garmin's number as it stands; its unit is not m/s.
	v_biometrics: onePerKey(
		"userBioMetrics",
		["json_extract(payload, '$.metaData.calendarDate')", "json_extract(payload, '$.metaData.sequence')"],
		`day AS day,
	json_extract(payload, '$.vo2MaxRunning')                        AS vo2max_running,
	round(json_extract(payload, '$.weight.weight') / 1000.0, 1)      AS weight_kg,
	json_extract(payload, '$.height')                               AS height_cm,
	json_extract(payload, '$.functionalThresholdPower')             AS ftp_w,
	CASE WHEN json_extract(payload, '$.functionalThresholdPower') IS NOT NULL THEN
		CASE json_extract(payload, '$.sportId') WHEN 1 THEN 'running' WHEN 2 THEN 'cycling' WHEN 12 THEN 'cross_country_skiing'
			ELSE 'sport ' || json_extract(payload, '$.sportId') END
	END                                                             AS ftp_sport,
	json_extract(payload, '$.lactateThresholdHearRate')             AS lactate_threshold_hr,
	json_extract(payload, '$.lactateThresholdSpeed')                AS lactate_threshold_speed`,
	),

	// Garmin's estimate of sweat lost in each activity (its "hydration log" holds nothing else).
	v_sweat_loss: onePerKey(
		"HydrationLogFile",
		["json_extract(payload, '$.activityId')"],
		`json_extract(payload, '$.activityId')              AS activity_id,
	day                                                    AS day,
	json_extract(payload, '$.estimatedSweatLossInML')      AS sweat_loss_ml,
	round(json_extract(payload, '$.duration') / 60.0, 1)   AS duration_min`,
		"json_extract(payload, '$.activityId') IS NOT NULL",
	),

	// What the Garmin export holds, by kind of record.
	v_export_coverage: `
SELECT source, kind, count(*) AS records, min(day) AS first_day, max(day) AS last_day
FROM export_record
GROUP BY source, kind`,

	// Every activity in Strava's list. Cells are read by position: Strava writes the column names
	// in the language of the account, the positions are the same in every language.
	// Strava has no timer: its moving time is the nearest it has to Garmin's duration, so that is
	// duration_min here (the elapsed time where there is no moving time). For the same recordings it
	// agrees with Garmin's timer for runs and swims, and is a quarter to a third lower for rides and
	// walks, where the two pause differently. elapsed_min, from start to end on the clock, pauses
	// included, means the same on both sides.
	v_strava_activities: `
SELECT strava_id,
	start_gmt,
	start_local,
	substr(start_local, 1, 10)             AS day,
	type,
	sport,
	name,
	round(${cell(17)} / 1000.0, 3)         AS distance_km,
	round(coalesce(nullif(CAST(${cell(16)} AS REAL), 0), ${cell(15)}) / 60.0, 1) AS duration_min,
	round(${cell(15)} / 60.0, 1)           AS elapsed_min,
	round(${cell(16)} / 60.0, 1)           AS moving_min,
	CAST(${cell(31)} AS REAL)              AS avg_hr,
	CAST(coalesce(${cell(30)}, ${cell(7)}) AS REAL) AS max_hr,
	CAST(${cell(20)} AS REAL)              AS elevation_gain_m,
	round(${cell(19)} * 3.6, 2)            AS avg_speed_kmh,
	CAST(${cell(33)} AS REAL)              AS avg_power_w,
	CAST(${cell(34)} AS REAL)              AS calories,
	${cell(11)}                            AS gear,
	file_path,
	garmin_activity_id,
	garmin_match
FROM strava_activity`,

	// Every workout once: all of Garmin's, plus those only Strava has (recorded before the watch, or
	// without it). A workout Strava got from Garmin is Garmin's row. One recorded twice, by the
	// watch and by the phone, is Garmin's row too; where the watch measured no distance, the
	// distance of the phone's recording stands in. For overall totals use WHERE parent_id IS NULL,
	// for totals per sport WHERE is_parent = 0, as with v_activities.
	v_all_activities: `
SELECT 'garmin' AS source,
	a.activity_id AS id,
	a.start_gmt, a.start_local, a.day, a.sport, a.type, a.name,
	CASE WHEN coalesce(a.distance_km, 0) > 0 THEN a.distance_km
		ELSE coalesce((SELECT max(o.distance_km) FROM v_strava_activities o WHERE o.garmin_activity_id = a.activity_id AND o.garmin_match = 'overlap'), a.distance_km)
	END AS distance_km,
	a.duration_min, a.elapsed_min, a.moving_min, a.avg_hr, a.max_hr, a.elevation_gain_m, a.calories,
	a.is_parent, a.parent_id,
	(SELECT min(s.strava_id) FROM strava_activity s WHERE s.garmin_activity_id = a.activity_id) AS strava_id
FROM v_activities a
UNION ALL
SELECT 'strava',
	s.strava_id,
	s.start_gmt, s.start_local, s.day, s.sport, s.type, s.name,
	s.distance_km, s.duration_min, s.elapsed_min, s.moving_min, s.avg_hr, s.max_hr, s.elevation_gain_m, s.calories,
	0, NULL,
	s.strava_id
FROM v_strava_activities s
WHERE s.garmin_activity_id IS NULL`,
};

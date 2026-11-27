// The views are what questions are asked against: a wrong column is a wrong answer.
// Every column of every view is compared here with a value worked out by hand from an
// answer shaped like Garmin's own. Field names are the ones recorded from the real API,
// and inside one answer no two fields hold the same number, so a view that reads the
// field next door, swaps two fields, or converts or rounds differently comes out with a
// different value.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { DB_FILE, openArchive, VIEW_NAMES } from "../src/db.ts";
import { runSync, type SyncOptions } from "../src/sync.ts";
import { addDays, type Obj } from "../src/util.ts";
import { apiError, FakeGarmin } from "./fake-garmin.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/**
 * Every sync here archives from the first of the month (what --history-start does), so the days
 * used below lie inside the archive without an activity invented to place them. With the clock
 * below, today is 26 November in the fake's zone (Asia/Tashkent): 26 days of history.
 */
const FIRST = "2026-11-01";
const DAYS_OF_HISTORY = 26;
const MIN = 60_000;
const HOUR = 60 * MIN;

/** A temp archive, a fake Garmin and a clock that only moves when the code sleeps, as in sync.test.ts. */
function setup(at = "2026-11-25T20:00:00Z") {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-test-"));
	const db = openArchive(dir);
	const clock = { t: Date.parse(at) };
	const fake = new FakeGarmin();
	const run = (extra: Partial<SyncOptions> = {}) =>
		runSync({
			db,
			client: fake,
			dataDir: dir,
			now: () => new Date(clock.t),
			sleep: async (ms) => {
				clock.t += ms;
			},
			minIntervalMs: 1000,
			budget: 10_000,
			historyStart: FIRST,
			...extra,
		});
	/** A sync that has to go through cleanly: an answer the sync refused would leave a view empty for the wrong reason. */
	const sync = async (extra: Partial<SyncOptions> = {}) => {
		const s = await run(extra);
		assert.deepEqual({ failedSteps: s.failedSteps, errors: s.errors, stoppedReason: s.stoppedReason }, { failedSteps: [], errors: 0, stoppedReason: undefined }, JSON.stringify(s.steps));
		return s;
	};
	cleanups.push(() => {
		// A test that reads the archive the way another program does closes it itself first.
		if (db.isOpen) db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	// Rows as plain objects, so that a whole row can be compared with deepEqual.
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	/** The one row a query has; two rows for one day or one activity would double every total. */
	const one = (sql: string, ...args: (string | number)[]) => {
		const all = rows(sql, ...args);
		assert.equal(all.length, 1, `expected exactly one row from: ${sql}`);
		return all[0]!;
	};
	const now = () => new Date(clock.t).toISOString();
	return { dir, db, clock, fake, run, sync, rows, one, now };
}

// ---- answers shaped like Garmin's ------------------------------------------

/** Milliseconds since 1970 of a UTC clock time, the way Garmin writes its numeric timestamps. */
const ms = (utc: string) => Date.parse(`${utc}Z`);

/**
 * Refuses a fixture in which two fields hold the same number. These fixtures are only worth
 * something while a view that reads the wrong field cannot arrive at the right value by accident.
 */
function ownValues<T extends Obj>(answer: T): T {
	const seen = new Map<number, string>();
	const walk = (v: unknown, path: string) => {
		if (typeof v === "number") {
			assert.ok(!seen.has(v), `fixture: ${path} and ${seen.get(v)} are both ${v}`);
			seen.set(v, path);
		} else if (Array.isArray(v)) {
			v.forEach((x, i) => walk(x, `${path}[${i}]`));
		} else if (v !== null && typeof v === "object") {
			for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
		}
	};
	walk(answer, "");
	return answer;
}

/** One day of /usersummary-service/v2/dailysummaries. */
const dailySummary = (day: string): Obj =>
	ownValues({
		calendarDate: day,
		source: "garmin",
		includesWellnessData: true,
		includesActivityData: false,
		wellnessChronology: {
			startTimestampGmt: `${addDays(day, -1)}T19:00:00.0`,
			startTimestampLocal: `${day}T00:00:00.0`,
			endTimestampGmt: `${day}T17:38:20.0`,
			endTimestampLocal: `${day}T22:38:20.0`,
			totalDurationInMillis: 81_500_000,
		},
		movement: {
			steps: { goal: 7000, value: 8123, distanceInMeters: 6543 },
			floorsAscended: { goal: 10, value: 11, distanceInMeters: 33 },
			floorsDescended: { value: 9, distanceInMeters: 27.4 },
		},
		calories: { burnedResting: 1898, burnedActive: 613, burnedTotal: 2511, consumedGoal: 2200, consumedRemaining: 2813 },
		heartRate: { minValue: 44, maxValue: 153, restingValue: 51 },
		intensityMinutes: { goal: 150, moderate: 21, vigorous: 34 },
		stress: {
			avgLevel: 31,
			maxLevel: 92,
			restProportion: 0.42,
			activityProportion: 0.13,
			lowStressProportion: 0.25,
			mediumStressProportion: 0.15,
			highStressProportion: 0.05,
			qualifier: "balanced",
			totalDurationInMillis: 79_920_000,
			restDurationInMillis: 33_566_400,
		},
		bodyBattery: { minValue: 12, maxValue: 81, chargedValue: 63, drainedValue: 57, latestValue: 40, featureVersion: "3.0" },
		respiration: { avgValue: 14, maxValue: 20, minValue: 8, latestValue: 15, latestTimestampGmt: `${day}T17:36:00.0`, algorithmVersion: 100 },
		pulseOx: { avgValue: 96, minValue: 88, latestValue: 97, latestTimestampGmt: `${day}T17:30:00.0`, latestTimestampLocal: `${day}T22:30:00.0`, avgAltitudeInMeters: 430 },
	});

/**
 * One object of /sleep-service/sleep/dailySleepSummariesByDate: a night, filed under the day the
 * person woke up, and that day's two naps. The clock times are a night in Tashkent (UTC+5).
 */
const night = (day: string): Obj => {
	const eve = addDays(day, -1);
	return ownValues({
		calendarDate: day,
		sleepTimeSeconds: 27_123,
		napTimeSeconds: 1_820,
		sleepWindowConfirmed: true,
		sleepWindowConfirmationType: "enhanced_confirmed_final",
		sleepStartTimestampGMT: ms(`${eve}T18:02:00`),
		sleepEndTimestampGMT: ms(`${day}T01:49:16`),
		sleepStartTimestampLocal: ms(`${eve}T23:02:00`),
		sleepEndTimestampLocal: ms(`${day}T06:49:16`),
		autoSleepStartTimestampGMT: null,
		autoSleepEndTimestampGMT: null,
		unmeasurableSleepSeconds: 60,
		deepSleepSeconds: 5_443,
		lightSleepSeconds: 14_455,
		remSleepSeconds: 7_225,
		awakeSleepSeconds: 913,
		deviceRemCapable: true,
		retro: false,
		sleepFromDevice: true,
		averageSpO2Value: 95,
		lowestSpO2Value: 89,
		highestSpO2Value: 99,
		averageRespirationValue: 13,
		lowestRespirationValue: 10,
		highestRespirationValue: 18,
		awakeCount: 2,
		avgSleepStress: 17,
		ageGroup: "ADULT",
		avgHeartRate: 52,
		sleepScores: {
			totalDuration: { qualifierKey: "FAIR" },
			overall: { value: 83, qualifierKey: "GOOD" },
			remPercentage: { value: 27, qualifierKey: "EXCELLENT" },
			lightPercentage: { value: 53, qualifierKey: "POOR" },
		},
		sleepNeed: { calendarDate: day, baseline: 480, actual: 470, feedback: "NO_CHANGE_BALANCED" },
		nextSleepNeed: { calendarDate: addDays(day, 1), baseline: 485, actual: 500, feedback: "INCREASED" },
		dailyNapDTOS: [
			{ calendarDate: day, napTimeSec: 1_200, napStartTimestampGMT: `${day}T09:10:00.0`, napEndTimestampGMT: `${day}T09:30:00.0` },
			{ calendarDate: day, napTimeSec: 620, napStartTimestampGMT: `${day}T11:00:00.0`, napEndTimestampGMT: `${day}T11:10:20.0` },
		],
	});
};

/** The same night on a day without a nap: Garmin then sends zero seconds and no list of naps. */
const nightWithoutNap = (day: string): Obj => {
	const { dailyNapDTOS: _naps, ...rest } = night(day);
	return { ...rest, napTimeSeconds: 0 };
};

/** What Garmin sends for a day with a nap and no recorded night: every field of the night is null, the date is only inside. */
const napOnly = (day: string): Obj => ({
	calendarDate: null,
	sleepTimeSeconds: null,
	napTimeSeconds: 2_700,
	sleepStartTimestampGMT: null,
	sleepEndTimestampGMT: null,
	sleepStartTimestampLocal: null,
	sleepEndTimestampLocal: null,
	deepSleepSeconds: null,
	lightSleepSeconds: null,
	remSleepSeconds: null,
	awakeSleepSeconds: null,
	deviceRemCapable: false,
	retro: false,
	sleepNeed: { calendarDate: day, baseline: 480, actual: 465 },
	dailyNapDTOS: [{ calendarDate: day, napTimeSec: 2_700, napStartTimestampGMT: `${day}T09:10:00.0`, napEndTimestampGMT: `${day}T09:55:00.0` }],
});

/** A day the watch was not worn at night: nothing but the sleep need worked out for it. */
const needOnly = (day: string): Obj => ({
	calendarDate: null,
	sleepTimeSeconds: null,
	napTimeSeconds: null,
	deviceRemCapable: false,
	retro: false,
	sleepNeed: { calendarDate: day, baseline: 480, actual: 495 },
});

/** One day of /hrv-service/hrv/daily/{start}/{end}. */
const hrvSummary = (day: string): Obj =>
	ownValues({
		calendarDate: day,
		weeklyAvg: 43,
		lastNightAvg: 41,
		lastNight5MinHigh: 66,
		baseline: { lowUpper: 31, balancedLow: 34, balancedUpper: 44, markerValue: 0.40234375 },
		status: "BALANCED",
		feedbackPhrase: "HRV_BALANCED_7",
		createTimeStamp: `${day}T02:00:10.123`,
	});

/** /usersummary-service/usersummary/daily for one day: among much else, what the range summary does not carry. */
const dailyExtra = (day: string): Obj =>
	ownValues({
		calendarDate: day,
		totalSteps: 8123,
		totalKilocalories: 2511,
		activeKilocalories: 613,
		bmrKilocalories: 1898,
		durationInMilliseconds: 81_500_000,
		highlyActiveSeconds: 1_830,
		activeSeconds: 7_250,
		sedentarySeconds: 36_123,
		sleepingSeconds: 25_325,
		minHeartRate: 44,
		maxHeartRate: 153,
		restingHeartRate: 51,
		lastSevenDaysAvgRestingHeartRate: 53,
		measurableAwakeDuration: 54_100,
		measurableAsleepDuration: 27_200,
		bodyBatteryChargedValue: 63,
		bodyBatteryDrainedValue: 57,
		bodyBatteryHighestValue: 81,
		bodyBatteryLowestValue: 12,
		bodyBatteryMostRecentValue: 40,
		bodyBatteryDuringSleep: 55,
		bodyBatteryAtWakeTime: 72,
	});

/**
 * The start of a day in local and in GMT time, as the Body Battery and heart rate answers state it.
 * The difference is the only thing that says where the watch was: Tashkent (UTC+5) unless another
 * GMT start is given.
 */
const dayStart = (day: string, gmt = `${addDays(day, -1)}T19:00:00`) => ({ startTimestampGMT: `${gmt}.0`, startTimestampLocal: `${day}T00:00:00.0` });

// ---- the tests --------------------------------------------------------------

/** The views over what the sync stores. Each has its columns checked below. */
const API_VIEWS = ["v_activities", "v_body_battery", "v_body_battery_samples", "v_coverage", "v_daily", "v_daily_extra", "v_heart_rate_samples", "v_hrv", "v_hrv_readings", "v_naps", "v_sleep", "v_vo2max"];

describe("every column of every view", () => {
	const DAY = "2026-11-24";
	const EVE = "2026-11-23";

	it("these are all the views there are: a view added to the archive needs its columns checked here", () => {
		const t = setup();
		const checked = API_VIEWS;
		// The views over imported account exports have their values checked in the import tests
		// (test/imports*.test.ts); their columns are listed in the next test like everybody's.
		const imported = ["v_acclimation","v_all_activities","v_biometrics","v_endurance_score","v_export_coverage","v_fitness_age","v_health_status","v_hill_score","v_race_predictions","v_strava_activities","v_sweat_loss","v_training_load","v_training_readiness","v_training_status","v_vo2max_history"];
		assert.deepEqual([...VIEW_NAMES].sort(), [...checked, ...imported].sort());
		assert.deepEqual(t.rows("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").map((r) => r.name), [...checked, ...imported].sort(), "a new archive has every one of them");
	});

	/**
	 * The columns of every view, in the view's own order. A column that is added, renamed, moved or
	 * dropped shows here first; what a column holds is checked where the view's rows are read (below
	 * for the views over the API's data, in the import tests for those over the exports).
	 */
	const COLUMNS: Record<string, string> = {
		v_daily:
			"day steps step_goal distance_km floors_up calories_total calories_active resting_hr hr_min hr_max intensity_moderate_min intensity_vigorous_min stress_avg stress_max stress_qualifier body_battery_max body_battery_min body_battery_charged body_battery_drained respiration_avg spo2_avg hours_recorded",
		v_sleep: "day start_local end_local start_gmt end_gmt sleep_h deep_h light_h rem_h awake_h nap_h score score_quality awake_count avg_hr avg_stress respiration_avg spo2_avg spo2_lowest sleep_need_min",
		v_naps: "day nap_h naps has_night",
		v_hrv: "day last_night_avg_ms last_night_5min_high_ms weekly_avg_ms status baseline_low_upper_ms baseline_balanced_low_ms baseline_balanced_upper_ms",
		v_vo2max: "day vo2max vo2max_cycling",
		v_body_battery: "day charged drained readings",
		v_body_battery_samples: "day ts_gmt ts_local level",
		v_heart_rate_samples: "day ts_gmt ts_local bpm",
		v_hrv_readings: "day ts_gmt ts_local hrv_ms",
		v_daily_extra: "day body_battery_at_wake body_battery_gained_in_sleep resting_hr_7d_avg sedentary_h active_h highly_active_h sleeping_h measured_awake_h measured_asleep_h",
		// elapsed_min stands between the timer and the time in motion.
		v_activities:
			"activity_id start_local day start_gmt type family sport name distance_km duration_min elapsed_min moving_min avg_hr max_hr elevation_gain_m avg_speed_kmh pace_min_per_km calories training_load aerobic_effect anaerobic_effect avg_power_w norm_power_w run_cadence_spm hr_zone1_min hr_zone2_min hr_zone3_min hr_zone4_min hr_zone5_min is_manual is_parent parent_id has_file file_path has_detail missing_since",
		v_coverage: "dataset first_day_with_data last_day_with_data days_with_data days_asked last_fetched_at",
		v_training_status: "day status fitness_trend load_trend weekly_load load_optimal_min load_optimal_max updated_gmt",
		v_training_readiness: "day at_local context score level sleep_score recovery_time_h acute_load hrv_weekly_avg_ms sleep_factor_pct recovery_factor_pct load_factor_pct hrv_factor_pct stress_factor_pct sleep_history_factor_pct feedback",
		v_training_load: "day acute_load chronic_load load_ratio load_ratio_status",
		v_race_predictions: "day race_5k_s race_10k_s race_half_s race_marathon_s",
		v_endurance_score: "day endurance_score classification",
		v_hill_score: "day hill_score strength_score endurance_score",
		v_acclimation: "day heat_acclimation_pct heat_trend altitude_acclimation_m altitude_trend current_altitude_m",
		// vigorous_weeks says over how many weeks the two totals before it were counted.
		v_fitness_age: "day chronological_age fitness_age achievable_fitness_age bmi resting_hr vigorous_days vigorous_minutes vigorous_weeks vo2max",
		v_health_status: "day metric value baseline_low baseline_high status",
		v_vo2max_history: "day sport vo2max max_met",
		// ftp_sport names the sport the threshold power beside it belongs to.
		v_biometrics: "day vo2max_running weight_kg height_cm ftp_w ftp_sport lactate_threshold_hr lactate_threshold_speed",
		v_sweat_loss: "activity_id day sweat_loss_ml duration_min",
		v_export_coverage: "source kind records first_day last_day",
		v_strava_activities: "strava_id start_gmt start_local day type sport name distance_km duration_min elapsed_min moving_min avg_hr max_hr elevation_gain_m avg_speed_kmh avg_power_w calories gear file_path garmin_activity_id garmin_match",
		v_all_activities: "source id start_gmt start_local day sport type name distance_km duration_min elapsed_min moving_min avg_hr max_hr elevation_gain_m calories is_parent parent_id strava_id",
	};

	/** The columns a connection gives for a view, as `schema` lists them. */
	const columnsOf = (db: DatabaseSync, view: string) => (db.prepare(`PRAGMA table_info(${view})`).all() as { name: string }[]).map((column) => column.name);

	it("every view has these columns and no others, in this order, for the sync's own connection and for a reader's", () => {
		const t = setup();
		assert.deepEqual(Object.keys(COLUMNS).sort(), [...VIEW_NAMES].sort(), "a view added to the archive needs its columns listed here");
		for (const view of VIEW_NAMES) assert.deepEqual(columnsOf(t.db, view), COLUMNS[view]!.split(" "), view);
		// status, schema and query make the views anew for their own connection: the same columns there.
		t.db.close();
		const reader = openArchive(t.dir, { readOnly: true });
		cleanups.push(() => reader.close());
		for (const view of VIEW_NAMES) assert.deepEqual(columnsOf(reader, view), COLUMNS[view]!.split(" "), `${view}, read-only`);
	});

	it("the three views of activities give the same three lengths side by side: duration_min, elapsed_min, moving_min", () => {
		const t = setup();
		const [garmin, strava, all] = ["v_activities", "v_strava_activities", "v_all_activities"].map((view) => columnsOf(t.db, view));
		for (const columns of [garmin!, strava!, all!]) {
			const at = columns.indexOf("duration_min");
			assert.deepEqual(columns.slice(at, at + 3), ["duration_min", "elapsed_min", "moving_min"], columns.join(" "));
		}
		// A row of v_all_activities comes from one of the other two views, so what it has beside its own
		// bookkeeping (where it is from, its ids, parent and leg) is a column of both, under the same name.
		const bookkeeping = ["source", "id", "strava_id", "is_parent", "parent_id"];
		assert.deepEqual(all!.filter((column) => !bookkeeping.includes(column) && !(garmin!.includes(column) && strava!.includes(column))), []);
	});

	it("v_daily: each column is its own field of the daily summary, distance in km and recorded time in hours", async () => {
		const t = setup();
		t.fake.daily.set(DAY, dailySummary(DAY));
		await t.sync();
		assert.deepEqual(t.one("SELECT * FROM v_daily WHERE day = ?", DAY), {
			day: DAY,
			steps: 8123,
			step_goal: 7000,
			distance_km: 6.54, // 6543 m
			floors_up: 11,
			calories_total: 2511,
			calories_active: 613,
			resting_hr: 51,
			hr_min: 44,
			hr_max: 153,
			intensity_moderate_min: 21,
			intensity_vigorous_min: 34,
			stress_avg: 31,
			stress_max: 92,
			stress_qualifier: "balanced",
			body_battery_max: 81,
			body_battery_min: 12,
			body_battery_charged: 63,
			body_battery_drained: 57,
			respiration_avg: 14,
			spo2_avg: 96,
			hours_recorded: 22.6, // 81 500 000 ms = 22 h 38 min 20 s
		});
		assert.deepEqual(t.rows("SELECT day FROM v_daily"), [{ day: DAY }], "a day Garmin had nothing for is a row of the archive, not of the view");
	});

	it("v_sleep and v_naps: clock times as Garmin gives them, durations in hours to two places, the day's naps counted", async () => {
		const t = setup();
		t.fake.sleep.set(DAY, night(DAY));
		await t.sync();
		assert.deepEqual(t.one("SELECT * FROM v_sleep WHERE day = ?", DAY), {
			day: DAY,
			start_local: `${EVE} 23:02:00`,
			end_local: `${DAY} 06:49:16`,
			start_gmt: `${EVE} 18:02:00`,
			end_gmt: `${DAY} 01:49:16`,
			sleep_h: 7.53, // 27 123 s
			deep_h: 1.51, // 5443 s
			light_h: 4.02, // 14 455 s
			rem_h: 2.01, // 7225 s
			awake_h: 0.25, // 913 s
			nap_h: 0.51, // 1820 s
			score: 83,
			score_quality: "GOOD",
			awake_count: 2,
			avg_hr: 52,
			avg_stress: 17,
			respiration_avg: 13,
			spo2_avg: 95,
			spo2_lowest: 89,
			sleep_need_min: 470,
		});
		assert.deepEqual(t.one("SELECT * FROM v_naps WHERE day = ?", DAY), { day: DAY, nap_h: 0.51, naps: 2, has_night: 1 });
	});

	it("v_hrv and v_hrv_readings: the night's summary, and one row per reading with Garmin's own GMT and local time", async () => {
		const t = setup();
		t.fake.hrv.set(DAY, hrvSummary(DAY));
		// The readings of a night come from the one-day endpoint, asked for days that have a summary.
		// The night began the evening before, so the readings are dated a day earlier than the row.
		t.fake.hrvReadings.set(DAY, {
			userProfilePk: 1,
			hrvSummary: hrvSummary(DAY),
			hrvReadings: [
				{ hrvValue: 38, readingTimeGMT: `${EVE}T18:07:00.0`, readingTimeLocal: `${EVE}T23:07:00.0` },
				{ hrvValue: 47, readingTimeGMT: `${EVE}T18:12:00.0`, readingTimeLocal: `${EVE}T23:12:00.0` },
			],
		});
		await t.sync();
		assert.deepEqual(t.one("SELECT * FROM v_hrv WHERE day = ?", DAY), {
			day: DAY,
			last_night_avg_ms: 41,
			last_night_5min_high_ms: 66,
			weekly_avg_ms: 43,
			status: "BALANCED",
			baseline_low_upper_ms: 31,
			baseline_balanced_low_ms: 34,
			baseline_balanced_upper_ms: 44,
		});
		assert.deepEqual(t.rows("SELECT day FROM v_hrv"), [{ day: DAY }], "a day without HRV is not a row");
		assert.deepEqual(t.rows("SELECT * FROM v_hrv_readings ORDER BY ts_gmt"), [
			{ day: DAY, ts_gmt: `${EVE} 18:07:00`, ts_local: `${EVE} 23:07:00`, hrv_ms: 38 },
			{ day: DAY, ts_gmt: `${EVE} 18:12:00`, ts_local: `${EVE} 23:12:00`, hrv_ms: 47 },
		]);
	});

	it("v_vo2max: the precise value where Garmin gives one, the whole number where it does not, cycling apart from the rest", async () => {
		const t = setup();
		// An item has a slot per sport; a slot that was not measured is null.
		t.fake.vo2.set("2026-11-22", { generic: { calendarDate: "2026-11-22", vo2MaxPreciseValue: 45.6, vo2MaxValue: 46 }, cycling: { calendarDate: "2026-11-22", vo2MaxPreciseValue: 51.3, vo2MaxValue: 51 } });
		t.fake.vo2.set(EVE, { generic: { calendarDate: EVE, vo2MaxPreciseValue: null, vo2MaxValue: 47 }, cycling: null });
		t.fake.vo2.set(DAY, { generic: null, cycling: { calendarDate: DAY, vo2MaxPreciseValue: null, vo2MaxValue: 52 } });
		await t.sync();
		assert.deepEqual(t.rows("SELECT * FROM v_vo2max ORDER BY day"), [
			{ day: "2026-11-22", vo2max: 45.6, vo2max_cycling: 51.3 },
			{ day: EVE, vo2max: 47, vo2max_cycling: null },
			{ day: DAY, vo2max: null, vo2max_cycling: 52 },
		]);
	});

	it("v_body_battery and v_body_battery_samples: the day's charge and drain, and one row per reading that has a level", async () => {
		const t = setup();
		const start = ms(`${EVE}T19:00:00`); // midnight in Tashkent
		t.fake.battery.set(DAY, {
			date: DAY,
			charged: 61,
			drained: 54,
			...dayStart(DAY),
			endTimestampGMT: `${DAY}T19:00:00.0`,
			endTimestampLocal: `${addDays(DAY, 1)}T00:00:00.0`,
			// An interval without a reading comes as a slot with a placeholder time and no level.
			bodyBatteryValuesArray: [[start + 1, null], [start + 2, null], [start + 6 * MIN, 40], [start + 9 * MIN, 42], [start + 3, null], [start + 12 * MIN, 43]],
			bodyBatteryValueDescriptorDTOList: [
				{ bodyBatteryValueDescriptorIndex: 0, bodyBatteryValueDescriptorKey: "timestamp" },
				{ bodyBatteryValueDescriptorIndex: 1, bodyBatteryValueDescriptorKey: "bodyBatteryLevel" },
			],
		});
		await t.sync();
		assert.deepEqual(t.one("SELECT * FROM v_body_battery WHERE day = ?", DAY), { day: DAY, charged: 61, drained: 54, readings: 3 });
		assert.deepEqual(t.rows("SELECT day FROM v_body_battery"), [{ day: DAY }], "a day Garmin had nothing for is not a row");
		// The local day began at 19:00 GMT the evening before: the GMT date of a reading is not the row's day.
		assert.deepEqual(t.rows("SELECT * FROM v_body_battery_samples ORDER BY ts_gmt"), [
			{ day: DAY, ts_gmt: `${EVE} 19:06:00`, ts_local: `${DAY} 00:06:00`, level: 40 },
			{ day: DAY, ts_gmt: `${EVE} 19:09:00`, ts_local: `${DAY} 00:09:00`, level: 42 },
			{ day: DAY, ts_gmt: `${EVE} 19:12:00`, ts_local: `${DAY} 00:12:00`, level: 43 },
		]);
	});

	it("v_heart_rate_samples: one row per reading that has a value, with its GMT and local time", async () => {
		const t = setup();
		const start = ms(`${EVE}T19:00:00`);
		// One-day data is asked only for days that have a daily summary.
		t.fake.daily.set(DAY, dailySummary(DAY));
		t.fake.heart.set(DAY, {
			userProfilePK: 1,
			calendarDate: DAY,
			...dayStart(DAY),
			endTimestampGMT: `${DAY}T19:00:00.0`,
			endTimestampLocal: `${addDays(DAY, 1)}T00:00:00.0`,
			maxHeartRate: 153,
			minHeartRate: 44,
			restingHeartRate: 51,
			lastSevenDaysAvgRestingHeartRate: 53,
			heartRateValueDescriptors: [
				{ key: "timestamp", index: 0 },
				{ key: "heartrate", index: 1 },
			],
			heartRateValues: [[start + 2 * MIN, 55], [start + 4 * MIN, null], [start + 6 * MIN, 58]],
		});
		await t.sync();
		assert.deepEqual(t.rows("SELECT * FROM v_heart_rate_samples ORDER BY ts_gmt"), [
			{ day: DAY, ts_gmt: `${EVE} 19:02:00`, ts_local: `${DAY} 00:02:00`, bpm: 55 },
			{ day: DAY, ts_gmt: `${EVE} 19:06:00`, ts_local: `${DAY} 00:06:00`, bpm: 58 },
		]);
	});

	it("v_daily_extra: what only the one-day summary carries, seconds shown as hours to two places", async () => {
		const t = setup();
		// Two days have a daily summary, so the one-day summary is asked for both; Garmin has figures for one.
		t.fake.daily.set(EVE, dailySummary(EVE));
		t.fake.daily.set(DAY, dailySummary(DAY));
		t.fake.extra.set(DAY, dailyExtra(DAY));
		await t.sync();
		assert.deepEqual(t.one("SELECT * FROM v_daily_extra WHERE day = ?", DAY), {
			day: DAY,
			body_battery_at_wake: 72,
			body_battery_gained_in_sleep: 55,
			resting_hr_7d_avg: 53,
			sedentary_h: 10.03, // 36 123 s
			active_h: 2.01, // 7250 s
			highly_active_h: 0.51, // 1830 s
			sleeping_h: 7.03, // 25 325 s
			measured_awake_h: 15.03, // 54 100 s
			measured_asleep_h: 7.56, // 27 200 s
		});
		assert.deepEqual(t.rows("SELECT day FROM v_daily_extra"), [{ day: DAY }], "the day Garmin answered with its empty object is not a row");
	});

	it("v_activities: every column of one activity, km, minutes, km/h and min/km worked out from Garmin's metres and seconds", async () => {
		const t = setup();
		// Started at 03:31 local time, which is still the evening before in GMT: the day is the local one.
		t.fake.addActivity(7001, `${DAY} 03:31:05`, { type: "rucking", name: "Марш с рюкзаком" });
		const row = Object.assign(t.fake.activities[0]!, {
			startTimeGMT: `${EVE} 22:31:05`,
			activityType: { typeId: 196, typeKey: "rucking", parentTypeId: 3 },
			distance: 10_234.56,
			duration: 3_015.4,
			elapsedDuration: 3_100.9,
			movingDuration: 2_949.2,
			elevationGain: 58.5,
			elevationLoss: 61.25,
			averageSpeed: 3.394,
			maxSpeed: 4.123,
			calories: 688,
			bmrCalories: 77,
			averageHR: 141,
			maxHR: 171,
			averageRunningCadenceInStepsPerMinute: 172.5,
			maxRunningCadenceInStepsPerMinute: 181,
			steps: 8650,
			avgPower: 301,
			maxPower: 480,
			normPower: 315,
			aerobicTrainingEffect: 3.1,
			anaerobicTrainingEffect: 0.4,
			activityTrainingLoad: 52.74,
			hrTimeInZone_1: 63.5,
			hrTimeInZone_2: 125,
			hrTimeInZone_3: 610,
			hrTimeInZone_4: 905,
			hrTimeInZone_5: 1271,
			lapCount: 5,
			manualActivity: false,
			isManualActivity: false,
			isParent: false,
			parent: false,
		});
		ownValues(row);
		await t.sync();
		assert.deepEqual(t.one("SELECT * FROM v_activities WHERE activity_id = 7001"), {
			activity_id: 7001,
			start_local: `${DAY} 03:31:05`,
			day: DAY,
			start_gmt: `${EVE} 22:31:05`,
			type: "rucking",
			family: "hiking",
			sport: "walking_hiking",
			name: "Марш с рюкзаком",
			distance_km: 10.235, // 10 234.56 m
			// Three lengths of one activity: the timer, the time from start to end on the clock, the time in motion.
			duration_min: 50.3, // duration, 3015.4 s
			elapsed_min: 51.7, // elapsedDuration, 3100.9 s
			moving_min: 49.2, // movingDuration, 2949.2 s
			avg_hr: 141,
			max_hr: 171,
			elevation_gain_m: 58.5,
			avg_speed_kmh: 12.22, // 3.394 m/s
			pace_min_per_km: 4.91, // 1000 m at 3.394 m/s take 294.6 s
			calories: 688,
			training_load: 52.7,
			aerobic_effect: 3.1,
			anaerobic_effect: 0.4,
			avg_power_w: 301,
			norm_power_w: 315,
			run_cadence_spm: 172.5,
			hr_zone1_min: 1.1, // 63.5 s
			hr_zone2_min: 2.1, // 125 s
			hr_zone3_min: 10.2, // 610 s
			hr_zone4_min: 15.1, // 905 s
			hr_zone5_min: 21.2, // 1271 s
			is_manual: 0,
			is_parent: 0,
			parent_id: null,
			has_file: 1,
			file_path: join("files", "activities", "7001.zip"),
			has_detail: 1,
			missing_since: null,
		});
	});

	it("v_activities: the yes/no columns say what the archive holds, and what Garmin did not send is NULL, not zero", async () => {
		const t = setup();
		const day = "2026-11-20";
		t.fake.addActivity(7101, `${day} 08:00:00`);
		// Typed in by hand: there is no recording, and no file is asked for.
		t.fake.addActivity(7102, `${day} 09:00:00`, { manual: true });
		// Recorded, but Garmin has no file, or no detail, for it.
		t.fake.addActivity(7103, `${day} 10:00:00`, { file: null });
		t.fake.addActivity(7104, `${day} 11:00:00`);
		t.fake.details.delete(7104);
		t.fake.addActivity(7105, `${day} 12:00:00`);
		// As bare as a list row gets: no measurements, and neither the manual nor the parent flag.
		t.fake.activities.push({ activityId: 7106, activityName: "Дыхание", startTimeLocal: `${day} 13:00:00`, startTimeGMT: `${day} 08:00:00`, activityType: { typeKey: "breathwork" } });
		t.fake.details.set(7106, { activityId: 7106 });
		// The run says what Garmin did not give (the file of 7103 and of 7106, the detail of 7104), and nothing else went wrong.
		const first = await t.run();
		const errorsOf = Object.fromEntries(Object.entries(first.steps).filter(([, step]) => step.errors > 0).map(([name, step]) => [name, step.errors]));
		assert.deepEqual({ errors: errorsOf, failedSteps: first.failedSteps, stoppedReason: first.stoppedReason }, { errors: { activity_files: 2, activity_details: 1 }, failedSteps: ["activity_files", "activity_details"], stoppedReason: undefined }, JSON.stringify(first.steps));
		// Then 7105 is deleted in Garmin Connect, and the next listing no longer has it.
		t.fake.activities = t.fake.activities.filter((a) => a.activityId !== 7105);
		t.clock.t += HOUR;
		const before = t.now();
		await t.sync({ only: ["activity_list"] });

		const file = (id: number) => join("files", "activities", `${id}.zip`);
		assert.deepEqual(t.rows("SELECT activity_id, is_manual, has_file, file_path, has_detail, missing_since IS NOT NULL AS gone FROM v_activities ORDER BY activity_id"), [
			{ activity_id: 7101, is_manual: 0, has_file: 1, file_path: file(7101), has_detail: 1, gone: 0 },
			{ activity_id: 7102, is_manual: 1, has_file: 0, file_path: null, has_detail: 1, gone: 0 },
			{ activity_id: 7103, is_manual: 0, has_file: 0, file_path: null, has_detail: 1, gone: 0 },
			{ activity_id: 7104, is_manual: 0, has_file: 1, file_path: file(7104), has_detail: 0, gone: 0 },
			{ activity_id: 7105, is_manual: 0, has_file: 1, file_path: file(7105), has_detail: 1, gone: 1 },
			{ activity_id: 7106, is_manual: 0, has_file: 0, file_path: null, has_detail: 1, gone: 0 },
		]);
		const gone = t.one("SELECT missing_since FROM v_activities WHERE activity_id = 7105").missing_since;
		assert.ok(gone >= before && gone <= t.now(), `missing_since is the time of the listing that no longer had the activity, got ${gone}`);

		// Garmin sent a timer and a time in motion for 7101 and no time from start to end: that column is
		// empty then, not a copy of one of the others.
		assert.deepEqual(t.one("SELECT duration_min, elapsed_min, moving_min FROM v_activities WHERE activity_id = 7101"), { duration_min: 61.5, elapsed_min: null, moving_min: 61.2 });

		const measured = ["distance_km", "duration_min", "elapsed_min", "moving_min", "avg_hr", "max_hr", "elevation_gain_m", "avg_speed_kmh", "pace_min_per_km", "calories", "training_load", "aerobic_effect", "anaerobic_effect", "avg_power_w", "norm_power_w", "run_cadence_spm", "hr_zone1_min", "hr_zone2_min", "hr_zone3_min", "hr_zone4_min", "hr_zone5_min"];
		assert.deepEqual(t.one("SELECT * FROM v_activities WHERE activity_id = 7106"), {
			activity_id: 7106,
			start_local: `${day} 13:00:00`,
			day,
			start_gmt: `${day} 08:00:00`,
			type: "breathwork",
			family: "other",
			sport: "mind_body",
			name: "Дыхание",
			...Object.fromEntries(measured.map((column) => [column, null])),
			// Totals filter on these two, so a row without the flags has to count as "no", not as unknown.
			is_manual: 0,
			is_parent: 0,
			parent_id: null,
			has_file: 0,
			file_path: null,
			has_detail: 1,
			missing_since: null,
		});
	});

	it("v_coverage: per dataset the first and last day with data, the days with data among the days asked, and the newest look", async () => {
		const t = setup();
		// Two nights, neither on the first nor on the last day of the archive.
		t.fake.sleep.set("2026-11-12", night("2026-11-12"));
		t.fake.sleep.set(DAY, night(DAY));
		// Three days have a daily summary, so heart rate is asked for those three; Garmin has readings for two.
		for (const day of ["2026-11-09", "2026-11-17", EVE]) t.fake.daily.set(day, dailySummary(day));
		for (const day of ["2026-11-17", EVE]) t.fake.heart.set(day, { calendarDate: day, ...dayStart(day), heartRateValues: [[ms(`${day}T06:00:00`), 55]] });
		await t.sync();
		// An hour later sleep alone is fetched again: the nights still young are looked at a second time.
		t.clock.t += HOUR;
		const secondLook = t.now();
		await t.sync({ only: ["sleep"] });

		assert.deepEqual(t.rows("SELECT dataset, first_day_with_data, last_day_with_data, days_with_data, days_asked FROM v_coverage ORDER BY dataset"), [
			{ dataset: "body_battery", first_day_with_data: null, last_day_with_data: null, days_with_data: 0, days_asked: DAYS_OF_HISTORY },
			{ dataset: "daily_extra", first_day_with_data: null, last_day_with_data: null, days_with_data: 0, days_asked: 3 },
			{ dataset: "daily_summary", first_day_with_data: "2026-11-09", last_day_with_data: EVE, days_with_data: 3, days_asked: DAYS_OF_HISTORY },
			{ dataset: "heart_rate", first_day_with_data: "2026-11-17", last_day_with_data: EVE, days_with_data: 2, days_asked: 3 },
			{ dataset: "hrv_summary", first_day_with_data: null, last_day_with_data: null, days_with_data: 0, days_asked: DAYS_OF_HISTORY },
			{ dataset: "sleep", first_day_with_data: "2026-11-12", last_day_with_data: DAY, days_with_data: 2, days_asked: DAYS_OF_HISTORY },
			{ dataset: "spo2", first_day_with_data: null, last_day_with_data: null, days_with_data: 0, days_asked: 3 },
			{ dataset: "vo2max", first_day_with_data: null, last_day_with_data: null, days_with_data: 0, days_asked: DAYS_OF_HISTORY },
		]);
		// The newest look, worked out here from the rows themselves rather than by the view's own max().
		const newest = (dataset: string) => t.rows("SELECT fetched_at FROM day_data WHERE dataset = ?", dataset).map((r) => r.fetched_at as string).sort().pop()!;
		const sleep = t.one("SELECT * FROM v_coverage WHERE dataset = 'sleep'");
		assert.deepEqual(sleep, { dataset: "sleep", first_day_with_data: "2026-11-12", last_day_with_data: DAY, days_with_data: 2, days_asked: DAYS_OF_HISTORY, last_fetched_at: newest("sleep") });
		assert.ok(sleep.last_fetched_at >= secondLook, "the second look at the nights is the newest one");
		const heart = t.one("SELECT * FROM v_coverage WHERE dataset = 'heart_rate'");
		assert.deepEqual(heart, { dataset: "heart_rate", first_day_with_data: "2026-11-17", last_day_with_data: EVE, days_with_data: 2, days_asked: 3, last_fetched_at: newest("heart_rate") });
		assert.ok(heart.last_fetched_at < secondLook, "heart rate was not looked at again");
	});
});

describe("special values", () => {
	it("a negative stress level is Garmin's 'no data' and shows as NULL; zero is a level", async () => {
		const t = setup();
		const withStress = (day: string, stress: Obj) => ({ ...dailySummary(day), stress });
		// As Garmin sends a day it could not rate: an average of -1 or -2, and no maximum at all.
		t.fake.daily.set("2026-11-21", withStress("2026-11-21", { avgLevel: -1, qualifier: "unknown" }));
		t.fake.daily.set("2026-11-22", withStress("2026-11-22", { avgLevel: -2, maxLevel: -1, qualifier: "very_stressful_awake" }));
		t.fake.daily.set("2026-11-23", withStress("2026-11-23", { avgLevel: 0, maxLevel: 0, qualifier: "calm" }));
		t.fake.daily.set("2026-11-24", dailySummary("2026-11-24"));
		await t.sync();
		assert.deepEqual(t.rows("SELECT day, stress_avg, stress_max, stress_qualifier FROM v_daily ORDER BY day"), [
			{ day: "2026-11-21", stress_avg: null, stress_max: null, stress_qualifier: "unknown" },
			{ day: "2026-11-22", stress_avg: null, stress_max: null, stress_qualifier: "very_stressful_awake" },
			{ day: "2026-11-23", stress_avg: 0, stress_max: 0, stress_qualifier: "calm" },
			{ day: "2026-11-24", stress_avg: 31, stress_max: 92, stress_qualifier: "balanced" },
		]);
	});

	it("v_sleep holds nights only, v_naps every day with a nap: a nap without a night is in v_naps alone, a night with a nap is in both", async () => {
		const t = setup();
		t.fake.sleep.set("2026-11-20", nightWithoutNap("2026-11-20"));
		t.fake.sleep.set("2026-11-21", needOnly("2026-11-21"));
		t.fake.sleep.set("2026-11-22", napOnly("2026-11-22"));
		t.fake.sleep.set("2026-11-24", night("2026-11-24"));
		await t.sync();
		assert.deepEqual(
			t.rows("SELECT day FROM day_data WHERE dataset = 'sleep' AND payload IS NOT NULL ORDER BY day").map((r) => r.day),
			["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-24"],
			"all four are archived as Garmin sent them",
		);
		assert.deepEqual(
			t.rows("SELECT day, sleep_h, nap_h FROM v_sleep ORDER BY day"),
			[
				{ day: "2026-11-20", sleep_h: 7.53, nap_h: 0 },
				{ day: "2026-11-24", sleep_h: 7.53, nap_h: 0.51 },
			],
			"the day with only a sleep need and the day with only a nap are not nights",
		);
		assert.deepEqual(
			t.rows("SELECT * FROM v_naps ORDER BY day"),
			[
				{ day: "2026-11-22", nap_h: 0.75, naps: 1, has_night: 0 },
				{ day: "2026-11-24", nap_h: 0.51, naps: 2, has_night: 1 },
			],
			"a night without a nap is not a row, a nap without a night is",
		);
	});

	it("v_body_battery.readings counts the readings that have a level: as many as the day has rows in v_body_battery_samples", async () => {
		const t = setup();
		const slots = (day: string, levels: (number | null)[]) => levels.map((level, i) => [ms(`${day}T00:00:00`) + i * 3 * MIN, level]);
		// Garmin sends a slot for every interval of the day. For days long past all of them are empty,
		// while the day's charge and drain are still there.
		t.fake.battery.set("2026-11-21", { date: "2026-11-21", charged: 61, drained: 54, ...dayStart("2026-11-21"), bodyBatteryValuesArray: slots("2026-11-21", [null, null, null, null]) });
		t.fake.battery.set("2026-11-22", { date: "2026-11-22", charged: 62, drained: 55, ...dayStart("2026-11-22"), bodyBatteryValuesArray: slots("2026-11-22", [null, 40, null, 42, 43, null]) });
		t.fake.battery.set("2026-11-23", { date: "2026-11-23", charged: 63, drained: 56, ...dayStart("2026-11-23"), bodyBatteryValuesArray: slots("2026-11-23", [44, 45]) });
		await t.sync();
		assert.deepEqual(t.rows("SELECT day, readings FROM v_body_battery ORDER BY day"), [
			{ day: "2026-11-21", readings: 0 },
			{ day: "2026-11-22", readings: 3 },
			{ day: "2026-11-23", readings: 2 },
		]);
		assert.deepEqual(t.rows("SELECT day, count(*) AS readings FROM v_body_battery_samples GROUP BY day ORDER BY day"), [
			{ day: "2026-11-22", readings: 3 },
			{ day: "2026-11-23", readings: 2 },
		]);
	});

	it("a reading Garmin sends twice, as the lowest and the highest of its interval, is one sample", async () => {
		const t = setup();
		const day = "2026-11-22";
		const first = ms(`${day}T07:42:00`);
		// With chunks=480 an interval holds one reading, and Garmin answers it as both the lowest and the highest.
		t.fake.battery.set(day, { date: day, charged: 61, drained: 54, ...dayStart(day), bodyBatteryValuesArray: [[first, 53], [first, 53], [first + 3 * MIN, 52], [first + 3 * MIN, 52]] });
		await t.sync();
		assert.deepEqual(t.rows("SELECT ts_gmt, level FROM v_body_battery_samples ORDER BY ts_gmt"), [
			{ ts_gmt: `${day} 07:42:00`, level: 53 },
			{ ts_gmt: `${day} 07:45:00`, level: 52 },
		]);
		assert.equal(t.one("SELECT readings FROM v_body_battery WHERE day = ?", day).readings, 2);
	});

	it("local times of readings follow Garmin's own offset for that day, not the computer's time zone", async () => {
		const t = setup();
		const days = [
			// Tashkent, UTC+5: the local day begins at 19:00 GMT the evening before.
			{ day: "2026-11-22", startGmt: "2026-11-21T19:00:00", gmt: "2026-11-21 19:03:00", local: "2026-11-22 00:03:00" },
			// Newfoundland, UTC-3:30: the local day begins at 03:30 GMT and its last readings fall on the next GMT day.
			{ day: "2026-11-24", startGmt: "2026-11-24T03:30:00", gmt: "2026-11-25 03:27:00", local: "2026-11-24 23:57:00" },
		];
		for (const d of days) {
			const reading = ms(d.gmt.replace(" ", "T"));
			t.fake.daily.set(d.day, dailySummary(d.day));
			t.fake.battery.set(d.day, { date: d.day, charged: 61, drained: 54, ...dayStart(d.day, d.startGmt), bodyBatteryValuesArray: [[reading, 40]] });
			t.fake.heart.set(d.day, { calendarDate: d.day, ...dayStart(d.day, d.startGmt), heartRateValues: [[reading, 55]] });
		}
		await t.sync();
		const expected = days.map((d) => ({ day: d.day, ts_gmt: d.gmt, ts_local: d.local }));
		assert.deepEqual(t.rows("SELECT day, ts_gmt, ts_local FROM v_body_battery_samples ORDER BY day"), expected);
		assert.deepEqual(t.rows("SELECT day, ts_gmt, ts_local FROM v_heart_rate_samples ORDER BY day"), expected);
	});
});

describe("sport and family", () => {
	type Archive = ReturnType<typeof setup>;

	/** [type, family, sport] of every activity as the view has it, in the order the activities were listed. */
	const families = (t: Archive) => t.rows("SELECT type, family, sport FROM v_activities ORDER BY activity_id").map((r) => [r.type, r.family, r.sport]);

	/** Lists one activity per type and returns [type, family, sport] of each as the view has it, in the same order. */
	async function classify(t: Archive, types: string[], run: () => Promise<unknown> = () => t.sync({ only: ["snapshots", "activity_list"] })) {
		types.forEach((type, i) => t.fake.addActivity(1000 + i, `2026-11-${String(10 + (i % 15)).padStart(2, "0")} 08:00:00`, { type, file: null }));
		await run();
		return families(t);
	}

	/**
	 * Puts a row into the snapshot table the way the sync stores an answer, an hour after whatever is
	 * there. The sync refuses an answer that is not Garmin's list of types, so no sync leads to an
	 * archive that holds one; an archive written by older code can, because that stored whatever came.
	 */
	function storeAsTypes(t: Archive, answer: unknown) {
		t.clock.t += HOUR;
		const payload = JSON.stringify(answer);
		t.db.prepare("INSERT INTO snapshot (dataset, fetched_at, sha256, payload) VALUES ('activity_types', ?, ?, ?)").run(t.now(), createHash("sha256").update(payload).digest("hex"), payload);
	}

	/** Every stored answer of the list of types, oldest first. */
	const storedAsTypes = (t: Archive) => t.rows("SELECT payload FROM snapshot WHERE dataset = 'activity_types' ORDER BY fetched_at").map((r) => JSON.parse(r.payload));

	/** A first sync in which Garmin does not answer the list of types at all: the archive has the activities and no list. */
	async function classifyWithoutList(t: Archive, types: string[]) {
		t.fake.fail = (c) => (c.path.endsWith("/activityTypes/simple") ? apiError(503, c.path) : undefined);
		const rows = await classify(t, types, async () => {
			const s = await t.run({ only: ["snapshots", "activity_list"] });
			assert.deepEqual(s.failedSteps, ["snapshots"]);
		});
		assert.deepEqual(storedAsTypes(t), [], "there is no list at all");
		return rows;
	}

	it("family is the parent Garmin's list names for the type; sport folds the families into the groups used for totals", async () => {
		const t = setup();
		// In Garmin's real list, missing from the fake's short one.
		t.fake.activityTypes.push({ key: "mobility", parent: "fitness_equipment" });
		const table = [
			["running", "running", "running"],
			["treadmill_running", "running", "running"],
			["virtual_run", "running", "running"],
			["ultra_run", "running", "running"],
			["obstacle_run", "running", "running"],
			["cycling", "cycling", "cycling"],
			["road_biking", "cycling", "cycling"],
			["virtual_ride", "cycling", "cycling"],
			["cyclocross", "cycling", "cycling"],
			["e_bike_fitness", "cycling", "cycling"],
			// By its name a kind of cycling; Garmin files it under "other".
			["motorcycling_v2", "other", "other"],
			["swimming", "swimming", "swimming"],
			["lap_swimming", "swimming", "swimming"],
			["open_water_swimming", "swimming", "swimming"],
			["walking", "walking", "walking_hiking"],
			["casual_walking", "walking", "walking_hiking"],
			["hiking", "hiking", "walking_hiking"],
			["rucking", "hiking", "walking_hiking"],
			// Mind and body go by the type itself, whichever family Garmin files it under.
			["breathwork", "other", "mind_body"],
			["meditation", "other", "mind_body"],
			["yoga", "fitness_equipment", "mind_body"],
			["pilates", "fitness_equipment", "mind_body"],
			["mobility", "fitness_equipment", "mind_body"],
			["fitness_equipment", "fitness_equipment", "gym"],
			["strength_training", "fitness_equipment", "gym"],
			["indoor_cardio", "fitness_equipment", "gym"],
			["hiit", "fitness_equipment", "gym"],
			["multi_sport", "multi_sport", "other"],
			["winter_sports", "winter_sports", "other"],
			["resort_skiing", "winter_sports", "other"],
			["other", "other", "other"],
		];
		assert.deepEqual(await classify(t, table.map(([type]) => type!)), table);
	});

	it("a type Garmin's list does not know is its own family and counts as other, whatever its name suggests", async () => {
		const t = setup();
		const table = [
			["pool_running_v9", "pool_running_v9", "other"],
			["gravel_ride_v9", "gravel_ride_v9", "other"],
			["sea_swimming_v9", "sea_swimming_v9", "other"],
			["padel", "padel", "other"],
		];
		assert.deepEqual(await classify(t, table.map(([type]) => type!)), table);
	});

	// A few types as Garmin's list (the fake's) places them.
	const byTheList = [
		["running", "running", "running"],
		["treadmill_running", "running", "running"],
		["cycling", "cycling", "cycling"],
		["road_biking", "cycling", "cycling"],
		["hiking", "hiking", "walking_hiking"],
		["strength_training", "fitness_equipment", "gym"],
		["breathwork", "other", "mind_body"],
		["yoga", "fitness_equipment", "mind_body"],
	];
	// The same types without the list: only a type that is a family itself can be placed; mind and body go by the type anyway.
	const withoutList = [
		["running", "running", "running"],
		["treadmill_running", "treadmill_running", "other"],
		["cycling", "cycling", "cycling"],
		["road_biking", "road_biking", "other"],
		["hiking", "hiking", "walking_hiking"],
		["strength_training", "strength_training", "other"],
		["breathwork", "breathwork", "mind_body"],
		["yoga", "yoga", "mind_body"],
	];
	const types = byTheList.map(([type]) => type!);
	assert.deepEqual(withoutList.map(([type]) => type), types, "the two tables are about the same types");

	it("while Garmin's list of activity types was never answered, every type is its own family and every activity is still one row", async () => {
		const t = setup();
		assert.deepEqual(await classifyWithoutList(t, types), withoutList);
	});

	// What an archive can hold in place of the list. Where such a row names types at all it files them
	// under swimming, which neither table above does: a view that read the row would show it.
	const notTheList: [string, unknown][] = [
		["an error object", { message: "temporarily unavailable" }],
		["a bare string", "maintenance"],
		["an empty list", []],
		["an object without fields", {}],
		["an object that holds the entries under names", { first: { key: "treadmill_running", parent: "swimming" }, second: { key: "road_biking", parent: "swimming" } }],
		["a list of strings", ["treadmill_running", "road_biking", "swimming"]],
		["a list of objects none of which names a parent", [{ key: "treadmill_running" }, { key: "road_biking" }, { key: "swimming" }]],
		["a list with other field names", [{ typeKey: "treadmill_running", parentTypeKey: "swimming" }, { typeKey: "road_biking", parentTypeKey: "swimming" }]],
		["a list that names parents and no keys", [{ parent: "swimming" }, { typeKey: "road_biking", parent: "swimming" }]],
		["a list with numbers where the names are", [{ key: 2, parent: 17 }, { key: 10, parent: 17 }]],
		["a list in which no entry has both a key and a parent", [{ key: "road_biking" }, { parent: "swimming" }]],
	];

	for (const [what, answer] of notTheList) {
		it(`a stored answer that is not Garmin's list (${what}) and is newer than the list changes nothing: every activity keeps the family and sport the list gives it`, async () => {
			const t = setup();
			assert.deepEqual(await classify(t, types), byTheList);
			const before = t.rows("SELECT * FROM v_activities ORDER BY activity_id");
			storeAsTypes(t, answer);
			assert.deepEqual(storedAsTypes(t), [t.fake.activityTypes, answer], "the newest row is the one that is not the list");
			assert.deepEqual(families(t), byTheList);
			assert.deepEqual(t.rows("SELECT * FROM v_activities ORDER BY activity_id"), before, "nor did any other column move");
		});

		it(`an archive that holds nothing but such an answer (${what}) in place of the list has no list: every type is its own family and the view still answers`, async () => {
			const t = setup();
			assert.deepEqual(await classifyWithoutList(t, types), withoutList);
			storeAsTypes(t, answer);
			assert.deepEqual(storedAsTypes(t), [answer]);
			assert.deepEqual(families(t), withoutList);
			assert.equal(t.one("SELECT count(*) AS n FROM v_activities").n, types.length, "every activity is one row");
		});
	}

	it("the list that counts is the newest row that is a list, with other answers stored before it, between two lists and after them", async () => {
		const t = setup();
		storeAsTypes(t, { message: "temporarily unavailable" });
		t.clock.t += HOUR;
		assert.deepEqual(await classify(t, types), byTheList);
		const firstList = t.fake.activityTypes;
		storeAsTypes(t, []);
		assert.deepEqual(families(t), byTheList, "the first list, under the empty one");
		// Garmin moves one type to another family.
		const secondList = firstList.map((entry) => (entry.key === "road_biking" ? { key: "road_biking", parent: "fitness_equipment" } : entry));
		t.fake.activityTypes = secondList;
		t.clock.t += HOUR;
		await t.sync({ only: ["snapshots"] });
		storeAsTypes(t, ["running", "road_biking"]);
		assert.deepEqual(storedAsTypes(t), [{ message: "temporarily unavailable" }, firstList, [], secondList, ["running", "road_biking"]]);
		assert.deepEqual(families(t), byTheList.map((row) => (row[0] === "road_biking" ? ["road_biking", "fitness_equipment", "gym"] : row)), "the second list, not the first and not the newest row");
	});

	it("a stored list that holds other things beside its entries is read for the entries it has, and the view still answers", async () => {
		const t = setup();
		assert.deepEqual(await classifyWithoutList(t, types), withoutList);
		storeAsTypes(t, ["maintenance", 17, null, ["road_biking", "swimming"], { key: 5, parent: "swimming" }, { key: "treadmill_running" }, { key: "road_biking", parent: "cycling" }, { key: "yoga", parent: "fitness_equipment" }]);
		assert.deepEqual(families(t), [
			["running", "running", "running"],
			["treadmill_running", "treadmill_running", "other"],
			["cycling", "cycling", "cycling"],
			["road_biking", "cycling", "cycling"],
			["hiking", "hiking", "walking_hiking"],
			["strength_training", "strength_training", "other"],
			["breathwork", "breathwork", "mind_body"],
			["yoga", "fitness_equipment", "mind_body"],
		]);
	});

	it("family and sport follow the newest list alone: a type that moves to another parent moves, and a second list neither doubles the rows nor leaves the old one in force", async () => {
		const t = setup();
		assert.deepEqual(await classify(t, ["virtual_ride", "indoor_rowing", "e_bike_fitness", "rucking"]), [
			["virtual_ride", "cycling", "cycling"],
			["indoor_rowing", "indoor_rowing", "other"],
			["e_bike_fitness", "cycling", "cycling"],
			["rucking", "hiking", "walking_hiking"],
		]);
		// Garmin changes its list: one type is new in it, one is gone from it, one has another parent, one is as it was.
		t.fake.activityTypes = [
			...t.fake.activityTypes.filter((entry) => entry.key !== "e_bike_fitness" && entry.key !== "rucking"),
			{ key: "indoor_rowing", parent: "fitness_equipment" },
			{ key: "rucking", parent: "fitness_equipment" },
		];
		t.clock.t += HOUR;
		await t.sync({ only: ["snapshots", "activity_list"] });
		assert.equal(storedAsTypes(t).length, 2, "both lists are kept");
		assert.deepEqual(families(t), [
			["virtual_ride", "cycling", "cycling"],
			["indoor_rowing", "fitness_equipment", "gym"],
			["e_bike_fitness", "e_bike_fitness", "other"],
			["rucking", "fitness_equipment", "gym"],
		]);
	});

	for (const [what, again, oneOf] of [
		["with the same parent", { key: "road_biking", parent: "cycling" }, ["cycling"]],
		["with two different parents", { key: "road_biking", parent: "fitness_equipment" }, ["cycling", "fitness_equipment"]],
	] as const) {
		it(`a list that names a type twice (${what}) still gives one row per activity: the same count and the same distances as without the second entry`, async () => {
			const t = setup();
			t.fake.addActivity(801, "2026-11-20 08:00:00", { type: "road_biking", distance: 20_000, file: null });
			t.fake.addActivity(802, "2026-11-21 08:00:00", { type: "road_biking", distance: 31_500, file: null });
			t.fake.addActivity(803, "2026-11-22 08:00:00", { type: "road_biking", distance: 12_250, file: null });
			t.fake.addActivity(804, "2026-11-22 18:00:00", { type: "virtual_ride", distance: 25_750, file: null });
			t.fake.addActivity(805, "2026-11-23 08:00:00", { type: "running", distance: 10_000, file: null });
			await t.sync({ only: ["snapshots", "activity_list"] });
			const totals = () => t.one("SELECT count(*) AS activities, count(DISTINCT activity_id) AS different, sum(distance_km) AS km FROM v_activities");
			const all = () => t.rows("SELECT * FROM v_activities ORDER BY activity_id");
			const without = all();
			assert.deepEqual(totals(), { activities: 5, different: 5, km: 99.5 });

			t.fake.activityTypes = [...t.fake.activityTypes, { ...again }];
			t.clock.t += HOUR;
			await t.sync({ only: ["snapshots"] });
			const newest = storedAsTypes(t).pop() as Obj[];
			assert.equal(newest.filter((entry) => entry.key === "road_biking").length, 2, "the newest list has the type twice");

			assert.deepEqual(totals(), { activities: 5, different: 5, km: 99.5 });
			const sums = t.rows("SELECT family, count(*) AS activities, sum(distance_km) AS km FROM v_activities GROUP BY family ORDER BY family");
			assert.equal(sums.reduce((n, r) => n + r.activities, 0), 5, "counted by family, each activity is in one family");
			assert.equal(sums.reduce((n, r) => n + r.km, 0), 99.5, "and its distance is counted once");
			// Which of two parents the type gets is not laid down; that all its activities get the same one is.
			const given = t.rows("SELECT DISTINCT family FROM v_activities WHERE type = 'road_biking'").map((r) => r.family as string);
			assert.equal(given.length, 1);
			assert.ok((oneOf as readonly string[]).includes(given[0]!), `road_biking is filed under ${given[0]}`);
			const family = given[0]!;
			const sport = family === "cycling" ? "cycling" : "gym";
			assert.deepEqual(all(), without.map((row) => (row.type === "road_biking" ? { ...row, family, sport } : row)), "nothing but the family of that type can differ");
		});
	}
});

/**
 * status, schema and query open the archive read-only. Views are stored in the file by the sync alone,
 * so after the program changes and until the next sync the file holds the views of the older program.
 */
describe("reading an archive whose stored views are not the program's", () => {
	const DAY = "2026-11-24";
	const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

	/** Opens the archive the way status, schema and query do. */
	function reader(dir: string) {
		const db = openArchive(dir, { readOnly: true });
		cleanups.push(() => {
			if (db.isOpen) db.close();
		});
		const rows = (sql: string) => (db.prepare(sql).all() as Record<string, any>[]).map((r) => ({ ...r }));
		return { db, rows };
	}

	/** What a program that opens the file itself gets for a query: the views the file stores. */
	function directly(file: string, sql: string) {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return (db.prepare(sql).all() as Record<string, any>[]).map((r) => ({ ...r }));
		} finally {
			db.close();
		}
	}

	/** By hand, on the file of an archive the sync has closed. */
	function byHand(file: string, sql: string) {
		const db = new DatabaseSync(file);
		try {
			db.exec(sql);
		} finally {
			db.close();
		}
	}

	/**
	 * An archive as a sync left it, with a night and its naps, a ride and Body Battery readings that
	 * Garmin sent twice; then its stored views put back to what an older program wrote: no v_naps,
	 * v_activities without family and sport, every Body Battery reading as often as Garmin sent it.
	 */
	async function archiveWithOlderViews() {
		const t = setup();
		const first = ms(`${DAY}T07:42:00`);
		t.fake.sleep.set(DAY, night(DAY));
		t.fake.battery.set(DAY, { date: DAY, charged: 61, drained: 54, ...dayStart(DAY), bodyBatteryValuesArray: [[first, 53], [first, 53], [first + 3 * MIN, 52], [first + 3 * MIN, 52]] });
		t.fake.addActivity(6001, `${DAY} 08:00:00`, { type: "road_biking" });
		await t.sync();
		t.db.close();
		const file = join(t.dir, DB_FILE);
		byHand(
			file,
			`DROP VIEW v_naps;
			DROP VIEW v_activities;
			CREATE VIEW v_activities AS SELECT activity_id, start_local, type_key AS type, name FROM activity;
			DROP VIEW v_body_battery_samples;
			CREATE VIEW v_body_battery_samples AS
				SELECT d.day, datetime(json_extract(v.value, '$[0]') / 1000, 'unixepoch') AS ts_gmt, json_extract(v.value, '$[1]') AS level
				FROM day_data d, json_each(d.payload, '$.bodyBatteryValuesArray') v
				WHERE d.dataset = 'body_battery' AND json_extract(v.value, '$[1]') IS NOT NULL;`,
		);
		return { dir: t.dir, file };
	}

	it("a read-only open answers with the program's views: v_naps, family and single readings are there although the file stores none of them", async () => {
		const a = await archiveWithOlderViews();
		assert.throws(() => directly(a.file, "SELECT * FROM v_naps"), /no such table: v_naps/, "the file stores no v_naps");
		assert.throws(() => directly(a.file, "SELECT family FROM v_activities"), /no such column: family/, "and a v_activities without family");
		assert.equal(directly(a.file, "SELECT * FROM v_body_battery_samples").length, 4, "and every reading twice");

		const ro = reader(a.dir);
		assert.deepEqual(ro.rows("SELECT * FROM v_naps"), [{ day: DAY, nap_h: 0.51, naps: 2, has_night: 1 }]);
		assert.deepEqual(ro.rows("SELECT activity_id, type, family, sport FROM v_activities"), [{ activity_id: 6001, type: "road_biking", family: "cycling", sport: "cycling" }]);
		assert.deepEqual(ro.rows("SELECT ts_gmt, level FROM v_body_battery_samples ORDER BY ts_gmt"), [
			{ ts_gmt: `${DAY} 07:42:00`, level: 53 },
			{ ts_gmt: `${DAY} 07:45:00`, level: 52 },
		]);
	});

	it("reading writes nothing: the file is byte for byte what it was, and a program that opens the file itself still finds the stored views", async () => {
		const a = await archiveWithOlderViews();
		const wal = `${a.file}-wal`;
		assert.ok(!existsSync(wal), "the archive is closed: no change is waiting in a write-ahead log");
		const before = sha(a.file);
		const storedViews = () => directly(a.file, "SELECT name, sql FROM sqlite_master WHERE type = 'view' ORDER BY name");
		const views = storedViews();
		assert.deepEqual(views.map((v) => v.name), VIEW_NAMES.filter((name) => name !== "v_naps").sort());

		const ro = reader(a.dir);
		for (const name of VIEW_NAMES) ro.rows(`SELECT * FROM ${name}`);
		assert.deepEqual(storedViews(), views, "while the reader has the archive open");
		assert.throws(() => directly(a.file, "SELECT * FROM v_naps"), /no such table: v_naps/, "the program's views live in the reader's own connection");
		assert.throws(() => ro.db.exec("INSERT INTO meta (key, value) VALUES ('seen', 'yes')"), /readonly database/, "and the reader could not write if it tried");
		ro.db.close();

		assert.equal(sha(a.file), before, "the archive file after reading");
		assert.ok(!existsSync(wal) || readFileSync(wal).length === 0, "and no change is waiting in a write-ahead log");
		assert.deepEqual(storedViews(), views, "after the reader has closed it");
	});

	it("every view of the program can be selected from through a read-only open and answers as it did after the sync, even when the file stores no view at all", async () => {
		const t = setup();
		// Two days with data in every day-keyed dataset, a night with naps and an activity: every view has rows.
		for (const day of ["2026-11-22", "2026-11-23"]) t.fake.addDay(day);
		t.fake.sleep.set(DAY, night(DAY));
		t.fake.addActivity(6001, `${DAY} 08:00:00`, { type: "road_biking" });
		await t.sync();
		const everyView = (rows: (sql: string) => Record<string, any>[]) => Object.fromEntries(VIEW_NAMES.map((name) => [name, rows(`SELECT * FROM ${name}`).map((row) => JSON.stringify(row)).sort()]));
		const afterSync = everyView(t.rows);
		// The views over imported exports are there too and stay empty: nothing was imported here.
		for (const name of API_VIEWS) assert.ok(afterSync[name]!.length > 0, `${name} has rows to compare`);
		t.db.close();
		const file = join(t.dir, DB_FILE);
		byHand(file, VIEW_NAMES.map((name) => `DROP VIEW ${name};`).join("\n"));
		assert.deepEqual(directly(file, "SELECT name FROM sqlite_master WHERE type = 'view'"), []);

		const ro = reader(t.dir);
		assert.deepEqual(everyView(ro.rows), afterSync);
		// schema lists a view by its columns.
		for (const name of VIEW_NAMES) assert.ok(ro.rows(`PRAGMA table_info(${name})`).length > 0, `${name} has its columns`);
	});
});

describe("multisport", () => {
	it("a multisport activity is a parent row and one row per leg: overall totals count its distance once, totals per sport put each leg under its own sport", async () => {
		const t = setup();
		const day = "2026-11-22";
		// An aquabike as Garmin lists it: the whole as a parent that carries the sum, each leg as a row that names the parent.
		t.fake.addActivity(900, `${day} 08:00:00`, { type: "multi_sport", name: "Aquabike", distance: 41_500, file: null });
		Object.assign(t.fake.activities[0]!, { isParent: true, parent: true });
		t.fake.addActivity(901, `${day} 08:00:00`, { type: "open_water_swimming", name: "Aquabike: swim", distance: 1_500, file: null });
		Object.assign(t.fake.activities[1]!, { isParent: false, parent: false, parentId: 900 });
		t.fake.addActivity(902, `${day} 08:35:00`, { type: "road_biking", name: "Aquabike: ride", distance: 40_000, file: null });
		Object.assign(t.fake.activities[2]!, { isParent: false, parent: false, parentId: 900 });
		// And an ordinary run the next day, a list row without either flag.
		t.fake.addActivity(903, "2026-11-23 07:00:00", { type: "running", distance: 10_000, file: null });
		await t.sync({ only: ["snapshots", "activity_list"] });

		assert.deepEqual(t.rows("SELECT activity_id, sport, is_parent, parent_id FROM v_activities ORDER BY activity_id"), [
			{ activity_id: 900, sport: "other", is_parent: 1, parent_id: null },
			{ activity_id: 901, sport: "swimming", is_parent: 0, parent_id: 900 },
			{ activity_id: 902, sport: "cycling", is_parent: 0, parent_id: 900 },
			{ activity_id: 903, sport: "running", is_parent: 0, parent_id: null },
		]);
		assert.deepEqual(t.one("SELECT count(*) AS activities, sum(distance_km) AS km FROM v_activities WHERE parent_id IS NULL"), { activities: 2, km: 51.5 }, "the aquabike once, as its parent, and the run");
		assert.deepEqual(
			t.rows("SELECT sport, count(*) AS activities, sum(distance_km) AS km FROM v_activities WHERE is_parent = 0 GROUP BY sport ORDER BY sport"),
			[
				{ sport: "cycling", activities: 1, km: 40 },
				{ sport: "running", activities: 1, km: 10 },
				{ sport: "swimming", activities: 1, km: 1.5 },
			],
			"each leg under its own sport, the parent under none: the same 51.5 km",
		);
	});
});

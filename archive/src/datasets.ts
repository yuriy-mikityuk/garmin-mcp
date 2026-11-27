// What the archive pulls from Garmin's Personal API, and how each answer is
// cut into per-day pieces. Paths and spans follow Garmin's published spec
// (28 GET operations); spans are kept under the documented maximum.
import { addDays, daysBetween, isDay, isObj, type Json, type Obj, shapeOf } from "./util.ts";

export interface Request {
	path: string;
	params?: Record<string, string>;
}

/** The answer did not look the way this dataset expects: nothing is written. */
export class ShapeError extends Error {
	/** What was wrong, in words that name fields and never their values. */
	readonly what: string;
	constructor(dataset: string, what: string) {
		super(`${dataset}: unexpected answer shape (${what})`);
		this.name = "ShapeError";
		this.what = what;
	}
}

/** One call returns many days. */
export interface RangeDataset {
	name: string;
	/** Most days one call may cover, counting both ends. */
	maxSpanDays: number;
	request(start: string, end: string): Request;
	/** Cuts the answer for [start, end] into day -> Garmin's object for that day. Throws ShapeError when it can't. */
	split(answer: Json, start: string, end: string): Map<string, Json>;
}

/** One call returns one day. */
export interface DayDataset {
	name: string;
	/** Only ask for days on which this range dataset has data. */
	onlyDaysWith: string;
	request(day: string): Request;
	/**
	 * A field Garmin sends in every answer of this endpoint, with or without data (checked on
	 * the real API: a day without data comes back as the full object with its fields null).
	 * An answer that is not empty-bodied and lacks it is not this endpoint's answer.
	 */
	key: string;
	/** Fields that hold the readings: each is a list or null. Anything else there is not an empty day. */
	lists: string[];
	/** True when the answer carries no measurements. */
	isEmpty(answer: Json): boolean;
	/** The calendar date the answer says it is for, when it says so. Must equal the day asked for. */
	dayOf(answer: Json): unknown;
}

function byDay(dataset: string, list: unknown, dayOf: (item: Obj) => unknown): Map<string, Json> {
	if (!Array.isArray(list)) throw new ShapeError(dataset, `expected a list, got ${shapeOf(list)}`);
	const out = new Map<string, Json>();
	for (const item of list) {
		if (!isObj(item)) throw new ShapeError(dataset, "list item is not an object");
		const day = dayOf(item);
		if (!isDay(day)) throw new ShapeError(dataset, "list item has no calendar date");
		if (out.has(day)) throw new ShapeError(dataset, `two items for ${day}`);
		out.set(day, item);
	}
	return out;
}

const sub = (o: Obj, key: string): Obj | undefined => (isObj(o[key]) ? (o[key] as Obj) : undefined);

/**
 * Garmin answers the sleep range with one object per day, in order. A day with a
 * recorded night has calendarDate. A day without one may still carry the sleep
 * need, the next day's sleep need, or naps, with the date only inside those; and
 * a day the watch was not worn is an empty shell with no date at all.
 *
 * So the place in the list says which day an object is for, and any date found
 * inside it has to agree. When the list is not one-per-day, every object has to
 * name its own day.
 */
function splitSleep(answer: Json, start: string, end: string): Map<string, Json> {
	if (answer === null) return new Map();
	if (!Array.isArray(answer)) throw new ShapeError("sleep", `expected a list, got ${shapeOf(answer)}`);
	const positional = answer.length === daysBetween(start, end) + 1;
	const out = new Map<string, Json>();
	answer.forEach((item, i) => {
		if (!isObj(item)) throw new ShapeError("sleep", "list item is not an object");
		const nap = Array.isArray(item.dailyNapDTOS) && isObj(item.dailyNapDTOS[0]) ? item.dailyNapDTOS[0].calendarDate : undefined;
		const next = sub(item, "nextSleepNeed")?.calendarDate;
		const said: unknown = item.calendarDate ?? sub(item, "sleepNeed")?.calendarDate ?? nap ?? (isDay(next) ? addDays(next, -1) : undefined);
		// An empty shell: nothing but the two flags Garmin always sends.
		const carries = Object.entries(item).some(([k, v]) => v !== null && k !== "deviceRemCapable" && k !== "retro");
		let day: string;
		if (positional) {
			day = addDays(start, i);
			if (isDay(said) && said !== day) throw new ShapeError("sleep", `item ${i} is dated ${said} but stands in the place of ${day}`);
		} else if (isDay(said)) {
			day = said;
		} else if (!carries) {
			return;
		} else {
			throw new ShapeError("sleep", "list item has no calendar date");
		}
		if (!carries) return;
		if (out.has(day)) throw new ShapeError("sleep", `two items for ${day}`);
		out.set(day, item);
	});
	return out;
}

const hasItems = (v: unknown) => Array.isArray(v) && v.length > 0;

function isEmptyBattery(item: Obj): boolean {
	if (item.charged != null || item.drained != null) return false;
	const values = Array.isArray(item.bodyBatteryValuesArray) ? item.bodyBatteryValuesArray : [];
	return !values.some((v) => Array.isArray(v) && v[1] != null);
}

export const RANGE_DATASETS: RangeDataset[] = [
	{
		// Steps, calories, resting HR, stress, Body Battery, respiration, SpO2 for the day.
		// Spec: "up to a maximum of 1 year".
		name: "daily_summary",
		maxSpanDays: 90,
		request: (startDate, endDate) => ({ path: "/usersummary-service/v2/dailysummaries", params: { startDate, endDate } }),
		split: (a) => {
			if (a === null) return new Map();
			// A range without data comes back as {"data": []} (checked on the real API), so an
			// object without the list is something else and must not be read as "nothing".
			if (!isObj(a)) throw new ShapeError("daily_summary", "expected an object with data[]");
			return byDay("daily_summary", a.data, (i) => i.calendarDate);
		},
	},
	{
		// One night per wake-up date: totals per stage, score, sleep need. Spec: "up to a maximum of 31 days".
		name: "sleep",
		maxSpanDays: 28,
		request: (startDate, endDate) => ({ path: "/sleep-service/sleep/dailySleepSummariesByDate", params: { startDate, endDate } }),
		split: splitSleep,
	},
	{
		// Overnight HRV average, baseline band, status. Spec gives no maximum; 28 is the span other range calls accept.
		name: "hrv_summary",
		maxSpanDays: 28,
		request: (start, end) => ({ path: `/hrv-service/hrv/daily/${start}/${end}` }),
		split: (a) => {
			if (a === null) return new Map(); // HTTP 204, an empty body: no HRV in the range (checked on the real API)
			if (!isObj(a)) throw new ShapeError("hrv_summary", "expected an object with hrvSummaries[]");
			return byDay("hrv_summary", a.hrvSummaries, (i) => i.calendarDate);
		},
	},
	{
		// Daily VO2 max: an item has up to three slots (generic, cycling, rowing). A range of a year
		// works, 3.5 years is refused with HTTP 400.
		name: "vo2max",
		maxSpanDays: 90,
		request: (start, end) => ({ path: `/metrics-service/metrics/maxmet/daily/${start}/${end}` }),
		split: (a) => (a === null ? new Map() : byDay("vo2max", a, (i) => sub(i, "generic")?.calendarDate ?? sub(i, "cycling")?.calendarDate ?? sub(i, "rowing")?.calendarDate)),
	},
	{
		// Body Battery charged/drained, the day's readings, and its events. Spec: "up to a maximum of 31 days".
		// chunks = how many intervals a day is cut into; the answer has the lowest and highest reading of
		// each. The watch records one about every 3 minutes, so 480 intervals keep every reading
		// (measured: the default gives 6 points a day, 1440 gives no more non-empty ones than 480).
		name: "body_battery",
		maxSpanDays: 28,
		request: (startDate, endDate) => ({ path: "/wellness-service/wellness/bodyBattery/reports/daily", params: { startDate, endDate, chunks: "480" } }),
		// Garmin sends an object for every day; one without charge, drain or a single level is a placeholder.
		split: (a) => {
			if (a === null) return new Map();
			const all = byDay("body_battery", a, (i) => i.date);
			for (const [day, item] of all) {
				const values = (item as Obj).bodyBatteryValuesArray;
				if (values != null && !Array.isArray(values)) throw new ShapeError("body_battery", `the readings of ${day} are not a list: ${shapeOf(values)}`);
				if (isEmptyBattery(item as Obj)) all.delete(day);
			}
			return all;
		},
	},
];


export const DAY_DATASETS: DayDataset[] = [
	{
		// The single-day summary: mostly the daily summary's numbers again, plus what the range call
		// lacks: Body Battery at wake-up and during sleep, sedentary/active/sleeping seconds,
		// measurable awake and asleep time, the 7-day resting HR average.
		name: "daily_extra",
		onlyDaysWith: "daily_summary",
		request: (calendarDate) => ({ path: "/usersummary-service/usersummary/daily", params: { calendarDate } }),
		key: "totalSteps",
		lists: [],
		isEmpty: (a) => !isObj(a) || (a.totalKilocalories == null && a.totalSteps == null && a.minHeartRate == null && a.bodyBatteryHighestValue == null),
		dayOf: (a) => (isObj(a) ? a.calendarDate : undefined),
	},
	{
		// Heart rate about every two minutes through the day.
		name: "heart_rate",
		onlyDaysWith: "daily_summary",
		request: (date) => ({ path: "/wellness-service/wellness/dailyHeartRate", params: { date } }),
		key: "heartRateValues",
		lists: ["heartRateValues"],
		isEmpty: (a) => !isObj(a) || !hasItems(a.heartRateValues),
		dayOf: (a) => (isObj(a) ? a.calendarDate : undefined),
	},
	{
		// The night's individual HRV readings (5-minute values). A day without them is an empty body.
		name: "hrv_readings",
		onlyDaysWith: "hrv_summary",
		request: (day) => ({ path: `/hrv-service/hrv/${day}` }),
		key: "hrvReadings",
		lists: ["hrvReadings"],
		isEmpty: (a) => !isObj(a) || !hasItems(a.hrvReadings),
		dayOf: (a) => (isObj(a) ? sub(a, "hrvSummary")?.calendarDate : undefined),
	},
	{
		// SpO2 readings and hourly averages.
		name: "spo2",
		onlyDaysWith: "daily_summary",
		request: (day) => ({ path: `/wellness-service/wellness/daily/spo2acclimation/${day}` }),
		key: "averageSpO2",
		lists: ["spO2SingleValues", "spO2HourlyAverages"],
		isEmpty: (a) => !isObj(a) || (a.averageSpO2 == null && a.latestSpO2 == null && !hasItems(a.spO2SingleValues) && !hasItems(a.spO2HourlyAverages)),
		dayOf: (a) => (isObj(a) ? a.calendarDate : undefined),
	},
];

export interface Snapshot {
	name: string;
	request(today: string): Request;
	/**
	 * Whether an answer that is not empty is this endpoint's own (the forms are those of the real
	 * account's answers). Anything else is refused: the newest snapshot is what the archive goes by
	 * (the time zone, the families of activity types), so an error object stored as one would be
	 * taken for the truth.
	 */
	looksRight(answer: Json): boolean;
}

const listOf = (v: unknown, item: (o: Obj) => boolean): v is Obj[] => Array.isArray(v) && v.every((x) => isObj(x) && item(x));
const text = (v: unknown): v is string => typeof v === "string" && v !== "";
/** A name of a time zone the runtime knows: "today" is worked out with it. */
function isTimeZone(v: unknown): boolean {
	if (!text(v) || v.trim() !== v) return false;
	try {
		new Intl.DateTimeFormat("en-CA", { timeZone: v });
		return true;
	} catch {
		return false;
	}
}

/** Whole-account answers kept as dated snapshots; a new row only when the content changes. Settings come first: they carry the time zone. */
export const SNAPSHOTS: Snapshot[] = [
	{ name: "settings", request: () => ({ path: "/userprofile-service/userprofile/settings" }), looksRight: (a) => isObj(a) && isTimeZone(a.timeZone) },
	{ name: "hr_zones", request: () => ({ path: "/biometric-service/heartRateZones/v2" }), looksRight: (a) => listOf(a, (z) => text(z.sport)) },
	{
		// Every type has a key, and all but the top level name their parent: the tree v_activities reads.
		name: "activity_types",
		request: () => ({ path: "/activity-service/activity/activityTypes/simple" }),
		looksRight: (a) => listOf(a, (t) => text(t.key)) && a.some((t) => text(t.parent)),
	},
	// Fitness age "as of" a date: asked for today, so the snapshots trace how it moves.
	{ name: "fitness_age", request: (today) => ({ path: `/fitnessage-service/fitnessage/v2/${today}` }), looksRight: (a) => isObj(a) && "fitnessAge" in a },
];

/** An answer that holds nothing: an empty body, an empty list, an object without fields. */
export const holdsNothing = (a: Json): boolean => a == null || (Array.isArray(a) && a.length === 0) || (isObj(a) && Object.keys(a).length === 0);

export const ACTIVITY_LIST_PATH = "/activitylist-service/activities/search/activities";
export const ACTIVITY_PAGE_SIZE = 100;
export const activityDetailPath = (id: number) => `/activity-service/activity/${id}`;
export const activityFilePath = (id: number) => `/download-service/files/activity/${id}`;

export const ALL_STEPS = [
	"snapshots",
	"activity_list",
	...RANGE_DATASETS.map((d) => d.name),
	"activity_files",
	"activity_details",
	...DAY_DATASETS.map((d) => d.name),
];

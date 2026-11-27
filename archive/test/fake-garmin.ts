// A stand-in for Garmin's Personal API behind the same two calls the archive
// uses. Holds a small account in memory and records every request.
import type { GarminLike } from "../src/pacer.ts";
import { addDays, type Obj } from "../src/util.ts";

export function apiError(status: number, path: string, body = ""): Error {
	return Object.assign(new Error(`Garmin request to ${path} failed (HTTP ${status})${body ? `: ${body}` : ""}`), { name: "GarminApiError", status });
}

export interface Call {
	path: string;
	params?: Record<string, string | number | undefined>;
}

type DayStore = Map<string, Obj>;

export class FakeGarmin implements GarminLike {
	calls: Call[] = [];
	timeZone = "Asia/Tashkent";
	activities: Obj[] = [];
	details = new Map<number, Obj>();
	files = new Map<number, Uint8Array>();
	daily: DayStore = new Map();
	sleep: DayStore = new Map();
	hrv: DayStore = new Map();
	vo2: DayStore = new Map();
	battery: DayStore = new Map();
	heart: DayStore = new Map();
	hrvReadings: DayStore = new Map();
	spo2: DayStore = new Map();
	extra: DayStore = new Map();
	fitnessAge = 31.5;
	/** Garmin's list of activity types as it really comes: every type names its family, families name none. */
	activityTypes: Obj[] = [
		...["running", "cycling", "swimming", "walking", "hiking", "fitness_equipment", "multi_sport", "other", "winter_sports"].map((key) => ({ key })),
		...Object.entries({
			treadmill_running: "running", virtual_run: "running", ultra_run: "running", obstacle_run: "running",
			road_biking: "cycling", virtual_ride: "cycling", cyclocross: "cycling", e_bike_fitness: "cycling",
			open_water_swimming: "swimming", lap_swimming: "swimming",
			casual_walking: "walking", rucking: "hiking",
			strength_training: "fitness_equipment", indoor_cardio: "fitness_equipment", hiit: "fitness_equipment", yoga: "fitness_equipment", pilates: "fitness_equipment",
			breathwork: "other", meditation: "other", motorcycling_v2: "other",
			resort_skiing: "winter_sports",
		}).map(([key, parent]) => ({ key, parent })),
	];
	/**
	 * Longest range (days, both ends counted) each range endpoint accepts before answering 400,
	 * as Garmin documents it: 31 days for sleep and Body Battery, a year for the others.
	 */
	maxSpan: Record<string, number> = { sleep: 31, battery: 31, daily: 366, hrv: 366, vo2: 366 };
	/** Return an Error to make that request fail; undefined lets it through. */
	fail: (call: Call, nth: number) => Error | undefined = () => undefined;
	/** Replace the answer of a request. */
	override: (call: Call) => { value: unknown } | undefined = () => undefined;

	/** Fills one day with plausible data in every day-keyed dataset. */
	addDay(day: string, o: { steps?: number; restingHr?: number; sleepSeconds?: number; hrv?: number; vo2?: number } = {}) {
		const ms = Date.parse(`${day}T00:00:00Z`);
		this.daily.set(day, {
			calendarDate: day,
			movement: { steps: { value: o.steps ?? 8000, goal: 7000, distanceInMeters: 6000 } },
			heartRate: { restingValue: o.restingHr ?? 50, minValue: 45, maxValue: 150 },
			stress: { avgLevel: 30, maxLevel: 90, qualifier: "BALANCED" },
			bodyBattery: { maxValue: 80, minValue: 10, chargedValue: 60, drainedValue: 55 },
			calories: { burnedTotal: 2500, burnedActive: 600 },
			wellnessChronology: { totalDurationInMillis: 86_400_000 },
		});
		this.sleep.set(day, {
			calendarDate: day,
			sleepTimeSeconds: o.sleepSeconds ?? 7 * 3600,
			deepSleepSeconds: 3600,
			lightSleepSeconds: 4 * 3600,
			remSleepSeconds: 2 * 3600,
			awakeSleepSeconds: 600,
			sleepStartTimestampGMT: ms - 5 * 3600_000,
			sleepEndTimestampGMT: ms + 2 * 3600_000,
			sleepStartTimestampLocal: ms,
			sleepEndTimestampLocal: ms + 7 * 3600_000,
			sleepScores: { overall: { value: 80, qualifierKey: "GOOD" } },
			avgHeartRate: 52,
		});
		this.hrv.set(day, { calendarDate: day, lastNightAvg: o.hrv ?? 40, weeklyAvg: 41, status: "BALANCED", baseline: { lowUpper: 31, balancedLow: 34, balancedUpper: 44 } });
		this.vo2.set(day, { generic: { calendarDate: day, vo2MaxPreciseValue: o.vo2 ?? 45.6, vo2MaxValue: 46 }, cycling: null });
		// Local time is five hours ahead of GMT in these two, as for a watch in Tashkent.
		const zone = { startTimestampGMT: `${day}T00:00:00.0`, startTimestampLocal: `${day}T05:00:00.0` };
		this.battery.set(day, { date: day, charged: 60, drained: 55, ...zone, bodyBatteryValuesArray: [[ms, 40], [ms + 180_000, 41]] });
		this.heart.set(day, { calendarDate: day, restingHeartRate: o.restingHr ?? 50, ...zone, heartRateValues: [[ms, 55], [ms + 120_000, null], [ms + 240_000, 57]] });
		this.hrvReadings.set(day, { hrvSummary: { calendarDate: day }, hrvReadings: [{ hrvValue: 38, readingTimeGMT: `${day}T00:05:00.0`, readingTimeLocal: `${day}T05:05:00.0` }] });
		this.spo2.set(day, { calendarDate: day, averageSpO2: 96, latestSpO2: 95, spO2HourlyAverages: [[ms, 96]] });
		this.extra.set(day, { calendarDate: day, totalSteps: o.steps ?? 8000, totalKilocalories: 2500, minHeartRate: 45, bodyBatteryAtWakeTime: 72, bodyBatteryDuringSleep: 55, lastSevenDaysAvgRestingHeartRate: 51, sedentarySeconds: 36_000, activeSeconds: 7200, highlyActiveSeconds: 1800, sleepingSeconds: 25_200 });
	}

	addActivity(id: number, startLocal: string, o: { type?: string; name?: string; distance?: number; manual?: boolean; file?: Uint8Array | null } = {}) {
		this.activities.push({
			activityId: id,
			activityName: o.name ?? "Бег",
			startTimeLocal: startLocal,
			startTimeGMT: startLocal,
			activityType: { typeKey: o.type ?? "running" },
			distance: o.distance ?? 8126.4,
			duration: 3690.5,
			movingDuration: 3671,
			averageHR: 141,
			maxHR: 167,
			averageSpeed: 2.202,
			elevationGain: 48,
			calories: 642,
			activityTrainingLoad: 51.63,
			manualActivity: o.manual ?? false,
		});
		this.details.set(id, { activityId: id, summaryDTO: { distance: o.distance ?? 8126.4 } });
		if (o.file !== null) this.files.set(id, o.file ?? new Uint8Array([0x50, 0x4b, 3, 4, id % 256]));
	}

	private range(store: DayStore, start: string, end: string, path: string, limit: number): Obj[] {
		const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
		if (days > limit) throw apiError(400, path, "{}");
		const out: Obj[] = [];
		for (let d = start; d <= end; d = addDays(d, 1)) if (store.has(d)) out.push(store.get(d)!);
		return out;
	}

	async get(path: string, params?: Record<string, string | number | undefined>): Promise<unknown> {
		const call = { path, params };
		this.calls.push(call);
		const err = this.fail(call, this.calls.length);
		if (err) throw err;
		const forced = this.override(call);
		if (forced) return forced.value;
		const p = params ?? {};
		let m: RegExpMatchArray | null;
		if (path === "/userprofile-service/userprofile/settings") return { timeZone: this.timeZone, measurementSystem: "metric" };
		if (path === "/biometric-service/heartRateZones/v2") return [{ sport: "DEFAULT", zone1Floor: 103, maxHeartRateUsed: 204 }];
		if (path === "/activity-service/activity/activityTypes/simple") return this.activityTypes;
		if (/^\/fitnessage-service\/fitnessage\/v2\/\d{4}-\d\d-\d\d$/.test(path)) return { fitnessAge: this.fitnessAge, chronologicalAge: 33 };
		if (path === "/usersummary-service/usersummary/daily") return this.extra.get(String(p.calendarDate)) ?? { calendarDate: p.calendarDate, totalSteps: null, totalKilocalories: null };
		if (path === "/activitylist-service/activities/search/activities") {
			const sorted = [...this.activities].sort((a, b) => String(b.startTimeLocal).localeCompare(String(a.startTimeLocal)));
			return sorted.slice(Number(p.start ?? 0), Number(p.start ?? 0) + Number(p.limit ?? 99));
		}
		if (path === "/usersummary-service/v2/dailysummaries") return { data: this.range(this.daily, String(p.startDate), String(p.endDate), path, this.maxSpan.daily!) };
		if (path === "/sleep-service/sleep/dailySleepSummariesByDate") return this.range(this.sleep, String(p.startDate), String(p.endDate), path, this.maxSpan.sleep!);
		if (path === "/wellness-service/wellness/bodyBattery/reports/daily") return this.range(this.battery, String(p.startDate), String(p.endDate), path, this.maxSpan.battery!);
		if ((m = path.match(/^\/hrv-service\/hrv\/daily\/(\d{4}-\d\d-\d\d)\/(\d{4}-\d\d-\d\d)$/))) {
			const list = this.range(this.hrv, m[1]!, m[2]!, path, this.maxSpan.hrv!);
			return list.length ? { hrvSummaries: list } : null;
		}
		if ((m = path.match(/^\/metrics-service\/metrics\/maxmet\/daily\/(\d{4}-\d\d-\d\d)\/(\d{4}-\d\d-\d\d)$/))) return this.range(this.vo2, m[1]!, m[2]!, path, this.maxSpan.vo2!);
		if (path === "/wellness-service/wellness/dailyHeartRate") return this.heart.get(String(p.date)) ?? { calendarDate: p.date, heartRateValues: null };
		if ((m = path.match(/^\/hrv-service\/hrv\/(\d{4}-\d\d-\d\d)$/))) return this.hrvReadings.get(m[1]!) ?? null;
		if ((m = path.match(/^\/wellness-service\/wellness\/daily\/spo2acclimation\/(\d{4}-\d\d-\d\d)$/))) return this.spo2.get(m[1]!) ?? { calendarDate: m[1], averageSpO2: null, latestSpO2: null };
		if ((m = path.match(/^\/activity-service\/activity\/(\d+)$/))) {
			const d = this.details.get(Number(m[1]));
			if (!d) throw apiError(404, path);
			return d;
		}
		throw apiError(404, path);
	}

	async getBytes(path: string): Promise<Uint8Array> {
		const call = { path };
		this.calls.push(call);
		const err = this.fail(call, this.calls.length);
		if (err) throw err;
		const id = Number(path.match(/^\/download-service\/files\/activity\/(\d+)$/)?.[1]);
		const bytes = this.files.get(id);
		if (!bytes) throw apiError(404, path);
		return bytes;
	}

	/** Paths requested, optionally only those matching a pattern. */
	paths(re?: RegExp): string[] {
		return this.calls.map((c) => c.path).filter((p) => !re || re.test(p));
	}
}

/**
 * The same fake account behind a `fetch`, so tests can drive the real Garmin
 * client: token exchange, bearer calls, HTTP statuses, empty bodies.
 */
export function asFetch(fake: FakeGarmin, o: { tokenStatus?: () => number } = {}) {
	let tokens = 0;
	const seen: { method: string; path: string; authorization: string | null }[] = [];
	const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		seen.push({ method: init?.method ?? "GET", path: url.pathname, authorization: headers.get("authorization") });
		if (url.host !== "personal.connectapi.garmin.com") throw new Error(`unexpected host ${url.host}`);
		if (url.pathname.endsWith("/personal-api-key/token")) {
			const status = o.tokenStatus?.() ?? 200;
			if (status !== 200) return new Response("refused", { status });
			tokens++;
			const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString("base64url");
			return new Response(`e30.${payload}.sig${tokens}`);
		}
		const params = Object.fromEntries(url.searchParams);
		try {
			if (url.pathname.startsWith("/download-service/")) return new Response(await fake.getBytes(url.pathname));
			const body = await fake.get(url.pathname, Object.keys(params).length ? params : undefined);
			return body === null ? new Response(null, { status: 204 }) : Response.json(body);
		} catch (err) {
			const status = (err as { status?: number }).status;
			if (!status) throw err;
			return new Response(JSON.stringify({ message: "body that must not reach the logs", restingHeartRate: 49 }), { status });
		}
	};
	return { fetch: fetchImpl, tokens: () => tokens, seen };
}

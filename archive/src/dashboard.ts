// The dashboard: one HTML page made from the archive (bin/archive dashboard).
//
// It reads the archive through a read-only connection and writes nothing into it. The page is a
// single file with everything inside: the numbers as JSON, the styles, and a small script that draws
// the charts as SVG (src/dashboard-page.js). There is no chart library, and the page's
// Content-Security-Policy allows it to load nothing at all, so opening it sends nothing anywhere.
// The only request the command makes is to intervals.icu, for the planned workouts of the next
// seven days, and only when the key is there.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { freshness, getMeta, viewsOf } from "./db.ts";
import { localText } from "./imports.ts";
import { clockText, collectSleepRegime, GRACE, goalMinutes, type SleepRegime, type SleepWeek, type WakeGoal } from "./sleep-regime.ts";
import { addDays, daysBetween, eachDay, isDay, isObj, todayIn } from "./util.ts";

type Num = number | null;

/** Values for consecutive days, from `from` on. */
export interface DaySeries {
	from: string;
	values: Num[];
}

/** Values on the days they were measured. */
export interface Points {
	days: string[];
	values: Num[];
}

export interface Plan {
	day: string;
	/** "HH:MM", or null when the plan has no time of day. */
	time: string | null;
	category: string;
	type: string | null;
	name: string;
	minutes: number | null;
	load: number | null;
}

export interface Plans {
	/** "ok": asked and answered; "off": not asked (no key, or --offline); "failed": asked, no answer. */
	state: "ok" | "off" | "failed";
	note: string;
	items: Plan[];
}

export interface Night {
	day: string;
	start: string | null;
	end: string | null;
	sleepH: Num;
	hrv: Num;
	hrvWeekly: Num;
	hrvStatus: string | null;
	hrvLow: Num;
	hrvHigh: Num;
	restingHr: Num;
	restingHrDay: string | null;
	restingLow: Num;
	restingHigh: Num;
	bbWake: Num;
}

export interface YearRow {
	year: string;
	workouts: number;
	hours: number;
	km: number;
	km_running: number;
	km_cycling: number;
	km_walking: number;
	breathing: number;
}

export interface DashboardData {
	generatedAt: string;
	today: string;
	timeZone: string | null;
	/** The last complete sync that did its job. */
	lastGoodSync: string | null;
	/** The last sync of any kind that did its job: the hourly ones limited with --only included. */
	lastFineSync: string | null;
	warning: string | null;
	night: Night | null;
	/** When the owner slept, against the wake-up goal (src/sleep-regime.ts). */
	sleepRegime: SleepRegime;
	week: { workouts: number; minutes: number; breathing: number };
	plans: Plans;
	recovery: {
		hrvNightly: DaySeries;
		hrvWeekly: DaySeries;
		hrvLow: DaySeries;
		hrvHigh: DaySeries;
		restingHr: DaySeries;
		restingAvg7: DaySeries;
		restingLow: DaySeries;
		restingHigh: DaySeries;
		sleep: DaySeries;
		sleepAvg7: DaySeries;
		sleepLow: DaySeries;
		sleepHigh: DaySeries;
	};
	garmin: {
		/** The last day the account export has; the export's metrics end there. */
		exportThrough: string | null;
		status: { days: string[]; values: string[] };
		vo2max: Points;
		race5k: Points;
		race10k: Points;
		fitnessAge: Points;
		age: Points;
	};
	volume: {
		months: string[];
		sports: string[];
		hours: Record<string, number[]>;
		breathing: number[];
		years: YearRow[];
		/** false when the archive has no import views: Garmin's activities only. */
		withStrava: boolean;
		/** Rows left out by the exclusion list (data/dashboard-exclude). */
		excluded: number;
		/** Keys of that list that matched no counted row. */
		unmatched: number;
	};
	/** Recordings of the Muse headband made with REMind (remind-eeg), when its data folder is known. */
	eeg: Eeg;
}

export interface EegRecording {
	/** Start on the profile's clock, "YYYY-MM-DD HH:MM". */
	start: string;
	/** The folder kind REMind files it under: "session", "night", ... */
	kind: string;
	minutes: number;
}

export interface Eeg {
	state: "off" | "ok" | "failed";
	note: string;
	recordings: EegRecording[];
	/** Test recordings left out: calibration and smoke runs, and those shorter than a minute. */
	tests: number;
	/** Recording folders without a readable summary.json: still running, or stopped before it was written. */
	unfinished: number;
	months: string[];
	minutes: Record<string, number[]>;
}

/** Sport groups of v_activities, in the order the page stacks them. */
export const SPORTS = ["running", "cycling", "walking_hiking", "swimming", "gym", "mind_body", "other"];
/** Garmin's breathing exercises and meditation: counted apart, not as training time. */
const BREATHING = ["breathwork", "meditation"];

const round1 = (v: number) => Math.round(v * 10) / 10;
const roundTo = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;
const num = (v: unknown): Num => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Average of the last `window` days (that day included), over the days that have a value; null
 * where fewer than `minCount` of them have one.
 */
export function rollingMean(values: Num[], window: number, minCount: number, digits = 1): Num[] {
	const out: Num[] = [];
	for (let i = 0; i < values.length; i++) {
		let sum = 0;
		let n = 0;
		for (let j = Math.max(0, i - window + 1); j <= i; j++) {
			const v = values[j];
			if (v === null || v === undefined) continue;
			sum += v;
			n++;
		}
		out.push(n >= minCount ? roundTo(sum / n, digits) : null);
	}
	return out;
}

/**
 * A normal range: the average of the last `window` days (that day included) plus and minus one
 * standard deviation, over the days that have a value; null where fewer than `minCount` have one.
 */
export function normalBand(values: Num[], window: number, minCount: number, digits = 1): { low: Num[]; high: Num[] } {
	const low: Num[] = [];
	const high: Num[] = [];
	for (let i = 0; i < values.length; i++) {
		const seen: number[] = [];
		for (let j = Math.max(0, i - window + 1); j <= i; j++) {
			const v = values[j];
			if (v !== null && v !== undefined) seen.push(v);
		}
		if (seen.length < minCount) {
			low.push(null);
			high.push(null);
			continue;
		}
		const mean = seen.reduce((a, b) => a + b, 0) / seen.length;
		const sd = Math.sqrt(seen.reduce((a, b) => a + (b - mean) ** 2, 0) / seen.length);
		low.push(roundTo(mean - sd, digits));
		high.push(roundTo(mean + sd, digits));
	}
	return { low, high };
}

/** Rows of (day, value) as values for every day from `from` to `to`; days without a row are null. */
export function onDays(rows: { day: string; value: unknown }[], from: string, to: string): Num[] {
	const byDay = new Map(rows.map((r) => [r.day, num(r.value)]));
	return eachDay(from, to).map((d) => byDay.get(d) ?? null);
}

/** The series from its first value on, so the page does not carry years of nothing. */
function trimmed(from: string, values: Num[]): DaySeries {
	const first = values.findIndex((v) => v !== null);
	if (first < 0) return { from, values: [] };
	return { from: addDays(from, first), values: values.slice(first) };
}

/** The value of a day series on `day`, if it has one. */
function on(s: DaySeries, day: string): Num {
	if (!s.values.length || day < s.from) return null;
	const i = eachDay(s.from, day).length - 1;
	return s.values[i] ?? null;
}

export interface CollectOptions {
	now?: Date;
	/** A sync holds the lock right now: its unfinished run is not a failed one. */
	syncRunning?: boolean;
	/** Activities not to count, as "garmin:<id>" or "strava:<id>" (a flight, a second record of one ride). */
	exclude?: Set<string>;
	/** The wake-up goals (data/wake-goals) and how many of its lines could not be read. */
	wakeGoals?: { goals: WakeGoal[]; bad: number };
}

/** The wall-clock time now, "YYYY-MM-DD HH:MM", in the profile's zone; one this Node does not know is the computer's, as todayIn does. */
function wallNow(timeZone: string | null, now: Date): string {
	const o: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
	let f: Intl.DateTimeFormat;
	try {
		f = new Intl.DateTimeFormat("en-CA", { ...o, timeZone: timeZone ?? undefined });
	} catch {
		f = new Intl.DateTimeFormat("en-CA", o);
	}
	const parts = f.formatToParts(now);
	const p = (type: string) => parts.find((x) => x.type === type)!.value;
	return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")}`;
}

/** Everything the page shows, read from the archive. The planned workouts are filled in later. */
export function collectDashboard(db: DatabaseSync, o: CollectOptions = {}): DashboardData {
	const now = o.now ?? new Date();
	const timeZone = getMeta(db, "time_zone") ?? null;
	const today = todayIn(timeZone ?? undefined, now);
	const views = new Set(viewsOf(db));
	const rows = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as T[];
	const fresh = freshness(db, now, 36, o.syncRunning ?? false);

	// ---- the daily numbers, on one row of days up to today
	const daily = rows<{ day: string; resting_hr: unknown }>("SELECT day, resting_hr FROM v_daily WHERE day <= ? ORDER BY day", today);
	const sleepRows = rows<{ day: string; sleep_h: unknown }>("SELECT day, sleep_h FROM v_sleep WHERE day <= ? ORDER BY day", today);
	const hrvRows = rows<{ day: string; last_night_avg_ms: unknown; weekly_avg_ms: unknown; baseline_balanced_low_ms: unknown; baseline_balanced_upper_ms: unknown }>(
		"SELECT day, last_night_avg_ms, weekly_avg_ms, baseline_balanced_low_ms, baseline_balanced_upper_ms FROM v_hrv WHERE day <= ? ORDER BY day",
		today,
	);
	const firstDay = [daily[0]?.day, sleepRows[0]?.day, hrvRows[0]?.day].filter(isDay).sort()[0] ?? today;
	const series = (r: { day: string; value: unknown }[]) => onDays(r, firstDay, today);
	const resting = series(daily.map((r) => ({ day: r.day, value: r.resting_hr })));
	const sleep = series(sleepRows.map((r) => ({ day: r.day, value: r.sleep_h })));
	const restingBand = normalBand(resting, 60, 30);
	const sleepBand = normalBand(sleep, 60, 30, 3);
	const recovery = {
		hrvNightly: trimmed(firstDay, series(hrvRows.map((r) => ({ day: r.day, value: r.last_night_avg_ms })))),
		hrvWeekly: trimmed(firstDay, series(hrvRows.map((r) => ({ day: r.day, value: r.weekly_avg_ms })))),
		hrvLow: trimmed(firstDay, series(hrvRows.map((r) => ({ day: r.day, value: r.baseline_balanced_low_ms })))),
		hrvHigh: trimmed(firstDay, series(hrvRows.map((r) => ({ day: r.day, value: r.baseline_balanced_upper_ms })))),
		restingHr: trimmed(firstDay, resting),
		restingAvg7: trimmed(firstDay, rollingMean(resting, 7, 4)),
		restingLow: trimmed(firstDay, restingBand.low),
		restingHigh: trimmed(firstDay, restingBand.high),
		sleep: trimmed(firstDay, sleep),
		sleepAvg7: trimmed(firstDay, rollingMean(sleep, 7, 4, 3)),
		sleepLow: trimmed(firstDay, sleepBand.low),
		sleepHigh: trimmed(firstDay, sleepBand.high),
	};

	// ---- last night: the newest night that ended by today (a night is filed under the day of waking up)
	let night: Night | null = null;
	// Only how long and when: no score and no stages.
	const n = db.prepare("SELECT day, start_local, end_local, sleep_h FROM v_sleep WHERE day <= ? ORDER BY day DESC LIMIT 1").get(today) as Record<string, unknown> | undefined;
	if (n && isDay(n.day)) {
		const day = n.day;
		const h = db.prepare("SELECT last_night_avg_ms, weekly_avg_ms, status, baseline_balanced_low_ms, baseline_balanced_upper_ms FROM v_hrv WHERE day = ?").get(day) as Record<string, unknown> | undefined;
		const r = db.prepare("SELECT day, resting_hr FROM v_daily WHERE resting_hr IS NOT NULL AND day <= ? ORDER BY day DESC LIMIT 1").get(today) as { day: string; resting_hr: unknown } | undefined;
		const x = db.prepare("SELECT body_battery_at_wake FROM v_daily_extra WHERE day = ?").get(day) as Record<string, unknown> | undefined;
		night = {
			day,
			start: typeof n.start_local === "string" ? n.start_local : null,
			end: typeof n.end_local === "string" ? n.end_local : null,
			sleepH: num(n.sleep_h),
			hrv: num(h?.last_night_avg_ms),
			hrvWeekly: num(h?.weekly_avg_ms),
			hrvStatus: typeof h?.status === "string" ? h.status : null,
			hrvLow: num(h?.baseline_balanced_low_ms),
			hrvHigh: num(h?.baseline_balanced_upper_ms),
			restingHr: num(r?.resting_hr),
			restingHrDay: r?.day ?? null,
			restingLow: r ? on(recovery.restingLow, r.day) : null,
			restingHigh: r ? on(recovery.restingHigh, r.day) : null,
			bbWake: num(x?.body_battery_at_wake),
		};
	}

	// ---- what only Garmin computes. Training status, race predictions and fitness age exist only in
	// the account export; VO2 max comes from the API every day.
	const points = (sql: string): Points => {
		const r = rows<{ day: string; value: unknown }>(sql, today);
		return { days: r.map((x) => x.day), values: r.map((x) => num(x.value)) };
	};
	const has = (v: string) => views.has(v);
	const status = has("v_training_status") ? rows<{ day: string; status: unknown }>("SELECT day, status FROM v_training_status WHERE day <= ? ORDER BY day", today) : [];
	const race = has("v_race_predictions") ? rows<{ day: string; k5: unknown; k10: unknown }>("SELECT day, race_5k_s AS k5, race_10k_s AS k10 FROM v_race_predictions WHERE day <= ? ORDER BY day", today) : [];
	const age = has("v_fitness_age") ? rows<{ day: string; fitness: unknown; age: unknown }>("SELECT day, fitness_age AS fitness, chronological_age AS age FROM v_fitness_age WHERE day <= ? ORDER BY day", today) : [];
	const exportDays = [status.at(-1)?.day, race.at(-1)?.day, age.at(-1)?.day].filter(isDay).sort();
	const garmin = {
		exportThrough: exportDays.at(-1) ?? null,
		status: { days: status.map((r) => r.day), values: status.map((r) => (typeof r.status === "string" ? r.status : "NO_STATUS")) },
		vo2max: points("SELECT day, vo2max AS value FROM v_vo2max WHERE vo2max IS NOT NULL AND day <= ? ORDER BY day"),
		race5k: { days: race.map((r) => r.day), values: race.map((r) => num(r.k5)) },
		race10k: { days: race.map((r) => r.day), values: race.map((r) => num(r.k10)) },
		fitnessAge: { days: age.map((r) => r.day), values: age.map((r) => num(r.fitness)) },
		age: { days: age.map((r) => r.day), values: age.map((r) => num(r.age)) },
	};

	// ---- training volume by month and sport, Garmin and Strava together (each workout once)
	const all = has("v_all_activities") ? "v_all_activities" : "v_activities";
	// Only rows with a real date: one odd start_local must not set where the months begin.
	const key = all === "v_all_activities" ? "source || ':' || id" : "'garmin:' || activity_id";
	// A Garmin row also answers to the Strava id of its twin: that is the id the owner sees on Strava.
	const twin = all === "v_all_activities" ? "CASE WHEN source = 'garmin' AND strava_id IS NOT NULL THEN 'strava:' || strava_id END" : "NULL";
	const acts = rows<{ key: string; twin: string | null; day: string; sport: string; type: string | null; minutes: unknown; km: unknown }>(
		`SELECT ${key} AS key, ${twin} AS twin, day, sport, type, duration_min AS minutes, distance_km AS km FROM ${all} WHERE is_parent = 0 AND day IS NOT NULL AND day <= ? ORDER BY day`,
		today,
	);
	const dated = acts.filter((a) => isDay(a.day));
	const out = (a: { key: string; twin: string | null }) => !!o.exclude && (o.exclude.has(a.key) || (a.twin !== null && o.exclude.has(a.twin)));
	const counted = dated.filter((a) => !out(a));
	const excluded = dated.length - counted.length;
	// Keys that left nothing out: a typo, a multisport parent (its legs are the rows), a day after today.
	const hit = new Set(dated.filter(out).flatMap((a) => [a.key, a.twin ?? ""]));
	const unmatched = o.exclude ? [...o.exclude].filter((k) => !hit.has(k)).length : 0;
	const isBreathing = (a: { type: string | null }) => BREATHING.includes(a.type ?? "");
	const months: string[] = [];
	if (counted.length) {
		for (let m = counted[0]!.day.slice(0, 7); m <= today.slice(0, 7); ) {
			months.push(m);
			const [y, mo] = m.split("-").map(Number) as [number, number];
			m = mo === 12 ? `${String(y + 1).padStart(4, "0")}-01` : `${String(y).padStart(4, "0")}-${String(mo + 1).padStart(2, "0")}`;
		}
	}
	const monthIndex = new Map(months.map((m, i) => [m, i]));
	const hours: Record<string, number[]> = Object.fromEntries(SPORTS.map((s) => [s, months.map(() => 0)]));
	const breathing = months.map(() => 0);
	const years = new Map<string, YearRow>();
	const yearRow = (year: string) => {
		let y = years.get(year);
		if (!y) years.set(year, (y = { year, workouts: 0, hours: 0, km: 0, km_running: 0, km_cycling: 0, km_walking: 0, breathing: 0 }));
		return y;
	};
	for (const a of counted) {
		const i = monthIndex.get(a.day.slice(0, 7));
		if (i === undefined) continue;
		const y = yearRow(a.day.slice(0, 4));
		if (isBreathing(a)) {
			breathing[i]!++;
			y.breathing++;
			continue;
		}
		const sport = SPORTS.includes(a.sport) ? a.sport : "other";
		const h = (num(a.minutes) ?? 0) / 60;
		const km = num(a.km) ?? 0;
		hours[sport]![i]! += h;
		y.workouts++;
		y.hours += h;
		y.km += km;
		if (sport === "running") y.km_running += km;
		if (sport === "cycling") y.km_cycling += km;
		if (sport === "walking_hiking") y.km_walking += km;
	}
	for (const s of SPORTS) hours[s] = hours[s]!.map(round1);
	const yearRows = [...years.values()].sort((a, b) => b.year.localeCompare(a.year)).map((y) => ({ ...y, hours: round1(y.hours), km: Math.round(y.km), km_running: Math.round(y.km_running), km_cycling: Math.round(y.km_cycling), km_walking: Math.round(y.km_walking) }));

	// ---- the last seven days, today included
	const weekFrom = addDays(today, -6);
	const week = { workouts: 0, minutes: 0, breathing: 0 };
	for (const a of counted) {
		if (a.day < weekFrom) continue;
		if (isBreathing(a)) week.breathing++;
		else {
			week.workouts++;
			week.minutes += num(a.minutes) ?? 0;
		}
	}
	week.minutes = Math.round(week.minutes);

	return {
		generatedAt: now.toISOString(),
		today,
		timeZone,
		lastGoodSync: fresh.lastGoodRun ?? null,
		lastFineSync: fresh.lastFineRun ?? null,
		warning: fresh.warning ?? null,
		night,
		sleepRegime: collectSleepRegime(db, { today, now: wallNow(timeZone, now), goals: o.wakeGoals?.goals ?? [], badGoalLines: o.wakeGoals?.bad ?? 0 }),
		week,
		plans: { state: "off", note: "не запрашивались", items: [] },
		recovery,
		garmin,
		volume: { months, sports: SPORTS, hours, breathing, years: yearRows, withStrava: all === "v_all_activities", excluded, unmatched },
		eeg: { state: "off", note: "", recordings: [], tests: 0, unfinished: 0, months: [], minutes: {} },
	};
}

// ---- the exclusion list ------------------------------------------------------------------------

/**
 * Activities the owner does not count as workouts (a flight recorded as a ride, a second record of
 * one ride): one key per line, "strava:<id>" or "garmin:<id>", "#" starts a comment. A missing file
 * is an empty list; a line that is not a key is passed over.
 */
export function readExclusions(file: string): Set<string> {
	const out = new Set<string>();
	if (!existsSync(file)) return out;
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		const key = line.replace(/#.*/, "").trim();
		if (/^(garmin|strava):\d+$/.test(key)) out.add(key);
	}
	return out;
}

// ---- Muse recordings made with REMind ------------------------------------------------------------

/**
 * The recordings in REMind's data folder (remind-eeg: <dir>/recordings/<kind>/<name>/summary.json):
 * when each started and how long it ran. Calibration and smoke runs, and recordings shorter than a
 * minute, are tests, not sessions. Nothing
 * else is read from the recording: no signal, no device id. Never throws: what went wrong is the note.
 */
export function readEeg(dir: string | undefined, timeZone: string | null, today: string): Eeg {
	const off: Eeg = { state: "off", note: "", recordings: [], tests: 0, unfinished: 0, months: [], minutes: {} };
	if (!dir) return off;
	const root = join(dir, "recordings");
	// The clock "today" was read on: a missing or unknown zone is the computer's own, as in todayIn (localText alone would use UTC).
	const zone = (() => {
		try {
			return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone ?? undefined }).resolvedOptions().timeZone;
		} catch {
			return new Intl.DateTimeFormat("en-CA").resolvedOptions().timeZone;
		}
	})();
	const recordings: EegRecording[] = [];
	let tests = 0;
	let unfinished = 0;
	try {
		for (const kind of readdirSync(root, { withFileTypes: true })) {
			if (!kind.isDirectory()) continue;
			for (const rec of readdirSync(join(root, kind.name), { withFileTypes: true })) {
				if (!rec.isDirectory()) continue;
				// REMind's own app marks a calibration by its cue file, whatever the folder is called.
				if (/calibration|smoke/i.test(rec.name) || existsSync(join(root, kind.name, rec.name, "calibration", "cues.jsonl"))) {
					tests++;
					continue;
				}
				let s: unknown;
				try {
					const file = join(root, kind.name, rec.name, "summary.json");
					// A pipe or a device would never end: only a plain file of a sane size is read.
					const st = statSync(file);
					if (!st.isFile() || st.size > 1_000_000) throw new Error("not a summary");
					s = JSON.parse(readFileSync(file, "utf8"));
				} catch {
					unfinished++;
					continue; // a recording still running, or broken off before its summary was written
				}
				if (!isObj(s) || typeof s.started_at !== "string") continue;
				const ms = Date.parse(s.started_at);
				const seconds = num(s.duration_seconds);
				if (Number.isNaN(ms) || seconds === null || seconds < 0) continue;
				// A start that was broken off at once is not a session either.
				if (seconds < 60) {
					tests++;
					continue;
				}
				const start = localText(ms, zone).slice(0, 16);
				// Intl writes the year without padding ("1-01-01" for 0001, "101" for 101 BC): only a real day goes on.
				if (!isDay(start.slice(0, 10)) || start.slice(0, 10) > today) continue;
				recordings.push({ start, kind: kind.name, minutes: Math.round(seconds / 0.6) / 100 });
			}
		}
	} catch (err) {
		return { ...off, state: "failed", note: `папку записей REMind не удалось прочитать: ${(err as NodeJS.ErrnoException).code ?? "ошибка"}` };
	}
	recordings.sort((a, b) => a.start.localeCompare(b.start));
	const months: string[] = [];
	if (recordings.length) {
		for (let m = recordings[0]!.start.slice(0, 7); m <= today.slice(0, 7); ) {
			months.push(m);
			const [y, mo] = m.split("-").map(Number) as [number, number];
			m = mo === 12 ? `${String(y + 1).padStart(4, "0")}-01` : `${String(y).padStart(4, "0")}-${String(mo + 1).padStart(2, "0")}`;
		}
	}
	const index = new Map(months.map((m, i) => [m, i]));
	// A Map, not an object: a kind folder named "constructor" or "__proto__" is a kind like any other.
	const byKind = new Map<string, number[]>();
	for (const r of recordings) {
		const i = index.get(r.start.slice(0, 7));
		if (i === undefined) continue;
		if (!byKind.has(r.kind)) byKind.set(r.kind, months.map(() => 0));
		byKind.get(r.kind)![i]! += r.minutes;
	}
	const minutes: Record<string, number[]> = Object.fromEntries([...byKind].map(([k, v]) => [k, v.map(round1)]));
	return { state: "ok", note: recordings.length ? "" : "записей в папке REMind нет", recordings, tests, unfinished, months, minutes };
}

// ---- planned workouts from intervals.icu ---------------------------------------------------------

export interface PlanOptions {
	apiKey?: string;
	athleteId?: string;
	today: string;
	days?: number;
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	timeoutMs?: number;
}

/**
 * The intervals.icu calendar for the next days: planned workouts, races, notes. Never throws: what
 * went wrong goes into the note, and the page is made all the same. The key goes only to
 * intervals.icu and never into a message.
 */
export async function fetchPlans(o: PlanOptions): Promise<Plans> {
	const key = (o.apiKey ?? "").trim();
	if (!key) return { state: "off", note: "ключа intervals.icu нет, планы не запрашивались", items: [] };
	const failed = (note: string): Plans => ({ state: "failed", note, items: [] });
	// A key a header cannot carry would come back quoted in the runtime's own error message.
	if (!/^[\x21-\x7e]+$/.test(key)) return failed("в INTERVALS_API_KEY пробел или знак, которого в ключе быть не может");
	const athlete = (o.athleteId ?? "").trim();
	if (!/^i?\d{1,12}$/.test(athlete)) return failed("INTERVALS_ATHLETE_ID должен выглядеть как i123456");
	const days = o.days ?? 7;
	const url = new URL(`https://intervals.icu/api/v1/athlete/${athlete}/events`);
	url.searchParams.set("oldest", o.today);
	url.searchParams.set("newest", addDays(o.today, days - 1));
	const auth = `Basic ${btoa(`API_KEY:${key}`)}`;
	const scrub = (text: string) => text.split(auth).join("(removed)").split(auth.slice(6)).join("(removed)").replace(new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "(removed)").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 200);
	let list: unknown;
	// The deadline is a timer of its own that keeps the process alive: AbortSignal.timeout's does not,
	// so a request that holds no socket would let the process end with no page and exit code 0.
	const ctrl = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			const e = new DOMException("intervals.icu did not answer in time", "TimeoutError");
			ctrl.abort(e);
			reject(e);
		}, o.timeoutMs ?? 20_000);
	});
	try {
		const res = await Promise.race([(o.fetch ?? ((u, init) => fetch(u, init)))(url.toString(), { headers: { Authorization: auth, Accept: "application/json" }, signal: ctrl.signal }), deadline]);
		// A body left unread must not keep the connection, and so the process, alive once the answer is known.
		if (!res.ok) void res.body?.cancel().catch(() => {});
		if (res.status === 401 || res.status === 403) return failed(`intervals.icu не принял ключ (HTTP ${res.status})`);
		if (!res.ok) return failed(`intervals.icu ответил HTTP ${res.status}`);
		const text = await Promise.race([res.text(), deadline]);
		try {
			list = JSON.parse(text);
		} catch {
			// The parser quotes the start of the body; none of it goes into the note.
			return failed("intervals.icu ответил не JSON");
		}
	} catch (err) {
		return failed(`не удалось получить планы из intervals.icu: ${scrub(err instanceof Error ? err.message : String(err))}`);
	} finally {
		clearTimeout(timer);
	}
	if (!Array.isArray(list)) return failed("intervals.icu ответил не списком событий");
	const items: Plan[] = [];
	for (const e of list) {
		if (!isObj(e) || typeof e.start_date_local !== "string") continue;
		const day = e.start_date_local.slice(0, 10);
		if (!isDay(day)) continue;
		const time = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(e.start_date_local)?.[1] ?? null;
		const moving = num(e.moving_time);
		items.push({
			day,
			time: time === "00:00" ? null : time,
			category: typeof e.category === "string" ? e.category : "",
			type: typeof e.type === "string" ? e.type : null,
			name: typeof e.name === "string" ? e.name.trim() : "",
			minutes: moving !== null && moving > 0 ? Math.round(moving / 60) : null,
			load: num(e.icu_training_load),
		});
	}
	items.sort((a, b) => a.day.localeCompare(b.day) || (a.time ?? "").localeCompare(b.time ?? ""));
	return { state: "ok", note: items.length ? "" : `на ближайшие ${days} дней в календаре intervals.icu ничего нет`, items };
}

// ---- the page ----------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const ru = (v: number, digits = 0) => v.toLocaleString("ru-RU", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const dayLong = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", timeZone: "UTC" });
const dayWeek = new Intl.DateTimeFormat("ru-RU", { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" });
const dayText = (day: string) => dayLong.format(new Date(`${day}T00:00:00Z`));
const hm = (hours: number) => {
	const m = Math.round(hours * 60);
	return m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, "0")} мин`;
};
const raceTime = (s: number) => {
	const t = Math.round(s);
	const h = Math.floor(t / 3600);
	const m = Math.floor((t % 3600) / 60);
	const r = String(t % 60).padStart(2, "0");
	return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
};

/** A lookup table without Object.prototype: "constructor" or "__proto__" in the data finds nothing. */
const table = (o: Record<string, string>): Record<string, string> => Object.assign(Object.create(null) as Record<string, string>, o);

export const STATUS_LABELS: Record<string, string> = table({
	PEAKING: "пик формы",
	PRODUCTIVE: "продуктивно",
	MAINTAINING: "поддержание",
	RECOVERY: "восстановление",
	UNPRODUCTIVE: "непродуктивно",
	DETRAINING: "потеря формы",
	OVERREACHING: "перегрузка",
	STRAINED: "напряжение",
	NO_STATUS: "нет статуса",
});
const HRV_LABELS: Record<string, string> = table({ BALANCED: "в норме", UNBALANCED: "вне нормы", LOW: "низкий", POOR: "очень низкий", NONE: "нет данных" });
const CATEGORY_LABELS: Record<string, string> = table({ WORKOUT: "тренировка", RACE_A: "старт A", RACE_B: "старт B", RACE_C: "старт C", NOTE: "заметка", HOLIDAY: "отпуск", SICK: "болезнь", INJURED: "травма" });
const TYPE_LABELS: Record<string, string> = table({ Run: "бег", Ride: "вело", VirtualRide: "вело, станок", VirtualRun: "бег, дорожка", Swim: "плавание", WeightTraining: "силовая", Walk: "ходьба", Hike: "поход", Yoga: "йога", Workout: "тренировка" });

/** "выше нормы" and so on, for a value against a range. */
function against(v: Num, low: Num, high: Num): string {
	if (v === null || low === null || high === null) return "";
	if (v < low) return "ниже полосы";
	if (v > high) return "выше полосы";
	return "в полосе";
}

function card(title: string, value: string, lines: string[], tone = ""): string {
	return `<div class="card${tone ? ` ${tone}` : ""}"><div class="card-title">${esc(title)}</div><div class="card-value">${esc(value)}</div>${lines
		.filter(Boolean)
		.map((l) => `<div class="card-line">${esc(l)}</div>`)
		.join("")}</div>`;
}

function nightCards(d: DashboardData): string {
	const n = d.night;
	if (!n) return `<p class="empty">В архиве ещё нет ни одной ночи.</p>`;
	const cards: string[] = [];
	const late = n.day < addDays(d.today, -1) ? `последняя ночь в архиве: ${dayText(n.day)}` : n.day !== d.today ? `ночь на ${dayText(n.day)}, сегодняшней в архиве ещё нет` : "";
	cards.push(
		card(
			"Сон",
			n.sleepH === null ? "нет данных" : hm(n.sleepH),
			// How long and when, nothing else: no score, no stages.
			[n.start && n.end ? `${n.start.slice(11, 16)} – ${n.end.slice(11, 16)}` : "", late],
		),
	);
	cards.push(
		card(
			"HRV за ночь",
			n.hrv === null ? "нет данных" : `${ru(n.hrv)} мс`,
			[
				n.hrvStatus ? `статус: ${HRV_LABELS[n.hrvStatus] ?? n.hrvStatus.toLowerCase()}` : "",
				n.hrvWeekly !== null ? `среднее за 7 дней ${ru(n.hrvWeekly)} мс` : "",
				n.hrvLow !== null && n.hrvHigh !== null ? `норма по Garmin ${ru(n.hrvLow)}–${ru(n.hrvHigh)} мс` : "",
			],
			n.hrvStatus && n.hrvStatus !== "BALANCED" && n.hrvStatus !== "NONE" ? "warn" : "",
		),
	);
	const restingTone = n.restingHr !== null && n.restingHigh !== null && n.restingHr > n.restingHigh ? "warn" : "";
	cards.push(
		card(
			"Пульс покоя",
			n.restingHr === null ? "нет данных" : `${ru(n.restingHr)} уд/мин`,
			[
				n.restingHrDay && n.restingHrDay !== d.today ? `за ${dayText(n.restingHrDay)}` : "",
				n.restingLow !== null && n.restingHigh !== null ? `обычно ${ru(n.restingLow, 1)}–${ru(n.restingHigh, 1)}, сейчас ${against(n.restingHr, n.restingLow, n.restingHigh)}` : "",
			],
			restingTone,
		),
	);
	cards.push(card("Body Battery утром", n.bbWake === null ? "нет данных" : ru(n.bbWake), [n.bbWake !== null ? "из 100" : ""]));
	return `<div class="cards">${cards.join("")}</div>`;
}

function planList(d: DashboardData): string {
	const p = d.plans;
	const week = `За последние 7 дней: ${d.week.workouts ? `${d.week.workouts} ${plural(d.week.workouts, "тренировка", "тренировки", "тренировок")}, ${hm(d.week.minutes / 60)}` : "тренировок нет"}${d.week.breathing ? `, дыхательных сессий ${d.week.breathing}` : ""}.`;
	if (p.state !== "ok" || !p.items.length) return `<p class="muted">${esc(p.note)}</p><p class="muted">${esc(week)}</p>`;
	const rows = p.items
		.map((i) => {
			const what = [i.type ? (TYPE_LABELS[i.type] ?? i.type) : "", i.minutes ? `${i.minutes} мин` : "", i.load !== null ? `нагрузка ${ru(i.load)}` : ""].filter(Boolean).join(", ");
			return `<li><span class="plan-day">${esc(dayWeek.format(new Date(`${i.day}T00:00:00Z`)))}${i.time ? ` ${esc(i.time)}` : ""}</span> <span class="plan-name">${esc(i.name || CATEGORY_LABELS[i.category] || i.category)}</span>${i.category && i.category !== "WORKOUT" ? ` <span class="tag">${esc(CATEGORY_LABELS[i.category] ?? i.category.toLowerCase())}</span>` : ""}${what ? ` <span class="muted">${esc(what)}</span>` : ""}</li>`;
		})
		.join("");
	return `<ul class="plans">${rows}</ul><p class="muted">${esc(week)}</p>`;
}

function plural(n: number, one: string, few: string, many: string): string {
	const a = n % 100;
	const b = n % 10;
	if (a >= 11 && a <= 14) return many;
	if (b === 1) return one;
	if (b >= 2 && b <= 4) return few;
	return many;
}

function garminNow(d: DashboardData): string {
	const g = d.garmin;
	const last = (p: Points) => {
		for (let i = p.values.length - 1; i >= 0; i--) if (p.values[i] !== null) return { day: p.days[i]!, value: p.values[i]! };
		return undefined;
	};
	const parts: string[] = [];
	const s = g.status.values.length ? { day: g.status.days.at(-1)!, value: g.status.values.at(-1)! } : undefined;
	if (s) parts.push(`статус: ${STATUS_LABELS[s.value] ?? s.value.toLowerCase()} (${dayText(s.day)})`);
	const v = last(g.vo2max);
	if (v) parts.push(`VO2 max ${ru(v.value)} (${dayText(v.day)})`);
	const r5 = last(g.race5k);
	const r10 = last(g.race10k);
	if (r5 || r10) parts.push(`прогноз: 5 км ${r5 ? raceTime(r5.value) : "нет"}, 10 км ${r10 ? raceTime(r10.value) : "нет"}`);
	const fa = last(g.fitnessAge);
	const age = last(g.age);
	if (fa) parts.push(`фитнес-возраст ${ru(fa.value, 1)}${age ? ` при возрасте ${ru(age.value)}` : ""}`);
	return parts.length ? `<p class="now">Сейчас: ${esc(parts.join("; "))}.</p>` : `<p class="empty">Этих показателей в архиве нет. Они приходят с экспортом аккаунта Garmin: bin/archive import.</p>`;
}

const KIND_LABELS: Record<string, string> = table({ session: "сессия", night: "ночь", imported: "импорт", meditation: "медитация", nap: "дневной сон" });

function eegSection(d: DashboardData): string {
	const e = d.eeg;
	if (e.state === "off") return "";
	const head = `<section class="block" data-block="eeg">\n<h2>Muse: записи REMind</h2>\n`;
	if (e.state === "failed" || !e.recordings.length) return `${head}<p class="muted">${esc(e.note)}</p>\n</section>`;
	const kinds = [...new Set(e.recordings.map((r) => r.kind))];
	const kindText = (k: string) => KIND_LABELS[k] ?? k;
	const total = e.recordings.reduce((a, r) => a + r.minutes, 0);
	const last = e.recordings.at(-1)!;
	const ago = daysBetween(last.start.slice(0, 10), d.today);
	const summary = `Записей ${e.recordings.length} (${kinds.map((k) => `${kindText(k)} ${e.recordings.filter((r) => r.kind === k).length}`).join(", ")}), всего ${hm(total / 60)}. Последняя ${dayText(last.start.slice(0, 10))}${ago > 1 ? `, ${ago} ${plural(ago, "день", "дня", "дней")} назад` : ""}.`;
	const list = e.recordings
		.slice(-8)
		.reverse()
		.map((r) => `<li><span class="plan-day">${esc(dayWeek.format(new Date(`${r.start.slice(0, 10)}T00:00:00Z`)))} ${esc(r.start.slice(11, 16))}</span> <span class="plan-name">${esc(kindText(r.kind))}</span> <span class="muted">${esc(hm(r.minutes / 60))}</span></li>`)
		.join("");
	return `${head}<p class="now">${esc(summary)}</p>
<h3>Минуты записи в месяц</h3><div class="mount" id="eeg-minutes"></div>
<h3>Последние записи</h3><ul class="plans">${list}</ul>
<p class="note">Из папки данных REMind берутся только время начала и длительность записей, сам сигнал страница не читает.${e.tests ? ` Калибровки, пробные записи и записи короче минуты (${e.tests}) не считаются.` : ""}${e.unfinished ? ` Папок без summary.json (запись идёт или была прервана): ${e.unfinished}.` : ""}</p>
</section>`;
}

/** A week as "23–29 ноября 2026", or "30 ноября – 6 декабря 2026" across two months. */
function weekText(from: string): string {
	const to = addDays(from, 6);
	if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8))}–${dayText(to)} ${to.slice(0, 4)}`;
	if (from.slice(0, 4) === to.slice(0, 4)) return `${dayText(from)} – ${dayText(to)} ${to.slice(0, 4)}`;
	return `${dayText(from)} ${from.slice(0, 4)} – ${dayText(to)} ${to.slice(0, 4)}`;
}

function sleepWeeks(weeks: SleepWeek[]): string {
	if (!weeks.length) return "";
	const t = (m: number | null) => (m === null ? "—" : clockText(m));
	const head = ["Неделя", "Дней с записью", "Засыпание, медиана", "Подъём, медиана", "Самый ранний подъём", "Самый поздний подъём", "Дней с дневным сном больше 30 мин", "Ночей короче 6 ч"];
	const body = weeks
		.map((w) => `<tr data-end="${addDays(w.from, 6)}"><td>${esc(weekText(w.from))}</td><td>${w.days}</td><td>${t(w.onsetMedian)}</td><td>${t(w.wakeMedian)}</td><td>${t(w.wakeEarliest)}</td><td>${t(w.wakeLatest)}</td><td>${w.napDays}</td><td>${w.shortNights}</td></tr>`)
		.join("");
	return `<h3>По неделям</h3><div class="table-wrap weeks"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function sleepSection(d: DashboardData): string {
	const r = d.sleepRegime;
	const head = `<section class="block" data-block="sleep">\n<div class="head"><h2>Режим сна</h2>${ranges("90")}</div>\n`;
	if (!r.episodes.length) return `${head}<p class="empty">Сна в архиве нет.</p>\n</section>`;
	let goal = "";
	const inForce = [...r.goals].reverse().find((g) => g.from <= d.today);
	if (inForce) {
		const deadline = clockText(goalMinutes(inForce.time) + GRACE);
		const wake = r.days.find((x) => x.day === d.today)?.wake;
		const at = wake !== null && wake !== undefined ? ` в ${clockText(wake)}` : "";
		const today =
			r.todayState === "counted"
				? `сегодня подъём${at}, засчитан`
				: r.todayState === "missed"
					? at
						? `сегодня подъём${at}, не засчитан`
						: `сегодня ночной сон начался после ${inForce.time}, не засчитан`
					: "сегодня ещё не ясно: ночного сна в архиве пока нет";
		goal = `<div class="cards">${card("Подъём к цели подряд", `${r.streak} ${plural(r.streak, "день", "дня", "дней")}`, [`цель ${inForce.time}, засчитывается до ${deadline}`, today])}</div>`;
	} else if (r.goals.length) {
		goal = `<div class="cards">${card("Подъём к цели подряд", "—", [`цель ${r.goals[0]!.time} действует с ${dayText(r.goals[0]!.from)}`])}</div>`;
	} else {
		goal = `<p class="muted">Цель подъёма не задана: строка «ГГГГ-ММ-ДД ЧЧ:ММ» в data/wake-goals.</p>`;
	}
	const naps = r.napsFrom ? ` Дневной сон это то, что Garmin записал как дневной сон, в архиве он есть с ${dayText(r.napsFrom)} ${r.napsFrom.slice(0, 4)}.` : " Дневного сна в архиве нет.";
	const bad = r.badGoalLines ? ` Строк в data/wake-goals, которые не удалось прочитать: ${r.badGoalLines}.` : "";
	return `${head}${goal}
<h3>Сон по суткам, с 18:00 до 18:00</h3><div class="mount" id="sleep-chart"></div>
${sleepWeeks(r.weeks)}
<p class="note">Сутки идут с 18:00 до 18:00 и названы по своему утру. Подъём дня это конец последнего эпизода сна, который начался в эти сутки раньше цели, если среди них есть ночной сон. Он засчитан, если не позже цели плюс ${GRACE} минут. Без ночного сна до цели подъёма нет: день не засчитан, прерывает счёт и не входит в медианы. Сегодняшний день не прерывает счёт, пока в архиве нет его ночи. До первой цели подъём находится по её времени, но не засчитывается. Засыпание это начало ночного сна, короткая ночь считается по времени сна за ночь.${naps}${bad}</p>
</section>`;
}

function yearTable(d: DashboardData): string {
	const ys = d.volume.years;
	if (!ys.length) return "";
	const head = ["Год", "Тренировок", "Часов", "Км всего", "Бег, км", "Вело, км", "Ходьба и походы, км", "Дыхание, сессий"];
	const body = ys
		.map((y) => `<tr><td>${esc(y.year)}</td><td>${ru(y.workouts)}</td><td>${ru(y.hours, 0)}</td><td>${ru(y.km)}</td><td>${ru(y.km_running)}</td><td>${ru(y.km_cycling)}</td><td>${ru(y.km_walking)}</td><td>${ru(y.breathing)}</td></tr>`)
		.join("");
	return `<div class="table-wrap"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
}

const ranges = (initial: string) =>
	`<div class="ranges" role="group" aria-label="Период">${[
		["90", "90 дней"],
		["365", "год"],
		["all", "всё"],
	]
		.map(([k, label]) => `<button type="button" data-range="${k}"${k === initial ? ' aria-pressed="true"' : ' aria-pressed="false"'}>${label}</button>`)
		.join("")}</div>`;

const STYLE = `
:root { color-scheme: light dark;
	--bg: #f4f5f7; --card: #ffffff; --text: #1b2230; --muted: #667085; --line: #e3e6ea; --grid: #eceef1; --warn: #b54708; --warn-bg: #fff6ed;
	--c-run: #e4572e; --c-ride: #2e86ab; --c-walk: #5a9e3a; --c-swim: #17a2b8; --c-gym: #8e5bd6; --c-mind: #d99a1e; --c-other: #98a2b3;
	--c-main: #2f6fde; --on-main: #ffffff; --c-second: #d9480f; --c-band: rgba(47, 111, 222, 0.14); --c-dots: rgba(47, 111, 222, 0.45); --c-breath: #7c8db5; }
@media (prefers-color-scheme: dark) { :root {
	--bg: #0f1318; --card: #171c23; --text: #e6e9ee; --muted: #98a2b3; --line: #2a313b; --grid: #232a33; --warn: #fdb022; --warn-bg: #2b1f0c;
	--c-run: #f07a55; --c-ride: #5ab0d6; --c-walk: #84c464; --c-swim: #4fd1e0; --c-gym: #b18cf0; --c-mind: #f0bb4f; --c-other: #7a8494;
	--c-main: #6b9cf2; --on-main: #0f1318; --c-second: #ff8a4c; --c-band: rgba(107, 156, 242, 0.18); --c-dots: rgba(107, 156, 242, 0.5); --c-breath: #9aa9cf; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
header, main, footer { max-width: 1080px; margin: 0 auto; padding: 0 16px; }
header { padding-top: 20px; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 17px; margin: 0; }
h3 { font-size: 14px; margin: 14px 0 4px; color: var(--muted); font-weight: 600; }
.muted, .note, footer { color: var(--muted); }
.note { font-size: 13px; margin: 10px 0 0; }
.warning { background: var(--warn-bg); color: var(--warn); border-radius: 8px; padding: 8px 12px; margin: 10px 0; }
.block { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px; margin: 16px 0; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.ranges { display: flex; gap: 4px; }
.ranges button { font: inherit; font-size: 13px; color: var(--text); background: transparent; border: 1px solid var(--line); border-radius: 6px; padding: 3px 9px; cursor: pointer; }
.ranges button[aria-pressed="true"] { background: var(--c-main); border-color: var(--c-main); color: var(--on-main); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin: 12px 0; }
.card { border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
.card.warn { border-color: var(--warn); }
.card-title { color: var(--muted); font-size: 13px; }
.card-value { font-size: 24px; font-weight: 600; margin: 2px 0 4px; }
.card-line { font-size: 13px; color: var(--muted); }
.plans { list-style: none; padding: 0; margin: 8px 0; }
.plans li { padding: 5px 0; border-bottom: 1px solid var(--line); }
.plan-day { color: var(--muted); display: inline-block; min-width: 130px; }
.plan-name { font-weight: 600; overflow-wrap: anywhere; }
.tag { font-size: 12px; border: 1px solid var(--line); border-radius: 4px; padding: 0 5px; color: var(--muted); }
.grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 330px), 1fr)); gap: 0 18px; }
.mount { position: relative; min-height: 40px; }
.chart { display: block; width: 100%; height: auto; overflow: visible; touch-action: pan-y; }
.chart .grid { stroke: var(--grid); stroke-width: 1; }
.chart .axis { stroke: var(--line); }
.chart .tick { fill: var(--muted); font-size: 11px; }
.chart .line { fill: none; stroke-linejoin: round; stroke-linecap: round; }
.chart .marker { stroke: var(--muted); stroke-width: 1; stroke-dasharray: 3 3; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; color: var(--muted); margin: 4px 0 0 46px; }
.legend span::before { content: ""; display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; background: var(--sw); }
.tip { position: absolute; top: 4px; pointer-events: none; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 6px 9px; font-size: 12px; box-shadow: 0 4px 14px rgba(0,0,0,.12); white-space: nowrap; z-index: 2; }
.tip-day { font-weight: 600; margin-bottom: 2px; }
.tip-row .sw { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 6px; }
.empty { color: var(--muted); font-style: italic; }
.table-wrap { overflow-x: auto; margin-top: 12px; }
.table-wrap.weeks { max-height: 380px; overflow-y: auto; margin-top: 4px; }
.weeks th { position: sticky; top: 0; background: var(--card); white-space: normal; vertical-align: bottom; min-width: 92px; }
.weeks th:first-child { min-width: 0; }
table { border-collapse: collapse; width: 100%; font-size: 13px; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: 5px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
th:first-child, td:first-child { text-align: left; }
th { color: var(--muted); font-weight: 600; }
footer { font-size: 12px; padding-bottom: 24px; }
`;

/** The script that draws the charts; it reads the numbers from the page. */
function pageScript(): string {
	return readFileSync(new URL("./dashboard-page.js", import.meta.url), "utf8");
}

/** The whole page as one HTML text. */
export function renderDashboard(d: DashboardData): string {
	// A zone this Node does not know falls back to the computer's own, as todayIn does.
	const clock = (() => {
		const o: Intl.DateTimeFormatOptions = { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" };
		try {
			return new Intl.DateTimeFormat("ru-RU", { ...o, timeZone: d.timeZone ?? undefined });
		} catch {
			return new Intl.DateTimeFormat("ru-RU", o);
		}
	})();
	const generated = clock.format(new Date(d.generatedAt));
	// The hourly sync brings the night and the workouts; the complete one, the rest. When they are
	// different runs the header names both.
	const at = (iso: string | null) => (iso ? clock.format(new Date(iso)) : null);
	const good = at(d.lastGoodSync);
	const fine = d.lastFineSync && d.lastFineSync !== d.lastGoodSync ? at(d.lastFineSync) : null;
	const synced = fine ? `данные обновлены ${fine}${good ? `, полная синхронизация ${good}` : ""}` : good ? `последняя удачная синхронизация ${good}` : null;
	// "<" never reaches the page as itself inside the JSON, so no text in the data can end the script element.
	const json = JSON.stringify(d).replace(/</g, "\\u003c");
	const exportNote = d.garmin.exportThrough
		? `Статус, прогнозы и фитнес-возраст есть только в экспорте аккаунта Garmin, здесь они по ${dayText(d.garmin.exportThrough)}. Чтобы продлить их, закажите новый экспорт и загрузите его: bin/archive import. VO2 max приходит из API каждый день.`
		: "VO2 max приходит из API каждый день. Статус, прогнозы и фитнес-возраст появятся после загрузки экспорта аккаунта Garmin.";
	return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>Garmin: сводка</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<h1>Сводка по данным Garmin</h1>
<div class="muted">Собрано ${esc(generated)}${synced ? `, ${esc(synced)}` : ""}.</div>
${d.warning ? `<div class="warning">${esc(d.warning)}</div>` : ""}
</header>
<main>
<section class="block" data-block="today">
<h2>Прошлая ночь и ближайшие дни</h2>
${nightCards(d)}
<h3>План на 7 дней из intervals.icu</h3>
${planList(d)}
</section>
${sleepSection(d)}
<section class="block" data-block="garmin">
<div class="head"><h2>Показатели Garmin</h2>${ranges("all")}</div>
${garminNow(d)}
<h3>Статус тренированности</h3><div class="mount" id="garmin-status"></div>
<div class="grid2">
<div><h3>VO2 max</h3><div class="mount" id="garmin-vo2"></div></div>
<div><h3>Фитнес-возраст</h3><div class="mount" id="garmin-age"></div></div>
<div><h3>Прогноз на 5 км</h3><div class="mount" id="garmin-race5"></div></div>
<div><h3>Прогноз на 10 км</h3><div class="mount" id="garmin-race10"></div></div>
</div>
<p class="note">${esc(exportNote)}</p>
</section>
<section class="block" data-block="recovery">
<div class="head"><h2>Восстановление</h2>${ranges("365")}</div>
<h3>HRV за ночь</h3><div class="mount" id="rec-hrv"></div>
<div class="grid2">
<div><h3>Пульс покоя</h3><div class="mount" id="rec-rhr"></div></div>
<div><h3>Сон</h3><div class="mount" id="rec-sleep"></div></div>
</div>
<p class="note">Линия это среднее за 7 дней, точки это отдельные дни. Полоса у HRV это норма, которую считает Garmin. У пульса и сна полоса это среднее за 60 дней плюс-минус одно стандартное отклонение: в неё попадают примерно два дня из трёх.${d.recovery.hrvNightly.values.length ? ` HRV в архиве есть с ${esc(dayText(d.recovery.hrvNightly.from))}.` : ""}</p>
</section>
<section class="block" data-block="volume">
<div class="head"><h2>Объём тренировок</h2>${ranges("all")}</div>
<h3>Часы в месяц по видам спорта</h3><div class="mount" id="vol-hours"></div>
<h3>Дыхательные практики и медитации, сессий в месяц</h3><div class="mount" id="vol-breath"></div>
${yearTable(d)}
<p class="note">${d.volume.withStrava ? "Garmin и Strava вместе, каждая тренировка один раз. Время у Strava это время в движении." : "Только тренировки Garmin: архива Strava здесь нет (bin/archive import)."} Дыхательные практики и медитации в часы не входят.${d.volume.excluded ? ` Не учтены записи из списка data/dashboard-exclude: ${d.volume.excluded}.` : ""}${d.volume.unmatched ? ` Ключей из этого списка, которые ни с чем не совпали: ${d.volume.unmatched}.` : ""}</p>
</section>
${eegSection(d)}
</main>
<footer>Страница собрана из archive/data/garmin.sqlite командой bin/archive dashboard и ничего не загружает из сети.</footer>
<script type="application/json" id="dashboard-data">${json}</script>
<script>${pageScript()}</script>
</body>
</html>
`;
}

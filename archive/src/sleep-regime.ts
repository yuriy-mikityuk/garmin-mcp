// The "Режим сна" block of the dashboard: when the owner slept, against a wake-up goal.
//
// Everything comes from the archive's sleep answers (day_data, dataset "sleep"): the night Garmin
// files under the day of waking up (its start and end on the watch's clock) and the daytime naps
// listed with it (dailyNapDTOS: start and end in GMT, each with its own offset to the watch's clock).
// Nothing else of those answers is read: no score, no stages, no sleep need, no SpO2.
//
// A day here runs from 18:00 of the day before to 18:00 of that day, and is named after its
// morning. Times inside a day are minutes from that 18:00: 0 is 18:00, 360 is midnight, 1080 noon.
import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { addDays, eachDay, isDay } from "./util.ts";

/** One stretch of sleep on the watch's clock, "YYYY-MM-DD HH:MM". */
export interface SleepEpisode {
	start: string;
	end: string;
	/** Garmin recorded it as a daytime nap, not as the night. */
	nap: boolean;
}

/** From `from` on, the goal is to be up by `time` ("HH:MM", before 18:00). */
export interface WakeGoal {
	from: string;
	time: string;
}

export interface SleepDay {
	day: string;
	/** When the night filed under this day began, in minutes from 18:00 the day before. */
	onset: number | null;
	/**
	 * The wake-up of the day: the end of the last stretch of sleep that began in this day before the
	 * goal. Only when a night is among them: naps alone (an evening nap, then no sleep) are no wake-up.
	 */
	wake: number | null;
	/** The goal in force that day; null before the first one. */
	goal: string | null;
	/** Up by the goal plus 30 minutes: true or false while a goal is in force, else null. */
	counted: boolean | null;
	/** Minutes of daytime naps that began in this day. */
	napMinutes: number;
	/** Hours of sleep of the night filed under this day. */
	nightHours: number | null;
}

export interface SleepWeek {
	/** Monday of the week. */
	from: string;
	/** Days of the week that have any sleep in the archive. */
	days: number;
	onsetMedian: number | null;
	wakeMedian: number | null;
	wakeEarliest: number | null;
	wakeLatest: number | null;
	/** Days with more than 30 minutes of daytime naps. */
	napDays: number;
	/** Nights of less than six hours of sleep. */
	shortNights: number;
}

export interface SleepRegime {
	episodes: SleepEpisode[];
	goals: WakeGoal[];
	/** Lines of the goal file that are not "YYYY-MM-DD HH:MM" with a time before 18:00. */
	badGoalLines: number;
	/** The days that have any sleep in the archive, oldest first. */
	days: SleepDay[];
	/** Newest first. */
	weeks: SleepWeek[];
	/** Days in a row with the wake-up counted, up to today (or yesterday while today is still open). */
	streak: number;
	/** "counted", "missed", "waiting" (not decided yet), or "none" (no goal in force today). */
	todayState: "counted" | "missed" | "waiting" | "none";
	/** The first day of a daytime nap in the archive. */
	napsFrom: string | null;
}

/** A wake-up up to this many minutes after the goal still counts. */
export const GRACE = 30;
/** Where a day starts: 18:00 of the day before. */
const DAY_START = 18 * 60;
const DAY = 1440;

/** "HH:MM" as minutes from 18:00 the day before: 12:00 is 1080. */
export const goalMinutes = (time: string): number => {
	const [h, m] = time.split(":").map(Number) as [number, number];
	return (h * 60 + m - DAY_START + DAY) % DAY;
};

/** Minutes from 18:00 the day before as the time of day it is, "HH:MM". */
export function clockText(minutes: number): string {
	const t = (((DAY_START + Math.round(minutes)) % DAY) + DAY) % DAY;
	return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

/** Minutes since 1970 of a wall-clock day at 00:00. */
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`) / 60000;
/** Where a day's own 24 hours begin: 18:00 of the day before. */
const windowOf = (day: string) => dayStart(day) - (DAY - DAY_START);
const wallText = (minutes: number) => new Date(minutes * 60000).toISOString().slice(0, 16).replace("T", " ");

/**
 * The goals, one per line: "YYYY-MM-DD HH:MM", from that day on be up by that time. "#" starts a
 * comment. A time from 18:00 on is not in the day it would belong to, and is not a goal. A second
 * line for the same day replaces the first. A missing file is no goals.
 */
export function readWakeGoals(file: string): { goals: WakeGoal[]; bad: number } {
	if (!existsSync(file)) return { goals: [], bad: 0 };
	const byDay = new Map<string, string>();
	let bad = 0;
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		const text = line.replace(/#.*/, "").trim();
		if (!text) continue;
		const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})$/.exec(text);
		const h = m ? Number(m[2]) : NaN;
		const min = m ? Number(m[3]) : NaN;
		if (!m || !isDay(m[1]) || !(h < 18) || !(min < 60)) {
			bad++;
			continue;
		}
		byDay.set(m[1]!, `${String(h).padStart(2, "0")}:${m[3]}`);
	}
	return { goals: [...byDay].sort((a, b) => a[0].localeCompare(b[0])).map(([from, time]) => ({ from, time })), bad };
}

const median = (values: number[]): number | null => {
	if (!values.length) return null;
	const s = [...values].sort((a, b) => a - b);
	const mid = s.length >> 1;
	return Math.round(s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2);
};

/** Monday of the week a day is in. */
const mondayOf = (day: string) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

export interface RegimeOptions {
	today: string;
	/** The wall-clock time now, "YYYY-MM-DD HH:MM", on the profile's clock. */
	now: string;
	goals: WakeGoal[];
	badGoalLines?: number;
}

/** The block's numbers, from the archive's sleep answers up to today. */
export function collectSleepRegime(db: DatabaseSync, o: RegimeOptions): SleepRegime {
	type Ep = { s: number; e: number; nap: boolean };
	const eps: Ep[] = [];
	const seen = new Set<string>();
	const add = (s: number, e: number, nap: boolean) => {
		if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return;
		const key = `${s}-${e}`;
		if (seen.has(key)) return;
		seen.add(key);
		eps.push({ s, e, nap });
	};
	// The night: Garmin's "local" timestamps are the watch's wall clock in milliseconds, read as UTC.
	const nights = new Map<string, { s: number; hours: number | null }>();
	const nightRows = db
		.prepare(
			`SELECT day, json_extract(payload, '$.sleepStartTimestampLocal') AS s, json_extract(payload, '$.sleepEndTimestampLocal') AS e, json_extract(payload, '$.sleepTimeSeconds') AS secs
			 FROM day_data WHERE dataset = 'sleep' AND payload IS NOT NULL AND json_extract(payload, '$.sleepTimeSeconds') IS NOT NULL AND day <= ? ORDER BY day`,
		)
		.all(o.today) as { day: string; s: unknown; e: unknown; secs: unknown }[];
	for (const r of nightRows) {
		if (!isDay(r.day) || typeof r.s !== "number" || typeof r.e !== "number") continue;
		// Seconds are dropped, as the "Прошлая ночь" card drops them.
		const s = Math.floor(r.s / 60000);
		const e = Math.floor(r.e / 60000);
		if (!(e > s)) continue;
		add(s, e, false);
		nights.set(r.day, { s, hours: typeof r.secs === "number" && Number.isFinite(r.secs) ? r.secs / 3600 : null });
	}
	// Daytime naps: GMT plus the offset Garmin keeps with each end. One without its offset is passed over.
	const napRows = db
		.prepare(
			`SELECT json_extract(n.value, '$.napStartTimestampGMT') AS s, json_extract(n.value, '$.napEndTimestampGMT') AS e,
				json_extract(n.value, '$.napStartTimeOffset') AS so, json_extract(n.value, '$.napEndTimeOffset') AS eo
			 FROM day_data d, json_each(d.payload, '$.dailyNapDTOS') n
			 WHERE d.dataset = 'sleep' AND d.payload IS NOT NULL AND json_type(d.payload, '$.dailyNapDTOS') = 'array' AND n.type = 'object' AND d.day <= ?`,
		)
		.all(o.today) as { s: unknown; e: unknown; so: unknown; eo: unknown }[];
	const gmt = (t: unknown) => (typeof t === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(t) ? Date.parse(`${t.slice(0, 19)}Z`) / 60000 : NaN);
	for (const r of napRows) {
		if (typeof r.so !== "number" || typeof r.eo !== "number") continue;
		add(Math.floor(gmt(r.s) + r.so), Math.floor(gmt(r.e) + r.eo), true);
	}
	eps.sort((a, b) => a.s - b.s || a.e - b.e);
	// Nothing after this moment: a nap the watch is still in, or a clock set wrong, is not yet sleep.
	const nowAbs = Date.parse(`${o.now.replace(" ", "T")}:00Z`) / 60000;
	const known = eps.filter((x) => x.s <= nowAbs);

	const goals = o.goals;
	// The goal in force on a day, and whether one is: before the first, the first one's time is used
	// to find the wake-up, so the history reads the same way, but nothing is counted.
	const goalOn = (day: string): { time: string; inForce: boolean } | null => {
		if (!goals.length) return null;
		let g: WakeGoal | undefined;
		for (const x of goals) if (x.from <= day) g = x;
		return g ? { time: g.time, inForce: true } : { time: goals[0]!.time, inForce: false };
	};

	const days: SleepDay[] = [];
	// The day a stretch of sleep begins in: six hours later it is that day's date.
	const first = known.length ? wallText(known[0]!.s + (DAY - DAY_START)).slice(0, 10) : null;
	const firstNight = [...nights.keys()][0];
	const start = [first, firstNight].filter(isDay).sort()[0];
	if (start) {
		for (const day of eachDay(start, o.today)) {
			const ws = windowOf(day);
			const we = ws + DAY;
			const g = goalOn(day);
			const inDay = known.filter((x) => x.e > ws && x.s < we);
			const night = nights.get(day);
			if (!inDay.length && !night) continue;
			let wake: number | null = null;
			if (g) {
				// The stretches that began in this day, from 18:00, and before its goal: the last of them
				// to begin ends the night. One that began before 18:00 belongs to the day before. Without a
				// night among them there is no wake-up, and the day is not counted.
				const to = ws + goalMinutes(g.time);
				const begun = known.filter((x) => x.s >= ws && x.s < to);
				if (begun.some((x) => !x.nap)) wake = begun.reduce((a, x) => (x.s >= a.s ? x : a)).e - ws;
			}
			const counted = g?.inForce ? wake !== null && wake <= goalMinutes(g.time) + GRACE : null;
			const napMinutes = known.filter((x) => x.nap && x.s >= ws && x.s < we).reduce((a, x) => a + (x.e - x.s), 0);
			days.push({
				day,
				onset: night ? night.s - ws : null,
				wake,
				goal: g?.inForce ? g.time : null,
				counted,
				napMinutes,
				nightHours: night?.hours !== null && night?.hours !== undefined ? Math.round(night.hours * 100) / 100 : null,
			});
		}
	}

	// Today is open while the archive has no night of it: a night not over, or not synced yet, is not a
	// miss. A wake-up after the goal plus the grace is one, and so is a night that began only after the
	// goal, once that deadline has passed.
	const byDay = new Map(days.map((d) => [d.day, d]));
	const gToday = goalOn(o.today);
	const t = byDay.get(o.today);
	let todayState: SleepRegime["todayState"] = "none";
	if (gToday?.inForce) {
		const deadline = goalMinutes(gToday.time) + GRACE;
		const nowIn = nowAbs - windowOf(o.today);
		const ws = windowOf(o.today);
		const night = known.some((x) => !x.nap && x.s >= ws && x.s < ws + DAY);
		if (t?.counted) todayState = "counted";
		else if (t && t.wake !== null) todayState = "missed";
		else if (night && nowIn > deadline) todayState = "missed";
		else todayState = "waiting";
	}
	let streak = 0;
	if (todayState === "counted" || todayState === "waiting") {
		for (let day = todayState === "counted" ? o.today : addDays(o.today, -1); byDay.get(day)?.counted === true; day = addDays(day, -1)) streak++;
	}

	const weeks = new Map<string, SleepDay[]>();
	for (const d of days) {
		const m = mondayOf(d.day);
		const list = weeks.get(m) ?? [];
		list.push(d);
		weeks.set(m, list);
	}
	const weekRows: SleepWeek[] = [...weeks]
		.sort((a, b) => b[0].localeCompare(a[0]))
		.map(([from, list]) => {
			const wakes = list.map((d) => d.wake).filter((v): v is number => v !== null);
			return {
				from,
				days: list.length,
				onsetMedian: median(list.map((d) => d.onset).filter((v): v is number => v !== null)),
				wakeMedian: median(wakes),
				wakeEarliest: wakes.length ? Math.min(...wakes) : null,
				wakeLatest: wakes.length ? Math.max(...wakes) : null,
				napDays: list.filter((d) => d.napMinutes > 30).length,
				shortNights: list.filter((d) => d.nightHours !== null && d.nightHours < 6).length,
			};
		});

	const firstNap = known.find((x) => x.nap);
	return {
		episodes: known.map((x) => ({ start: wallText(x.s), end: wallText(x.e), nap: x.nap })),
		goals,
		badGoalLines: o.badGoalLines ?? 0,
		days,
		weeks: weekRows,
		streak,
		todayState,
		napsFrom: firstNap ? wallText(firstNap.s).slice(0, 10) : null,
	};
}

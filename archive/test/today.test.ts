// "Today" is the user's day, by the time zone in the Garmin profile. Garmin files
// every day's data under that local day, so a sync that went by the computer's
// zone would ask for the wrong newest day whenever the two differ.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { getMeta, openArchive } from "../src/db.ts";
import { runSync } from "../src/sync.ts";
import { addDays } from "../src/util.ts";
import { apiError, type Call, FakeGarmin } from "./fake-garmin.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** One moment, two profiles 25 hours apart: whatever zone the computer is in, at least one of them is on another date. */
const AT = "2026-11-25T20:00:00Z";
const PROFILES = [
	{ zone: "Pacific/Kiritimati", today: "2026-11-26" }, // UTC+14: 10:00 the next morning
	{ zone: "Pacific/Pago_Pago", today: "2026-11-25" }, // UTC-11: 09:00 the same morning
];
/** The same two profiles seventeen hours earlier, when a computer west of Greenwich is still on the day before UTC's. */
const EARLIER = "2026-11-25T03:00:00Z";
const PROFILES_EARLIER = [
	{ zone: "Pacific/Kiritimati", today: "2026-11-25" }, // 17:00 the same day
	{ zone: "Pacific/Pago_Pago", today: "2026-11-24" }, // 16:00 the day before
];

/** An empty archive, a clock that only moves when the code sleeps, and a fake Garmin whose profile is in `zone`. */
function setup(zone: string, at: string) {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-today-"));
	const db = openArchive(dir);
	cleanups.push(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const clock = { t: Date.parse(at) };
	const fake = new FakeGarmin();
	fake.timeZone = zone;
	const run = () =>
		runSync({
			db,
			client: fake,
			dataDir: dir,
			now: () => new Date(clock.t),
			sleep: async (ms) => {
				clock.t += ms;
			},
			minIntervalMs: 1,
			budget: 5000,
		});
	return { db, clock, fake, run };
}

const isSettings = (c: Call) => c.path === "/userprofile-service/userprofile/settings";
/** The fitness age is asked "as of" a day: that day is the end of the path. */
const fitnessAgeAsked = (calls: Call[]) => calls.map((c) => c.path).filter((p) => p.startsWith("/fitnessage-service/fitnessage/v2/"));
const fitnessAgePath = (day: string) => `/fitnessage-service/fitnessage/v2/${day}`;
/** The newest day a kind of request asked for. */
const newestAsked = (calls: Call[], re: RegExp, param: string) =>
	calls.filter((c) => re.test(c.path)).map((c) => String(c.params?.[param])).sort().at(-1);
/** Every day named in a request's parameters. */
const daysAsked = (calls: Call[]) => calls.flatMap((c) => [c.params?.endDate, c.params?.date, c.params?.calendarDate]).filter((d): d is string => typeof d === "string");

/** The computer's own date at a moment, read off the process's clock without the code under test. */
const computersDay = (at: number) => {
	const d = new Date(at);
	return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
};

describe("today", () => {
	for (const p of PROFILES) {
		it(`is ${p.today} for a profile in ${p.zone}, and that is the newest day asked for`, async () => {
			const { db, fake, run } = setup(p.zone, AT);
			for (let i = 0; i < 3; i++) fake.addDay(addDays(p.today, -i));
			fake.addActivity(1, `${addDays(p.today, -2)} 08:00:00`);
			const s = await run();
			assert.equal(s.errors, 0);
			assert.equal(s.today, p.today);
			assert.equal(getMeta(db, "time_zone"), p.zone);
			assert.equal(newestAsked(fake.calls, /dailysummaries/, "endDate"), p.today, "the range goes up to the profile's today");
			assert.equal(newestAsked(fake.calls, /dailyHeartRate/, "date"), p.today, "and so do the one-day requests");
			assert.equal((db.prepare("SELECT max(day) AS d FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL").get() as { d: string }).d, p.today);
			// Nothing is asked for a day that has not begun for the user.
			const days = daysAsked(fake.calls);
			assert.ok(days.every((d) => d <= p.today), `asked for ${days.filter((d) => d > p.today).join(", ")}`);
		});

		it(`on the first run of an empty archive the fitness age is already asked for ${p.today}, the day of a profile in ${p.zone}`, async () => {
			const { db, fake, run } = setup(p.zone, AT);
			assert.equal(getMeta(db, "time_zone"), undefined, "the archive does not know the zone yet");
			const s = await run();
			assert.equal(s.errors, 0);
			// The settings are asked first and carry the zone, so the snapshot behind them goes by it.
			assert.deepEqual(fitnessAgeAsked(fake.calls), [fitnessAgePath(p.today)], "asked once, for the profile's day and not the computer's");
			assert.ok(fake.calls.findIndex(isSettings) < fake.calls.findIndex((c) => c.path === fitnessAgePath(p.today)), "after the settings");
			assert.equal(s.today, p.today);
		});
	}

	for (const [at, profiles] of [[AT, PROFILES], [EARLIER, PROFILES_EARLIER]] as const) {
		for (const p of profiles) {
			it(`without the settings on the first run it is the computer's day, and the run still works (${at.slice(11, 16)} UTC, profile in ${p.zone})`, async () => {
				const ways: [string, (fake: FakeGarmin) => void][] = [
					["the request fails", (fake) => void (fake.fail = (c) => (isSettings(c) ? apiError(503, c.path) : undefined))],
					["the answer is not the settings", (fake) => void (fake.override = (c) => (isSettings(c) ? { value: { error: "maintenance" } } : undefined))],
				];
				for (const [how, breakSettings] of ways) {
					const { db, clock, fake, run } = setup(p.zone, at);
					// The computer may be anywhere, so its day is one of these; the profile's day is among them too.
					const here = computersDay(clock.t);
					for (const day of ["2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"]) fake.addDay(day);
					fake.addActivity(1, "2026-11-22 08:00:00");
					breakSettings(fake);
					const first = await run();
					assert.equal(first.today, here, `${how}: the computer's zone is all there is`);
					assert.equal(getMeta(db, "time_zone"), undefined, `${how}: no zone is stored`);
					assert.deepEqual(fitnessAgeAsked(fake.calls), [fitnessAgePath(here)], `${how}: the fitness age is asked for that day`);
					assert.equal(first.stoppedReason, undefined, how);
					assert.deepEqual(first.failedSteps, ["snapshots"], `${how}: only the snapshots step fails`);
					assert.equal(first.errors, 1, `${how}: with the one error`);
					assert.deepEqual((db.prepare("SELECT dataset FROM snapshot ORDER BY dataset").all() as { dataset: string }[]).map((r) => r.dataset), ["activity_types", "fitness_age", "hr_zones"], `${how}: the other three snapshots are stored`);
					assert.equal(newestAsked(fake.calls, /dailysummaries/, "endDate"), here, `${how}: the range goes up to the computer's today`);
					assert.equal(newestAsked(fake.calls, /dailyHeartRate/, "date"), here, `${how}: and so do the one-day requests`);
					assert.equal((db.prepare("SELECT max(day) AS d FROM day_data WHERE dataset = 'daily_summary' AND payload IS NOT NULL").get() as { d: string }).d, here, `${how}: data is stored up to that day`);
					assert.deepEqual({ ...(db.prepare("SELECT file_status, detail_status FROM activity WHERE activity_id = 1").get() as object) }, { file_status: 200, detail_status: 200 }, `${how}: the activity has its file and detail`);
					const days = daysAsked(fake.calls);
					assert.ok(days.every((d) => d <= here), `${how}: asked for ${days.filter((d) => d > here).join(", ")}`);

					// An hour later the settings come, and with them the profile's day.
					fake.fail = () => undefined;
					fake.override = () => undefined;
					clock.t += 3600_000;
					const mark = fake.calls.length;
					const second = await run();
					assert.deepEqual(second.failedSteps, [], how);
					assert.equal(getMeta(db, "time_zone"), p.zone, how);
					assert.equal(second.today, p.today, `${how}: once the settings are stored, today is the profile's day`);
					assert.deepEqual(fitnessAgeAsked(fake.calls.slice(mark)), [fitnessAgePath(p.today)], how);
				}
			});
		}
	}
});

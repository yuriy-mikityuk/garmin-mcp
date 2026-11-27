// Whole-account answers kept as dated snapshots: profile settings, heart rate
// zones, Garmin's list of activity types, fitness age. The newest snapshot is what
// the archive goes by (the time zone, the families of activity types), so an
// answer that is not the endpoint's own must never become it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { SNAPSHOTS } from "../src/datasets.ts";
import { getMeta, openArchive } from "../src/db.ts";
import { runSync } from "../src/sync.ts";
import { apiError, FakeGarmin } from "./fake-garmin.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const HOUR = 3600_000;

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-snapshots-"));
	const db = openArchive(dir);
	cleanups.push(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const clock = { t: Date.parse("2026-11-25T20:00:00Z") };
	const fake = new FakeGarmin();
	const logs: string[] = [];
	const run = (only = ["snapshots"]) =>
		runSync({
			db,
			client: fake,
			dataDir: dir,
			only,
			now: () => new Date(clock.t),
			sleep: async (ms) => {
				clock.t += ms;
			},
			minIntervalMs: 1,
			budget: 100,
			log: (l) => logs.push(l),
		});
	const rows = (sql: string) => (db.prepare(sql).all() as Record<string, any>[]).map((r) => ({ ...r }));
	return { db, fake, clock, logs, run, rows };
}
type T = ReturnType<typeof setup>;

// The four snapshots and the request each one makes are written out here on purpose:
// these tests must not take them from the code they check.
const ASKS: Record<string, (path: string) => boolean> = {
	settings: (p) => p === "/userprofile-service/userprofile/settings",
	hr_zones: (p) => p === "/biometric-service/heartRateZones/v2",
	activity_types: (p) => p === "/activity-service/activity/activityTypes/simple",
	fitness_age: (p) => p.startsWith("/fitnessage-service/fitnessage/v2/"),
};
const NAMES = Object.keys(ASKS);

/** From here on one snapshot's request is answered with `value`; the other three get Garmin's own answer. */
const answer = (t: T, name: string, value: unknown) => {
	t.fake.override = (c) => (ASKS[name]!(c.path) ? { value } : undefined);
};
const answerAll = (t: T) => {
	t.fake.override = () => undefined;
};
const stored = (t: T) => t.rows("SELECT dataset, fetched_at, sha256, payload FROM snapshot ORDER BY dataset, fetched_at");
const datasetsStored = (t: T) => t.rows("SELECT dataset FROM snapshot ORDER BY dataset").map((r) => r.dataset);

/** Bodies that can come with HTTP 200 and are no snapshot endpoint's answer. */
const NOT_ITS_OWN: [string, unknown][] = [
	["an error object", { error: "maintenance" }],
	["a bare string", "Service temporarily unavailable"],
	["an empty string", ""],
	["a number", 503],
	["zero", 0],
	["false", false],
	["a list of strings", ["running", "cycling"]],
	["a list with other field names", [{ name: "running", group: "running" }, { name: "DEFAULT", floor: 103 }]],
];

/** Per snapshot: answers close to its own that still are not it. */
const NEARLY: Record<string, [string, unknown][]> = {
	settings: [
		["its object without timeZone", { measurementSystem: "metric" }],
		["its object with an empty timeZone", { timeZone: "", measurementSystem: "metric" }],
		["its object with a timeZone that is not text", { timeZone: 5, measurementSystem: "metric" }],
		["its object inside a list", [{ timeZone: "Asia/Tashkent", measurementSystem: "metric" }]],
	],
	hr_zones: [
		["a list with one zone that does not name its sport", [{ sport: "DEFAULT", zone1Floor: 103 }, { zone1Floor: 110 }]],
		["a list with a sport that is not text", [{ sport: 1, zone1Floor: 103 }]],
		["its list inside an object", { zones: [{ sport: "DEFAULT", zone1Floor: 103 }] }],
	],
	activity_types: [
		["a list without any parent", [{ key: "running" }, { key: "cycling" }, { key: "road_biking" }]],
		["a list with one item that is not a type", [{ key: "cycling" }, { key: "road_biking", parent: "other" }, "strength_training"]],
		["a list with one type that has no key", [{ key: "cycling" }, { key: "road_biking", parent: "other" }, { parent: "other" }]],
		["its list inside an object", { types: [{ key: "cycling" }, { key: "road_biking", parent: "cycling" }] }],
	],
	fitness_age: [
		["an object without fitnessAge", { chronologicalAge: 33 }],
		["its object inside a list", [{ fitnessAge: 31.5, chronologicalAge: 33 }]],
	],
};

/** One moment, two profiles 25 hours apart: whatever zone the computer is in, at least one of them is on another date. */
const PROFILES = [
	{ zone: "Pacific/Kiritimati", today: "2026-11-26" }, // UTC+14: 10:00 the next morning
	{ zone: "Pacific/Pago_Pago", today: "2026-11-25" }, // UTC-11: 09:00 the same morning
];

describe("these tests", () => {
	it("cover every snapshot the archive keeps", () => {
		assert.deepEqual(SNAPSHOTS.map((s) => s.name).sort(), [...NAMES].sort(), "a snapshot was added or dropped: give it its request and its shapes here");
		assert.deepEqual(Object.keys(NEARLY).sort(), [...NAMES].sort());
	});
});

describe("snapshots", () => {
	it("an empty answer stores nothing, is counted and said in the log, and the snapshot stored before stays the newest", async () => {
		const t = setup();
		const first = await t.run();
		assert.equal(first.steps.snapshots!.written, SNAPSHOTS.length);
		assert.equal(first.steps.snapshots!.emptyAnswers, undefined);

		t.fake.override = (c) => (c.path.endsWith("/userprofile/settings") ? { value: null } : undefined);
		t.clock.t += 3600_000;
		const second = await t.run();
		assert.deepEqual(second.failedSteps, [], "an empty answer is not a failure");
		assert.equal(second.steps.snapshots!.emptyAnswers, 1);
		assert.equal(second.steps.snapshots!.written, SNAPSHOTS.length - 1);
		assert.ok(t.logs.some((l) => /^snapshots\/settings: empty answer, nothing stored$/.test(l)), t.logs.join("\n"));
		const settings = t.rows("SELECT payload FROM snapshot WHERE dataset = 'settings'");
		assert.equal(settings.length, 1, "no row was added for the empty answer");
		assert.equal(JSON.parse(settings[0]!.payload).timeZone, t.fake.timeZone, "the settings stored before are still there to read the time zone from");
	});

	it("a row is added only when the content changes, and a change in the order of fields is not one", async () => {
		const t = setup();
		await t.run();
		t.clock.t += 3600_000;
		t.fake.override = (c) => (c.path.endsWith("/userprofile/settings") ? { value: { measurementSystem: "metric", timeZone: t.fake.timeZone } } : undefined);
		const same = await t.run();
		assert.equal(same.steps.snapshots!.changed, 0, "the same settings with their fields in another order");
		assert.equal(t.rows("SELECT 1 FROM snapshot").length, SNAPSHOTS.length);

		t.clock.t += 3600_000;
		t.fake.fitnessAge = 30.9;
		t.fake.override = () => undefined;
		const changed = await t.run();
		assert.equal(changed.steps.snapshots!.changed, 1);
		const ages = t.rows("SELECT payload FROM snapshot WHERE dataset = 'fitness_age' ORDER BY fetched_at").map((r) => JSON.parse(r.payload).fitnessAge);
		assert.deepEqual(ages, [31.5, 30.9], "both are kept, so the snapshots trace how it moves");
	});
});

describe("a snapshot answer that holds nothing", () => {
	for (const name of NAMES) {
		it(`${name}: an empty body, an empty list and an object without fields are an empty answer: nothing stored, counted, no failure`, async () => {
			const forms: [string, unknown][] = [["an empty body", null], ["an empty list", []], ["an object without fields", {}]];
			for (const [what, nothing] of forms) {
				// On an archive that has no snapshot yet.
				const t = setup();
				answer(t, name, nothing);
				const first = await t.run();
				assert.deepEqual(first.failedSteps, [], `${what} is an answer, not a failure`);
				assert.equal(first.errors, 0, what);
				assert.equal(first.steps.snapshots!.emptyAnswers, 1, `${what} is counted`);
				assert.equal(first.steps.snapshots!.written, 3, what);
				assert.equal(first.steps.snapshots!.note, undefined, what);
				assert.deepEqual(datasetsStored(t), NAMES.filter((n) => n !== name).sort(), `${what}: no row for it, the other three are stored`);
				assert.ok(t.logs.includes(`snapshots/${name}: empty answer, nothing stored`), `${what} is said in the log`);

				// And on one that has: the snapshot stored before stays the newest.
				answerAll(t);
				t.clock.t += HOUR;
				await t.run();
				const before = stored(t);
				assert.equal(before.length, 4, what);
				answer(t, name, nothing);
				t.clock.t += HOUR;
				const third = await t.run();
				assert.deepEqual(third.failedSteps, [], what);
				assert.equal(third.steps.snapshots!.emptyAnswers, 1, what);
				assert.deepEqual(stored(t), before, `${what}: no row was added`);
			}
		});
	}
});

describe("a snapshot answer that is not the endpoint's own", () => {
	for (const name of NAMES) {
		it(`${name}: stores no row, counts an error and fails the step with a note that names it; the snapshot stored before stays the newest and the other three are stored`, async () => {
			for (const [what, bad] of [...NOT_ITS_OWN, ...NEARLY[name]!]) {
				// On an archive that has no snapshot yet.
				const t = setup();
				answer(t, name, bad);
				const first = await t.run();
				assert.deepEqual(first.failedSteps, ["snapshots"], what);
				assert.equal(first.stoppedReason, undefined, what);
				assert.equal(first.steps.snapshots!.note, `unexpected answer shape, nothing stored: ${name}`, what);
				assert.equal(first.steps.snapshots!.errors, 1, `${what}: a refused answer is an error`);
				assert.equal(first.errors, 1, what);
				assert.equal(first.steps.snapshots!.requests, 4, `${what}: the other three are asked for all the same`);
				assert.equal(first.steps.snapshots!.written, 3, what);
				assert.equal(first.steps.snapshots!.emptyAnswers, undefined, `${what} is not an empty answer`);
				assert.deepEqual(datasetsStored(t), NAMES.filter((n) => n !== name).sort(), `${what}: no row for it, the other three are stored`);
				assert.ok(t.logs.some((l) => l.startsWith(`snapshots/${name}: unexpected answer shape (`) && l.endsWith("), nothing stored")), `${what} is said in the log`);
				assert.ok(t.logs.includes(`snapshots: unexpected answer shape, nothing stored: ${name}`), `${what}: and so is the note`);

				// Garmin answers properly, and then the same way again.
				answerAll(t);
				t.clock.t += HOUR;
				const second = await t.run();
				assert.deepEqual(second.failedSteps, [], what);
				assert.equal(second.steps.snapshots!.changed, 1, `${what}: the right answer is stored on the next run`);
				const before = stored(t);
				assert.deepEqual(before.map((r) => r.dataset), [...NAMES].sort(), what);
				answer(t, name, bad);
				t.clock.t += HOUR;
				const third = await t.run();
				assert.deepEqual(third.failedSteps, ["snapshots"], what);
				assert.equal(third.steps.snapshots!.note, `unexpected answer shape, nothing stored: ${name}`, what);
				assert.equal(third.steps.snapshots!.errors, 1, what);
				assert.equal(third.steps.snapshots!.written, 3, what);
				assert.deepEqual(stored(t), before, `${what}: no row was added, so the snapshot stored before is still the newest`);
			}
		});
	}

	it("the note names every snapshot refused, next to the ones that were not answered", async () => {
		const t = setup();
		t.fake.fail = (c) => (ASKS.hr_zones!(c.path) ? apiError(400, c.path) : undefined);
		t.fake.override = (c) => (ASKS.settings!(c.path) ? { value: "Service temporarily unavailable" } : ASKS.fitness_age!(c.path) ? { value: { error: "maintenance" } } : undefined);
		const s = await t.run();
		assert.deepEqual(s.failedSteps, ["snapshots"]);
		assert.equal(s.steps.snapshots!.note, "not answered: hr_zones; unexpected answer shape, nothing stored: settings, fitness_age");
		assert.equal(s.steps.snapshots!.errors, 3, "one failed request and two refused answers");
		assert.deepEqual(datasetsStored(t), ["activity_types"], "the one that was answered properly is stored");
	});

	it("a refused snapshot is still said when the run stops behind it", async () => {
		const t = setup();
		// The settings are refused, and the request behind them is told that the key is no good.
		answer(t, "settings", { error: "maintenance" });
		t.fake.fail = (c) => (ASKS.hr_zones!(c.path) ? apiError(401, c.path) : undefined);
		const s = await t.run();
		assert.equal(s.stoppedReason, "auth");
		assert.equal(s.steps.snapshots!.requests, 2, "the run stopped at the second request");
		assert.deepEqual(s.failedSteps, ["snapshots"]);
		assert.equal(s.steps.snapshots!.note, "unexpected answer shape, nothing stored: settings");
		assert.equal(s.steps.snapshots!.errors, 1);
	});

	it("a refused list of activity types leaves v_activities filing every activity by the list stored before", async () => {
		const only = ["snapshots", "activity_list"];
		const filed = (t: T) => t.rows("SELECT activity_id, type, family, sport FROM v_activities ORDER BY activity_id");
		for (const [what, bad] of [...NOT_ITS_OWN, ...NEARLY.activity_types!]) {
			const t = setup();
			t.fake.addActivity(101, "2026-11-20 18:15:00", { type: "road_biking" });
			t.fake.addActivity(102, "2026-11-22 07:00:00", { type: "strength_training" });
			t.fake.addActivity(103, "2026-11-24 19:00:00", { type: "running" });
			await t.run(only);
			const before = filed(t);
			assert.deepEqual(before, [
				{ activity_id: 101, type: "road_biking", family: "cycling", sport: "cycling" },
				{ activity_id: 102, type: "strength_training", family: "fitness_equipment", sport: "gym" },
				{ activity_id: 103, type: "running", family: "running", sport: "running" },
			]);
			answer(t, "activity_types", bad);
			t.clock.t += HOUR;
			const s = await t.run(only);
			assert.deepEqual(s.failedSteps, ["snapshots"], what);
			assert.equal(t.rows("SELECT 1 FROM snapshot WHERE dataset = 'activity_types'").length, 1, `${what} is not stored`);
			assert.deepEqual(filed(t), before, `${what}: every activity keeps its family and sport`);
		}
	});

	for (const p of PROFILES) {
		it(`refused settings leave the time zone as it was: today stays ${p.today} for a profile in ${p.zone}`, async () => {
			for (const [what, bad] of [...NOT_ITS_OWN, ...NEARLY.settings!]) {
				const t = setup();
				t.fake.timeZone = p.zone;
				const first = await t.run();
				assert.equal(first.today, p.today);
				assert.equal(getMeta(t.db, "time_zone"), p.zone);
				answer(t, "settings", bad);
				t.clock.t += HOUR;
				const mark = t.fake.calls.length;
				const s = await t.run();
				assert.deepEqual(s.failedSteps, ["snapshots"], what);
				assert.equal(getMeta(t.db, "time_zone"), p.zone, `${what}: the time zone stays`);
				assert.equal(s.today, p.today, `${what}: and today is still the profile's day`);
				assert.deepEqual(t.fake.calls.slice(mark).map((c) => c.path).filter(ASKS.fitness_age!), [`/fitnessage-service/fitnessage/v2/${p.today}`], `${what}: the fitness age is asked for that day`);
				assert.deepEqual(t.rows("SELECT payload FROM snapshot WHERE dataset = 'settings'").map((r) => JSON.parse(r.payload).timeZone), [p.zone], `${what}: the settings stored before are the only ones`);
			}
		});
	}
});

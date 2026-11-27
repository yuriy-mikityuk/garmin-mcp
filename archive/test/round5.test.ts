// What the fifth round (the fixes after the fourth review) changed in the engine, pinned
// rule by rule. The rules are in review5/changes.md of the round; in the sources they are
// src/sync.ts (MAX_ITEM_ANSWERS_IN_A_ROW, the rematch after the steps) and src/db.ts (insideFence).
//
// Ten answers in a row without the thing:
//   - a route that answers every file (or detail) with 404, with 403, with an empty body,
//     with something that is not a file (or the detail of another activity), or with these
//     in turn, gets ten requests in a run: the step ends there and the log says so;
//   - the ten are looks and errors, the loud ones among them are named and fail the step,
//     and the next runs ask for the rest, ten at a time;
//   - one that is stored between them starts the count again; an outage between them is
//     neither one of the ten nor a new start;
//   - the step that ends this way stops no other step; a budget below ten ends the run first;
//   - what was never asked for comes before what was asked before, so a new activity is
//     not held up behind ten that Garmin keeps refusing; a route that heals gives everything;
//   - quiet weekly looks count towards the ten like loud ones;
//   - where ten or more are refused for good, the older ones still come round (those down to a
//     look a week are asked for the one looked at longest ago first), and after ten in a row
//     whatever met an outage is still asked for.
//
// The twin of every Strava activity, said again at the end of a sync run:
//   - after a complete run, a run stopped by its budget, by a refused key, by throttling,
//     by failing requests, and a run limited to some steps;
//   - without a request; with one log line when rows changed and none when none did;
//   - when it cannot be done the run still ends as a run does, its row written, and the log
//     has one line about it;
//   - a sync changes the twin and the local start of a Strava activity and nothing else of
//     what an import stored.
//
// The fence (GARMIN_ARCHIVE_ONLY_UNDER):
//   - garmin.sqlite, files, export and sync.lock of a data folder are placed too: one that
//     is a link out of the fence is refused by openArchive, runSync and runImport, the
//     message names it and where it leads; links that stay inside and names that are not
//     there yet are let in; every command of the command line refuses such a folder too;
//   - a link whose target is not there yet is placed where it leads.
//
// The order inside the import command (the fence, then the file, then anything made) is
// pinned in test/imports-cli.test.ts and not again here.
//
// The same fake Garmin and the same clock as in the other files: time passes only when
// the code sleeps or a test moves the clock.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { exitCodeOf } from "../src/cli.ts";
import { activityDetailPath, activityFilePath, ALL_STEPS, DAY_DATASETS } from "../src/datasets.ts";
import { DB_FILE, freshness, insideFence, openArchive } from "../src/db.ts";
import { runImport } from "../src/imports.ts";
import type { GarminLike } from "../src/pacer.ts";
import { notGivenCounts, type RunSummary, runSync, type SyncOptions } from "../src/sync.ts";
import { addDays, sha256 } from "../src/util.ts";
import { _resetCachesForTests, GarminClient, TOKEN_PATH } from "../src/vendor/garmin.ts";
import { MemoryKV } from "../src/vendor/memory-kv.ts";
import { makeFit, makeGarminExport, makeStravaExport, type StravaRow, stravaDateRu } from "./export-kit.ts";
import { apiError, asFetch, type Call, FakeGarmin } from "./fake-garmin.ts";

/** Nothing here may reach the network. Whatever tried is counted, so a test can say that nothing did. */
let fetched = 0;
globalThis.fetch = () => {
	fetched++;
	return Promise.reject(new Error("tests do not talk to the network"));
};

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round5-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Local today in the fake's zone (Asia/Tashkent, UTC+5) at the clock every test starts with: 2026-11-26. */
const TODAY = "2026-11-26";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** The day n days before TODAY. */
const ago = (n: number) => addDays(TODAY, -n);
const iso = (ms: number) => new Date(ms).toISOString();
/** `n` numbers from `first` on. */
const ids = (first: number, n: number) => Array.from({ length: n }, (_, i) => first + i);

/** How Garmin answers for one activity's file or detail: with the thing, without it in one of four ways, or not at all. */
type Answer = "given" | "404" | "403" | "empty" | "wrong" | "500" | "offline";

/**
 * A temp archive, a fake Garmin and a clock that only moves when the code sleeps. `answers` says
 * how the fake answers single paths (see `say`); `importZip` imports an export built in memory.
 */
function setup(at = "2026-11-25T20:00:00Z") {
	const dir = tempDir();
	const inbox = tempDir();
	const db = openArchive(dir);
	cleanups.push(() => db.close());
	const clock = { t: Date.parse(at) };
	const fake = new FakeGarmin();
	const answers = new Map<string, Answer>();
	fake.fail = (c: Call) => {
		const a = answers.get(c.path);
		return a === "403" ? apiError(403, c.path) : a === "500" ? apiError(500, c.path) : a === "offline" ? new TypeError("fetch failed") : undefined;
	};
	fake.override = (c: Call) => (answers.get(c.path) === "empty" ? { value: null } : undefined);
	const logs: string[] = [];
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
			log: (l) => logs.push(l),
			...extra,
		});
	let n = 0;
	/** Imports a zip that lies outside the archive, at the bench's clock. */
	const importZip = (zip: Buffer, name = `export-${++n}.zip`) => {
		const file = join(inbox, name);
		writeFileSync(file, zip);
		return runImport({ db, dataDir: dir, file, now: () => new Date(clock.t) });
	};
	// Copies with an ordinary prototype, so rows compare equal to objects written out in a test.
	const rows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({ ...r }));
	const one = (sql: string, ...args: (string | number)[]) => ({ ...(db.prepare(sql).get(...args) as Record<string, any>) });
	return { dir, db, clock, fake, answers, logs, run, importZip, rows, one };
}
type Bench = ReturnType<typeof setup>;

// ---- D-1: ten answers in a row without the thing ----------------------------------------------

/** The two things kept per activity: where each is asked for, where its state is stored, and what the archive notes for each way Garmin has of not giving it. */
const KINDS = [
	{
		what: "file",
		step: "activity_files",
		path: activityFilePath,
		status: "file_status",
		looks: "file_attempts",
		fetched: "file_fetched_at",
		wrong: "something that is not a file",
		noted: { "404": 404, "403": 403, empty: 204, wrong: 415 },
	},
	{
		what: "detail",
		step: "activity_details",
		path: activityDetailPath,
		status: "detail_status",
		looks: "detail_attempts",
		fetched: "detail_fetched_at",
		wrong: "the detail of another activity",
		noted: { "404": 404, "403": 403, empty: 204, wrong: 422 },
	},
] as const;
type Kind = (typeof KINDS)[number];
const [FILE, DETAIL] = KINDS;

/** The ways Garmin has of answering without the thing. Each is one look at the item. */
const WAYS = ["404", "403", "empty", "wrong"] as const;
type Way = (typeof WAYS)[number];
const wayName = (k: Kind, way: Way) => ({ "404": "HTTP 404", "403": "HTTP 403", empty: "an empty body", wrong: k.wrong })[way];

/** A page that came in place of a file. */
const NOT_A_FILE = new TextEncoder().encode("<html>Service unavailable</html>");

/** From now on Garmin answers for the file (or the detail) of these activities in this way. */
function say(k: Kind, t: Bench, which: number[], answer: Answer) {
	for (const id of which) {
		t.answers.set(k.path(id), answer);
		if (k.what === "file") {
			if (answer === "404") t.fake.files.delete(id);
			else t.fake.files.set(id, answer === "empty" ? new Uint8Array() : answer === "wrong" ? NOT_A_FILE : new Uint8Array([0x50, 0x4b, 3, 4, id % 256]));
		} else if (answer === "404") t.fake.details.delete(id);
		else t.fake.details.set(id, { activityId: answer === "wrong" ? id + 1_000_000 : id, summaryDTO: { distance: 8126.4 } });
	}
}

/** `n` activities, one a day, each with its file and its detail: `first` is today's and so the first in line, the last the oldest. */
const many = (fake: FakeGarmin, n: number, first = 600) => {
	for (let i = 0; i < n; i++) fake.addActivity(first + i, `${ago(i)} 10:00:00`);
};

/** The activities whose file (or detail) was asked for since call number `from`, in the order asked. */
const askedFor = (k: Kind, t: Bench, from = 0) =>
	t.fake.calls.slice(from).flatMap((c) => {
		const id = Number(c.path.slice(c.path.lastIndexOf("/") + 1));
		return c.path === k.path(id) ? [id] : [];
	});
/** The activities whose file (or detail) is stored. */
const haveOf = (k: Kind, t: Bench) => t.rows(`SELECT activity_id FROM activity WHERE ${k.status} = 200 ORDER BY activity_id`).map((r) => r.activity_id as number);
/** What the archive notes about every activity's file (or detail): [activity, Garmin's last answer, answers without the thing]. */
const statesOf = (k: Kind, t: Bench) => t.rows(`SELECT activity_id, ${k.status} AS status, ${k.looks} AS looks FROM activity ORDER BY activity_id`).map((r) => [r.activity_id, r.status, r.looks]);
/** When that file (or detail) was last asked for. */
const lastAsked = (k: Kind, t: Bench, id: number) => Date.parse(t.one(`SELECT ${k.fetched} AS at FROM activity WHERE activity_id = ?`, id).at);
/** What a run says about the step: how many errors, whether it failed, and its note. */
const saidOf = (k: Kind, s: RunSummary) => ({ errors: s.steps[k.step]!.errors, failed: s.failedSteps, note: s.steps[k.step]!.note });
/** The step's note for activities whose file (or detail) was not given. */
const notGiven = (k: Kind, who: string) => `Garmin did not give the ${k.what} of ${who}; asked again later`;
/** The log line of a step that stops asking. */
const rowLine = (k: Kind) => `activity ${k.what}s: 10 answers in a row without the ${k.what}; the rest waits for the next run`;
/** Every log line that speaks of answers in a row. */
const rowLines = (t: Bench) => t.logs.filter((l) => l.includes("answers in a row"));
const nothingToSay = { errors: 0, failed: [], note: undefined };

describe("ten answers in a row without the thing end the files or details step for the run", () => {
	for (const k of KINDS) {
		const only = ["activity_list", k.step];
		const asked = (t: Bench, from = 0) => askedFor(k, t, from);

		for (const way of WAYS) {
			it(`a route that answers every ${k.what} with ${wayName(k, way)}: ten are asked for and the step ends there and says so; the ten are looks and errors and fail the step, and the next runs ask for the rest, ten at a time`, async () => {
				const t = setup();
				many(t.fake, 25);
				say(k, t, ids(600, 25), way);

				const first = await t.run({ only });
				assert.deepEqual(asked(t), ids(600, 10), "the ten newest, and no eleventh");
				assert.equal(first.steps[k.step]!.requests, 10);
				const note = notGiven(k, `10 activities: ${ids(600, 10).join(", ")}`);
				assert.deepEqual(saidOf(k, first), { errors: 10, failed: [k.step], note });
				assert.equal(first.stoppedReason, undefined, "the step ended, not the run");
				// The log: the tenth answer, then why the step stops asking, then the step's note.
				const tail = t.logs.slice(-3);
				assert.ok(tail[0]!.startsWith(`activity ${k.what} 609: `) && tail[0]!.endsWith(`; answer 1 without the ${k.what}, asked again on a later day`), tail[0]);
				assert.deepEqual(tail.slice(1), [rowLine(k), `${k.step}: ${note}`]);
				assert.deepEqual(rowLines(t), [rowLine(k)], "said once");
				// Ten looks, each with what Garmin answered; the other fifteen were not asked for and are still to fetch.
				assert.deepEqual(statesOf(k, t), [...ids(600, 10).map((id) => [id, k.noted[way], 1]), ...ids(610, 15).map((id) => [id, null, 0])]);
				assert.equal(first.pending[k.step], 15);

				// An hour later the ten of the first run are not due. The next ten are asked for, and the step ends the same way.
				t.clock.t += HOUR;
				let mark = t.fake.calls.length;
				const second = await t.run({ only });
				assert.deepEqual(asked(t, mark), ids(610, 10));
				assert.deepEqual(saidOf(k, second), { errors: 10, failed: [k.step], note: notGiven(k, `10 activities: ${ids(610, 10).join(", ")}`) });
				assert.equal(second.pending[k.step], 5);
				assert.deepEqual(rowLines(t), [rowLine(k), rowLine(k)]);

				// The third run has five left to ask for: fewer than ten, so the step ends by itself and nothing is said about a row.
				t.clock.t += HOUR;
				mark = t.fake.calls.length;
				const third = await t.run({ only });
				assert.deepEqual(asked(t, mark), ids(620, 5));
				assert.deepEqual(saidOf(k, third), { errors: 5, failed: [k.step], note: notGiven(k, "5 activities: 620, 621, 622, 623, 624") });
				assert.equal(third.pending[k.step], 0);
				assert.equal(rowLines(t).length, 2);
				assert.equal(notGivenCounts(t.db)[k.what === "file" ? "files" : "details"], 25, "all twenty-five were answered without it, and none is given up");

				// Nothing is due an hour later: a run that asks nothing has nothing to complain of.
				t.clock.t += HOUR;
				mark = t.fake.calls.length;
				assert.deepEqual(saidOf(k, await t.run({ only })), nothingToSay);
				assert.deepEqual(asked(t, mark), []);

				// Twenty hours after the last of them all twenty-five are due for their second look: again ten, the newest.
				t.clock.t = lastAsked(k, t, 624) + 20 * HOUR;
				mark = t.fake.calls.length;
				const nextDay = await t.run({ only });
				assert.deepEqual(asked(t, mark), ids(600, 10));
				assert.deepEqual(saidOf(k, nextDay), { errors: 10, failed: [k.step], note });
				assert.deepEqual(statesOf(k, t), [...ids(600, 10).map((id) => [id, k.noted[way], 2]), ...ids(610, 15).map((id) => [id, k.noted[way], 1])]);
			});
		}

		it(`the answers need not be alike: 404, 403, an empty body and ${k.wrong}, one after another, count together and the tenth ends the step`, async () => {
			const t = setup();
			many(t.fake, 14);
			for (const [i, id] of ids(600, 14).entries()) say(k, t, [id], WAYS[i % WAYS.length]!);
			const s = await t.run({ only });
			assert.deepEqual(asked(t), ids(600, 10));
			assert.deepEqual(statesOf(k, t), [...ids(600, 10).map((id, i) => [id, k.noted[WAYS[i % WAYS.length]!], 1]), ...ids(610, 4).map((id) => [id, null, 0])]);
			assert.deepEqual(saidOf(k, s), { errors: 10, failed: [k.step], note: notGiven(k, `10 activities: ${ids(600, 10).join(", ")}`) });
			assert.deepEqual(rowLines(t), [rowLine(k)]);
		});

		it(`a ${k.what} that is stored between them starts the count again: nine not given, one stored and nine more not given are all asked for, and nothing is said about a row`, async () => {
			const t = setup();
			many(t.fake, 21);
			// 609 stands between nine and nine; 619 and 620 behind them show that the step went on to its end.
			say(k, t, [...ids(600, 9), ...ids(610, 9)], "404");
			const s = await t.run({ only });
			assert.deepEqual(asked(t), ids(600, 21), "every one of them, to the oldest");
			assert.deepEqual(haveOf(k, t), [609, 619, 620]);
			assert.deepEqual(saidOf(k, s), { errors: 18, failed: [k.step], note: notGiven(k, "18 activities: 600, 601, 602, 603, 604, 605, 606, 607, 608, 610 and 8 more") });
			assert.deepEqual(rowLines(t), []);
			assert.equal(s.pending[k.step], 0);
		});

		it(`after a ${k.what} that is stored the count starts at nothing: nine, one stored, then ten more end the step at the tenth of those, and what lies behind it waits for the next run`, async () => {
			const t = setup();
			many(t.fake, 23);
			// Garmin has 609 and the three oldest. The three stand behind the row of ten.
			say(k, t, [...ids(600, 9), ...ids(610, 10)], "404");
			const s = await t.run({ only });
			assert.deepEqual(asked(t), ids(600, 20), "nineteen answers without it in this run, and the step ended on the tenth in a row");
			assert.deepEqual(haveOf(k, t), [609]);
			assert.deepEqual(saidOf(k, s), { errors: 19, failed: [k.step], note: notGiven(k, "19 activities: 600, 601, 602, 603, 604, 605, 606, 607, 608, 610 and 9 more") });
			assert.deepEqual(rowLines(t), [rowLine(k)]);
			assert.equal(s.pending[k.step], 3);

			t.clock.t += HOUR;
			const mark = t.fake.calls.length;
			assert.deepEqual(saidOf(k, await t.run({ only })), nothingToSay);
			assert.deepEqual(asked(t, mark), [620, 621, 622]);
			assert.deepEqual(haveOf(k, t), [609, 620, 621, 622]);
		});

		for (const [how, outage, status] of [["HTTP 500", "500", 500], ["a network failure", "offline", 0]] as const) {
			it(`an outage between them (${how}) is no answer about its ${k.what}: it is not one of the ten, and it does not start the count again`, async () => {
				const t = setup();
				many(t.fake, 14);
				say(k, t, ids(600, 14), "404");
				say(k, t, [605], outage);
				const s = await t.run({ only });
				// Five not given, the outage (tried twice, as every request that got no answer), five more: the tenth answer is 610's.
				assert.deepEqual(asked(t), [600, 601, 602, 603, 604, 605, 605, 606, 607, 608, 609, 610], "610 was asked for, so the outage was not the tenth; 611 was not, so the count did not start again");
				assert.deepEqual(statesOf(k, t), [...ids(600, 5).map((id) => [id, 404, 1]), [605, status, 0], ...ids(606, 5).map((id) => [id, 404, 1]), ...ids(611, 3).map((id) => [id, null, 0])]);
				// Eleven errors: the ten looks and the request that was not answered.
				assert.deepEqual(saidOf(k, s), { errors: 11, failed: [k.step], note: notGiven(k, "10 activities: 600, 601, 602, 603, 604, 606, 607, 608, 609, 610") });
				assert.deepEqual(rowLines(t), [rowLine(k)]);
				assert.equal(s.pending[k.step], 4, "the one that met the outage and the three never asked for");
			});
		}

		it(`${k.what}s never asked for come before those asked before, so a new activity is not held up behind ten that Garmin keeps refusing, older than all of them though it is`, async () => {
			const t = setup();
			many(t.fake, 12);
			say(k, t, ids(600, 12), "404");
			await t.run({ only });
			assert.deepEqual(asked(t), ids(600, 10), "the step ended at ten: 610 and 611 were not asked for");

			// The next day two more activities are there, tomorrow's and one from 40 days ago that reached Garmin late. Garmin has both in full.
			t.fake.addActivity(598, `${addDays(TODAY, 1)} 08:00:00`);
			t.fake.addActivity(650, `${ago(40)} 08:00:00`);
			t.clock.t += DAY;
			const mark = t.fake.calls.length;
			const s = await t.run({ only });
			assert.deepEqual(
				asked(t, mark),
				[598, 610, 611, 650, ...ids(600, 10)],
				"the four never asked for, the newest first; then the ten that are due for their second look, and at the tenth of those the step ends again",
			);
			assert.deepEqual(haveOf(k, t), [598, 650], "both new ones came in");
			assert.deepEqual(saidOf(k, s), { errors: 12, failed: [k.step], note: notGiven(k, "12 activities: 610, 611, 600, 601, 602, 603, 604, 605, 606, 607 and 2 more") });
			assert.deepEqual(rowLines(t), [rowLine(k), rowLine(k)]);
			assert.equal(s.pending[k.step], 0);
		});

		it(`a budget of nine ends the run before the tenth answer, and the nine are still named; a budget of ten lets the step end on its tenth answer, and the run is not stopped`, async () => {
			for (const [budget, stopped] of [[9, "budget"], [10, undefined]] as const) {
				const t = setup();
				many(t.fake, 14);
				say(k, t, ids(600, 14), "404");
				await t.run({ only: ["activity_list"] });
				const mark = t.fake.calls.length;
				const s = await t.run({ only: [k.step], budget });
				assert.deepEqual(asked(t, mark), ids(600, budget), `budget ${budget}`);
				assert.deepEqual([s.stoppedReason, s.requests], [stopped, budget], `budget ${budget}`);
				assert.deepEqual(saidOf(k, s), { errors: budget, failed: [k.step], note: notGiven(k, `${budget} activities: ${ids(600, budget).join(", ")}`) });
				assert.deepEqual(rowLines(t), budget === 10 ? [rowLine(k)] : [], `budget ${budget}`);
			}
		});

		it(`after the route heals everything comes in: the ${k.what}s never asked for with the next run, the others when their next look is due, and none of them ends the step`, async () => {
			const t = setup();
			many(t.fake, 25);
			say(k, t, ids(600, 25), "404");
			await t.run({ only });
			t.clock.t += HOUR;
			await t.run({ only });
			assert.deepEqual(asked(t), ids(600, 20), "two runs, ten each");

			say(k, t, ids(600, 25), "given");
			t.clock.t += HOUR;
			let mark = t.fake.calls.length;
			const third = await t.run({ only });
			assert.deepEqual(asked(t, mark), ids(620, 5));
			assert.deepEqual(haveOf(k, t), ids(620, 5));
			assert.deepEqual(saidOf(k, third), nothingToSay);

			// Twenty hours after the second run's looks all twenty are due, and each look stores the thing.
			t.clock.t = lastAsked(k, t, 619) + 20 * HOUR;
			mark = t.fake.calls.length;
			const fourth = await t.run({ only });
			assert.deepEqual(asked(t, mark), ids(600, 20), "all twenty in one run: stored ones do not count towards the ten");
			assert.deepEqual(haveOf(k, t), ids(600, 25));
			assert.deepEqual(saidOf(k, fourth), nothingToSay);
			assert.equal(fourth.pending[k.step], 0);
			assert.deepEqual(notGivenCounts(t.db), { files: 0, details: 0 });
			assert.deepEqual(statesOf(k, t), [...ids(600, 20).map((id) => [id, 200, 1]), ...ids(620, 5).map((id) => [id, 200, 0])], "the look each of the twenty had stays counted");
			assert.equal(rowLines(t).length, 2, "nothing more was said about a row");
		});

		it(`quiet weekly looks count towards the ten like loud ones: they are errors and are not named, the loud ones among them are named and fail the step; ten quiet ones end the step and it does not fail`, async () => {
			/** Twelve activities whose ${k.what} Garmin answered without it eight days ago: the `loud` newest of them once, the others three times already. */
			const eightDaysOn = async (loud: number) => {
				const t = setup();
				many(t.fake, 12);
				say(k, t, ids(600, 12), "404");
				await t.run({ only: ["activity_list"] });
				const mark = t.db.prepare(`UPDATE activity SET ${k.status} = 404, ${k.looks} = ?, ${k.fetched} = ? WHERE activity_id = ?`);
				for (const [i, id] of ids(600, 12).entries()) mark.run(i < loud ? 1 : 3, iso(t.clock.t - 8 * DAY), id);
				const from = t.fake.calls.length;
				const s = await t.run({ only: [k.step] });
				return { t, s, asked: asked(t, from) };
			};

			// Six loud ones (their second look) and six quiet ones (their fourth): the ten newest are asked for, four of them quiet.
			const mixed = await eightDaysOn(6);
			assert.deepEqual(mixed.asked, ids(600, 10));
			assert.deepEqual(saidOf(k, mixed.s), { errors: 10, failed: [k.step], note: notGiven(k, "6 activities: 600, 601, 602, 603, 604, 605") });
			assert.deepEqual(rowLines(mixed.t), [rowLine(k)]);
			assert.deepEqual(statesOf(k, mixed.t), [...ids(600, 6).map((id) => [id, 404, 2]), ...ids(606, 4).map((id) => [id, 404, 4]), [610, 404, 3], [611, 404, 3]]);
			assert.ok(mixed.t.logs.includes(`activity ${k.what} 609: ${k.what === "file" ? "Garmin has no file for it" : "Garmin says there is no such activity"} (HTTP 404); answer 4 without the ${k.what}, asked again once a week`), "the tenth was a quiet look");
			assert.deepEqual([exitCodeOf(mixed.s), freshness(mixed.t.db, new Date(mixed.t.clock.t)).lastRunProblem], [1, `these steps failed: ${k.step}`]);

			// All twelve down to a look a week: ten are asked for, counted and logged, and the run is a good one.
			const quiet = await eightDaysOn(0);
			assert.deepEqual(quiet.asked, ids(600, 10));
			assert.deepEqual(saidOf(k, quiet.s), { errors: 10, failed: [], note: undefined });
			assert.deepEqual(rowLines(quiet.t), [rowLine(k)]);
			assert.deepEqual(statesOf(k, quiet.t), [...ids(600, 10).map((id) => [id, 404, 4]), [610, 404, 3], [611, 404, 3]]);
			assert.deepEqual([exitCodeOf(quiet.s), freshness(quiet.t.db, new Date(quiet.t.clock.t)).lastRunProblem], [0, undefined]);
		});
	}

	// Ten in a row end the step, and those asked for first are the newest that Garmin refused. Where ten or
	// more are refused for good, whatever stands behind them in the order never has its turn (SOURCE DEFECT 2 in
	// review5/tests-engine.md). The two rules below are the notes' own: nothing is given up for good, and
	// what met an outage is asked again.
	for (const k of KINDS) {
		/** Ninety activities whose ${k.what} Garmin refuses for good and has refused three times already, the last time eight days ago; `also` is listed with them and was never asked for. */
		const ninetyRefused = async (also: (t: Bench) => void = () => {}) => {
			const t = setup();
			many(t.fake, 90);
			say(k, t, ids(600, 90), "404");
			also(t);
			await t.run({ only: ["activity_list"] });
			t.db.prepare(`UPDATE activity SET ${k.status} = 404, ${k.looks} = 3, ${k.fetched} = ? WHERE activity_id >= 600`).run(iso(t.clock.t - 8 * DAY));
			return t;
		};
		/** One run of the step a day, at the same time of day: what each run asked for. `before(day)` runs first. */
		const daily = async (t: Bench, days: number, before: (day: number) => void = () => {}) => {
			const start = t.clock.t;
			const asked: number[][] = [];
			for (let day = 1; day <= days; day++) {
				before(day);
				const mark = t.fake.calls.length;
				await t.run({ only: [k.step] });
				asked.push(askedFor(k, t, mark));
				t.clock.t = start + day * DAY;
			}
			return asked;
		};

		it(`however many ${k.what}s Garmin keeps refusing, none is passed over for good: of ninety that are down to a look a week, forty daily runs look at every one, and the oldest, which Garmin has from the tenth day on, comes in`, async () => {
			const t = await ninetyRefused();
			const asked = await daily(t, 40, (day) => {
				if (day === 10) say(k, t, [689], "given");
			});
			const lookedAt = new Set(asked.flat());
			assert.deepEqual(ids(600, 90).filter((id) => !lookedAt.has(id)), [], "these were never asked for again");
			assert.deepEqual(haveOf(k, t), [689]);
		});

		it(`a ${k.what} whose first request met an outage is asked for again on the next run, also while Garmin keeps refusing ninety others`, async () => {
			// A new activity, listed with the ninety. Garmin is down for it on the first day only.
			const t = await ninetyRefused((bench) => {
				bench.fake.addActivity(500, `${addDays(TODAY, 1)} 08:00:00`);
				say(k, bench, [500], "500");
			});
			const asked = await daily(t, 3, (day) => {
				if (day === 2) say(k, t, [500], "given");
			});
			assert.deepEqual(asked[0]!.slice(0, 2), [500, 500], "the first day: tried and retried, before anything else");
			assert.ok(asked[1]!.includes(500), `the second day asked for ${asked[1]!.join(", ")}`);
			assert.deepEqual(haveOf(k, t), [500]);
		});
	}

	for (const broken of [[FILE], [DETAIL], [FILE, DETAIL]]) {
		const routes = broken.map((k) => `${k.what}s`).join(" and of ");
		it(`a complete run in which the route of ${routes} answers 404 for everything: ten requests go to it, and the steps beside and after it do all of their work`, async () => {
			const t = setup();
			for (let i = 0; i < 10; i++) t.fake.addDay(ago(i));
			many(t.fake, 12);
			for (const k of broken) say(k, t, ids(600, 12), "404");
			const s = await t.run();
			assert.equal(s.stoppedReason, undefined);
			assert.deepEqual(Object.keys(s.steps), ALL_STEPS, "every step ran");
			assert.deepEqual(s.failedSteps, broken.map((k) => k.step));
			for (const k of KINDS) {
				const step = s.steps[k.step]!;
				if (broken.includes(k)) {
					assert.deepEqual(askedFor(k, t), ids(600, 10), `${k.what}s: ten, each with its own count`);
					assert.deepEqual([step.requests, step.written, step.errors], [10, 0, 10], k.step);
				} else {
					assert.deepEqual(haveOf(k, t), ids(600, 12), `every ${k.what} came in`);
					assert.deepEqual([step.requests, step.written, step.errors], [12, 12, 0], k.step);
				}
			}
			// The steps behind them: each of the ten days with data was asked for and stored.
			for (const ds of DAY_DATASETS) assert.deepEqual([s.steps[ds.name]!.requests, s.steps[ds.name]!.written, s.steps[ds.name]!.errors], [10, 10, 0], ds.name);
			assert.equal(s.errors, 10 * broken.length);
			assert.equal(rowLines(t).length, broken.length);
			assert.equal(exitCodeOf(s), 1, "the owner hears of it");
		});
	}
});

// ---- I-3: the twin of every Strava activity is said again at the end of a run -----------------

/** Strava's Russian wording of a moment written "YYYY-MM-DD HH:MM:SS" (UTC). */
const ru = (gmt: string) => stravaDateRu(`${gmt.replace(" ", "T")}Z`);

/** Three workouts in Garmin's list. The fake gives the start it is told as the local and as the GMT one; each lasts 3690.5 s. */
function garminList(fake: FakeGarmin) {
	fake.addActivity(101, "2026-11-20 13:07:09");
	fake.addActivity(102, "2026-11-21 07:00:00");
	fake.addActivity(103, "2026-11-22 06:00:00", { type: "road_biking", name: "Ride" });
}
/**
 * Strava's list. 9001 starts in the very second 101 does. 9002 is a run that starts ten minutes into
 * the run 102 and lasts an hour: the same workout recorded twice. 9003 is from before the watch.
 */
const STRAVA: StravaRow[] = [
	{ id: 9001, date: ru("2026-11-20 13:07:09"), type: "Забег", file: "activities/9001.gpx" },
	{ id: 9002, date: ru("2026-11-21 07:10:00"), type: "Забег", elapsedSeconds: 3600 },
	{ id: 9003, date: ru("2026-10-01 06:00:00") },
];
const stravaZip = () => makeStravaExport(STRAVA, { "activities/9001.gpx": '<?xml version="1.0"?><gpx><metadata><time>2026-11-20T13:07:09Z</time></metadata></gpx>' });

/** Every Strava activity as a run may change it: [id, start on the profile's clock, its twin at Garmin, how the twin was found]. */
const twins = (t: Bench) => t.rows("SELECT strava_id, start_local, garmin_activity_id, garmin_match FROM strava_activity ORDER BY strava_id").map((r) => [r.strava_id, r.start_local, r.garmin_activity_id, r.garmin_match]);
/** As an import leaves them when no sync has run yet: no twin, and the start on the UTC clock for want of the profile's zone. */
const UNMATCHED = [
	[9001, "2026-11-20 13:07:09", null, null],
	[9002, "2026-11-21 07:10:00", null, null],
	[9003, "2026-10-01 06:00:00", null, null],
];
/** As they are by Garmin's list and the profile's zone (Asia/Tashkent, five hours ahead). */
const MATCHED = [
	[9001, "2026-11-20 18:07:09", 101, "same_start"],
	[9002, "2026-11-21 12:10:00", 102, "overlap"],
	[9003, "2026-10-01 11:00:00", null, null],
];
/** What the log says when a run changed rows of Strava's list. */
const matchedAgain = (n: number) => `Strava's list: ${n} activities matched again with Garmin's list as it is now`;
/** Every log line about Strava's list. */
const stravaLines = (lines: string[]) => lines.filter((l) => l.includes("Strava"));
/** Makes the twins what they were before any sync, as a version that did not say them again would have left them. */
const forgetTwins = (t: Bench) => t.db.exec("UPDATE strava_activity SET garmin_activity_id = NULL, garmin_match = NULL, start_local = start_gmt");

describe("the twin of every Strava activity is said again at the end of a sync run", () => {
	it("after a complete run: Strava's list, imported before Garmin's was known, has its twins and its local starts; one log line says how many rows changed, and it is the last thing the run says", async () => {
		const t = setup();
		garminList(t.fake);
		t.importZip(stravaZip());
		assert.deepEqual(twins(t), UNMATCHED);
		assert.equal(t.one("SELECT count(*) AS n FROM v_all_activities").n, 3, "three workouts, all Strava's");

		const s = await t.run();
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason], [0, [], undefined]);
		assert.deepEqual(twins(t), MATCHED);
		assert.deepEqual(stravaLines(t.logs), [matchedAgain(3)]);
		assert.equal(t.logs.at(-1), matchedAgain(3));
		// Every workout once: Garmin's three, and the one only Strava has.
		assert.deepEqual(
			t.rows("SELECT source, id, strava_id FROM v_all_activities ORDER BY source, id").map((r) => [r.source, r.id, r.strava_id]),
			[["garmin", 101, 9001], ["garmin", 102, 9002], ["garmin", 103, null], ["strava", 9003, 9003]],
		);
	});

	it("when nothing changed it logs nothing: not on the run after, not on an archive whose import found the twins itself, not on an archive without Strava's list", async () => {
		const t = setup();
		garminList(t.fake);
		t.importZip(stravaZip());
		await t.run();
		t.clock.t += HOUR;
		let mark = t.logs.length;
		await t.run();
		assert.deepEqual(twins(t), MATCHED);
		assert.deepEqual(stravaLines(t.logs.slice(mark)), [], "the run after");
		// Limited and stopped runs have nothing to say either.
		t.clock.t += HOUR;
		mark = t.logs.length;
		await t.run({ only: ["activity_list"] });
		assert.equal((await t.run({ budget: 2 })).stoppedReason, "budget");
		assert.deepEqual(stravaLines(t.logs.slice(mark)), []);

		const syncedFirst = setup();
		garminList(syncedFirst.fake);
		await syncedFirst.run();
		syncedFirst.importZip(stravaZip());
		assert.deepEqual(twins(syncedFirst), MATCHED, "an import after the sync says them itself");
		syncedFirst.clock.t += HOUR;
		await syncedFirst.run();
		assert.deepEqual(stravaLines(syncedFirst.logs), []);

		const none = setup();
		garminList(none.fake);
		await none.run();
		assert.deepEqual(stravaLines(none.logs), []);
	});

	it("a Garmin activity that is listed later is its Strava twin's from that run on: one row changes, and the line says one", async () => {
		const t = setup();
		garminList(t.fake);
		t.importZip(stravaZip());
		await t.run();
		// The watch's recording of the October workout reaches Garmin late: it starts two seconds after Strava's.
		t.fake.addActivity(104, "2026-10-01 06:00:02");
		t.clock.t += HOUR;
		const mark = t.logs.length;
		await t.run();
		assert.deepEqual(twins(t), [...MATCHED.slice(0, 2), [9003, "2026-10-01 11:00:00", 104, "same_start"]]);
		const said = stravaLines(t.logs.slice(mark));
		assert.equal(said.length, 1, said.join("\n"));
		assert.match(said[0]!, /^Strava's list: 1 activit(y|ies) matched again with Garmin's list as it is now$/);
		assert.equal(t.one("SELECT count(*) AS n FROM v_all_activities WHERE source = 'strava'").n, 0, "no workout is Strava's alone any more");
	});

	it("after a run stopped by its budget: what the run had stored of Garmin's list when it stopped is what Strava's list is matched by", async () => {
		const t = setup();
		garminList(t.fake);
		t.importZip(stravaZip());
		// Four snapshots and the one page of the list. The request that would have found the list's end is not made.
		const s = await t.run({ budget: 5 });
		assert.deepEqual([s.stoppedReason, s.requests, exitCodeOf(s)], ["budget", 5, 0]);
		assert.equal(t.one("SELECT count(*) AS n FROM activity").n, 3);
		assert.deepEqual(twins(t), MATCHED);
		assert.deepEqual(t.logs.slice(-2).map((l) => l.replace(/ \(.*/, "")), ["stopped: budget", matchedAgain(3)], "the stop is said first, then the rows that changed");
	});

	it("after a run stopped by a refused key (the auth stop, exit code 2) in the middle of its work: the list it stored before that counts", async () => {
		const t = setup();
		garminList(t.fake);
		t.importZip(stravaZip());
		// The key is refused at the first request after the list of activities.
		t.fake.fail = (c: Call) => (c.path === "/usersummary-service/v2/dailysummaries" ? apiError(401, c.path) : undefined);
		const s = await t.run();
		assert.deepEqual([s.stoppedReason, exitCodeOf(s)], ["auth", 2]);
		assert.deepEqual(Object.keys(s.steps), ["snapshots", "activity_list", "daily_summary"]);
		assert.deepEqual(twins(t), MATCHED);
		assert.deepEqual(t.logs.slice(-2).map((l) => l.replace(/ \(.*/, "")), ["stopped: auth", matchedAgain(3)]);
		assert.deepEqual(t.one("SELECT stopped_reason, finished_at IS NOT NULL AS finished FROM run WHERE id = ?", s.runId), { stopped_reason: "auth", finished: 1 });
	});

	for (const [what, status, reason, code, requests] of [
		["a refused key (HTTP 401)", 401, "auth", 2, 1],
		["Garmin throttling the key (HTTP 429, twice)", 429, "rate_limited", 1, 2],
		["requests that keep failing (HTTP 500)", 500, "too_many_failures", 1, 10],
	] as const) {
		it(`after a run stopped by ${what} before it stored anything: twins that were left wrong, by hand or by a version that did not say them again, are put right all the same`, async () => {
			const t = setup();
			garminList(t.fake);
			await t.run();
			t.importZip(stravaZip());
			assert.deepEqual(twins(t), MATCHED);
			forgetTwins(t);
			assert.deepEqual(twins(t), UNMATCHED);

			t.fake.fail = (c: Call) => apiError(status, c.path);
			t.clock.t += HOUR;
			const mark = t.logs.length;
			const s = await t.run();
			assert.deepEqual([s.stoppedReason, exitCodeOf(s), s.requests], [reason, code, requests]);
			assert.equal(Object.values(s.steps).reduce((n, step) => n + step.written, 0), 0, "the run itself stored nothing");
			assert.deepEqual(twins(t), MATCHED);
			const said = t.logs.slice(mark);
			assert.deepEqual(said.slice(-2).map((l) => l.replace(/ \(.*/, "")), [`stopped: ${reason}`, matchedAgain(3)]);
			assert.deepEqual(t.one("SELECT stopped_reason, finished_at IS NOT NULL AS finished FROM run WHERE id = ?", s.runId), { stopped_reason: reason, finished: 1 });
		});
	}

	it("after a run whose key Garmin refused at the token exchange, through the real client (the daily job's exit code 2): no data request was sent, and the twins are said again all the same", async () => {
		const t = setup();
		garminList(t.fake);
		await t.run();
		t.importZip(stravaZip());
		forgetTwins(t);
		// The client the command line builds, in front of a network that refuses the key.
		const http: string[] = [];
		const net = asFetch(t.fake, { tokenStatus: () => 403 });
		_resetCachesForTests();
		const client = new GarminClient({
			apiKey: "GCDC_a-key-for-the-fake-only",
			kv: new MemoryKV(),
			fetch: (input, init) => {
				http.push(new URL(String(input)).pathname);
				return net.fetch(input, init);
			},
		}) as GarminLike;
		t.clock.t += HOUR;
		const asked = t.fake.calls.length;
		const s = await t.run({ client });
		assert.deepEqual([s.stoppedReason, exitCodeOf(s)], ["auth", 2]);
		assert.deepEqual(http, [TOKEN_PATH], "the exchange, and nothing after it");
		assert.equal(t.fake.calls.length, asked, "the account was not asked for anything");
		assert.deepEqual(twins(t), MATCHED);
		assert.deepEqual(stravaLines(t.logs), [matchedAgain(3)]);
	});

	it("after a run limited to some steps, with what that run left: Garmin's list alone gives the twins, the profile alone the local starts", async () => {
		const listOnly = setup();
		garminList(listOnly.fake);
		listOnly.importZip(stravaZip());
		await listOnly.run({ only: ["activity_list"] });
		assert.deepEqual(twins(listOnly), [
			[9001, "2026-11-20 13:07:09", 101, "same_start"],
			[9002, "2026-11-21 07:10:00", 102, "overlap"],
			[9003, "2026-10-01 06:00:00", null, null],
		]);
		assert.deepEqual(stravaLines(listOnly.logs), [matchedAgain(2)], "the two rows that have a twin, and not the third");

		const profileOnly = setup();
		garminList(profileOnly.fake);
		profileOnly.importZip(stravaZip());
		await profileOnly.run({ only: ["snapshots"] });
		assert.deepEqual(twins(profileOnly), MATCHED.map(([id, local]) => [id, local, null, null]));
		assert.deepEqual(stravaLines(profileOnly.logs), [matchedAgain(3)]);

		// A step that touches neither still ends with it: twins left wrong are put right by a run of the files alone.
		forgetTwins(listOnly);
		const mark = listOnly.fake.calls.length;
		const s = await listOnly.run({ only: ["activity_files"] });
		assert.deepEqual([Object.keys(s.steps), listOnly.fake.calls.length - mark], [["activity_files"], 3]);
		assert.deepEqual(twins(listOnly).map((r) => r.slice(2)), [[101, "same_start"], [102, "overlap"], [null, null]]);
	});

	it("it asks Garmin nothing: a run on an archive with Strava's list sends the very requests a run on one without it sends, and nothing goes past the client", async () => {
		const withList = setup();
		const without = setup();
		for (const t of [withList, without]) {
			for (let i = 0; i < 3; i++) t.fake.addDay(ago(i));
			garminList(t.fake);
		}
		withList.importZip(stravaZip());
		const before = fetched;
		const a = await withList.run();
		const b = await without.run();
		assert.deepEqual(twins(withList), MATCHED, "the twins were said again");
		assert.ok(a.requests > 20, "a run that asked for a good deal");
		assert.deepEqual(withList.fake.calls, without.fake.calls, "the same requests in the same order");
		assert.deepEqual([a.requests, b.requests], [withList.fake.calls.length, without.fake.calls.length]);

		// The same for a run that finds twins to put right and has nothing else to do.
		forgetTwins(withList);
		for (const t of [withList, without]) t.clock.t += HOUR;
		const marks = [withList.fake.calls.length, without.fake.calls.length];
		await withList.run();
		await without.run();
		assert.deepEqual(twins(withList), MATCHED);
		assert.deepEqual(withList.fake.calls.slice(marks[0]), without.fake.calls.slice(marks[1]));
		assert.equal(fetched, before, "nothing tried the network itself");
	});

	it("when a row of Strava's list cannot be read (its start is not a time) the run still ends as a run does: summary, run row and exit code; the log has one line about it; and the run after the row is mended says the twins", async () => {
		const t = setup();
		garminList(t.fake);
		t.importZip(stravaZip());
		t.db.prepare("UPDATE strava_activity SET start_gmt = 'not a time' WHERE strava_id = 9002").run();

		const s = await t.run();
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason, exitCodeOf(s)], [0, [], undefined, 0]);
		assert.deepEqual(Object.keys(s.steps), ALL_STEPS);
		const said = stravaLines(t.logs);
		assert.equal(said.length, 1, said.join("\n"));
		assert.match(said[0]!, /^Strava's list could not be matched again with Garmin's: \S/);
		assert.equal(t.logs.at(-1), said[0]);
		assert.equal(t.db.isTransaction, false, "no transaction is left open behind the failure");
		// What the run wrote is in the file: another connection sees the finished run and what it fetched.
		const reader = openArchive(t.dir, { readOnly: true });
		try {
			const row = reader.prepare("SELECT finished_at, requests, errors, stopped_reason, summary_json FROM run WHERE id = ?").get(s.runId) as Record<string, any>;
			assert.deepEqual([row.finished_at, row.requests, row.errors, row.stopped_reason], [s.finishedAt, s.requests, 0, null]);
			const summary = JSON.parse(row.summary_json) as { steps: Record<string, unknown>; failedSteps: string[]; only: unknown };
			assert.deepEqual([Object.keys(summary.steps), summary.failedSteps, summary.only], [ALL_STEPS, [], null]);
			assert.equal((reader.prepare("SELECT count(*) AS n FROM activity WHERE file_status = 200 AND detail_status = 200").get() as { n: number }).n, 3);
			assert.deepEqual({ ...(reader.prepare("SELECT start_gmt, garmin_activity_id FROM strava_activity WHERE strava_id = 9002").get() as object) }, { start_gmt: "not a time", garmin_activity_id: null }, "the row that could not be read is as it was");
		} finally {
			reader.close();
		}
		assert.equal(freshness(t.db, new Date(t.clock.t)).warning, undefined, "a good run, by the archive's own judgement");

		// Every run says so until the row is in order; the one after that says the twins.
		t.clock.t += HOUR;
		await t.run();
		assert.equal(stravaLines(t.logs).length, 2);
		t.db.prepare("UPDATE strava_activity SET start_gmt = '2026-11-21 07:10:00' WHERE strava_id = 9002").run();
		t.clock.t += HOUR;
		await t.run();
		assert.deepEqual(twins(t), MATCHED);
		assert.deepEqual(stravaLines(t.logs).slice(2), [matchedAgain(3)]);
	});

	it("when Strava's list is not there at all (the table dropped from a hand-made archive) the run still ends as a run does, and the log has one line about it", async () => {
		const t = setup();
		for (let i = 0; i < 3; i++) t.fake.addDay(ago(i));
		garminList(t.fake);
		t.db.exec("DROP TABLE strava_activity");
		const s = await t.run();
		assert.deepEqual([s.errors, s.failedSteps, s.stoppedReason, exitCodeOf(s)], [0, [], undefined, 0]);
		assert.deepEqual(Object.keys(s.steps), ALL_STEPS);
		const said = stravaLines(t.logs);
		assert.equal(said.length, 1, said.join("\n"));
		assert.match(said[0]!, /^Strava's list could not be matched again with Garmin's: .*no such table: strava_activity/);
		assert.equal(t.db.isTransaction, false);
		const row = t.one("SELECT finished_at, requests, errors, stopped_reason FROM run WHERE id = ?", s.runId);
		assert.deepEqual(row, { finished_at: s.finishedAt, requests: s.requests, errors: 0, stopped_reason: null });
		assert.equal(t.one("SELECT count(*) AS n FROM day_data WHERE payload IS NOT NULL").n > 0, true, "the steps did their work");
		assert.equal(freshness(t.db, new Date(t.clock.t)).warning, undefined);
	});

	it("a sync changes the twin and the local start of a Strava activity and nothing else of what an import stored: every other column, every other table and the kept copies are what they were", async () => {
		const t = setup();
		for (let i = 0; i < 3; i++) t.fake.addDay(ago(i));
		garminList(t.fake);
		t.importZip(
			makeGarminExport({
				trainingHistory: [{ calendarDate: "2026-11-20", timestamp: "2026-11-20T05:00:00.0", trainingStatus: "PRODUCTIVE" }],
				uds: [{ calendarDate: "2026-11-20", totalSteps: 8000 }],
				activities: [{ activityId: 101, startTimeGmt: Date.parse("2026-11-20T13:07:09Z") }],
				uploaded: { "1.fit": makeFit(4, Date.parse("2026-11-20T13:07:09Z"), 1), "2.fit": makeFit(32, Date.parse("2026-11-21T00:00:00Z"), 2) },
			}),
		);
		t.importZip(stravaZip());

		/** The tables that are not the sync's own. */
		const importTables = t
			.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
			.map((r) => r.name as string)
			.filter((name) => !["day_data", "activity", "snapshot", "run", "meta"].includes(name));
		assert.deepEqual(importTables, ["export_file", "export_record", "import_run", "strava_activity"]);
		const MAY_CHANGE = ["start_local", "garmin_activity_id", "garmin_match"];
		/** Every row of every table of the import, without the three columns a sync says again. */
		const dump = () =>
			Object.fromEntries(
				importTables.map((table) => {
					const columns = t.rows(`PRAGMA table_info(${table})`).map((c) => c.name as string).filter((c) => table !== "strava_activity" || !MAY_CHANGE.includes(c));
					return [table, t.rows(`SELECT ${columns.join(", ")} FROM ${table} ORDER BY ${columns.join(", ")}`)];
				}),
			);
		/** The exports kept in the data folder: name and content. */
		const kept = () => readdirSync(join(t.dir, "export")).sort().map((name) => [name, sha256(readFileSync(join(t.dir, "export", name)))]);
		const before = dump();
		const keptBefore = kept();
		assert.deepEqual([before.import_run!.length, before.strava_activity!.length, keptBefore.length], [2, 3, 2]);
		assert.ok(before.export_record!.length >= 4 && before.export_file!.length >= 3, "records and files of both exports");
		assert.ok(Object.keys(before.strava_activity![0]!).length >= 11 && !("start_local" in before.strava_activity![0]!));
		assert.deepEqual(twins(t), UNMATCHED);

		// A complete run, which does say the twins again; then a limited one, one stopped by its budget and one refused.
		await t.run();
		assert.deepEqual(twins(t), MATCHED, "the run changed what it may change");
		assert.deepEqual(dump(), before);
		t.fake.addActivity(104, "2026-10-01 06:00:02");
		t.clock.t += DAY;
		await t.run({ only: ["activity_list", "activity_files"] });
		assert.equal(twins(t)[2]![2], 104);
		assert.equal((await t.run({ budget: 3 })).stoppedReason, "budget");
		t.fake.fail = (c: Call) => apiError(401, c.path);
		assert.equal((await t.run()).stoppedReason, "auth");
		assert.deepEqual(dump(), before);
		assert.deepEqual(kept(), keptBefore);
	});
});

// ---- D-3: the fence also places what the program writes in the data folder --------------------

/** Runs `body` with the fence set to `fence`, and puts the variable back. */
async function fenced(fence: string, body: () => void | Promise<void>) {
	const saved = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
	try {
		process.env.GARMIN_ARCHIVE_ONLY_UNDER = fence;
		await body();
	} finally {
		if (saved === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		else process.env.GARMIN_ARCHIVE_ONLY_UNDER = saved;
	}
}

/** What the program makes in its data folder: the database, the folder of downloaded files, the folder of kept exports, the lock. */
const PLACED = [
	{ name: DB_FILE, folder: false },
	{ name: "files", folder: true },
	{ name: "export", folder: true },
	{ name: "sync.lock", folder: false },
];

/** Everything below a folder: each path with the hash of its content, or what else it is. */
const holds = (dir: string) =>
	(readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
		const stat = lstatSync(join(dir, name));
		return [name, stat.isFile() ? sha256(readFileSync(join(dir, name))) : stat.isSymbolicLink() ? "link" : "folder"];
	});

/** A sync of the fake account into `dataDir` with a clock of its own. */
const syncInto = (db: ReturnType<typeof openArchive>, dataDir: string, fake: FakeGarmin) => {
	const clock = { t: Date.parse("2026-11-25T20:00:00Z") };
	return runSync({ db, client: fake, dataDir, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms), minIntervalMs: 1, budget: 10_000 });
};

describe("the fence places the database, the files, the kept exports and the lock of a data folder", () => {
	for (const { name, folder } of PLACED) {
		it(`a data folder under the fence whose ${name} is a link that leads out is refused by openArchive, runSync and runImport: the message names the link and where it leads, Garmin is not asked, and nothing is written on either side`, async () => {
			const base = tempDir();
			const fence = join(base, "fence");
			const outside = join(base, "outside");
			const dataDir = join(fence, "below");
			mkdirSync(dataDir, { recursive: true });
			// Outside the fence: an archive of its own, with a folder and a lock beside it. The link leads to one of them.
			openArchive(outside).close();
			mkdirSync(join(outside, "folder"));
			writeFileSync(join(outside, "other.lock"), "4242 Thu Jan 1 00:00:00 1970");
			const target = join(outside, folder ? "folder" : name === DB_FILE ? DB_FILE : "other.lock");
			symlinkSync(target, join(dataDir, name));
			const outsideBefore = holds(outside);

			// The two that are handed a database get one that lies inside the fence: only the folder is wrong.
			const db = openArchive(join(fence, "elsewhere"));
			cleanups.push(() => db.close());
			const fake = new FakeGarmin();
			many(fake, 3);
			const zip = join(base, "strava.zip");
			writeFileSync(zip, stravaZip());

			const message = `refusing to work on an archive outside ${fence}: ${join(dataDir, name)} (a link to ${realpathSync(target)})`;
			const refused = (err: unknown) => {
				assert.equal((err as Error).message, message);
				return true;
			};
			await fenced(fence, async () => {
				assert.throws(() => insideFence(dataDir), refused);
				assert.throws(() => openArchive(dataDir), refused);
				assert.throws(() => openArchive(dataDir, { readOnly: true }), refused);
				await assert.rejects(syncInto(db, dataDir, fake), refused);
				assert.throws(() => runImport({ db, dataDir, file: zip, now: () => new Date("2026-11-26T08:00:00Z") }), refused);
				// The folder is placed before the export is looked at: a file that is not there gets the same answer.
				assert.throws(() => runImport({ db, dataDir, file: join(base, "no-such.zip"), now: () => new Date("2026-11-26T08:00:00Z") }), refused);
			});
			assert.deepEqual(fake.calls, [], "Garmin was not asked");
			const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
			assert.deepEqual([count("run"), count("import_run"), count("strava_activity")], [0, 0, 0], "no run was begun and nothing imported");
			assert.deepEqual(holds(dataDir), [[name, "link"]], "nothing was made beside the link, and the link is as it was");
			assert.deepEqual(holds(outside), outsideBefore, "what lies outside the fence is as it was");
		});
	}

	it("the same four names as links that stay inside the fence are let in: the archive opens through its link, a sync writes its files and an import keeps its copy where the links lead", async () => {
		const base = tempDir();
		const fence = join(base, "fence");
		const store = join(fence, "store");
		const dataDir = join(fence, "below");
		mkdirSync(dataDir, { recursive: true });
		openArchive(store).close();
		mkdirSync(join(store, "files"));
		mkdirSync(join(store, "export"));
		writeFileSync(join(store, "a.lock"), "");
		for (const [name, to] of [[DB_FILE, DB_FILE], ["files", "files"], ["export", "export"], ["sync.lock", "a.lock"]] as const) symlinkSync(join(store, to), join(dataDir, name));

		await fenced(fence, async () => {
			assert.doesNotThrow(() => insideFence(dataDir));
			const db = openArchive(dataDir);
			cleanups.push(() => db.close());
			const fake = new FakeGarmin();
			many(fake, 2);
			const s = await syncInto(db, dataDir, fake);
			assert.deepEqual([s.failedSteps, s.stoppedReason], [[], undefined]);
			assert.deepEqual(readdirSync(join(store, "files", "activities")).sort(), ["600.zip", "601.zip"]);
			const zip = join(base, "strava.zip");
			writeFileSync(zip, stravaZip());
			const imported = runImport({ db, dataDir, file: zip, now: () => new Date("2026-11-26T08:00:00Z") });
			assert.deepEqual(readdirSync(join(store, "export")).map((kept) => join("export", kept)), [imported.keptAs]);
			// The database that was written is the one the link leads to.
			const reader = openArchive(store, { readOnly: true });
			try {
				assert.deepEqual({ ...(reader.prepare("SELECT (SELECT count(*) FROM run) AS runs, (SELECT count(*) FROM activity) AS activities, (SELECT count(*) FROM strava_activity) AS strava").get() as object) }, { runs: 1, activities: 2, strava: 3 });
			} finally {
				reader.close();
			}
		});
		assert.deepEqual(readdirSync(dataDir).filter((n) => !/^garmin\.sqlite-(wal|shm)$/.test(n)).sort(), ["export", "files", "garmin.sqlite", "sync.lock"], "the four links, and nothing made beside them");
		for (const { name } of PLACED) assert.ok(lstatSync(join(dataDir, name)).isSymbolicLink(), `${name} is still a link`);
	});

	it("names that are not there yet are let in, and asking makes none of them: a data folder that does not exist, and one that is empty; the program then makes them inside the fence", async () => {
		const base = tempDir();
		const fence = join(base, "fence");
		const empty = join(fence, "empty");
		mkdirSync(empty, { recursive: true });
		await fenced(fence, async () => {
			assert.doesNotThrow(() => insideFence(join(fence, "not", "there", "yet")));
			assert.doesNotThrow(() => insideFence(empty));
			assert.deepEqual(holds(fence), [["empty", "folder"]], "asking the fence made nothing");

			const db = openArchive(empty);
			cleanups.push(() => db.close());
			const fake = new FakeGarmin();
			many(fake, 2);
			const s = await syncInto(db, empty, fake);
			assert.deepEqual([s.failedSteps, s.stoppedReason], [[], undefined]);
			const zip = join(base, "strava.zip");
			writeFileSync(zip, stravaZip());
			runImport({ db, dataDir: empty, file: zip, now: () => new Date("2026-11-26T08:00:00Z") });
			assert.deepEqual(readdirSync(empty).filter((n) => !/^garmin\.sqlite-(wal|shm)$/.test(n)).sort(), ["export", "files", "garmin.sqlite"]);
			// With all of them there, as real folders and files, the folder is let in as before.
			writeFileSync(join(empty, "sync.lock"), "");
			assert.doesNotThrow(() => insideFence(empty));
		});
	});

	it(
		"a garmin.sqlite that is a link to a place outside the fence where nothing is yet leads out all the same: refused, and no database is made there",
		async () => {
			const base = tempDir();
			const fence = join(base, "fence");
			const outside = join(base, "outside");
			const dataDir = join(fence, "below");
			mkdirSync(dataDir, { recursive: true });
			mkdirSync(outside);
			symlinkSync(join(outside, "new.sqlite"), join(dataDir, DB_FILE));
			let opened: ReturnType<typeof openArchive> | undefined;
			try {
				await fenced(fence, () => {
					assert.throws(
						() => {
							opened = openArchive(dataDir);
						},
						(err: unknown) => {
							const said = (err as Error).message;
							assert.ok(said.startsWith(`refusing to work on an archive outside ${fence}: ${join(dataDir, DB_FILE)} (a link to `) && said.endsWith(`${join("outside", "new.sqlite")})`), said);
							return true;
						},
					);
				});
			} finally {
				opened?.close();
				assert.deepEqual(readdirSync(outside), [], "nothing was made outside the fence");
			}
		},
	);
});

describe("the fence and the command line", () => {
	const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const NO_NETWORK = fileURLToPath(new URL("./no-network.mjs", import.meta.url));

	/** Runs the command line as a separate process: no key, no network, and fenced into `fence`, a folder of the test's own. */
	function cli(args: string[], fence: string) {
		const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: fence };
		const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", NO_NETWORK, CLI, ...args], { encoding: "utf8", env });
		return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
	}

	it("every command refuses a data folder whose garmin.sqlite is a link that leads out, and sync and import one whose files, export or sync.lock is: exit code 1, the one line that names it, no lock taken and nothing written on either side", () => {
		const base = tempDir();
		const fence = join(base, "fence");
		const outside = join(base, "outside");
		openArchive(outside).close();
		mkdirSync(join(outside, "folder"));
		writeFileSync(join(outside, "other.lock"), "4242 Thu Jan 1 00:00:00 1970");
		const zip = join(base, "strava.zip");
		writeFileSync(zip, stravaZip());
		const outsideBefore = holds(outside);
		const commands: Record<string, string[]> = { sync: ["sync"], import: ["import", zip], status: ["status"], schema: ["schema"], query: ["query", "SELECT 1"] };

		for (const { name, folder } of PLACED) {
			const dataDir = join(fence, `below-${name}`);
			mkdirSync(dataDir, { recursive: true });
			const target = join(outside, folder ? "folder" : name === DB_FILE ? DB_FILE : "other.lock");
			symlinkSync(target, join(dataDir, name));
			const line = `error: refusing to work on an archive outside ${fence}: ${join(dataDir, name)} (a link to ${realpathSync(target)})\n`;
			for (const command of name === DB_FILE ? Object.keys(commands) : ["sync", "import"]) {
				const r = cli([...commands[command]!, "--data", dataDir], fence);
				assert.deepEqual([r.code, r.out, r.err], [1, "", line], `${command}, ${name}`);
			}
			assert.deepEqual(holds(dataDir), [[name, "link"]], `${name}: no lock, no folder and no file were made beside the link`);
		}
		assert.deepEqual(holds(outside), outsideBefore, "what lies outside the fence is as it was");
	});
});

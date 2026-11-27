// The sync engine. One run walks a fixed list of steps, spending a request
// budget in this order: what changes daily first, then the backlog from newest
// to oldest. Stopping early is normal; nothing is lost and the next run goes on.
//
// Rules that keep the archive trustworthy:
// - Garmin's answers are stored verbatim.
// - A day Garmin had nothing for is stored as a row with a NULL payload, and is
//   asked a second time on a later run before that is taken as final.
// - Data that was stored is never replaced by "nothing".
// - An answer that does not look as expected writes nothing at all and fails its
//   step: only an empty body, or the endpoint's own object with empty fields,
//   means "nothing". The step goes on with its next item all the same.
// - A file or detail Garmin does not give is asked again on later days, loudly
//   at first, then once a week. Nothing is given up for good. Ten such answers
//   one after another end the step for the run: the route itself is not giving.
// - A day is fetched again until it has been fetched at least `settleDays` after
//   its own date, because Garmin's data for a day keeps changing for a while
//   (late watch syncs). This goes by when the row was fetched, not by today's
//   date, so a week without runs loses nothing.
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
	ACTIVITY_LIST_PATH,
	ACTIVITY_PAGE_SIZE,
	activityDetailPath,
	activityFilePath,
	DAY_DATASETS,
	type DayDataset,
	holdsNothing,
	RANGE_DATASETS,
	type RangeDataset,
	ShapeError,
	SNAPSHOTS,
} from "./datasets.ts";
import { getMeta, insideFence, setMeta } from "./db.ts";
import { rematchStrava } from "./imports.ts";
import { type GarminLike, Pacer, RequestFailed, StepBroken, StopRun } from "./pacer.ts";
import { addDays, canonical, describeError, eachDay, isDay, isObj, type Json, sha256, shapeOf, todayIn } from "./util.ts";

export interface SyncOptions {
	db: DatabaseSync;
	client: GarminLike;
	/** Folder that holds the database and the downloaded files. */
	dataDir: string;
	/** Most requests this run may make. */
	budget?: number;
	/** Least time between two requests. */
	minIntervalMs?: number;
	/** Range datasets: a day is fetched again until a fetch happened this many days after it. */
	settleDays?: number;
	/** One-day datasets: the same, usually shorter because each day costs a request. */
	settleDaysSingle?: number;
	/** Run only these steps (see ALL_STEPS). Such a run is recorded as a partial one. */
	only?: string[];
	/**
	 * First day to archive. A date (YYYY-MM-DD) pins it until told otherwise; "auto" goes back
	 * to the default: 30 days before the earliest activity, moving earlier when an older one turns up.
	 */
	historyStart?: string;
	now?: () => Date;
	sleep?: (ms: number) => Promise<void>;
	log?: (line: string) => void;
}

export interface StepResult {
	requests: number;
	/** Rows or files written. */
	written: number;
	/** Of those, how many differ from what was stored. */
	changed: number;
	/** Requests that brought no answer, plus answers the step refused to store. */
	errors: number;
	/** Answers that held nothing at all for what was asked (a range of days, one day, a snapshot). */
	emptyAnswers?: number;
	note?: string;
}

export interface RunSummary {
	runId: number;
	startedAt: string;
	finishedAt: string;
	today: string;
	historyStart: string;
	/** The start of history was set with --history-start and stays until --history-start auto. */
	historyStartPinned: boolean;
	requests: number;
	/** Failed requests and refused answers, summed over the steps. */
	errors: number;
	/** Attempts that hit a server error, timeout or network failure, including those whose retry then worked. */
	retriedAttempts: number;
	stoppedReason?: string;
	stopMessage?: string;
	/** Steps that ended on a failure of their own (a broken endpoint, an unexpected answer, a bug). */
	failedSteps: string[];
	steps: Record<string, StepResult>;
	/** Never answered yet, per step: days for day-keyed data, activities for files and details. */
	pending: Record<string, number>;
}

/**
 * Two looks at the same thing count as two answers only when they are this far apart.
 * Used for a day Garmin had nothing for, and for a file or detail it did not give.
 */
const CONFIRM_AFTER_MS = 20 * 3600 * 1000;
/**
 * An activity's file or detail that Garmin answers with anything but the thing itself is asked for
 * again. Each of the first LOUD_LOOKS such answers, on separate days, fails the step, so the run is
 * not a good one and the owner hears of it. After that the item is asked once in RELOOK_AFTER_MS
 * and the answer is only logged. Nothing is given up for good: if it was Garmin's route that was
 * broken, the item comes in on a later look.
 */
const LOUD_LOOKS = 3;
const RELOOK_AFTER_MS = 7 * 24 * 3600 * 1000;
/**
 * Answers of unexpected shape that end a step: this many for neighbouring days or windows, or
 * this many in the whole step. The endpoint as a whole has changed, and asking on is no use.
 */
const MAX_REFUSED_IN_A_ROW = 3;
const MAX_REFUSED_IN_A_STEP = 10;
/** Answers without the thing, one after another with nothing stored between them, that end a files or details step for this run: the route as a whole is not giving. */
const MAX_ITEM_ANSWERS_IN_A_ROW = 10;

type KnownDay = { has: number; asked_count: number; fetched_at: string };

/** The moment from which a fetch of `day` counts as final: the start of the day after `day + settleDays`, UTC. */
const settledFrom = (day: string, settleDays: number) => Date.parse(`${addDays(day, settleDays + 1)}T00:00:00Z`);

/** Status recorded for an empty answer, for a download that is not an activity file, and for a detail that is not the activity's. */
const NOTHING = 204;
const NOT_A_FILE = 415;
const NOT_THE_DETAIL = 422;

/** "zip" or "fit" by the file's signature, undefined for anything else. */
function fileKind(b: Uint8Array): "zip" | "fit" | undefined {
	if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return "zip";
	if (b.length >= 12 && b[8] === 0x2e && b[9] === 0x46 && b[10] === 0x49 && b[11] === 0x54) return "fit"; // ".FIT" in the header
	return undefined;
}

/** A failure Garmin or the network caused, as opposed to a definite answer about this one item. */
const isTransient = (status: number | undefined) => status === undefined || status >= 500;

/** SQL: this file or detail was never answered (never asked, or every try met an outage). */
const neverAnswered = (statusCol: string) => `(${statusCol} IS NULL OR ${statusCol} = 0 OR ${statusCol} >= 500)`;

/**
 * SQL: this file or detail is due to be asked for. One that is stored (200) is done. One that was
 * never answered is asked on every run. Any other answer (nothing there, not a file, refused) is
 * asked again: the first LOUD_LOOKS times on separate days, after that once in a while. Takes two
 * parameters: the latest time of the previous look for an early look, and for a late one.
 */
const stillToAsk = (statusCol: string, looksCol: string, fetchedCol: string) =>
	`(${neverAnswered(statusCol)} OR (${statusCol} <> 200 AND coalesce(${fetchedCol}, '') <= CASE WHEN ${looksCol} < ${LOUD_LOOKS} THEN ? ELSE ? END))`;

/**
 * SQL: order for asking. What was never tried comes first, then what Garmin answered without the
 * thing, newest first; what met an outage comes last, the one tried longest ago first. So items
 * that keep failing can hold up nothing but each other, and each of them gets its turn.
 */
const askOrder = (statusCol: string, looksCol: string, fetchedCol: string) => {
	const outage = `(${statusCol} = 0 OR ${statusCol} >= 500)`;
	const weekly = `(${statusCol} IS NOT NULL AND NOT ${outage} AND ${looksCol} >= ${LOUD_LOOKS})`;
	return `(${statusCol} IS NOT NULL), coalesce(${outage}, 0), CASE WHEN ${outage} THEN ${fetchedCol} END, ${weekly}, CASE WHEN ${weekly} THEN ${fetchedCol} END, start_gmt DESC`;
};

export async function runSync(o: SyncOptions): Promise<RunSummary> {
	insideFence(o.dataDir);
	const { db } = o;
	if (o.historyStart !== undefined && o.historyStart !== "auto" && !isDay(o.historyStart)) {
		throw new Error('historyStart must be a date written as YYYY-MM-DD, or "auto"');
	}
	const now = o.now ?? (() => new Date());
	const log = o.log ?? (() => {});
	const iso = () => now().toISOString();
	const settleDays = o.settleDays ?? 7;
	const settleDaysSingle = o.settleDaysSingle ?? 2;
	const startedAt = iso();
	const runId = Number(db.prepare("INSERT INTO run (started_at) VALUES (?)").run(startedAt).lastInsertRowid);
	const pacer = new Pacer(o.client, {
		minIntervalMs: o.minIntervalMs ?? 1200,
		budget: o.budget ?? 400,
		sleep: o.sleep,
		now: () => now().getTime(),
		log,
	});
	const steps: Record<string, StepResult> = {};
	const failedSteps: string[] = [];
	const wanted = (name: string) => !o.only || o.only.includes(name);

	/** What a step gets: its result to fill in, and a way to say "this step did not do its job" without stopping. */
	type StepFn = (r: StepResult, fail: (note: string) => void) => Promise<void>;

	/**
	 * Runs one step. A step that fails is recorded and the run goes on with the next
	 * one: its requests kept failing, an answer had an unexpected shape, a bug, or
	 * simply none of its requests was answered. Only StopRun ends the run.
	 */
	const step = async (name: string, fn: StepFn) => {
		if (!wanted(name)) return;
		const r: StepResult = { requests: 0, written: 0, changed: 0, errors: 0 };
		steps[name] = r;
		const before = pacer.requests;
		const answeredBefore = pacer.answered;
		const fail = (note: string) => {
			r.note = r.note ? `${r.note}; ${note}` : note;
			if (!failedSteps.includes(name)) failedSteps.push(name);
			log(`${name}: ${note}`);
		};
		pacer.startStep();
		try {
			await fn(r, fail);
			r.requests = pacer.requests - before;
			if (r.errors > 0 && pacer.answered === answeredBefore) fail("none of its requests was answered");
		} catch (err) {
			r.requests = pacer.requests - before;
			if (err instanceof StopRun) {
				if (err.reason === "too_many_failures") {
					r.errors++; // the request that ended the run
					if (!failedSteps.includes(name)) failedSteps.push(name);
				}
				throw err;
			}
			r.errors++;
			fail(`step ended early: ${err instanceof StepBroken ? err.message : describeError(err)}`);
		}
	};

	// ---- storage helpers --------------------------------------------------

	const selectDay = db.prepare("SELECT sha256, payload IS NOT NULL AS has, fetched_at FROM day_data WHERE dataset = ? AND day = ?");
	const insertDay = db.prepare(
		"INSERT INTO day_data (dataset, day, payload, sha256, asked_count, first_fetched_at, fetched_at, changed_at) VALUES (?, ?, ?, ?, 1, ?, ?, NULL)",
	);
	const sameDay = db.prepare("UPDATE day_data SET fetched_at = ?, asked_count = asked_count + 1 WHERE dataset = ? AND day = ?");
	const touchDay = db.prepare("UPDATE day_data SET fetched_at = ? WHERE dataset = ? AND day = ?");
	const newDay = db.prepare(
		"UPDATE day_data SET payload = ?, sha256 = ?, fetched_at = ?, changed_at = ?, asked_count = asked_count + 1 WHERE dataset = ? AND day = ?",
	);

	/**
	 * Stores one day. `item` null means Garmin had nothing for it:
	 * - data already stored is kept; only the time of the look is noted, so the day can settle;
	 * - an empty day counts one more "nothing" only if the last one was long enough ago,
	 *   so asked_count is the number of separate times Garmin said so.
	 */
	const writeDay = (dataset: string, day: string, item: Json | null, r: StepResult) => {
		const old = selectDay.get(dataset, day) as { sha256: string | null; has: number; fetched_at: string } | undefined;
		const at = iso();
		if (item === null) {
			if (!old) {
				insertDay.run(dataset, day, null, null, at, at);
				r.written++;
			} else if (old.has) {
				touchDay.run(at, dataset, day);
			} else if (now().getTime() - Date.parse(old.fetched_at) >= CONFIRM_AFTER_MS) {
				sameDay.run(at, dataset, day);
				r.written++;
			}
			return;
		}
		const payload = JSON.stringify(item);
		const hash = sha256(canonical(item));
		r.written++;
		if (!old) {
			insertDay.run(dataset, day, payload, hash, at, at);
			r.changed++;
		} else if (old.sha256 === hash) {
			sameDay.run(at, dataset, day);
		} else {
			// changed_at marks data replacing other data; the first data for an empty day is new, not changed.
			newDay.run(payload, hash, at, old.has ? at : null, dataset, day);
			r.changed++;
		}
	};

	const knownDays = (dataset: string, start: string, end: string): Map<string, KnownDay> => {
		const rows = db
			.prepare("SELECT day, payload IS NOT NULL AS has, asked_count, fetched_at FROM day_data WHERE dataset = ? AND day BETWEEN ? AND ?")
			.all(dataset, start, end) as unknown as (KnownDay & { day: string })[];
		return new Map(rows.map((x) => [x.day, x]));
	};

	/** Whether a day has to be asked for (again). */
	const needsFetch = (day: string, k: KnownDay | undefined, settle: number): boolean => {
		if (!k) return true;
		const fetched = Date.parse(k.fetched_at);
		if (fetched < settledFrom(day, settle)) return true; // last fetched while its data could still change
		return !k.has && k.asked_count < 2 && now().getTime() - fetched >= CONFIRM_AFTER_MS; // empty: one second look
	};

	const tx = <T,>(fn: () => T): T => {
		db.exec("BEGIN");
		try {
			const out = fn();
			db.exec("COMMIT");
			return out;
		} catch (err) {
			db.exec("ROLLBACK");
			throw err;
		}
	};

	const count = (sql: string, ...args: string[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);

	/** The two times stillToAsk takes: a previous look has to be at least this old for a new one, early or late, to be due. */
	const lookedBefore = () => [CONFIRM_AFTER_MS, RELOOK_AFTER_MS].map((ms) => new Date(now().getTime() - ms).toISOString());

	/**
	 * Answers of unexpected shape, collected while a step goes on with its next item. Nothing is
	 * stored for them and the step fails; `done` says so when the step ends, however it ends.
	 */
	const refusals = (r: StepResult, fail: (note: string) => void) => {
		let first = "";
		let n = 0;
		let inARow = 0;
		return {
			/** Notes one refused answer: `where` for the log, `inNote` for the step's note. True when the step should stop asking. */
			add(where: string, err: ShapeError, inNote = `${where}: ${err.what}`): boolean {
				r.errors++;
				n++;
				if (!first) first = inNote;
				log(`${where}: unexpected answer shape (${err.what}), nothing stored`);
				return ++inARow >= MAX_REFUSED_IN_A_ROW || n >= MAX_REFUSED_IN_A_STEP;
			},
			/** A day or window that is in order, stored now or before, stands between refused ones: they are not in a row. */
			inOrder() {
				inARow = 0;
			},
			done() {
				if (!n) return;
				const rest = n > 1 ? ` (and ${n - 1} more)` : "";
				const stopped = inARow >= MAX_REFUSED_IN_A_ROW ? `; stopped asking after ${inARow} in a row` : n >= MAX_REFUSED_IN_A_STEP ? `; stopped asking after ${n} in this run` : "";
				fail(`unexpected answer shape, nothing stored: ${first}${rest}${stopped}`);
			},
		};
	};

	// ---- steps ------------------------------------------------------------

	const syncSnapshots: StepFn = async (r, fail) => {
		const latest = db.prepare("SELECT sha256 FROM snapshot WHERE dataset = ? ORDER BY fetched_at DESC LIMIT 1");
		const insert = db.prepare("INSERT INTO snapshot (dataset, fetched_at, sha256, payload) VALUES (?, ?, ?, ?)");
		const unanswered: string[] = [];
		const refused: string[] = [];
		try {
			for (const s of SNAPSHOTS) {
				const req = s.request(today);
				let answer: Json;
				try {
					answer = await pacer.getJson(req.path, req.params);
				} catch (err) {
					if (!(err instanceof RequestFailed)) throw err;
					r.errors++;
					unanswered.push(s.name);
					log(`snapshots/${s.name}: ${describeError(err)}`);
					continue;
				}
				if (holdsNothing(answer)) {
					r.emptyAnswers = (r.emptyAnswers ?? 0) + 1;
					log(`snapshots/${s.name}: empty answer, nothing stored`);
					continue;
				}
				// The newest snapshot is what the archive goes by. An answer that is not the endpoint's own
				// must not become it.
				if (!s.looksRight(answer)) {
					r.errors++;
					refused.push(s.name);
					log(`snapshots/${s.name}: unexpected answer shape (${shapeOf(answer)}), nothing stored`);
					continue;
				}
				const hash = sha256(canonical(answer));
				const old = latest.get(s.name) as { sha256: string } | undefined;
				if (old?.sha256 !== hash) {
					insert.run(s.name, iso(), hash, JSON.stringify(answer));
					r.changed++;
				}
				r.written++;
				// The settings carry the time zone: from here on "today" is the user's day, also on a first run.
				if (s.name === "settings") resolveToday();
			}
		} finally {
			// Each of these is one request a run. One that fails on every run would otherwise never show.
			if (unanswered.length) fail(`not answered: ${unanswered.join(", ")}`);
			if (refused.length) fail(`unexpected answer shape, nothing stored: ${refused.join(", ")}`);
		}
	};

	const syncActivityList: StepFn = async (r, fail) => {
		const stepStart = iso();
		const upsert = db.prepare(`
			INSERT INTO activity (activity_id, start_local, start_gmt, type_key, name, list_json, list_sha256, first_seen_at, last_seen_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(activity_id) DO UPDATE SET
				start_local = excluded.start_local, start_gmt = excluded.start_gmt, type_key = excluded.type_key,
				name = excluded.name, list_json = excluded.list_json, list_sha256 = excluded.list_sha256,
				last_seen_at = excluded.last_seen_at, missing_since = NULL`);
		const oldHash = db.prepare("SELECT list_sha256 FROM activity WHERE activity_id = ?");
		const str = (v: unknown) => (typeof v === "string" ? v : null);
		let seen = 0;
		// Page by what actually arrived and stop on an empty page: this does not depend on what
		// Garmin's largest page is. Children are the legs of multisport activities, left out by default.
		for (let start = 0; ; ) {
			const page = await pacer.getJson(ACTIVITY_LIST_PATH, {
				start: String(start),
				limit: String(ACTIVITY_PAGE_SIZE),
				sortBy: "startLocal",
				sortOrder: "desc",
				excludeChildren: "false",
			});
			if (!Array.isArray(page)) throw new ShapeError("activity_list", `expected a list, got ${shapeOf(page)}`);
			if (page.length === 0) break;
			for (const row of page) {
				if (!isObj(row) || !Number.isSafeInteger(row.activityId)) throw new ShapeError("activity_list", "row has no activityId");
			}
			tx(() => {
				for (const row of page as Record<string, unknown>[]) {
					const id = row.activityId as number;
					const hash = sha256(canonical(row));
					const old = oldHash.get(id) as { list_sha256: string } | undefined;
					const type = isObj(row.activityType) ? str(row.activityType.typeKey) : null;
					const at = iso();
					upsert.run(id, str(row.startTimeLocal), str(row.startTimeGMT), type, str(row.activityName), JSON.stringify(row), hash, at, at);
					r.written++;
					if (!old || old.list_sha256 !== hash) r.changed++;
				}
			});
			seen += page.length;
			start += page.length;
		}
		// What the listing did not return is marked as gone. The mark is only a mark: nothing is deleted,
		// and the upsert above clears it the moment a later listing has the activity again.
		const absent = count("SELECT count(*) AS n FROM activity WHERE missing_since IS NULL AND last_seen_at < ?", stepStart);
		if (absent === 0) return;
		const known = count("SELECT count(*) AS n FROM activity WHERE missing_since IS NULL");
		if (seen === 0) {
			// An empty list says nothing about single activities: more likely Garmin's failure than the owner's doing.
			r.errors++;
			fail(`Garmin's list came back empty while the archive holds ${known} activities; none marked as gone`);
			return;
		}
		db.prepare("UPDATE activity SET missing_since = ? WHERE missing_since IS NULL AND last_seen_at < ?").run(iso(), stepStart);
		// People delete an activity now and then, not dozens at once: that looks like a listing cut short.
		// Marked all the same, so the state clears either way, but this run says so loudly.
		if (absent > Math.max(5, Math.ceil(known * 0.02))) {
			r.errors++;
			fail(`${absent} of ${known} activities are absent from Garmin's list at once; marked as gone until a listing has them again`);
		} else {
			r.note = `${absent} no longer in Garmin's list`;
		}
	};

	const syncRange = async (ds: RangeDataset, historyStart: string, today: string, r: StepResult, fail: (note: string) => void) => {
		const span = ds.maxSpanDays;
		const known = knownDays(ds.name, historyStart, today);
		const refused = refusals(r, fail);
		let outside = 0;
		try {
			// Windows from the newest to the oldest. One that fails or is refused does not stop the older ones.
			let start = "";
			for (let end = today; end >= historyStart; end = addDays(start, -1)) {
				start = addDays(end, -(span - 1)) < historyStart ? historyStart : addDays(end, -(span - 1));
				const days = eachDay(start, end);
				if (!days.some((d) => needsFetch(d, known.get(d), settleDays))) {
					refused.inOrder();
					continue;
				}
				const req = ds.request(start, end);
				let answer: Json | undefined;
				try {
					answer = await pacer.getJson(req.path, req.params);
				} catch (err) {
					if (!(err instanceof RequestFailed)) throw err;
					r.errors++;
					log(`${ds.name} ${start}..${end}: ${describeError(err)}`);
					continue;
				}
				let items: Map<string, Json>;
				try {
					items = ds.split(answer ?? null, start, end);
				} catch (err) {
					// Nothing is written for this window; the older ones are asked all the same.
					if (!(err instanceof ShapeError)) throw err;
					if (refused.add(`${ds.name} ${start}..${end}`, err, `${start}..${end}: ${err.what}`)) break;
					continue;
				}
				refused.inOrder();
				if (items.size === 0) {
					// Usually an honest "nothing" (watch not worn). Kept visible, because the same answer
					// would also be what a quiet failure on Garmin's side looks like.
					const what = answer == null ? "empty body" : Array.isArray(answer) ? (answer.length ? "only placeholders" : "empty list") : "object with an empty list";
					r.emptyAnswers = (r.emptyAnswers ?? 0) + 1;
					log(`${ds.name} ${start}..${end}: nothing for these days (${what})`);
				}
				tx(() => {
					for (const day of days) writeDay(ds.name, day, items.get(day) ?? null, r);
					// Whatever Garmin returned outside the days asked for is still its object for that day.
					for (const [day, item] of items) {
						if (!days.includes(day) && day >= historyStart && day <= today) {
							writeDay(ds.name, day, item, r);
							outside++;
						}
					}
				});
			}
		} finally {
			if (outside) r.note = `${outside} items came back for days outside the range asked for`;
			refused.done();
		}
	};

	/** Throws ShapeError unless `answer` is an empty body or this endpoint's own object for `day`. */
	const checkSingle = (ds: DayDataset, day: string, answer: Json) => {
		if (answer != null && !(isObj(answer) && ds.key in answer)) {
			throw new ShapeError(ds.name, `asked for ${day}, expected ${ds.key} in the answer, got ${shapeOf(answer)}`);
		}
		if (isObj(answer)) {
			// Readings in a form this code does not know are not "no readings".
			for (const k of ds.lists) {
				if (answer[k] != null && !Array.isArray(answer[k])) throw new ShapeError(ds.name, `asked for ${day}, expected ${k} to be a list, got ${shapeOf(answer[k])}`);
			}
		}
		const said = ds.dayOf(answer ?? null);
		if (isDay(said) && said !== day) throw new ShapeError(ds.name, `asked for ${day}, the answer is dated ${said}`);
	};

	const syncSingle = async (ds: DayDataset, historyStart: string, today: string, r: StepResult, fail: (note: string) => void) => {
		const candidates = (
			db
				.prepare("SELECT day FROM day_data WHERE dataset = ? AND payload IS NOT NULL AND day BETWEEN ? AND ? ORDER BY day DESC")
				.all(ds.onlyDaysWith, historyStart, today) as { day: string }[]
		).map((x) => x.day);
		const known = knownDays(ds.name, historyStart, today);
		const refused = refusals(r, fail);
		try {
			for (const day of candidates) {
				if (!needsFetch(day, known.get(day), settleDaysSingle)) {
					refused.inOrder();
					continue;
				}
				const req = ds.request(day);
				let answer: Json;
				try {
					answer = await pacer.getJson(req.path, req.params);
				} catch (err) {
					// No failure means "nothing for this day": Garmin answers an empty day with its usual
					// object, fields empty, or with an empty body. A 404 here is a broken request.
					if (!(err instanceof RequestFailed)) throw err;
					r.errors++;
					log(`${ds.name} ${day}: ${describeError(err)}`);
					continue;
				}
				// An empty body is Garmin's "nothing for this day". Anything else has to be this
				// endpoint's own object, and for the day that was asked.
				try {
					checkSingle(ds, day, answer);
				} catch (err) {
					// Nothing is written for this day; the days behind it are asked all the same.
					if (!(err instanceof ShapeError)) throw err;
					if (refused.add(`${ds.name} ${day}`, err, err.what)) break;
					continue;
				}
				refused.inOrder();
				const empty = ds.isEmpty(answer ?? null);
				if (empty) r.emptyAnswers = (r.emptyAnswers ?? 0) + 1;
				writeDay(ds.name, day, empty ? null : answer, r);
			}
		} finally {
			refused.done();
		}
	};

	const writeFile = (rel: string, bytes: Uint8Array) => {
		const path = join(o.dataDir, rel);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const tmp = `${path}.${process.pid}.tmp`;
		try {
			writeFileSync(tmp, bytes, { mode: 0o600 });
			renameSync(tmp, path);
			chmodSync(path, 0o600);
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
	};

	/**
	 * Answers about one activity's file or detail that are not the thing itself. Each is one look
	 * and one error. The first LOUD_LOOKS for an item fail the step; `done` says so when the step
	 * ends, however it ends, so a spent budget or a broken endpoint cannot swallow it.
	 *
	 * After MAX_ITEM_ANSWERS_IN_A_ROW in a row the route is `quiet`: nothing more is asked of it this
	 * run but what met an outage before, which costs no look. When one of those is refused as well,
	 * the route is refusing, not failing, and `add` says to stop.
	 */
	const itemLooks = (what: "file" | "detail", r: StepResult, fail: (note: string) => void) => {
		const loud: number[] = [];
		let inARow = 0;
		let quiet = false;
		return {
			get quiet() {
				return quiet;
			},
			/** `looksBefore`: how many such answers this item had already. True when nothing more is to be asked. */
			add(id: number, looksBefore: number, said: string): boolean {
				r.errors++;
				const look = looksBefore + 1;
				const next = look < LOUD_LOOKS ? "asked again on a later day" : "asked again once a week";
				log(`activity ${what} ${id}: ${said}; answer ${look} without the ${what}, ${next}`);
				if (look <= LOUD_LOOKS) loud.push(id);
				if (++inARow < MAX_ITEM_ANSWERS_IN_A_ROW) return false;
				log(`activity ${what}s: ${inARow} answers in a row without the ${what}; the rest waits for the next run`);
				if (quiet) return true;
				quiet = true;
				return false;
			},
			stored() {
				inARow = 0;
			},
			done() {
				if (!loud.length) return;
				const ids = `${loud.slice(0, 10).join(", ")}${loud.length > 10 ? ` and ${loud.length - 10} more` : ""}`;
				fail(`Garmin did not give the ${what} of ${loud.length === 1 ? "activity" : `${loud.length} activities:`} ${ids}; asked again later`);
			},
		};
	};

	const syncActivityFiles: StepFn = async (r, fail) => {
		const todo = db
			.prepare(
				`SELECT activity_id, file_attempts AS looks, coalesce(file_status = 0 OR file_status >= 500, 0) AS outage FROM activity
				 WHERE missing_since IS NULL
				   AND coalesce(json_extract(list_json, '$.manualActivity'), 0) = 0
				   AND ${stillToAsk("file_status", "file_attempts", "file_fetched_at")}
				 ORDER BY ${askOrder("file_status", "file_attempts", "file_fetched_at")}`,
			)
			.all(...lookedBefore()) as { activity_id: number; looks: number; outage: number }[];
		// file_attempts counts definite answers about this file; an outage must not use them up.
		const noted = db.prepare("UPDATE activity SET file_status = ?, file_fetched_at = ?, file_attempts = file_attempts + ? WHERE activity_id = ?");
		const saved = db.prepare(
			"UPDATE activity SET file_path = ?, file_bytes = ?, file_sha256 = ?, file_status = 200, file_fetched_at = ? WHERE activity_id = ?",
		);
		const looks = itemLooks("file", r, fail);
		try {
			for (const { activity_id: id, looks: before, outage } of todo) {
				// Ten in a row: no more is asked of the route, except what met an outage before, which costs no look.
				if (looks.quiet && !outage) continue;
				let bytes: Uint8Array;
				try {
					bytes = await pacer.getBytes(activityFilePath(id));
				} catch (err) {
					if (!(err instanceof RequestFailed)) throw err;
					if (isTransient(err.status)) {
						// An outage says nothing about this file: no look, asked again on the next run.
						noted.run(err.status ?? 0, iso(), 0, id);
						r.errors++;
						log(`activity file ${id}: ${describeError(err)}`);
						continue;
					}
					noted.run(err.status!, iso(), 1, id);
					if (looks.add(id, before, err.notFound ? "Garmin has no file for it (HTTP 404)" : describeError(err))) break;
					continue;
				}
				if (bytes.length === 0) {
					noted.run(NOTHING, iso(), 1, id);
					if (looks.add(id, before, "empty answer")) break;
					continue;
				}
				// Garmin wraps the original file in a zip. Keep only what is a zip or a bare FIT file:
				// anything else (an error page answered with 200, say) is not the activity's file.
				const ext = fileKind(bytes);
				if (!ext) {
					noted.run(NOT_A_FILE, iso(), 1, id);
					if (looks.add(id, before, `the answer is neither a zip nor a FIT file (${bytes.length} bytes), not stored`)) break;
					continue;
				}
				const rel = join("files", "activities", `${id}.${ext}`);
				writeFile(rel, bytes);
				saved.run(rel, bytes.length, sha256(bytes), iso(), id);
				looks.stored();
				r.written++;
				r.changed++;
			}
		} finally {
			looks.done();
		}
	};

	const syncActivityDetails: StepFn = async (r, fail) => {
		const todo = db
			.prepare(
				`SELECT activity_id, detail_attempts AS looks, coalesce(detail_status = 0 OR detail_status >= 500, 0) AS outage FROM activity
				 WHERE missing_since IS NULL AND ${stillToAsk("detail_status", "detail_attempts", "detail_fetched_at")}
				 ORDER BY ${askOrder("detail_status", "detail_attempts", "detail_fetched_at")}`,
			)
			.all(...lookedBefore()) as { activity_id: number; looks: number; outage: number }[];
		const noted = db.prepare("UPDATE activity SET detail_status = ?, detail_fetched_at = ?, detail_attempts = detail_attempts + ? WHERE activity_id = ?");
		const saved = db.prepare("UPDATE activity SET detail_json = ?, detail_status = 200, detail_fetched_at = ? WHERE activity_id = ?");
		const looks = itemLooks("detail", r, fail);
		try {
			for (const { activity_id: id, looks: before, outage } of todo) {
				// Ten in a row: no more is asked of the route, except what met an outage before, which costs no look.
				if (looks.quiet && !outage) continue;
				let answer: Json;
				try {
					answer = await pacer.getJson(activityDetailPath(id));
				} catch (err) {
					if (!(err instanceof RequestFailed)) throw err;
					if (isTransient(err.status)) {
						noted.run(err.status ?? 0, iso(), 0, id);
						r.errors++;
						log(`activity detail ${id}: ${describeError(err)}`);
						continue;
					}
					noted.run(err.status!, iso(), 1, id);
					if (looks.add(id, before, err.notFound ? "Garmin says there is no such activity (HTTP 404)" : describeError(err))) break;
					continue;
				}
				if (answer === null || answer === undefined) {
					noted.run(NOTHING, iso(), 1, id);
					if (looks.add(id, before, "empty answer")) break;
					continue;
				}
				// The detail names its activity. Anything else is not the detail that was asked for.
				if (!isObj(answer) || answer.activityId !== id) {
					noted.run(NOT_THE_DETAIL, iso(), 1, id);
					if (looks.add(id, before, `unexpected answer shape (got ${shapeOf(answer)}${isObj(answer) && "activityId" in answer ? " for another activity" : ""}), not stored`)) break;
					continue;
				}
				saved.run(JSON.stringify(answer), iso(), id);
				looks.stored();
				r.written++;
				r.changed++;
			}
		} finally {
			looks.done();
		}
	};

	// ---- the run ----------------------------------------------------------

	let stoppedReason: string | undefined;
	let stopMessage: string | undefined;
	let today = todayIn(getMeta(db, "time_zone"), now());
	let historyStart = getMeta(db, "history_start") ?? "";
	let calendarResolved = false;

	/** Fixes "today": the user's day, by the time zone in the newest stored settings of the Garmin profile. */
	const resolveToday = () => {
		const settings = db.prepare("SELECT payload FROM snapshot WHERE dataset = 'settings' ORDER BY fetched_at DESC LIMIT 1").get() as { payload: string } | undefined;
		try {
			const tz = settings ? (JSON.parse(settings.payload) as { timeZone?: unknown }).timeZone : undefined;
			if (typeof tz === "string" && tz) setMeta(db, "time_zone", tz);
		} catch {
			// Keep the zone already stored.
		}
		today = todayIn(getMeta(db, "time_zone"), now());
	};

	/**
	 * Fixes "today" and the first day of history.
	 *
	 * Left alone, history starts 30 days before the earliest activity, and that day only ever moves
	 * earlier. So a first listing that broke off, which leaves a start that is too late, is put right
	 * by the next complete listing instead of being kept for good. A start given with historyStart is
	 * pinned: it stays, earlier or later, until a run is given "auto".
	 */
	const resolveCalendar = () => {
		calendarResolved = true;
		resolveToday();
		if (o.historyStart !== undefined && o.historyStart !== "auto") {
			historyStart = o.historyStart;
			setMeta(db, "history_start", historyStart);
			setMeta(db, "history_start_pinned", "1");
			return;
		}
		// The watch may have been worn a while before the first recorded activity.
		const first = db.prepare("SELECT min(substr(start_local, 1, 10)) AS day FROM activity").get() as { day: string | null };
		const derived = isDay(first.day) ? addDays(first.day, -30) : undefined;
		if (o.historyStart === "auto") {
			setMeta(db, "history_start_pinned", "0");
			if (derived) setMeta(db, "history_start", derived);
			// Nothing to go by yet: the pinned day must not stay behind as if it had been worked out.
			else db.prepare("DELETE FROM meta WHERE key = 'history_start'").run();
			historyStart = derived ?? addDays(today, -365);
			return;
		}
		const stored = getMeta(db, "history_start");
		const pinned = getMeta(db, "history_start_pinned") === "1";
		if (isDay(stored) && (pinned || !derived || derived >= stored)) {
			historyStart = stored;
		} else if (derived) {
			historyStart = derived;
			setMeta(db, "history_start", derived);
		} else {
			historyStart = addDays(today, -365); // nothing recorded yet: not stored, decided again next run
		}
	};

	try {
		await step("snapshots", syncSnapshots);
		await step("activity_list", syncActivityList);
		resolveCalendar();
		for (const ds of RANGE_DATASETS) await step(ds.name, (r, fail) => syncRange(ds, historyStart, today, r, fail));
		await step("activity_files", syncActivityFiles);
		await step("activity_details", syncActivityDetails);
		for (const ds of DAY_DATASETS) await step(ds.name, (r, fail) => syncSingle(ds, historyStart, today, r, fail));
	} catch (err) {
		if (!(err instanceof StopRun)) throw err;
		stoppedReason = err.reason;
		stopMessage = err.message;
		log(`stopped: ${err.reason} (${err.message})`);
		if (!calendarResolved) resolveCalendar();
	}

	// Garmin's list and the profile's time zone are what an imported Strava list is matched by,
	// and this run may have changed both. No request is made for it.
	try {
		const rematched = rematchStrava(db);
		if (rematched) log(`Strava's list: ${rematched} activities matched again with Garmin's list as it is now`);
	} catch (err) {
		log(`Strava's list could not be matched again with Garmin's: ${describeError(err)}`);
	}

	const errors = Object.values(steps).reduce((n, s) => n + s.errors, 0);
	const summary: RunSummary = {
		runId,
		startedAt,
		finishedAt: iso(),
		today,
		historyStart,
		historyStartPinned: getMeta(db, "history_start_pinned") === "1",
		requests: pacer.requests,
		errors,
		retriedAttempts: pacer.retried,
		stoppedReason,
		stopMessage,
		failedSteps,
		steps,
		pending: pendingCounts(db, today, historyStart),
	};
	db.prepare("UPDATE run SET finished_at = ?, requests = ?, errors = ?, stopped_reason = ?, summary_json = ? WHERE id = ?").run(
		summary.finishedAt,
		summary.requests,
		errors,
		stoppedReason ?? null,
		JSON.stringify({ steps, failedSteps, pending: summary.pending, today, historyStart, retriedAttempts: pacer.retried, only: o.only ?? null }),
		runId,
	);
	return summary;
}

/**
 * Activities whose file or detail Garmin answered with something other than the thing itself
 * (nothing there, not a file, refused). They are not "still to fetch": they are asked again on
 * later days and then once a week, and are counted here so that they stay in sight.
 */
export function notGivenCounts(db: DatabaseSync): { files: number; details: number } {
	const answeredWithout = (statusCol: string) => `${statusCol} <> 200 AND NOT ${neverAnswered(statusCol)}`;
	const row = db
		.prepare(
			`SELECT coalesce(sum(coalesce(json_extract(list_json, '$.manualActivity'), 0) = 0 AND ${answeredWithout("file_status")}), 0) AS files,
			        coalesce(sum(${answeredWithout("detail_status")}), 0) AS details
			 FROM activity WHERE missing_since IS NULL`,
		)
		.get() as { files: number; details: number };
	return { files: Number(row.files), details: Number(row.details) };
}

/** What has never been answered, per step: days for day-keyed data, activities for files and details. */
export function pendingCounts(db: DatabaseSync, today: string, historyStart: string): Record<string, number> {
	const out: Record<string, number> = {};
	if (!isDay(historyStart) || !isDay(today)) return out;
	const span = eachDay(historyStart, today).length;
	const count = (sql: string, ...args: string[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);
	for (const ds of RANGE_DATASETS) {
		out[ds.name] = span - count("SELECT count(*) AS n FROM day_data WHERE dataset = ? AND day BETWEEN ? AND ?", ds.name, historyStart, today);
	}
	out.activity_files = count(
		`SELECT count(*) AS n FROM activity WHERE missing_since IS NULL AND coalesce(json_extract(list_json, '$.manualActivity'), 0) = 0 AND ${neverAnswered("file_status")}`,
	);
	out.activity_details = count(`SELECT count(*) AS n FROM activity WHERE missing_since IS NULL AND ${neverAnswered("detail_status")}`);
	for (const ds of DAY_DATASETS) {
		out[ds.name] = count(
			`SELECT count(*) AS n FROM day_data p
			 WHERE p.dataset = ? AND p.payload IS NOT NULL AND p.day BETWEEN ? AND ?
			   AND NOT EXISTS (SELECT 1 FROM day_data d WHERE d.dataset = ? AND d.day = p.day)`,
			ds.onlyDaysWith,
			historyStart,
			today,
			ds.name,
		);
	}
	return out;
}

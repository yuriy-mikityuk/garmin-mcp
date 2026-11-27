// The backfill of intervals.icu (src/intervals-upload.ts and `bin/archive upload-intervals`). The
// archive is synced from test/fake-garmin.ts, whose activity files are real zips holding a FIT, and a
// Strava export built with test/export-kit.ts is imported into it. intervals.icu is a fetch that
// answers in memory and records every request; nothing here talks to the network.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openArchive } from "../src/db.ts";
import { runImport } from "../src/imports.ts";
import { fitCrc, stravaAppFit } from "../src/gpx-fit.ts";
import { LOG_FILE, runUpload, uploadedBefore, uploadPlan } from "../src/intervals-upload.ts";
import { runSync } from "../src/sync.ts";
import { GPX, gz, makeFit, makeStravaExport, makeZip, stravaDateRu } from "./export-kit.ts";
import { FakeGarmin } from "./fake-garmin.ts";

process.env.GARMIN_ARCHIVE_ONLY_UNDER = tmpdir();
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const FAKE_ICU = fileURLToPath(new URL("./fake-icu.mjs", import.meta.url));

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

/** Strava's GPX for a session without GPS, as its export has it (a strength session of 2023): a start time and no track. */
const NO_TRACK_GPX = (time: string) =>
	`<?xml version="1.0" encoding="UTF-8"?>\n<gpx creator="StravaGPX" version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">\n <metadata>\n  <time>${time}</time>\n </metadata>\n</gpx>\n`;

/** A GPX as the Strava app exports it: one segment, no pause marks. Points are [lat, lon, ISO time]. */
const APP_GPX = (points: [number, number, string][], creator = "StravaGPX") =>
	`<?xml version="1.0" encoding="UTF-8"?>\n<gpx creator="${creator}" version="1.1" xmlns="http://www.topografix.com/GPX/1/1">\n <trk>\n  <name>Ride</name>\n  <trkseg>\n${points.map(([lat, lon, t]) => `   <trkpt lat="${lat}" lon="${lon}">\n    <ele>450.0</ele>\n    <time>${t}</time>\n   </trkpt>\n`).join("")}  </trkseg>\n </trk>\n</gpx>\n`;
/** Ridden 111 m, paused for an hour while carried 5.4 km north, ridden 111 m more: Strava counts 222 m. */
const PAUSED: [number, number, string][] = [
	[41.3, 69.2, "2022-03-05T05:00:00Z"],
	[41.301, 69.2, "2022-03-05T05:00:20Z"],
	[41.35, 69.2, "2022-03-05T06:00:00Z"],
	[41.351, 69.2, "2022-03-05T06:00:20Z"],
];

/** Reads back what src/gpx-fit.ts writes: records, timer events and the session. */
function readFit(b: Buffer) {
	const defs = new Map<number, { global: number; fields: [number, number][] }>();
	const records: { time: number; lat: number; distance: number; altitude: number }[] = [];
	const events: string[] = [];
	let session = { elapsed: 0, timer: 0, distance: 0, sport: -1 };
	let p = b[0]!;
	const end = p + b.readUInt32LE(4);
	while (p < end) {
		const h = b[p++]!;
		if (h & 0x40) {
			const global = b.readUInt16LE(p + 2);
			const n = b[p + 4]!;
			p += 5;
			const fields: [number, number][] = [];
			for (let i = 0; i < n; i++, p += 3) fields.push([b[p]!, b[p + 1]!]);
			defs.set(h & 15, { global, fields });
			continue;
		}
		const d = defs.get(h & 15)!;
		const v: Record<number, number> = {};
		for (const [num, size] of d.fields) {
			v[num] = size === 1 ? b[p]! : size === 2 ? b.readUInt16LE(p) : d.global === 20 && (num === 0 || num === 1) ? b.readInt32LE(p) : b.readUInt32LE(p);
			p += size;
		}
		if (d.global === 20) records.push({ time: v[253]! + 631065600, lat: (v[0]! * 180) / 2 ** 31, distance: v[5]! / 100, altitude: v[2]! / 5 - 500 });
		if (d.global === 21) events.push(v[1] === 0 ? "start" : "stop");
		if (d.global === 18) session = { elapsed: v[7]! / 1000, timer: v[8]! / 1000, distance: v[9]! / 100, sport: v[5]! };
	}
	return { records, events, session };
}

/** A pool swim from a watch: track points with a time and no position. intervals.icu: "No points found". */
const POOL_GPX = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx creator="Another Watch" version="1.1"><trk><trkseg><trkpt><time>2023-04-02T06:00:00Z</time></trkpt><trkpt><time>2023-04-02T06:00:01Z</time></trkpt></trkseg></trk></gpx>\n`;

/** A Garmin download: a zip holding the activity's FIT. */
const garminFile = (id: number) => makeZip({ [`${id}_ACTIVITY.fit`]: makeFit(4, Date.parse("2026-11-01T00:00:00Z"), id) });

/**
 * An archive with: a run, a breathing session, a yoga session, a multisport activity with one leg, a
 * manual hike (no file), and an activity gone from Garmin; and a Strava export with a ride (GPX), a
 * strength session (GPX in gzip), a run (FIT), a yoga session, one Strava activity that is a Garmin
 * activity too, and one without a file. With `noTrack`, two more Strava sessions whose GPX holds no
 * track point (one in gzip), the way Strava exports a session recorded without GPS. With `paused`, a
 * ride from the Strava app whose file crosses a pause in a straight line (PAUSED).
 */
async function bench(o: { noTrack?: boolean; paused?: boolean } = {}) {
	const base = mkdtempSync(join(tmpdir(), "garmin-archive-icu-"));
	cleanups.push(() => rmSync(base, { recursive: true, force: true }));
	const dataDir = join(base, "data");
	const db = openArchive(dataDir);
	cleanups.push(() => {
		try {
			db.close();
		} catch {
			// Closed by the test.
		}
	});
	const fake = new FakeGarmin();
	const clock = { t: Date.parse("2026-11-20T08:00:00Z") };
	fake.addActivity(101, "2026-11-10 07:00:00", { type: "running", name: "Утренний бег", file: garminFile(101) });
	fake.addActivity(102, "2026-11-11 07:00:00", { type: "breathwork", name: "Дыхание", file: garminFile(102) });
	fake.addActivity(103, "2026-11-12 07:00:00", { type: "yoga", name: "Йога", file: garminFile(103) });
	fake.addActivity(104, "2026-11-13 07:00:00", { type: "multi_sport", name: "Мультиспорт", file: garminFile(104) });
	fake.addActivity(105, "2026-11-13 07:00:00", { type: "cycling", name: "Велоэтап", file: garminFile(105) });
	fake.addActivity(106, "2026-11-14 07:00:00", { type: "hiking", name: "Поход вручную", manual: true, file: null });
	fake.addActivity(107, "2026-11-15 07:00:00", { type: "running", name: "Удалённая", file: garminFile(107) });
	const s = await runSync({ db, client: fake, dataDir, minIntervalMs: 0, budget: 5000, now: () => new Date(clock.t), sleep: async (ms) => void (clock.t += ms) });
	assert.equal(s.errors, 0);
	db.exec(`UPDATE activity SET list_json = json_set(list_json, '$.isParent', 1) WHERE activity_id = 104;
	         UPDATE activity SET list_json = json_set(list_json, '$.parentId', 104) WHERE activity_id = 105;
	         UPDATE activity SET missing_since = '2026-11-19T00:00:00Z' WHERE activity_id = 107;`);

	const zip = makeStravaExport(
		[
			{ id: 9001, date: stravaDateRu("2021-04-24T08:25:00Z"), name: "Дневной велозаезд", type: "Велосипед", file: "activities/9001.gpx" },
			{ id: 9002, date: stravaDateRu("2022-11-03T13:00:00Z"), name: "Силовая", type: "Силовая тренировка", file: "activities/9002.gpx.gz" },
			{ id: 9003, date: stravaDateRu("2021-07-26T01:00:00Z"), name: "Бег", type: "Бег", file: "activities/9003.fit" },
			{ id: 9004, date: stravaDateRu("2021-05-24T02:00:00Z"), name: "Йога", type: "Йога", file: "activities/9004.gpx" },
			{ id: 9005, date: stravaDateRu("2021-06-01T02:00:00Z"), name: "Двойник", type: "Бег", file: "activities/9005.gpx" },
			{ id: 9006, date: stravaDateRu("2021-06-02T02:00:00Z"), name: "Без файла", type: "Бег" },
			...(o.noTrack
				? [
						{ id: 9007, date: stravaDateRu("2023-02-15T02:41:37Z"), name: "Утренняя тренировка", type: "Силовая тренировка", file: "activities/9007.gpx" },
						{ id: 9008, date: stravaDateRu("2023-03-30T03:00:00Z"), name: "Йога без трека", type: "Йога", file: "activities/9008.gpx.gz" },
						{ id: 9010, date: stravaDateRu("2023-04-02T06:00:00Z"), name: "Бассейн", type: "Плавание", file: "activities/9010.gpx" },
					]
				: []),
			...(o.paused ? [{ id: 9009, date: stravaDateRu("2022-03-05T05:00:00Z"), name: "Заезд с паузой", type: "Велосипед", file: "activities/9009.gpx", distanceMeters: 222, description: "Восстановительный, \"с остановкой\"\nу моста" }] : []),
		],
		{
			"activities/9001.gpx": GPX("2021-04-24T08:25:00Z"),
			"activities/9002.gpx.gz": gz(GPX("2022-11-03T13:00:00Z")),
			"activities/9003.fit": makeFit(4, Date.parse("2021-07-26T01:00:00Z"), 9003),
			"activities/9004.gpx": GPX("2021-05-24T02:00:00Z"),
			"activities/9005.gpx": GPX("2021-06-01T02:00:00Z"),
			...(o.paused ? { "activities/9009.gpx": APP_GPX(PAUSED) } : {}),
			...(o.noTrack ? { "activities/9007.gpx": NO_TRACK_GPX("2023-02-15T02:41:37Z"), "activities/9008.gpx.gz": gz(NO_TRACK_GPX("2023-03-30T03:00:00Z")), "activities/9010.gpx": POOL_GPX } : {}),
		},
	);
	const file = join(base, "export_1.zip");
	writeFileSync(file, zip);
	runImport({ db, dataDir, file, now: () => new Date("2026-11-20T09:00:00Z") });
	// One Strava activity that is a Garmin one too: its twin is set as the import would set it.
	db.exec("UPDATE strava_activity SET garmin_activity_id = 101, garmin_match = 'same_start' WHERE strava_id = 9005");
	return { base, dataDir, db, zip };
}
type Bench = Awaited<ReturnType<typeof bench>>;

interface Call {
	method: string;
	path: string;
	query: Record<string, string>;
	file?: { name: string; bytes: Buffer };
	json?: unknown;
	auth?: string;
}

/**
 * intervals.icu in memory. `existing`: what it has. `answer` may answer a request its own way
 * (return undefined for the usual answer): the usual POST makes one activity (201), PUT answers 200.
 */
function icu(o: { existing?: { external_id?: string | null; start_date_local?: string }[]; answer?: (c: Call, n: number) => Response | Promise<Response> | undefined } = {}) {
	const calls: Call[] = [];
	let made = 0;
	const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
	const fetch = async (url: string, init: RequestInit = {}) => {
		const u = new URL(url);
		assert.equal(u.origin, "https://intervals.icu");
		const c: Call = { method: init.method ?? "GET", path: u.pathname, query: Object.fromEntries(u.searchParams), auth: (init.headers as Record<string, string>).Authorization };
		if (init.body instanceof FormData) {
			const f = init.body.get("file") as File;
			c.file = { name: f.name, bytes: Buffer.from(await f.arrayBuffer()) };
		} else if (typeof init.body === "string") c.json = JSON.parse(init.body);
		calls.push(c);
		const own = await o.answer?.(c, calls.length);
		if (own) return own;
		if (c.method === "GET") return json(200, o.existing ?? []);
		if (c.method === "POST") return json(201, { icu_athlete_id: "i1", id: `u${++made}`, activities: [{ id: `i${100 + made}`, icu_athlete_id: "i1" }] });
		return json(200, {});
	};
	return { fetch, calls, posts: () => calls.filter((c) => c.method === "POST"), puts: () => calls.filter((c) => c.method === "PUT") };
}

const run = (t: Bench, net: ReturnType<typeof icu>, more: Partial<Parameters<typeof runUpload>[0]> = {}) =>
	runUpload({ db: t.db, dataDir: t.dataDir, apiKey: "test-key", athleteId: "i1", fetch: net.fetch, sleep: async () => {}, now: () => new Date("2026-11-21T00:00:00Z"), ...more });

const logLines = (t: Bench) => (existsSync(join(t.dataDir, LOG_FILE)) ? readFileSync(join(t.dataDir, LOG_FILE), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

describe("the upload plan", () => {
	it("each Garmin activity with its file once (a multisport file once, its leg not), none without a file or gone from Garmin; each activity only Strava has, with its file; oldest first, in groups", async () => {
		const t = await bench();
		const plan = uploadPlan(t.db, t.dataDir);
		assert.deepEqual(
			plan.map((i) => [i.key, i.start, i.group, i.fileName, i.externalId, i.icuType ?? null]),
			[
				["strava:9001", "2021-04-24T13:25:00", "training", "9001.gpx", "strava:9001", "Ride"],
				["strava:9004", "2021-05-24T07:00:00", "yoga", "9004.gpx", "strava:9004", "Yoga"],
				["strava:9003", "2021-07-26T06:00:00", "training", "9003.fit", "strava:9003", "Run"],
				["strava:9002", "2022-11-03T18:00:00", "training", "9002.gpx.gz", "strava:9002", "WeightTraining"],
				["garmin:101", "2026-11-10T07:00:00", "training", "101.fit", "101", null],
				["garmin:102", "2026-11-11T07:00:00", "breathing", "102.fit", "102", null],
				["garmin:103", "2026-11-12T07:00:00", "yoga", "103.fit", "103", null],
				["garmin:104", "2026-11-13T07:00:00", "training", "104.fit", "104", null],
			],
		);
		// What is sent: the FIT itself out of Garmin's zip, and Strava's file byte for byte.
		const byKey = new Map(plan.map((i) => [i.key, i]));
		assert.ok(byKey.get("garmin:101")!.read().equals(makeFit(4, Date.parse("2026-11-01T00:00:00Z"), 101)));
		assert.ok(byKey.get("strava:9002")!.read().equals(gz(GPX("2022-11-03T13:00:00Z"))));
		assert.equal(byKey.get("garmin:101")!.name, "Утренний бег");
		assert.equal(byKey.get("strava:9001")!.name, "Дневной велозаезд");
	});
});

describe("uploading to intervals.icu", () => {
	it("without go nothing is sent: one look at what intervals.icu has, no log", async () => {
		const t = await bench();
		const net = icu();
		const s = await run(t, net);
		assert.deepEqual(net.calls.map((c) => [c.method, c.path]), [["GET", "/api/v1/athlete/i1/activities"]]);
		assert.equal(net.calls[0]!.auth, `Basic ${btoa("API_KEY:test-key")}`);
		assert.equal(s.todo.length, 8);
		assert.equal(s.uploaded, 0);
		assert.ok(!existsSync(join(t.dataDir, LOG_FILE)));
	});

	it("with go: each file goes with its name and external_id, under a name that tells its format; a Strava type is set afterwards; each upload is logged, and a second run sends nothing", async () => {
		const t = await bench();
		const net = icu();
		const s = await run(t, net, { go: true });
		assert.deepEqual([s.uploaded, s.duplicates, s.failed, s.typesSet, s.stoppedBy], [8, 0, 0, 4, undefined]);
		const posts = net.posts();
		assert.deepEqual(
			posts.map((c) => [c.path, c.query.external_id, c.query.name, c.file!.name]),
			[
				["/api/v1/athlete/i1/activities", "strava:9001", "Дневной велозаезд", "9001.gpx"],
				["/api/v1/athlete/i1/activities", "strava:9004", "Йога", "9004.gpx"],
				["/api/v1/athlete/i1/activities", "strava:9003", "Бег", "9003.fit"],
				["/api/v1/athlete/i1/activities", "strava:9002", "Силовая", "9002.gpx.gz"],
				["/api/v1/athlete/i1/activities", "101", "Утренний бег", "101.fit"],
				["/api/v1/athlete/i1/activities", "102", "Дыхание", "102.fit"],
				["/api/v1/athlete/i1/activities", "103", "Йога", "103.fit"],
				["/api/v1/athlete/i1/activities", "104", "Мультиспорт", "104.fit"],
			],
		);
		assert.ok(posts[4]!.file!.bytes.equals(makeFit(4, Date.parse("2026-11-01T00:00:00Z"), 101)), "the FIT out of Garmin's zip");
		assert.deepEqual(
			net.puts().map((c) => [c.path, c.json]),
			[
				["/api/v1/activity/i101", { type: "Ride" }],
				["/api/v1/activity/i102", { type: "Yoga" }],
				["/api/v1/activity/i103", { type: "Run" }],
				["/api/v1/activity/i104", { type: "WeightTraining" }],
			],
		);
		const log = logLines(t);
		assert.deepEqual(
			log.map((r) => [r.key, r.status, r.icu_ids, r.type ?? null]),
			[
				["strava:9001", "new", ["i101"], "Ride"],
				["strava:9004", "new", ["i102"], "Yoga"],
				["strava:9003", "new", ["i103"], "Run"],
				["strava:9002", "new", ["i104"], "WeightTraining"],
				["garmin:101", "new", ["i105"], null],
				["garmin:102", "new", ["i106"], null],
				["garmin:103", "new", ["i107"], null],
				["garmin:104", "new", ["i108"], null],
			],
		);
		assert.equal(uploadedBefore(t.dataDir).size, 8);

		const again = icu();
		const s2 = await run(t, again, { go: true });
		assert.deepEqual([s2.todo.length, s2.skipped.logged, again.posts().length], [0, 8, 0]);
	});

	it("what intervals.icu has already is passed over: the same external_id (as its own Garmin sync sets it), or the same start to the second", async () => {
		const t = await bench();
		const net = icu({ existing: [{ external_id: "101", start_date_local: "2026-11-10T07:00:05" }, { external_id: null, start_date_local: "2021-04-24T13:25:00" }] });
		const s = await run(t, net, { go: true });
		assert.equal(s.skipped.present, 2);
		assert.deepEqual(
			net.posts().map((c) => c.query.external_id),
			["strava:9004", "strava:9003", "strava:9002", "102", "103", "104"],
		);
	});

	it("skip, source and keys leave items out, and limit sends only so many", async () => {
		const t = await bench();
		const a = icu();
		const s = await run(t, a, { go: true, skip: ["breathing", "yoga"], source: "garmin" });
		assert.equal(s.skipped.excluded, 6);
		assert.deepEqual(a.posts().map((c) => c.query.external_id), ["101", "104"]);
		const b = icu();
		await run(t, b, { go: true, limit: 2 });
		assert.deepEqual(b.posts().map((c) => c.query.external_id), ["strava:9001", "strava:9004"]);
		const u = await bench();
		const c = icu();
		const s3 = await run(u, c, { go: true, keys: ["garmin:104", "strava:9002", "strava:777"] });
		assert.deepEqual([s3.skipped.excluded, c.posts().map((p) => p.query.external_id)], [6, ["strava:9002", "104"]], "the chosen ones, oldest first; a key with no item in the plan sends nothing");
	});

	it("a file intervals.icu had already (200) is logged as a duplicate, and no type is set on it", async () => {
		const t = await bench();
		const net = icu({ answer: (c) => (c.method === "POST" ? new Response(JSON.stringify({ activities: [{ id: "i9" }] }), { status: 200 }) : undefined) });
		const s = await run(t, net, { go: true, limit: 1 });
		assert.deepEqual([s.uploaded, s.duplicates, net.puts().length], [0, 1, 0]);
		assert.deepEqual(logLines(t).map((r) => [r.key, r.status]), [["strava:9001", "dup"]]);
	});

	it("a refused key stops the run at once: nothing more is sent and nothing is logged as done", async () => {
		for (const status of [401, 403]) {
			const t = await bench();
			const net = icu({ answer: (c) => (c.method === "POST" ? new Response("no", { status }) : undefined) });
			const s = await run(t, net, { go: true });
			assert.equal(s.stoppedBy, `intervals.icu refused the key (HTTP ${status})`);
			assert.equal(net.posts().length, 1);
			assert.deepEqual(logLines(t), []);
		}
	});

	it("429: one wait of a minute and one more try; a second 429 stops the run", async () => {
		const t = await bench();
		const waits: number[] = [];
		let tooMany = 1;
		const net = icu({ answer: (c) => (c.method === "POST" && tooMany-- > 0 ? new Response("slow down", { status: 429 }) : undefined) });
		const s = await run(t, net, { go: true, limit: 1, sleep: async (ms) => void waits.push(ms) });
		assert.deepEqual([s.uploaded, waits.includes(60_000), net.posts().length], [1, true, 2]);

		const u = await bench();
		const always = icu({ answer: (c) => (c.method === "POST" ? new Response("slow down", { status: 429 }) : undefined) });
		const s2 = await run(u, always, { go: true });
		assert.equal(s2.stoppedBy, "intervals.icu asked to slow down twice (HTTP 429)");
		assert.equal(always.posts().length, 2);
	});

	it("a server error is tried once more; three uploads in a row that fail stop the run, each logged as failed", async () => {
		const t = await bench();
		const net = icu({ answer: (c) => (c.method === "POST" ? new Response("down", { status: 503 }) : undefined) });
		const s = await run(t, net, { go: true });
		assert.equal(s.stoppedBy, "three uploads in a row failed");
		assert.equal(net.posts().length, 6, "two tries each");
		assert.deepEqual(logLines(t).map((r) => [r.key, r.status]), [["strava:9001", "failed"], ["strava:9004", "failed"], ["strava:9003", "failed"]]);
		// A failed one is tried again by the next run.
		const next = icu();
		const s2 = await run(t, next, { go: true, limit: 1 });
		assert.deepEqual([s2.uploaded, next.posts()[0]!.query.external_id], [1, "strava:9001"]);
	});

	it("a file intervals.icu refuses (422) is logged as failed and the run goes on; more than ten refused stop it", async () => {
		const t = await bench();
		const net = icu({ answer: (c) => (c.method === "POST" && c.query.external_id === "strava:9004" ? new Response("cannot read this file", { status: 422 }) : undefined) });
		const s = await run(t, net, { go: true });
		assert.deepEqual([s.uploaded, s.failed, s.stoppedBy], [7, 1, undefined]);
		assert.deepEqual(logLines(t).find((r) => r.key === "strava:9004"), { at: "2026-11-21T00:00:00.000Z", key: "strava:9004", start: "2021-05-24T07:00:00", status: "failed", http: 422, note: "cannot read this file" });
	});

	it("a GPX with no track point is passed over and nothing is sent for it: intervals.icu refuses those (No tracks found)", async () => {
		const t = await bench({ noTrack: true });
		assert.ok(["strava:9007", "strava:9008", "strava:9010"].every((k) => uploadPlan(t.db, t.dataDir).some((i) => i.key === k)), "the plan has them; the file is what leaves them out");
		const dry = await run(t, icu());
		assert.deepEqual([dry.skipped.noTrack, dry.todo.some((i) => ["strava:9007", "strava:9008", "strava:9010"].includes(i.key))], [3, false]);
		const net = icu();
		const s = await run(t, net, { go: true });
		assert.deepEqual([s.skipped.noTrack, s.uploaded, s.failed], [3, 8, 0]);
		assert.ok(!net.posts().some((c) => ["strava:9007", "strava:9008", "strava:9010"].includes(c.query.external_id!)));
		assert.ok(!logLines(t).some((r) => r.key === "strava:9007" || r.key === "strava:9008"), "not logged, so a later run looks at the file again");
	});

	it("a GPX from the Strava app that crosses a pause goes as a FIT whose distance leaves the pause out", async () => {
		const made = stravaAppFit(APP_GPX(PAUSED), 222, 2)!;
		assert.equal(made.pauses, 1);
		const fit = readFit(made.fit);
		assert.equal(fitCrc(made.fit), 0, "the checksum over the whole file comes out zero, as FIT requires");
		assert.equal(fitCrc(made.fit.subarray(0, 12)), made.fit.readUInt16LE(12), "and the header has its own");
		assert.deepEqual(fit.records.map((r) => Math.round(r.distance)), [0, 111, 111, 222], "the hour-long step adds nothing");
		assert.deepEqual(fit.records.map((r) => r.time), [0, 20, 3600, 3620].map((s) => Date.parse(PAUSED[0]![2]) / 1000 + s));
		assert.deepEqual(fit.records[2]!.lat.toFixed(5), "41.35000");
		assert.deepEqual(fit.events, ["start", "stop", "start", "stop"], "the timer stops for the pause");
		assert.deepEqual([fit.session.elapsed, fit.session.timer, Math.round(fit.session.distance), fit.session.sport], [3620, 40, 222, 2]);
		assert.equal(fit.records[0]!.altitude, 450);

		assert.equal(stravaAppFit(APP_GPX(PAUSED), 5670, 2), undefined, "Strava counted the step (GPS lost while recording): the GPX goes as it is");
		assert.equal(stravaAppFit(APP_GPX(PAUSED), 5560, 2), undefined, "within 200 m of Strava's distance: as it is");
		assert.equal(stravaAppFit(APP_GPX(PAUSED, "Another Watch"), 222, 2), undefined, "only files the Strava app wrote");
		assert.equal(stravaAppFit(APP_GPX(PAUSED), 0, 2), undefined, "no distance from Strava: nothing to go by");
		const spike = APP_GPX([PAUSED[0]!, PAUSED[1]!, [41.35, 69.2, "2022-03-05T05:00:40Z"], [41.351, 69.2, "2022-03-05T05:01:00Z"]]);
		assert.equal(stravaAppFit(spike, 222, 2), undefined, "a jump with no time gap (a GPS spike) is not a pause");

		const t = await bench({ paused: true });
		const item = uploadPlan(t.db, t.dataDir).find((i) => i.key === "strava:9009")!;
		assert.equal(item.read().toString("utf8"), APP_GPX(PAUSED), "the archive's file is untouched");
		assert.deepEqual([item.payload().fileName, item.payload().pauses], ["9009.fit", 1]);
		assert.ok(item.payload().bytes.equals(made.fit));
		const net = icu();
		await run(t, net, { go: true, keys: ["strava:9009", "strava:9001"] });
		assert.deepEqual(net.posts().map((c) => [c.query.external_id, c.file!.name, c.query.description ?? null]), [
			["strava:9001", "9001.gpx", null],
			["strava:9009", "9009.fit", 'Восстановительный, "с остановкой"\nу моста'],
		], "the description goes as it was written in Strava, and only when there is one");
		assert.deepEqual(logLines(t).map((r) => [r.key, r.sent_as ?? null, r.pauses ?? null]), [["strava:9001", null, null], ["strava:9009", "9009.fit", 1]]);
	});

	it("--except leaves an item out for good: with go it is logged as left out, and later runs pass it over unasked", async () => {
		const t = await bench();
		const dry = await run(t, icu(), { except: ["strava:9004"] });
		assert.deepEqual([dry.skipped.leftOut, dry.todo.some((i) => i.key === "strava:9004"), logLines(t).length], [1, false, 0], "a dry run writes nothing");
		const net = icu();
		const s = await run(t, net, { go: true, limit: 1, except: ["strava:9004"] });
		assert.deepEqual([s.skipped.leftOut, s.uploaded], [1, 1]);
		assert.deepEqual(logLines(t).map((r) => [r.key, r.status]), [["strava:9004", "left out"], ["strava:9001", "new"]]);
		const later = icu();
		const s2 = await run(t, later, { go: true });
		assert.deepEqual([s2.skipped.leftOut, s2.skipped.logged, s2.uploaded], [1, 1, 6]);
		assert.ok(!later.posts().some((c) => c.query.external_id === "strava:9004"));
		assert.equal(logLines(t).filter((r) => r.key === "strava:9004").length, 1, "left out once, not again on every run");
		const lines: string[] = [];
		await run(t, icu(), { except: ["strava:9001"], log: (l) => lines.push(l) });
		assert.ok(lines.some((l) => /strava:9001 was uploaded before; --except does not take it out of intervals\.icu/.test(l)));
	});

	it("a stop asked for between two uploads ends the run there: the upload under way finishes with its type and its log line", async () => {
		const t = await bench();
		let posted = 0;
		const net = icu({ answer: (c) => void (c.method === "POST" && posted++) });
		const s = await run(t, net, { go: true, stopNow: () => (posted >= 1 ? "interrupted by SIGINT" : undefined) });
		assert.deepEqual([s.sent, s.uploaded, s.typesSet, s.stoppedBy, net.posts().length], [1, 1, 1, "interrupted by SIGINT", 1]);
		assert.deepEqual(logLines(t).map((r) => [r.key, r.status, r.type]), [["strava:9001", "new", "Ride"]]);
	});

	it("a type that could not be set is counted, and the upload is still logged as new", async () => {
		const t = await bench();
		const net = icu({ answer: (c) => (c.method === "PUT" ? new Response("busy", { status: 500 }) : undefined) });
		const s = await run(t, net, { go: true, keys: ["strava:9001"] });
		assert.deepEqual([s.sent, s.uploaded, s.typesSet, s.typesMissed, s.failed, s.stoppedBy], [1, 1, 0, 1, 0, undefined]);
		assert.equal(net.puts().length, 2, "one more try after the server error");
		assert.deepEqual(logLines(t).map((r) => [r.key, r.status, r.type ?? null]), [["strava:9001", "new", null]]);
	});

	it("a key or an athlete id that is missing or malformed is refused before anything is asked", async () => {
		const t = await bench();
		const net = icu();
		await assert.rejects(run(t, net, { apiKey: " " }), /INTERVALS_API_KEY is not set/);
		await assert.rejects(run(t, net, { athleteId: "i1/../x" }), /INTERVALS_ATHLETE_ID must look like i123456/);
		assert.equal(net.calls.length, 0);
	});
});

describe("bin/archive upload-intervals", () => {
	const callLog = (t: Bench) => join(t.base, "icu-calls.jsonl");
	const cliArgs = (t: Bench, args: string[]) => ["--experimental-strip-types", "--no-warnings", "--import", FAKE_ICU, CLI, "upload-intervals", ...args, "--data", t.dataDir];
	const cliEnv = (t: Bench, existing: unknown[], more: Record<string, string>) => ({
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? "",
		GARMIN_ARCHIVE_ONLY_UNDER: tmpdir(),
		INTERVALS_API_KEY: "test-key",
		INTERVALS_ATHLETE_ID: "i1",
		FAKE_ICU_LOG: callLog(t),
		FAKE_ICU_EXISTING: JSON.stringify(existing),
		...more,
	});
	function cli(t: Bench, args: string[], existing: unknown[] = [], more: Record<string, string> = {}) {
		const r = spawnSync(process.execPath, cliArgs(t, args), { encoding: "utf8", env: cliEnv(t, existing, more) });
		const calls = existsSync(callLog(t)) ? readFileSync(callLog(t), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
		rmSync(callLog(t), { force: true });
		return { code: r.status, out: r.stdout, all: r.stdout + r.stderr, calls };
	}

	it("without --go it prints the plan and sends nothing; with --go and --limit it sends that many and logs them", async () => {
		const t = await bench();
		t.db.close();
		const dry = cli(t, [], [{ external_id: "104", start_date_local: "2026-11-13T07:00:00" }]);
		assert.equal(dry.code, 0, dry.all);
		assert.match(dry.out, /^in the archive: strava training 3, strava yoga 1, garmin training 2, garmin breathing 1, garmin yoga 1$/m);
		assert.match(dry.out, /^passed over: 0 uploaded before \(log\), 1 already in intervals\.icu, 0 left out by --skip\/--source\/--keys, 0 left out for good \(--except\), 0 with no track in the file$/m);
		assert.match(dry.out, /^to send: 7 \(garmin 3, strava 4\), from 2021-04-24 to 2026-11-12$/m);
		assert.match(dry.out, /^ {2}2021-04-24T13:25:00 strava:9001 Велосипед -> Ride "Дневной велозаезд" 9001\.gpx$/m);
		assert.match(dry.out, /nothing was sent; add --go to upload\n$/);
		assert.deepEqual(dry.calls.map((c) => c.method), ["GET"]);

		const go = cli(t, ["--go", "--limit", "2", "--skip", "yoga"]);
		assert.equal(go.code, 0, go.all);
		assert.match(go.out, /^sent: 2 \(garmin 0, strava 2\), from 2021-04-24 to 2021-07-26$/m);
		assert.match(go.out, /uploaded 2 new, 0 intervals\.icu had already, 0 failed, types set 2\n$/);
		assert.deepEqual(go.calls.map((c) => [c.method, c.path, c.body?.file ?? null]), [
			["GET", "/api/v1/athlete/i1/activities", null],
			["POST", "/api/v1/athlete/i1/activities", "9001.gpx"],
			["PUT", "/api/v1/activity/i1001", null],
			["POST", "/api/v1/athlete/i1/activities", "9003.fit"],
			["PUT", "/api/v1/activity/i1002", null],
		]);
		assert.ok(go.calls.every((c) => c.auth === "set"));
		assert.ok(!go.all.includes("test-key"), "the key is never printed");
	});

	it("a run that stops early says how much it really sent", async () => {
		const t = await bench();
		t.db.close();
		const r = cli(t, ["--go"], [], { FAKE_ICU_REFUSE_FROM: "2" });
		assert.equal(r.code, 1, r.all);
		assert.match(r.out, /^sent: 2 of 8 \(garmin 0, strava 2\), from 2021-04-24 to 2021-05-24$/m);
		assert.match(r.out, /uploaded 1 new, 0 intervals\.icu had already, 0 failed, types set 1; stopped: intervals\.icu refused the key \(HTTP 401\)\n$/);
	});

	it("Ctrl-C stops between two uploads: each upload that went out has its line in the log", async () => {
		const t = await bench();
		t.db.close();
		const child = spawn(process.execPath, cliArgs(t, ["--go"]), { env: cliEnv(t, [], { FAKE_ICU_DELAY_MS: "200" }) });
		let out = "";
		const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
		await new Promise<void>((resolve) => {
			child.stdout.on("data", (d) => {
				out += d;
				if (/made i1001/.test(out)) resolve();
			});
			child.on("close", () => resolve());
		});
		child.kill("SIGINT");
		const code = await closed;
		assert.equal(code, 1, out);
		assert.match(out, /SIGINT: stopping after the upload under way/);
		assert.match(out, /; stopped: interrupted by SIGINT\n$/);
		const sent = Number(out.match(/^sent: (\d+) of 8 /m)?.[1]);
		assert.ok(sent >= 1 && sent < 8, out);
		assert.equal(logLines(t).length, sent, "every upload that went out is in the log");
		assert.ok(!existsSync(join(t.dataDir, "sync.lock")), "the lock is let go");
	});

	it("refuses a wrong --skip or --source, and runs only while no sync holds the lock", async () => {
		const t = await bench();
		t.db.close();
		assert.match(cli(t, ["--skip", "swimming"]).all, /error: --skip takes training, yoga, breathing/);
		assert.match(cli(t, ["--source", "polar"]).all, /error: --source takes garmin or strava/);
		assert.match(cli(t, ["--keys", "garmin:1,polar:2"]).all, /error: --keys takes garmin:<id> or strava:<id>, not polar:2/);
		assert.match(cli(t, ["--except", "strava:x"]).all, /error: --except takes garmin:<id> or strava:<id>, not strava:x/);
		writeFileSync(join(t.dataDir, "sync.lock"), `${process.pid} ?`);
		const held = cli(t, []);
		assert.equal(held.code, 1);
		assert.match(held.all, /error: a sync or an import is running; try again when it has finished/);
		assert.deepEqual(held.calls, []);
	});
});

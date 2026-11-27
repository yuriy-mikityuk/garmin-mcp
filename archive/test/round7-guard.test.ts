// Round 7 (review7/changes7.md), rules 4, 5 and 6, pinned. Each test here fails on the sources of
// round 6 and passes on round 7's. review7/tests-guard7.md says how each test fails on round 6's
// sources, and which single changes to the sources each one notices.
//
// The fence (src/db.ts insideFence), rule 4:
//   - each path the fence judges (the data folder, garmin.sqlite, files, export, sync.lock) and the
//     fence itself may follow 40 links, a count of its own each; a path that needs more leads nowhere
//     this check can name and is refused, "(a link to nowhere: more than 40 links)" when its name lies
//     under the fence;
//   - a garmin.sqlite at the head of 45 links that lead where nothing is yet, the last of them out of
//     the fence, is refused by openArchive, runSync, runImport and the command line's import and
//     sync, and nothing is made outside;
//   - files and export 35 links deep each: one does not spend the other's count, and the one that
//     leads out is refused with the place it leads to;
//   - 40 links are followed and 41 are not, for a path and for the fence itself;
//   - a loop of links at garmin.sqlite, at export or as the fence is refused that way, never a stack
//     overflow.
// Making the data folder (src/db.ts openArchive), rule 5:
//   - "F/link/../d", where F/link leads out to a folder that exists: F/d is made and the archive
//     opens there; nothing is made where the link leads.
// The order of asking after a refusal (src/sync.ts itemLooks and the two loops), rule 6, for files
// and for details each:
//   - after an outage that left thirty-two outage-class items, the first run in which Garmin refuses
//     everything asks the route eleven times: ten that make it quiet, and one more that met the
//     outage, refused as well; then the run says the rest waits;
//   - in the quiet state an item that is stored starts the count again, and ten more in a row end it;
//   - over the next thirty daily runs no run asks more than eleven times, and every activity is asked
//     again within the eight daily runs a look a week allows. With 34 or more outage-class items the
//     class drains one item a run and the last ones wait longer (36 items: ten runs); that is the
//     price of the eleven, kept on purpose (tests-guard7.md, SOURCE DEFECT 1).
//
// The chains of links here lead to places where nothing is yet. While the end of a chain exists, the
// system's realpath resolves its last 32 links by itself (more it cannot: ELOOP), and only a chain it
// cannot resolve is walked by the fence one link at a time.
//
// Garmin is test/fake-garmin.ts, the clock moves only when the code sleeps or a test moves it, and
// every archive lives in a temp folder of its own. Nothing here talks to the network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { activityDetailPath, activityFilePath } from "../src/datasets.ts";
import { DB_FILE, insideFence, openArchive } from "../src/db.ts";
import { runImport } from "../src/imports.ts";
import { type RunSummary, runSync } from "../src/sync.ts";
import { addDays } from "../src/util.ts";
import { makeStravaExport, stravaDateRu } from "./export-kit.ts";
import { apiError, type Call, FakeGarmin } from "./fake-garmin.ts";

globalThis.fetch = () => Promise.reject(new Error("tests do not talk to the network"));

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NO_NETWORK = fileURLToPath(new URL("./no-network.mjs", import.meta.url));
const FAKE_NETWORK = fileURLToPath(new URL("./fake-network.ts", import.meta.url));
const KEY = "GCDC_a-key-for-the-fake-only";
const NOW = "2026-11-26T08:00:00Z";

const cleanups: (() => void)[] = [];
afterEach(() => {
	// Every one of them runs, also when one before it fails.
	let first: unknown;
	while (cleanups.length) {
		try {
			cleanups.pop()!();
		} catch (err) {
			first ??= err;
		}
	}
	if (first) throw first;
});

/** A folder of the test's own, removed when the test is over. */
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "garmin-archive-round7-guard-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

// ---- the fence ---------------------------------------------------------------------------------

/** Runs `body` with the fence set to `fence` (not set at all for undefined), and puts the variable back. */
async function fenced<T>(fence: string | undefined, body: () => T | Promise<T>): Promise<T> {
	const saved = process.env.GARMIN_ARCHIVE_ONLY_UNDER;
	try {
		if (fence === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		else process.env.GARMIN_ARCHIVE_ONLY_UNDER = fence;
		return await body();
	} finally {
		if (saved === undefined) delete process.env.GARMIN_ARCHIVE_ONLY_UNDER;
		else process.env.GARMIN_ARCHIVE_ONLY_UNDER = saved;
	}
}

/**
 * A chain of `links` links whose end is not there: `head` is the first, the others are 1, 2, ... in
 * the folder `hops`, and the last leads to `end`. `says()` reads what each of them says, in order.
 */
function chain(head: string, links: number, end: string, hops: string) {
	mkdirSync(hops, { recursive: true });
	const names = [head, ...Array.from({ length: links - 1 }, (_, i) => join(hops, String(i + 1)))];
	names.forEach((name, i) => symlinkSync(names[i + 1] ?? end, name));
	const says = () => names.map((name) => readlinkSync(name));
	return { names, before: says(), says };
}

/** A fence with a data folder below it, and a folder beside it that is outside. */
function fenceLayout() {
	const base = tempDir();
	const fence = join(base, "fence");
	const outside = join(base, "outside");
	const dataDir = join(fence, "data");
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(outside);
	return { base, fence, outside, dataDir };
}

/** What the fence says when it refuses `path`; `to` is where a link leads, named when `path` lies under the fence. */
const refusal = (fence: string, path: string, to?: string) => `refusing to work on an archive outside ${fence}: ${path}${to === undefined ? "" : ` (a link to ${to})`}`;
/** Where a path leads that needs more than 40 links. */
const NOWHERE = "nowhere: more than 40 links";
/** An assert.throws check: an Error with exactly this message. */
const saying = (message: string) => (err: unknown) => {
	assert.ok(err instanceof Error, `an Error, not ${String(err)}`);
	assert.equal(err.message, message);
	return true;
};

/** Opens the archive, and closes it when the test is over if nothing closed it before (also when it opened although it should not). */
const openOrClose = (dataDir: string, opts?: { readOnly?: boolean }) => {
	const db = openArchive(dataDir, opts);
	cleanups.push(() => {
		if (db.isOpen) db.close();
	});
	return db;
};

/** A small Strava archive: one ride. */
const stravaZip = () => makeStravaExport([{ id: 9001, date: stravaDateRu("2026-11-20T06:00:00Z") }]);

/** Runs the command line to its end: PATH, HOME and the fence, no key unless given, no network but the fake one when preloaded. */
function cli(args: string[], o: { fence: string; env?: Record<string, string>; preload?: string[] }) {
	const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARMIN_ARCHIVE_ONLY_UNDER: o.fence, ...o.env };
	const preload = [NO_NETWORK, ...(o.preload ?? [])].flatMap((file) => ["--import", file]);
	const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", ...preload, CLI, ...args], { encoding: "utf8", env, timeout: 120_000 });
	const out = r.stdout ?? "";
	const err = r.stderr ?? "";
	return { code: r.status, out, err, all: `${r.error ? `${r.error.message}\n` : ""}${out}${err}` };
}

describe("the fence: each path may follow 40 links, a count of its own, and one that needs more leads nowhere and is refused", () => {
	it("a garmin.sqlite at the head of 45 links that lead where nothing is yet, the last of them out of the fence, is refused by insideFence, openArchive, runSync and runImport as a link to nowhere, and nothing is made outside", async () => {
		const t = fenceLayout();
		const links = chain(join(t.dataDir, DB_FILE), 45, join(t.outside, "db.sqlite"), join(t.fence, "hops"));
		// The two that are handed a database get one that lies inside the fence: only the data folder is wrong.
		const db = openOrClose(join(t.fence, "elsewhere"));
		const fake = new FakeGarmin();
		fake.addActivity(601, "2026-11-25 10:00:00");
		const zip = join(t.base, "strava.zip");
		writeFileSync(zip, stravaZip());
		const refused = saying(refusal(t.fence, join(t.dataDir, DB_FILE), NOWHERE));
		await fenced(t.fence, async () => {
			assert.throws(() => insideFence(t.dataDir), refused);
			assert.throws(() => openOrClose(t.dataDir), refused);
			assert.throws(() => openOrClose(t.dataDir, { readOnly: true }), refused);
			await assert.rejects(runSync({ db, client: fake, dataDir: t.dataDir, now: () => new Date(NOW), sleep: async () => {}, minIntervalMs: 1, budget: 100 }), refused);
			assert.throws(() => runImport({ db, dataDir: t.dataDir, file: zip, now: () => new Date(NOW) }), refused);
		});
		assert.deepEqual(readdirSync(t.outside), [], "nothing was made outside the fence");
		assert.deepEqual(readdirSync(t.dataDir), [DB_FILE], "nothing was made beside the link");
		assert.deepEqual(links.says(), links.before, "the links are as they were");
		assert.deepEqual(fake.calls, [], "Garmin was not asked");
	});

	it("the command line's import and sync refuse a data folder whose garmin.sqlite is such a chain: exit code 1, the one line that names the link to nowhere, no lock, and nothing made outside", () => {
		const t = fenceLayout();
		const zip = join(t.base, "strava.zip");
		writeFileSync(zip, stravaZip());
		// With a key and a Garmin that answers, only the fence keeps the sync from making its archive where the chain ends.
		const commands = {
			import: { args: ["import", zip], o: {} },
			sync: { args: ["sync", "--interval-ms", "1"], o: { preload: [FAKE_NETWORK], env: { GARMIN_API_KEY: KEY, FAKE_GARMIN: "healthy" } } },
		};
		for (const [command, { args, o }] of Object.entries(commands)) {
			const dataDir = join(t.fence, `data-${command}`);
			const outside = join(t.outside, command);
			mkdirSync(dataDir);
			mkdirSync(outside);
			const links = chain(join(dataDir, DB_FILE), 45, join(outside, "db.sqlite"), join(t.fence, `hops-${command}`));
			const r = cli([...args, "--data", dataDir], { fence: t.fence, ...o });
			assert.deepEqual([r.code, r.out, r.err], [1, "", `error: ${refusal(t.fence, join(dataDir, DB_FILE), NOWHERE)}\n`], `${command}\n${r.all}`);
			assert.deepEqual(readdirSync(outside), [], `${command}: nothing was made outside the fence`);
			assert.deepEqual(readdirSync(dataDir), [DB_FILE], `${command}: no archive, no lock, nothing beside the link`);
			assert.deepEqual(links.says(), links.before, `${command}: the links are as they were`);
		}
	});

	it("files and export at the head of 35 links each: neither spends the other's count, so files, whose chain ends inside, is let in, and export, whose chain ends outside, is refused with the place it leads to", async () => {
		const t = fenceLayout();
		const store = join(t.fence, "store");
		mkdirSync(store);
		chain(join(t.dataDir, "files"), 35, join(store, "files"), join(t.fence, "hops-files"));
		await fenced(t.fence, () => assert.doesNotThrow(() => insideFence(t.dataDir), "files alone, 35 links deep and inside, is let in"));
		chain(join(t.dataDir, "export"), 35, join(t.outside, "kept"), join(t.fence, "hops-export"));
		const db = openOrClose(join(t.fence, "elsewhere"));
		const zip = join(t.base, "strava.zip");
		writeFileSync(zip, stravaZip());
		const refused = saying(refusal(t.fence, join(t.dataDir, "export"), join(realpathSync(t.outside), "kept")));
		await fenced(t.fence, () => {
			assert.throws(() => insideFence(t.dataDir), refused);
			assert.throws(() => openOrClose(t.dataDir), refused);
			assert.throws(() => runImport({ db, dataDir: t.dataDir, file: zip, now: () => new Date(NOW) }), refused);
		});
		assert.deepEqual(readdirSync(t.outside), [], "nothing was made outside the fence");
		assert.deepEqual(readdirSync(store), [], "nor where files leads");
	});

	it("the refusal of export at the head of 35 links that lead out names the place they lead to, not a link on the way", async () => {
		const t = fenceLayout();
		chain(join(t.dataDir, "export"), 35, join(t.outside, "kept"), join(t.fence, "hops"));
		await fenced(t.fence, () => assert.throws(() => insideFence(t.dataDir), saying(refusal(t.fence, join(t.dataDir, "export"), join(realpathSync(t.outside), "kept")))));
	});

	it("40 links that lead where nothing is yet are followed to their end and 41 are not: a garmin.sqlite 40 deep is let in and the archive is made where the chain ends, inside the fence; 41 deep is refused as a link to nowhere and nothing is made", async () => {
		for (const links of [40, 41]) {
			const t = fenceLayout();
			const store = join(t.fence, "store");
			mkdirSync(store);
			chain(join(t.dataDir, DB_FILE), links, join(store, "db.sqlite"), join(t.fence, "hops"));
			await fenced(t.fence, () => {
				if (links === 40) {
					assert.doesNotThrow(() => insideFence(t.dataDir), "40 links");
					openArchive(t.dataDir).close();
					assert.ok(lstatSync(join(store, "db.sqlite")).isFile(), "the archive is where the 40 links lead");
				} else {
					assert.throws(() => openOrClose(t.dataDir), saying(refusal(t.fence, join(t.dataDir, DB_FILE), NOWHERE)), "41 links");
					assert.deepEqual(readdirSync(store), [], "41 links: nothing was made where they lead");
				}
			});
			assert.deepEqual(readdirSync(t.outside), [], `${links} links: nothing was made outside the fence`);
		}
	});

	it("a loop of links where garmin.sqlite or export should be (a link to itself, two links to each other, three in a ring) is refused as a link to nowhere by insideFence and openArchive, and nothing runs out of stack", async () => {
		const loops: Record<string, (head: string, dir: string) => void> = {
			"a link to itself": (head) => symlinkSync(head, head),
			"two links to each other": (head, dir) => {
				symlinkSync(join(dir, "loop"), head);
				symlinkSync(head, join(dir, "loop"));
			},
			"three in a ring": (head, dir) => {
				symlinkSync(join(dir, "ring-1"), head);
				symlinkSync(join(dir, "ring-2"), join(dir, "ring-1"));
				symlinkSync(head, join(dir, "ring-2"));
			},
		};
		for (const name of [DB_FILE, "export"]) {
			for (const [form, make] of Object.entries(loops)) {
				const t = fenceLayout();
				make(join(t.dataDir, name), t.fence);
				const refused = saying(refusal(t.fence, join(t.dataDir, name), NOWHERE));
				await fenced(t.fence, () => {
					assert.throws(() => insideFence(t.dataDir), refused, `${name}, ${form}: insideFence`);
					assert.throws(() => openOrClose(t.dataDir), refused, `${name}, ${form}: openArchive`);
				});
				assert.deepEqual(readdirSync(t.dataDir), [name], `${name}, ${form}: nothing was made beside the link`);
			}
		}
	});

	it("the fence itself named through 40 links that lead where nothing is yet is placed where they lead, and a data folder there is let in and made; through 41 it leads nowhere and every data folder is refused, also one named through the fence's own name", async () => {
		for (const links of [40, 41]) {
			const base = tempDir();
			const real = join(base, "fence-to-be");
			const fence = join(base, "fence-link");
			chain(fence, links, real, join(base, "hops"));
			const dataDir = join(real, "data");
			await fenced(fence, () => {
				if (links === 40) {
					assert.doesNotThrow(() => insideFence(dataDir), "a fence 40 links deep");
					openArchive(dataDir).close();
					assert.ok(lstatSync(join(dataDir, DB_FILE)).isFile(), "the archive is made below where the fence leads");
					return;
				}
				assert.throws(() => insideFence(dataDir), saying(refusal(fence, dataDir)), "a data folder below where the 41 links lead");
				assert.throws(() => openOrClose(dataDir), saying(refusal(fence, dataDir)), "openArchive there");
				assert.throws(() => insideFence(join(fence, "data")), saying(refusal(fence, join(fence, "data"), NOWHERE)), "a data folder named through the fence's own name");
				assert.throws(() => insideFence(join(base, "elsewhere")), saying(refusal(fence, join(base, "elsewhere"))), "a data folder elsewhere");
				assert.ok(!existsSync(real), "nothing was made where the fence leads");
			});
		}
	});

	it("a fence that is a loop of links leads nowhere: every data folder is refused, also one named through the loop's own name", async () => {
		const base = tempDir();
		const fence = join(base, "ring-a");
		symlinkSync(join(base, "ring-b"), fence);
		symlinkSync(fence, join(base, "ring-b"));
		await fenced(fence, () => {
			assert.throws(() => insideFence(join(fence, "data")), saying(refusal(fence, join(fence, "data"), NOWHERE)));
			assert.throws(() => openOrClose(join(fence, "data")), saying(refusal(fence, join(fence, "data"), NOWHERE)));
			assert.throws(() => insideFence(join(base, "data")), saying(refusal(fence, join(base, "data"))));
		});
		assert.deepEqual(readdirSync(base).sort(), ["ring-a", "ring-b"], "nothing was made");
	});
});

// ---- making the data folder --------------------------------------------------------------------

/** Everything below a folder: each path with what it is. */
const holds = (dir: string) =>
	(readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
		const stat = lstatSync(join(dir, name));
		return [name, stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : "folder"];
	});

describe("openArchive makes the data folder the fence judged, by its name", () => {
	it("a data folder written F/link/../d, where F/link leads out of F to a folder that exists: F/d is made and the archive opens there, also read-only afterwards, and nothing is made where the link leads; with the fence set to F and without a fence", async () => {
		for (const fence of [true, false]) {
			const base = tempDir();
			const F = join(base, "fence");
			const out = join(base, "out");
			mkdirSync(join(out, "x", "y"), { recursive: true });
			mkdirSync(F);
			symlinkSync(join(out, "x", "y"), join(F, "link"));
			// Written by hand: join() would take "link/.." away before the program sees it.
			const given = `${join(F, "link")}${sep}..${sep}d`;
			const what = fence ? "fenced into F" : "no fence";
			await fenced(fence ? F : undefined, () => {
				const db = openOrClose(given);
				assert.deepEqual({ ...(db.prepare("SELECT count(*) AS n FROM meta WHERE key = 'schema_version'").get() as object) }, { n: 1 }, `${what}: the archive was made`);
				db.close();
				openOrClose(given, { readOnly: true }).close();
			});
			const inF = holds(F).filter(([name]) => !/garmin\.sqlite-(wal|shm)$/.test(name!));
			assert.deepEqual(inF, [["d", "folder"], [join("d", DB_FILE), "file"], ["link", "link"]], `${what}: F/d was made and holds the archive`);
			assert.deepEqual(holds(out), [["x", "folder"], [join("x", "y"), "folder"]], `${what}: nothing was made where the link leads`);
		}
	});
});

// ---- the order of asking after a refusal -----------------------------------------------------------

/** Local today in the fake's zone at the clock the runs begin with. */
const TODAY = "2026-11-26";
const DAY = 24 * 3600_000;
/** `n` numbers from `first` on. */
const ids = (first: number, n: number) => Array.from({ length: n }, (_, i) => first + i);

/** The two things kept per activity: where each is asked for and where its state is stored. */
const KINDS = [
	{ what: "file", step: "activity_files", path: activityFilePath, status: "file_status", looks: "file_attempts" },
	{ what: "detail", step: "activity_details", path: activityDetailPath, status: "detail_status", looks: "detail_attempts" },
] as const;
type Kind = (typeof KINDS)[number];

/** The activity a request asks the route of `k` about, or undefined for any other request. */
const itemOf = (k: Kind, path: string) => {
	const id = Number(path.slice(path.lastIndexOf("/") + 1));
	return path === k.path(id) ? id : undefined;
};

/** Ways of answering one item other than the route's way: with the thing, with 403, with an empty body, with something that is not the thing. */
type Way = "given" | "403" | "empty" | "wrong";

/** A page that came in place of a file. */
const NOT_A_FILE = new TextEncoder().encode("<html>Service unavailable</html>");

/**
 * An archive in a temp folder and a fake Garmin with `n` activities, one a day, 600 today's (the
 * newest), each with its file and its detail. Garmin answers the route of `k` with 503 until
 * `refuse()`, then with 404, except for an item `say(id, way)` names. `daily()` makes one run of the
 * list and the step, each at the same time of day as the first, and says what it asked the route.
 */
function route(k: Kind, n: number) {
	const dir = tempDir();
	const db = openArchive(dir);
	cleanups.push(() => db.close());
	const fake = new FakeGarmin();
	for (let i = 0; i < n; i++) fake.addActivity(600 + i, `${addDays(TODAY, -i)} 10:00:00`);
	let status = 503;
	const ways = new Map<number, Way>();
	fake.fail = (c: Call) => {
		const id = itemOf(k, c.path);
		if (id === undefined) return undefined;
		const way = ways.get(id);
		if (way === "403") return apiError(403, c.path);
		return way === undefined ? apiError(status, c.path) : undefined;
	};
	// An empty body for a detail is the client's null; for a file, no bytes.
	fake.override = (c: Call) => {
		const id = itemOf(k, c.path);
		return id !== undefined && ways.get(id) === "empty" ? { value: null } : undefined;
	};
	const say = (id: number, way: Way) => {
		ways.set(id, way);
		if (k.what === "file") fake.files.set(id, way === "empty" ? new Uint8Array() : way === "wrong" ? NOT_A_FILE : new Uint8Array([0x50, 0x4b, 3, 4, id % 256]));
		else fake.details.set(id, { activityId: way === "wrong" ? id + 1_000_000 : id, summaryDTO: { distance: 8126.4 } });
	};
	const start = Date.parse("2026-11-25T20:00:00Z");
	const clock = { t: start };
	const logs: string[] = [];
	let day = 0;
	return {
		fake,
		refuse() {
			status = 404;
		},
		say,
		async daily(): Promise<{ s: RunSummary; asked: number[]; rowLines: string[] }> {
			const from = fake.calls.length;
			const said = logs.length;
			const s = await runSync({
				db,
				client: fake,
				dataDir: dir,
				now: () => new Date(clock.t),
				sleep: async (ms) => void (clock.t += ms),
				minIntervalMs: 1000,
				budget: 10_000,
				only: ["activity_list", k.step],
				log: (line) => logs.push(line),
			});
			day++;
			clock.t = start + day * DAY;
			const asked = fake.calls.slice(from).flatMap((c) => {
				const id = itemOf(k, c.path);
				return id === undefined ? [] : [id];
			});
			return { s, asked, rowLines: logs.slice(said).filter((line) => line.includes("answers in a row")) };
		},
		/** [activity, Garmin's last answer, answers without the thing] for each activity. */
		states: () =>
			(db.prepare(`SELECT activity_id AS id, ${k.status} AS status, ${k.looks} AS looks FROM activity ORDER BY activity_id`).all() as { id: number; status: number | null; looks: number }[]).map((r) => [r.id, r.status, r.looks]),
	};
}
type Route = ReturnType<typeof route>;

/** Daily runs in which the route answers 503: each run leaves two more items that met the outage and have no look. */
async function outage(t: Route, runs: number) {
	for (let i = 0; i < runs; i++) await t.daily();
}

/** What the log says when the route stops being asked. */
const rowLine = (k: Kind, n: number) => `activity ${k.what}s: ${n} answers in a row without the ${k.what}; the rest waits for the next run`;

/**
 * The items that waited longer than `most` runs: from before the first run to their first ask, between
 * two asks, or from their last ask to the end, each as [activity, the run it waited from (-1: before
 * the first), the run it was next asked in (runs.length: not by the end)].
 */
function waitsOver(runs: number[][], items: number[], most: number): [number, number, number][] {
	const out: [number, number, number][] = [];
	for (const id of items) {
		const at = [-1, ...runs.flatMap((asked, i) => (asked.includes(id) ? [i] : [])), runs.length];
		for (let i = 1; i < at.length; i++) if (at[i]! - at[i - 1]! > most) out.push([id, at[i - 1]!, at[i]!]);
	}
	return out;
}

describe("the order of asking after an outage that turns into refusals: ten in a row make the route quiet, and one more refusal of an item that met the outage ends the run's asking", () => {
	for (const k of KINDS) {
		it(`${k.what}s: after sixteen daily runs of 503 have left all thirty-two activities as items that met the outage, the first run in which Garmin refuses everything asks the route eleven times, the ten that met the outage first and one more, and says the rest waits; the next run asks ten loud ones and one more that met the outage`, async () => {
			const t = route(k, 32);
			await outage(t, 16);
			assert.deepEqual(t.states(), ids(600, 32).map((id) => [id, 503, 0]), "all thirty-two met the outage, and none has a look");

			t.refuse();
			const first = await t.daily();
			assert.deepEqual(first.asked, ids(600, 11), "the eleven that met the outage first, each once");
			assert.deepEqual([first.s.steps[k.step]!.requests, first.s.steps[k.step]!.errors, first.s.stoppedReason], [11, 11, undefined]);
			assert.equal(first.rowLines.at(-1), rowLine(k, 11), "the last word about the route: the rest waits");
			assert.deepEqual(t.states(), [...ids(600, 11).map((id) => [id, 404, 1]), ...ids(611, 21).map((id) => [id, 503, 0])], "eleven looks; the other twenty-one wait, still as items that met the outage");

			// The next day the eleven are loud and due: the ten newest of them, then the oldest outage left; 610 waits.
			const second = await t.daily();
			assert.deepEqual(second.asked, [...ids(600, 10), 611]);
			assert.equal(second.rowLines.at(-1), rowLine(k, 11));
		});

		it(`${k.what}s: the refusal that ends the asking in the quiet state may come in any way: HTTP 403, an empty body or ${k.what === "file" ? "something that is not a file" : "the detail of another activity"} ends it as a 404 does, at eleven requests`, async () => {
			const noted = { "403": 403, empty: 204, wrong: k.what === "file" ? 415 : 422 };
			for (const way of ["403", "empty", "wrong"] as const) {
				const t = route(k, 32);
				await outage(t, 16);
				t.refuse();
				// 600..609 are refused with 404 and make the route quiet; 610, the next that met the outage, is answered this way.
				t.say(610, way);
				const first = await t.daily();
				assert.deepEqual(first.asked, ids(600, 11), way);
				assert.equal(first.rowLines.at(-1), rowLine(k, 11), way);
				assert.deepEqual(t.states().slice(10, 12), [[610, noted[way], 1], [611, 503, 0]], way);
			}
		});

		it(`${k.what}s: in the quiet state an item that met the outage and is answered with its ${k.what} starts the count again, and it takes ten more refusals in a row to end the asking: twenty-one requests in all`, async () => {
			const t = route(k, 32);
			await outage(t, 16);
			// Twelve new activities, never asked and so first in line, 700 the newest. Garmin refuses everything but the
			// file (or the detail) of 600, the activity that met the outage first and so the first asked once the route is quiet.
			for (let i = 0; i < 12; i++) t.fake.addActivity(700 + i, `${TODAY} ${String(23 - i).padStart(2, "0")}:00:00`);
			t.refuse();
			t.say(600, "given");
			const r = await t.daily();
			assert.deepEqual(r.asked, [...ids(700, 10), 600, ...ids(601, 10)], "ten new ones refused, 600 stored, ten more refused");
			assert.deepEqual([r.s.steps[k.step]!.requests, r.s.steps[k.step]!.written, r.s.steps[k.step]!.errors], [21, 1, 20]);
			assert.deepEqual(r.rowLines, [rowLine(k, 10), rowLine(k, 10)], "quiet after the first ten, stopped at the tenth after the stored one");
			const states = new Map(t.states().map(([id, ...rest]) => [id, rest]));
			assert.deepEqual(states.get(600), [200, 0], "600 is stored");
			assert.deepEqual([710, 711].map((id) => states.get(id)), [[null, 0], [null, 0]], "the two new ones behind the ten wait");
			assert.deepEqual(ids(611, 21).map((id) => states.get(id)), ids(611, 21).map(() => [503, 0]), "the outage items behind the stop wait");
		});

		it(`${k.what}s: over the thirty daily runs after the outage turned into refusals, no run asks the route more than eleven times, and every one of the thirty-two activities is asked again within eight daily runs, the most a look a week allows`, async () => {
			const t = route(k, 32);
			await outage(t, 16);
			t.refuse();
			const runs: number[][] = [];
			for (let i = 0; i < 30; i++) runs.push((await t.daily()).asked);
			assert.deepEqual(runs.flatMap((asked, i) => (asked.length > 11 ? [[i, asked.length]] : [])), [], "[run, requests] of runs that asked more than eleven times");
			assert.deepEqual(waitsOver(runs, ids(600, 32), 8), [], "[activity, from run, to run] of waits longer than eight runs");
		});

	}
});

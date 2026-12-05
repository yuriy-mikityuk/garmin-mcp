// The hourly job and what it leans on, each run the way it runs for real:
//
//   bin/hourly.sh               a small sync, the dashboard, the dashboard to the server
//   bin/publish-dashboard.sh    the page on stdin to ssh, with the account and key from .env
//   sync --wait N               the daily run waiting for the hourly one that holds the lock
//
// The two scripts run in a throwaway project of their own, as test/wrapper.test.ts runs bin/sync.sh:
// a temp folder with copies of the scripts, a .env with made-up values only, a stand-in for the
// command line that records what it was started with, and stand-ins for the tools the scripts call
// by their full paths (nc, caffeinate, ssh). The copies differ from bin/ only in those paths, so no
// test here opens a connection, starts the real ssh or writes outside its temp folder.
// `sync --wait` is the real command line against the made-up Garmin account of
// test/fake-network.ts (preloaded), in a temp archive behind the fence (GARMIN_ARCHIVE_ONLY_UNDER).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { lockToken } from "../src/cli.ts";

const BIN = fileURLToPath(new URL("../bin/", import.meta.url));
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const FAKE_NETWORK = fileURLToPath(new URL("./fake-network.ts", import.meta.url));
const HOST = "personal.connectapi.garmin.com";
/** What the hourly sync asks for: what a new night or workout brings, and nothing of the backlog. */
const ONLY = "activity_list,daily_summary,sleep,hrv_summary,vo2max,body_battery,daily_extra,activity_files,activity_details";
/** The made-up upload account of these tests (example.org is kept for examples). */
const TARGET = "health-upload@example.org";
/** What publish-dashboard.sh gives ssh between the key and -T, always. */
const SSH_OPTIONS = [
	"-o", "IdentitiesOnly=yes",
	"-o", "ControlMaster=no",
	"-o", "ControlPath=none",
	"-o", "ForwardAgent=no",
	"-o", "ClearAllForwardings=yes",
	"-o", "PermitLocalCommand=no",
	"-o", "BatchMode=yes",
	"-o", "ConnectTimeout=20",
	"-o", "ServerAliveInterval=15",
	"-o", "ServerAliveCountMax=2",
];
/** The .env of the throwaway project: one line to tell whether it was loaded, a made-up key, the upload. */
const ENV_LINES = ["HOURLY_TEST_ENV=loaded", "GARMIN_API_KEY=GCDC_a-made-up-key-for-these-tests", `HEALTH_UPLOAD=${TARGET}`, "HEALTH_UPLOAD_KEY=~/.ssh/health_upload"];
const NOTHING_SET = "publish: HEALTH_UPLOAD and HEALTH_UPLOAD_KEY are not set in .env; nothing sent";

/** For a path inside a shell script: one word, whatever characters the temp folder has in its name. */
const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A line that begins with the time, as the scripts (`date '+%F %T'`) and the command line write it. */
const stamped = (text: string) => new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d ${escapeRe(text)}$`);
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

/** Each line as expected: the same text, or one that matches. */
function sameLines(actual: string[], expected: (string | RegExp)[], what = "the log") {
	const all = `${what}:\n${actual.join("\n")}`;
	assert.equal(actual.length, expected.length, all);
	expected.forEach((e, i) => (typeof e === "string" ? assert.equal(actual[i], e, all) : assert.match(actual[i]!, e, all)));
}

/**
 * Builds the throwaway project.
 *
 *   <tmp>/proj/.env                      ENV_LINES, or the text given, or none (env: false)
 *   <tmp>/proj/archive/bin/              hourly.sh, publish-dashboard.sh, find-node.sh; the tools' paths replaced
 *   <tmp>/proj/archive/src/cli.ts        the stand-in for the command line
 *   <tmp>/tools/                         nc, caffeinate, ssh, and path/sleep
 *   <tmp>/seen/                          what each stand-in was called with; `events` has every call in order
 *   <tmp>/home/.nvm/versions/node/...    the Node that runs this test, where find-node.sh looks first
 */
function project(t: TestContext, o: { env?: string | false; node?: false } = {}) {
	const tmp = mkdtempSync(join(tmpdir(), "garmin-archive-hourly-"));
	t.after(() => rmSync(tmp, { recursive: true, force: true }));
	const root = join(tmp, "proj", "archive");
	const tools = join(tmp, "tools");
	const seenDir = join(tmp, "seen");
	const home = join(tmp, "home");
	const nodeDir = join(home, ".nvm", "versions", "node", "v24.0.0", "bin");
	for (const dir of [join(root, "bin"), join(root, "src"), join(tools, "path"), seenDir, nodeDir]) mkdirSync(dir, { recursive: true });
	symlinkSync(process.execPath, join(nodeDir, "node"));

	const tool = (file: string, body: string) => {
		writeFileSync(file, `#!/bin/sh\n${body}\n`);
		chmodSync(file, 0o755);
		return file;
	};
	const seenFile = (name: string) => quoted(join(seenDir, name));
	const record = (name: string) => `printf '%s\\n' "$*" >>${seenFile(name)}\necho ${name} >>${seenFile("events")}`;
	// Run through /bin/sh, like the scripts themselves: macOS checks every new program file the first
	// time it is started, which takes longer than a test.
	const standIn: Record<string, string> = {};
	// Fails as many times as STUB_NC_FAILS says, then answers that the host is there.
	standIn["/usr/bin/nc"] = tool(join(tools, "nc"), `${record("nc")}\ncalls=$(($(wc -l <${seenFile("nc")})))\n[ "$calls" -gt "\${STUB_NC_FAILS:-0}" ]`);
	standIn["/usr/bin/caffeinate"] = tool(join(tools, "caffeinate"), `${record("caffeinate")}\n[ "$1" = "-i" ] && shift\nexec "$@"`);
	// Keeps, for each call, the arguments (one each, NUL after each), what came on stdin and the environment.
	standIn["/usr/bin/ssh"] = tool(
		join(tools, "ssh"),
		[
			`n=$(($(cat ${seenFile("ssh.count")} 2>/dev/null || echo 0) + 1))`,
			`echo "$n" >${seenFile("ssh.count")}`,
			`printf '%s\\0' "$@" >${seenFile("ssh")}.$n.argv`,
			`cat >${seenFile("ssh")}.$n.stdin`,
			`env >${seenFile("ssh")}.$n.env`,
			`echo ssh >>${seenFile("events")}`,
			'echo "stub ssh: the page received"',
			'echo "stub ssh: a line on stderr" >&2',
			'exit "${STUB_SSH_EXIT:-0}"',
		].join("\n"),
	);
	// First on PATH, so the pause between two looks at the network takes no time.
	tool(join(tools, "path", "sleep"), `printf '%s\\n' "$*" >>${seenFile("sleep")}`);

	/** The script with nothing changed but the tools' full paths, each replaced by its stand-in. */
	const copy = (name: string, paths: string[]) => {
		const script = readFileSync(join(BIN, name), "utf8");
		// Should it come to call another tool by its full path, or one of these by another path, this fails instead of running the real one.
		const called = [...new Set(script.match(/(?<![\w.$"{}-])\/(?:usr\/)?s?bin\/[\w.-]+/g))].sort();
		assert.deepEqual(called, ["/bin/sh", ...paths].sort(), `bin/${name} calls, by full path, exactly the tools this test has stand-ins for`);
		let patched = script;
		for (const path of paths) {
			assert.ok(script.split("\n").some((line) => !line.trimStart().startsWith("#") && line.includes(`${path} `)), `bin/${name} still runs ${path}`);
			patched = patched.replaceAll(path, `/bin/sh ${quoted(standIn[path]!)}`);
		}
		for (const path of paths) assert.ok(!patched.includes(path), `${path} is replaced everywhere in bin/${name}`);
		const file = join(root, "bin", name);
		writeFileSync(file, patched);
		chmodSync(file, 0o755);
	};
	copy("hourly.sh", ["/usr/bin/nc", "/usr/bin/caffeinate"]);
	// bin/publish-dashboard.sh starts ssh by its full path, /usr/bin/ssh. In this throwaway copy, and only
	// here, that path is rewritten to the stand-in above: the real ssh is never started by these tests.
	copy("publish-dashboard.sh", ["/usr/bin/ssh"]);
	writeFileSync(join(root, "bin", "find-node.sh"), o.node === false ? 'NODE=""\n' : readFileSync(join(BIN, "find-node.sh"), "utf8"));

	const page = join(root, "data", "dashboard.html");
	writeFileSync(
		join(root, "src", "cli.ts"),
		[
			"// Stands in for the archive's command line: records what it was started with, and ends as it is told.",
			'const fs = process.getBuiltinModule("node:fs");',
			`const seen = ${JSON.stringify(seenDir)};`,
			"const args = process.argv.slice(2);",
			'const env = process.env.HOURLY_TEST_ENV ?? "not loaded";',
			'fs.appendFileSync(`${seen}/cli`, JSON.stringify({ args, execArgv: process.execArgv, script: process.argv[1], env }) + "\\n");',
			'fs.appendFileSync(`${seen}/events`, `cli ${args[0]}\\n`);',
			'console.log(`stub cli: ${args[0]} started with ${JSON.stringify(args)}, .env ${env}`);',
			'console.error(`stub cli: ${args[0]}: a line on stderr`);',
			'const code = Number((args[0] === "dashboard" ? process.env.STUB_DASHBOARD_EXIT : process.env.STUB_SYNC_EXIT) ?? 0);',
			"// A page that is made is new every time; one that is not leaves the page of an hour before as it was.",
			`if (args[0] === "dashboard" && code === 0) fs.writeFileSync(${JSON.stringify(page)}, \`<!doctype html><title>made up</title><p>made \${process.hrtime.bigint()}</p>\\n\`);`,
			"process.exitCode = code;",
			"",
		].join("\n"),
	);
	const envFile = join(tmp, "proj", ".env");
	if (o.env !== false) writeFileSync(envFile, o.env ?? `${ENV_LINES.join("\n")}\n`);

	const log = join(root, "data", "logs", "hourly.log");
	return {
		tmp,
		root,
		home,
		page,
		log,
		envFile,
		/** The .env as the scripts name it, in their log lines and node's flags. */
		envPath: `${root}/../.env`,
		node: join(nodeDir, "node"),
		logged: () => lines(log),
		/** What a stand-in was called with, one entry a call. */
		seen: (name: "nc" | "caffeinate" | "sleep") => lines(join(seenDir, name)),
		/** Every call of a stand-in, in the order they came: nc, caffeinate, cli sync, cli dashboard, ssh. */
		events: () => lines(join(seenDir, "events")),
		/** Each start of the stand-in command line. */
		cli: () => lines(join(seenDir, "cli")).map((line) => JSON.parse(line) as { args: string[]; execArgv: string[]; script: string; env: string }),
		/** Each start of the stand-in ssh: its arguments, what it got on stdin, its environment. */
		ssh: () => {
			const count = existsSync(join(seenDir, "ssh.count")) ? Number(readFileSync(join(seenDir, "ssh.count"), "utf8")) : 0;
			return Array.from({ length: count }, (_, i) => ({
				argv: readFileSync(join(seenDir, `ssh.${i + 1}.argv`), "utf8").split("\0").slice(0, -1),
				stdin: readFileSync(join(seenDir, `ssh.${i + 1}.stdin`), "utf8"),
				env: readFileSync(join(seenDir, `ssh.${i + 1}.env`), "utf8"),
			}));
		},
		/**
		 * Runs a script to its end the way launchd starts it: /bin/sh with the script's path (hourly.sh unless
		 * told). `sync`, `dashboard` and `ssh` are the exit codes the stand-ins end with, `ncFails` how many
		 * looks at the network fail first.
		 */
		run(r: { script?: string; args?: string[]; sync?: number; dashboard?: number; ssh?: number; ncFails?: number; cwd?: string; env?: Record<string, string> } = {}) {
			const env = {
				PATH: `${join(tools, "path")}:/usr/bin:/bin`,
				HOME: home,
				STUB_SYNC_EXIT: String(r.sync ?? 0),
				STUB_DASHBOARD_EXIT: String(r.dashboard ?? 0),
				STUB_SSH_EXIT: String(r.ssh ?? 0),
				STUB_NC_FAILS: String(r.ncFails ?? 0),
				...r.env,
			};
			// The time limit is for a script that waits for real: no run here should take a second.
			const p = spawnSync("/bin/sh", [r.script ?? join(root, "bin", "hourly.sh"), ...(r.args ?? [])], { encoding: "utf8", cwd: r.cwd ?? tmp, env, timeout: 60_000 });
			return { code: p.status, out: p.stdout, err: p.stderr, all: `${p.error ? `${p.error.message}\n` : ""}${p.stdout}${p.stderr}` };
		},
	};
}
type Project = ReturnType<typeof project>;

/** What the stand-ins write to the log: the sync's two lines, the dashboard's, ssh's. */
const syncLines = (env = "loaded") => [`stub cli: sync started with ${JSON.stringify(["sync", "--budget", "40", "--only", ONLY])}, .env ${env}`, "stub cli: sync: a line on stderr"];
const pageLines = (flags: string[] = [], env = "loaded") => [`stub cli: dashboard started with ${JSON.stringify(["dashboard", ...flags])}, .env ${env}`, "stub cli: dashboard: a line on stderr"];
const SENT = ["stub ssh: the page received", "stub ssh: a line on stderr"];
const HOURLY_RUN = stamped("hourly run");
/** The note node itself prints on stderr when --env-file-if-exists names no file it can read. */
const NODE_NO_ENV = /\/\.env not found\. Continuing without it\.$/;

/** The one upload: the key, the fixed options, the account, and the page as it is now on stdin. */
function assertSent(t: Project, key = join(t.home, ".ssh", "health_upload"), target = TARGET) {
	const calls = t.ssh();
	assert.equal(calls.length, 1, "one upload");
	assert.deepEqual(calls[0]!.argv, ["-i", key, ...SSH_OPTIONS, "-T", target]);
	assert.equal(calls[0]!.stdin, readFileSync(t.page, "utf8"), "the page as it is now, on stdin");
	assert.doesNotMatch(calls[0]!.env, /^(HOURLY_TEST_ENV|GARMIN_API_KEY|HEALTH_UPLOAD|INTERVALS_API_KEY)=/m, "nothing of .env reaches ssh's environment");
}

describe("bin/hourly.sh, the hourly job", () => {
	it("an hour that goes well: one look at the network, the small sync with the key under caffeinate, the page, the upload; exit 0, all of it in data/logs/hourly.log", (t) => {
		const p = project(t);
		const r = p.run();
		assert.equal(r.code, 0, r.all);
		assert.equal(r.all, "", "the script itself prints nothing: launchd keeps no output");
		assert.deepEqual(p.events(), ["nc", "caffeinate", "cli sync", "cli dashboard", "ssh"], "network, sync, page, upload: in that order");
		assert.deepEqual(p.seen("nc"), [`-z -G 5 ${HOST} 443`], "one look at Garmin's own host");
		assert.deepEqual(p.seen("sleep"), []);
		assert.deepEqual(p.seen("caffeinate"), [`-i ${p.node} --env-file=${p.envPath} --experimental-strip-types --no-warnings ${p.root}/src/cli.ts sync --budget 40 --only ${ONLY}`], "the sync, and only it, keeps the Mac awake");

		const [sync, page, ...more] = p.cli();
		assert.deepEqual(more, []);
		assert.deepEqual(sync!.args, ["sync", "--budget", "40", "--only", ONLY]);
		assert.deepEqual(sync!.execArgv, [`--env-file=${p.envPath}`, "--experimental-strip-types", "--no-warnings"], "the sync with the key from .env");
		assert.equal(sync!.env, "loaded");
		assert.deepEqual(page!.args, ["dashboard"], "the dashboard asks intervals.icu for the plan: no --offline");
		assert.deepEqual(page!.execArgv, [`--env-file-if-exists=${p.envPath}`, "--experimental-strip-types", "--no-warnings"]);
		assert.equal(page!.env, "loaded");
		for (const c of [sync!, page!]) assert.equal(realpathSync(c.script), realpathSync(join(p.root, "src", "cli.ts")), "the project's own command line");
		assertSent(p);

		sameLines(p.logged(), [HOURLY_RUN, ...syncLines(), ...pageLines(), ...SENT]);
		assert.equal(statSync(p.log).mode & 0o777, 0o600, "the log names activities: for the owner only");
		assert.equal(statSync(join(p.root, "data")).mode & 0o777, 0o700);
		assert.equal(statSync(join(p.root, "data", "logs")).mode & 0o777, 0o700);

		// The next hour adds to the log.
		assert.equal(p.run().code, 0);
		sameLines(p.logged(), [HOURLY_RUN, ...syncLines(), ...pageLines(), ...SENT, HOURLY_RUN, ...syncLines(), ...pageLines(), ...SENT]);
	});

	it("no network after four looks (about a minute): no sync, the page made --offline from the archive, nothing sent, exit 0", (t) => {
		const p = project(t);
		const r = p.run({ ncFails: 1000 });
		assert.equal(r.code, 0, r.all);
		assert.equal(r.all, "");
		assert.deepEqual(p.events(), ["nc", "nc", "nc", "nc", "cli dashboard"]);
		assert.deepEqual(p.seen("sleep"), ["15", "15", "15"], "15 s between two looks");
		assert.deepEqual(p.seen("caffeinate"), []);
		assert.deepEqual(
			p.cli().map((c) => [c.args, c.env]),
			[[["dashboard", "--offline"], "loaded"]],
		);
		assert.deepEqual(p.ssh(), [], "the upload is set up in .env, and still nothing is sent without the network");
		sameLines(p.logged(), [HOURLY_RUN, stamped("no connection to Garmin after about a minute; no sync, the page is made from what the archive has"), ...pageLines(["--offline"])]);
	});

	it("the network back at the fourth look is in time: the sync runs and the page is sent", (t) => {
		const p = project(t);
		const r = p.run({ ncFails: 3 });
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(p.events(), ["nc", "nc", "nc", "nc", "caffeinate", "cli sync", "cli dashboard", "ssh"]);
		assert.deepEqual(p.seen("sleep"), ["15", "15", "15"]);
		assertSent(p);
		sameLines(p.logged(), [HOURLY_RUN, ...syncLines(), ...pageLines(), ...SENT]);
	});

	for (const how of ["missing", "unreadable"] as const) {
		it(`a .env that is ${how}: no sync, the page made without it, nothing sent, exit 0`, (t) => {
			const p = project(t, how === "missing" ? { env: false } : {});
			if (how === "unreadable") chmodSync(p.envFile, 0o000);
			const r = p.run();
			assert.equal(r.code, 0, r.all);
			assert.equal(r.all, "");
			assert.deepEqual(p.events(), ["nc", "cli dashboard"], "no sync without the key");
			assert.deepEqual(p.seen("caffeinate"), []);
			const [page, ...more] = p.cli();
			assert.deepEqual(more, []);
			assert.deepEqual(page!.args, ["dashboard"]);
			assert.deepEqual(page!.execArgv, [`--env-file-if-exists=${p.envPath}`, "--experimental-strip-types", "--no-warnings"]);
			assert.equal(page!.env, "not loaded");
			assert.deepEqual(p.ssh(), []);
			// Node notes on stderr that it went on without the file; the job's own lines are these.
			const logged = p.logged();
			assert.ok(logged.filter((line) => NODE_NO_ENV.test(line)).length <= 1, logged.join("\n"));
			sameLines(
				logged.filter((line) => !NODE_NO_ENV.test(line)),
				[HOURLY_RUN, stamped(`${p.envPath} is missing or unreadable; no sync`), ...pageLines([], "not loaded"), NOTHING_SET],
			);
		});
	}

	for (const code of [1, 2, 130]) {
		it(`a sync that ends with exit code ${code}: the log says ${code}, the page is still made and sent, exit 0`, (t) => {
			const p = project(t);
			const r = p.run({ sync: code });
			assert.equal(r.code, 0, r.all);
			assert.equal(r.all, "");
			assert.deepEqual(p.events(), ["nc", "caffeinate", "cli sync", "cli dashboard", "ssh"]);
			assertSent(p);
			sameLines(p.logged(), [HOURLY_RUN, ...syncLines(), stamped(`sync ended with exit code ${code}`), ...pageLines(), ...SENT]);
		});
	}

	it("a page that could not be made: a line in the log, exit 1, and nothing is sent, not even the page of an hour before", (t) => {
		const p = project(t);
		mkdirSync(join(p.root, "data"), { recursive: true });
		const old = "<!doctype html><p>the page of an hour before</p>\n";
		writeFileSync(p.page, old);
		const r = p.run({ dashboard: 1 });
		assert.equal(r.code, 1, r.all);
		assert.equal(r.all, "");
		assert.deepEqual(p.events(), ["nc", "caffeinate", "cli sync", "cli dashboard"]);
		assert.deepEqual(p.ssh(), []);
		assert.equal(readFileSync(p.page, "utf8"), old);
		sameLines(p.logged(), [HOURLY_RUN, ...syncLines(), ...pageLines(), stamped("the dashboard could not be made; nothing sent")]);

		// The same without the network, and after a sync that failed: each says so, and the exit code is still 1.
		const q = project(t);
		assert.equal(q.run({ dashboard: 1, ncFails: 1000 }).code, 1);
		assert.deepEqual(q.ssh(), []);
		sameLines(q.logged(), [
			HOURLY_RUN,
			stamped("no connection to Garmin after about a minute; no sync, the page is made from what the archive has"),
			...pageLines(["--offline"]),
			stamped("the dashboard could not be made; nothing sent"),
		]);
		const s = project(t);
		assert.equal(s.run({ dashboard: 1, sync: 2 }).code, 1);
		assert.deepEqual(s.ssh(), []);
		sameLines(s.logged(), [HOURLY_RUN, ...syncLines(), stamped("sync ended with exit code 2"), ...pageLines(), stamped("the dashboard could not be made; nothing sent")]);
	});

	for (const code of [1, 255]) {
		it(`an upload that fails with ssh's exit code ${code}: what ssh and the script said is in the log, and ${code} is the job's exit code`, (t) => {
			const p = project(t);
			const r = p.run({ ssh: code });
			assert.equal(r.code, code, r.all);
			assert.equal(r.all, "");
			assertSent(p);
			sameLines(p.logged(), [HOURLY_RUN, ...syncLines(), ...pageLines(), ...SENT, `publish: the upload failed (ssh exit code ${code})`]);
		});
	}

	it("no upload set up in .env: the sync and the page as ever, nothing sent, exit 0", (t) => {
		const p = project(t, { env: `${ENV_LINES.slice(0, 2).join("\n")}\n` });
		const r = p.run();
		assert.equal(r.code, 0, r.all);
		assert.deepEqual(p.events(), ["nc", "caffeinate", "cli sync", "cli dashboard"]);
		assert.deepEqual(p.ssh(), []);
		sameLines(p.logged(), [HOURLY_RUN, ...syncLines(), ...pageLines(), NOTHING_SET]);
	});

	it("no Node 24 or newer: one line in the log, exit 3, and nothing else is tried", (t) => {
		const p = project(t, { node: false });
		const r = p.run();
		assert.equal(r.code, 3, r.all);
		assert.equal(r.all, "");
		assert.deepEqual(p.events(), []);
		sameLines(p.logged(), [HOURLY_RUN, stamped("no Node 24 or newer found; nothing done")]);
	});

	it("the log is cut to its last 15,000 lines once it is past 20,000 (about a month), before the hour's own lines", (t) => {
		const old = (n: number) => `${Array.from({ length: n }, (_, i) => `old line ${i + 1}`).join("\n")}\n`;
		const hour = [HOURLY_RUN, ...syncLines(), ...pageLines(), ...SENT];

		const p = project(t);
		mkdirSync(join(p.root, "data", "logs"), { recursive: true });
		writeFileSync(p.log, old(20_000));
		assert.equal(p.run().code, 0);
		const kept = p.logged();
		assert.equal(kept.length, 20_000 + hour.length, "20,000 lines are not past 20,000: the log is left whole");
		assert.equal(kept[0], "old line 1");
		sameLines(kept.slice(20_000), hour);

		const q = project(t);
		mkdirSync(join(q.root, "data", "logs"), { recursive: true });
		writeFileSync(q.log, old(20_001), { mode: 0o644 });
		chmodSync(q.log, 0o644);
		assert.equal(q.run().code, 0);
		const cut = q.logged();
		assert.equal(cut.length, 15_000 + hour.length);
		assert.equal(cut[0], "old line 5002", "the newest 15,000 of the old lines");
		assert.equal(cut[14_999], "old line 20001");
		sameLines(cut.slice(15_000), hour, "and after them the hour's own");
		assert.ok(!existsSync(`${q.log}.tmp`), "no half-made copy is left");
		assert.equal(statSync(q.log).mode & 0o777, 0o600, "the cut log is the owner's only");
	});

	it("started by a relative path with CDPATH exported it still finds its own folder", (t) => {
		const p = project(t);
		// A folder on CDPATH that has a bin/ of its own: where `cd bin/..` goes when CDPATH is left to decide.
		const decoy = join(p.tmp, "decoy");
		mkdirSync(join(decoy, "bin"), { recursive: true });
		const r = p.run({ script: "bin/hourly.sh", cwd: p.root, env: { CDPATH: decoy } });
		assert.equal(r.code, 0, r.all);
		assert.equal(r.all, "");
		assert.deepEqual(p.events(), ["nc", "caffeinate", "cli sync", "cli dashboard", "ssh"]);
		sameLines(p.logged(), [HOURLY_RUN, ...syncLines(), ...pageLines(), ...SENT]);
		assert.ok(!existsSync(join(decoy, "data")), "nothing was written next to the other bin/");
	});
});

describe("bin/publish-dashboard.sh, the page to the server", () => {
	/** A project with a page in place; `env` is the text of its .env. */
	const withPage = (t: TestContext, env?: string | false) => {
		const p = project(t, { env });
		mkdirSync(join(p.root, "data"), { recursive: true });
		writeFileSync(p.page, "<!doctype html><title>made up</title><p>a page of made-up numbers</p>\n");
		return { ...p, publish: (r: Parameters<Project["run"]>[0] = {}) => p.run({ ...r, script: join(p.root, "bin", "publish-dashboard.sh") }) };
	};

	it("the page goes on stdin to ssh with the key and account from .env and the fixed options: exit 0, and nothing else of .env goes along", (t) => {
		const p = withPage(t, `${[...ENV_LINES, "INTERVALS_API_KEY=a-made-up-key"].join("\n")}\n`);
		const r = p.publish();
		assert.equal(r.code, 0, r.all);
		assert.equal(r.out, "stub ssh: the page received\n", "what the server says is passed on");
		assert.equal(r.err, "stub ssh: a line on stderr\n");
		assertSent(p);
		assert.deepEqual(p.events(), ["ssh"], "nothing else is started: no node, no sync");
	});

	it("a page given as the first argument is the one sent", (t) => {
		const p = withPage(t);
		const other = join(p.tmp, "another page.html");
		writeFileSync(other, "<p>another made-up page</p>\n");
		const r = p.publish({ args: [other] });
		assert.equal(r.code, 0, r.all);
		assert.equal(p.ssh()[0]!.stdin, "<p>another made-up page</p>\n");
	});

	// Each form of .env: what the script hands ssh, and what node --env-file (the way the rest of the
	// project reads .env) makes of the same file. The two have to agree.
	const KEY = "~/.ssh/health_upload";
	const FORMS: { name: string; text: string; target?: string; key?: string }[] = [
		{ name: "plain lines", text: `HEALTH_UPLOAD=${TARGET}\nHEALTH_UPLOAD_KEY=${KEY}\n` },
		{ name: "export in front", text: `export HEALTH_UPLOAD=${TARGET}\nexport   HEALTH_UPLOAD_KEY=${KEY}\n` },
		{ name: "spaces and tabs around =", text: `HEALTH_UPLOAD = ${TARGET}\nHEALTH_UPLOAD_KEY\t=\t${KEY}\n` },
		{ name: "export and spaces around = together", text: `export HEALTH_UPLOAD  =  ${TARGET}\nexport HEALTH_UPLOAD_KEY= ${KEY}\n` },
		{ name: "double quotes, a space inside them kept", text: `HEALTH_UPLOAD="${TARGET}"\nHEALTH_UPLOAD_KEY="~/.ssh/health upload"\n`, key: "~/.ssh/health upload" },
		{ name: "single quotes", text: `HEALTH_UPLOAD='${TARGET}'\nHEALTH_UPLOAD_KEY='${KEY}'\n` },
		{ name: "CRLF line ends (a file saved on Windows)", text: `HEALTH_UPLOAD=${TARGET}\r\nHEALTH_UPLOAD_KEY=${KEY}\r\n` },
		{ name: "a comment after the value", text: `HEALTH_UPLOAD=${TARGET} # the server's upload user\nHEALTH_UPLOAD_KEY=${KEY}\t# may replace the page, nothing else\n` },
		{ name: "quotes, a comment and CRLF together", text: `HEALTH_UPLOAD="${TARGET}" # the server\r\nexport HEALTH_UPLOAD_KEY = '${KEY}' # the key\r\n` },
		{ name: "the later of two lines", text: `HEALTH_UPLOAD=old-upload@example.org\nHEALTH_UPLOAD_KEY=~/.ssh/old\nHEALTH_UPLOAD=${TARGET}\nHEALTH_UPLOAD_KEY=${KEY}\n` },
		{
			name: "lines commented out, and names that only begin or end the same, are not the value",
			text: `HEALTH_UPLOAD=${TARGET}\nHEALTH_UPLOAD_KEY=${KEY}\n# HEALTH_UPLOAD=old-upload@example.org\n#HEALTH_UPLOAD_KEY=~/.ssh/old\nHEALTH_UPLOAD_OLD=old-upload@example.org\nHEALTH_UPLOAD_KEY_OLD=~/.ssh/old\nMY_HEALTH_UPLOAD=other@example.org\nexport MY_HEALTH_UPLOAD_KEY=~/.ssh/other\n`,
		},
		{
			name: "among the other keys, the key's line first, a path without ~",
			text: `GARMIN_API_KEY=GCDC_a-made-up-key\nHEALTH_UPLOAD_KEY=/opt/made-up/keys/health_upload\nINTERVALS_API_KEY=a-made-up-key\nHEALTH_UPLOAD=upload@192.0.2.10\n`,
			target: "upload@192.0.2.10",
			key: "/opt/made-up/keys/health_upload",
		},
	];
	it("reads HEALTH_UPLOAD and HEALTH_UPLOAD_KEY the way node --env-file reads them", (t) => {
		const p = withPage(t);
		for (const form of FORMS) {
			const target = form.target ?? TARGET;
			const key = form.key ?? KEY;
			writeFileSync(p.envFile, form.text);
			const node = spawnSync(process.execPath, [`--env-file=${p.envFile}`, "-p", "JSON.stringify([process.env.HEALTH_UPLOAD, process.env.HEALTH_UPLOAD_KEY])"], { encoding: "utf8", env: {} });
			assert.deepEqual(JSON.parse(node.stdout), [target, key], `${form.name}: node reads it so\n${node.stderr}`);
			rmSync(join(p.tmp, "seen", "ssh.count"), { force: true });
			const r = p.publish();
			assert.equal(r.code, 0, `${form.name}\n${r.all}`);
			const calls = p.ssh();
			assert.equal(calls.length, 1, form.name);
			assert.deepEqual(calls[0]!.argv, ["-i", key.startsWith("~/") ? join(p.home, key.slice(2)) : key, ...SSH_OPTIONS, "-T", target], form.name);
			assert.doesNotMatch(calls[0]!.env, /^(HOURLY_TEST_ENV|GARMIN_API_KEY|HEALTH_UPLOAD|INTERVALS_API_KEY)=/m, form.name);
		}
	});

	it("~/ at the start of the key is the home folder, whatever its name; any other ~ is left as it is", (t) => {
		const p = withPage(t);
		const home = join(p.tmp, "the owner's home");
		for (const [value, expected] of [
			["~/.ssh/health_upload", join(home, ".ssh", "health_upload")],
			['"~/.ssh/health upload"', join(home, ".ssh", "health upload")],
			["/opt/made-up/~/health_upload", "/opt/made-up/~/health_upload"],
			["~other/.ssh/health_upload", "~other/.ssh/health_upload"],
		] as const) {
			writeFileSync(p.envFile, `HEALTH_UPLOAD=${TARGET}\nHEALTH_UPLOAD_KEY=${value}\n`);
			rmSync(join(p.tmp, "seen", "ssh.count"), { force: true });
			const r = p.publish({ env: { HOME: home } });
			assert.equal(r.code, 0, r.all);
			assert.equal(p.ssh()[0]!.argv[1], expected, value);
		}
	});

	const UNSET: { name: string; text: string | false }[] = [
		{ name: "no .env at all", text: false },
		{ name: "a .env without the two lines", text: "GARMIN_API_KEY=GCDC_a-made-up-key\n" },
		{ name: "only HEALTH_UPLOAD", text: `HEALTH_UPLOAD=${TARGET}\n` },
		{ name: "only HEALTH_UPLOAD_KEY", text: `HEALTH_UPLOAD_KEY=${KEY}\n` },
		{ name: "both empty", text: 'HEALTH_UPLOAD=\nHEALTH_UPLOAD_KEY=""\n' },
		{ name: "both commented out", text: `# HEALTH_UPLOAD=${TARGET}\n# HEALTH_UPLOAD_KEY=${KEY}\n` },
	];
	it("nothing set up: nothing sent and exit 0, before it even looks for the page", (t) => {
		for (const form of UNSET) {
			const p = project(t, { env: form.text });
			const r = p.run({ script: join(p.root, "bin", "publish-dashboard.sh") });
			assert.equal(r.code, 0, `${form.name}\n${r.all}`);
			assert.equal(r.out, `${NOTHING_SET}\n`, form.name);
			assert.equal(r.err, "", form.name);
			assert.deepEqual(p.ssh(), [], form.name);
		}
		// A .env that cannot be read is no setup either.
		const p = withPage(t);
		chmodSync(p.envFile, 0o000);
		const r = p.publish();
		assert.equal(r.code, 0, r.all);
		assert.equal(r.out, `${NOTHING_SET}\n`);
		assert.deepEqual(p.ssh(), []);
	});

	it("no page, or an empty one: exit 1 with a line on stderr, and nothing sent", (t) => {
		const p = project(t);
		const publish = (args: string[] = []) => p.run({ script: join(p.root, "bin", "publish-dashboard.sh"), args });
		const noPage = (file: string) => `publish: there is no page at ${file}; run bin/archive dashboard first\n`;

		const missing = publish();
		assert.equal(missing.code, 1, missing.all);
		assert.equal(missing.out, "");
		assert.equal(missing.err, noPage(`${p.root}/data/dashboard.html`));

		mkdirSync(join(p.root, "data"), { recursive: true });
		writeFileSync(p.page, "");
		const empty = publish();
		assert.equal(empty.code, 1, empty.all);
		assert.equal(empty.err, noPage(`${p.root}/data/dashboard.html`));

		const elsewhere = join(p.tmp, "not there.html");
		const given = publish([elsewhere]);
		assert.equal(given.code, 1, given.all);
		assert.equal(given.err, noPage(elsewhere));
		assert.deepEqual(p.ssh(), []);
	});

	for (const code of [1, 255]) {
		it(`ssh that ends with exit code ${code}: the script ends with ${code} too, and says so on stderr`, (t) => {
			const p = withPage(t);
			const r = p.publish({ ssh: code });
			assert.equal(r.code, code, r.all);
			assert.equal(r.out, "stub ssh: the page received\n");
			assert.equal(r.err, `stub ssh: a line on stderr\npublish: the upload failed (ssh exit code ${code})\n`);
			assertSent(p);
		});
	}
});

describe("sync --wait: the daily run waits for a short run that holds the lock", { concurrency: true }, () => {
	const KEY = "GCDC_a-key-for-the-fake-only";
	const NODE_FLAGS = ["--experimental-strip-types", "--no-warnings", "--import", FAKE_NETWORK];
	const WAITING = (n: number) => `another sync is running; waiting up to ${n} s for it`;
	const BUSY = "another sync is running; nothing to do";
	/** For a sync that waits longer than it should: it fails the test instead of keeping it (the child is killed after). */
	const LIMIT = { timeout: 30_000 };

	/** A temp archive folder behind a fence of its own, and a way to start a sync on it without waiting for its end. */
	function archive(t: TestContext) {
		const base = mkdtempSync(join(tmpdir(), "garmin-archive-wait-"));
		t.after(() => rmSync(base, { recursive: true, force: true }));
		const dir = join(base, "archive");
		mkdirSync(dir, { mode: 0o700 });
		const env = { PATH: process.env.PATH ?? "", HOME: base, GARMIN_API_KEY: KEY, FAKE_GARMIN: "healthy", GARMIN_ARCHIVE_ONLY_UNDER: base };
		const start = (args: string[]) => {
			const began = Date.now();
			const child = spawn(process.execPath, [...NODE_FLAGS, CLI, "sync", "--interval-ms", "1", ...args, "--data", dir], { env, stdio: ["ignore", "pipe", "pipe"] });
			t.after(() => child.kill("SIGKILL")); // whatever happens, it does not outlive the test
			let out = "";
			let err = "";
			child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
			child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk));
			const ended = new Promise<{ code: number | null; ms: number }>((resolve) => child.on("close", (code) => resolve({ code, ms: Date.now() - began })));
			return {
				child,
				ended,
				out: () => out,
				err: () => err,
				all: () => out + err,
				/** Waits until the output says this, for as long as the process lives. */
				async said(text: string) {
					for (let i = 0; i < 1200 && !out.includes(text) && child.exitCode === null; i++) await pause(25);
					return out.includes(text);
				},
			};
		};
		return { dir, lock: join(dir, "sync.lock"), db: join(dir, "garmin.sqlite"), start };
	}

	it("--wait 7 while this test's process holds the lock: it says once that it waits, and when the lock is let go after about 2 s it takes it at its next look and syncs", LIMIT, async (t) => {
		const a = archive(t);
		writeFileSync(a.lock, lockToken(), { mode: 0o600 }); // held by a live process: this one
		const s = a.start(["--wait", "7"]);
		assert.ok(await s.said(WAITING(7)), s.all());
		await pause(2000);
		assert.equal(s.child.exitCode, null, `still waiting\n${s.all()}`);
		assert.ok(!existsSync(a.db), "nothing is done while the lock is another's");
		assert.equal(readFileSync(a.lock, "utf8"), lockToken(), "and the lock is left to its holder");
		rmSync(a.lock); // the short run is over
		const { code } = await s.ended;
		assert.equal(code, 0, s.all());
		assert.equal(s.out().split(WAITING(7)).length - 1, 1, `said once\n${s.out()}`);
		assert.match(s.out().split("\n")[0]!, stamped(WAITING(7)), "first of all");
		assert.ok(!s.out().includes(BUSY), s.out());
		assert.match(s.out(), /run 1: today \d{4}-\d\d-\d\d, history from \d{4}-\d\d-\d\d, \d+ requests, 0 errors/);
		assert.match(s.out(), /nothing left to fetch/);
		assert.ok(!existsSync(a.lock), "its own lock is released at the end");
	});

	it("--wait 7 while another process holds the lock and is gone after about 2 s: the lock it left is cleared at the next look, and the sync runs", LIMIT, async (t) => {
		const a = archive(t);
		const holder = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
		t.after(() => holder.kill("SIGKILL"));
		const gone = new Promise((resolve) => holder.on("exit", resolve));
		writeFileSync(a.lock, lockToken(holder.pid), { mode: 0o600 });
		const s = a.start(["--wait", "7"]);
		assert.ok(await s.said(WAITING(7)), s.all());
		await pause(2000);
		assert.equal(s.child.exitCode, null, `still waiting\n${s.all()}`);
		assert.ok(!existsSync(a.db));
		holder.kill("SIGTERM");
		await gone; // reaped: no longer a process ps can find
		const { code } = await s.ended;
		assert.equal(code, 0, s.all());
		assert.equal(s.out().split(WAITING(7)).length - 1, 1, s.out());
		assert.ok(!s.out().includes(BUSY), s.out());
		assert.match(s.out(), /run 1: today /);
		assert.ok(!existsSync(a.lock));
	});

	it("--wait 2 with the lock held all along: it says it waits, gives up only after the 2 s, says another sync is running, exit 0, and does nothing", LIMIT, async (t) => {
		const a = archive(t);
		writeFileSync(a.lock, lockToken(), { mode: 0o600 });
		const s = a.start(["--wait", "2"]);
		const { code, ms } = await s.ended;
		assert.equal(code, 0, s.all());
		assert.ok(ms >= 2000, `ended after ${ms} ms, before its 2 s were up`);
		sameLines(s.out().split("\n").filter(Boolean), [stamped(WAITING(2)), stamped(BUSY)], "what it printed");
		assert.equal(s.err(), "");
		assert.equal(readFileSync(a.lock, "utf8"), lockToken(), "the lock is its holder's still");
		assert.ok(!existsSync(a.db), "no run was started");
	});

	it("without --wait a held lock ends the sync at once: one line, exit 0, no waiting", LIMIT, async (t) => {
		const a = archive(t);
		writeFileSync(a.lock, lockToken(), { mode: 0o600 });
		const s = a.start([]);
		const { code, ms } = await s.ended;
		assert.equal(code, 0, s.all());
		sameLines(s.out().split("\n").filter(Boolean), [stamped(BUSY)], "what it printed");
		assert.equal(s.err(), "");
		// One more look would come 5 s after the first.
		assert.ok(ms < 4500, `took ${ms} ms`);
		assert.equal(readFileSync(a.lock, "utf8"), lockToken());
		assert.ok(!existsSync(a.db));
	});

	it("--wait with the lock free: the sync runs at once and says nothing about waiting", LIMIT, async (t) => {
		const a = archive(t);
		const s = a.start(["--wait", "900"]);
		const { code, ms } = await s.ended;
		assert.equal(code, 0, s.all());
		assert.ok(!s.out().includes("waiting"), s.out());
		assert.match(s.out(), /run 1: today /);
		assert.ok(ms < 4500, `took ${ms} ms`);
		assert.ok(!existsSync(a.lock));
	});

	it("--wait that is not a positive whole number is refused with exit code 1, before the lock is looked at", LIMIT, async (t) => {
		const a = archive(t);
		writeFileSync(a.lock, lockToken(), { mode: 0o600 });
		const cases: [string[], string][] = [
			...["soon", "0", "-5", "2.5", "15m"].map((v): [string[], string] => [["--wait", v], "error: --wait must be a positive whole number\n"]),
			[["--wait"], "error: --wait needs a value\n"],
			[["--wait="], "error: --wait needs a value\n"],
		];
		const runs = cases.map(([args]) => a.start(args));
		for (const [i, s] of runs.entries()) {
			const { code } = await s.ended;
			const [args, message] = cases[i]!;
			assert.equal(code, 1, `${args.join(" ")}\n${s.all()}`);
			assert.equal(s.err(), message, args.join(" "));
			assert.equal(s.out(), "", `${args.join(" ")}: not "another sync is running", which would end with 0`);
		}
		assert.equal(readFileSync(a.lock, "utf8"), lockToken());
		assert.ok(!existsSync(a.db));
	});
});
